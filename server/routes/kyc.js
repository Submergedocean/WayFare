const express = require('express');
const path = require('path');
const db = require('../db');
const { authenticate, requireRole } = require('../middleware/auth');
const { uploadKYC, CONTENT_TYPES, hasValidSignature, removeUploadedFiles } = require('../middleware/upload');
const storage = require('../services/fileStorage');
const rateLimiter = require('../middleware/rateLimiter');

const router = express.Router();

// Each upload writes up to 15 MB of identity documents to storage
const kycUploadLimiter = rateLimiter({
  name: 'kyc-upload',
  windowMs: 15 * 60 * 1000,
  max: 5,
  message: 'Too many document uploads. Please wait 15 minutes before trying again.'
});

const isSampleFile = name => typeof name === 'string' && name.startsWith('/uploads/kyc/sample-');

function removeStoredKycFiles(record) {
  for (const name of [record.cnic_front_path, record.cnic_back_path, record.license_path]) {
    if (!name || isSampleFile(name)) continue;
    storage.remove('kyc', name);
  }
}

/**
 * POST /api/kyc/upload
 * Multi-part form: cnic_front, cnic_back, license_doc, cnic_number, license_number
 */
router.post(
  '/upload',
  kycUploadLimiter,
  authenticate,
  uploadKYC.fields([
    { name: 'cnic_front', maxCount: 1 },
    { name: 'cnic_back', maxCount: 1 },
    { name: 'license_doc', maxCount: 1 }
  ]),
  async (req, res) => {
    // Any rejection below must delete the identity documents multer already wrote to disk
    const reject = (status, message) => {
      removeUploadedFiles(req.files);
      return res.status(status).json({ success: false, message });
    };

    try {
      const { cnic_number, license_number } = req.body;

      if (typeof cnic_number !== 'string' || typeof license_number !== 'string' || !cnic_number.trim() || !license_number.trim()) {
        return reject(400, 'Both CNIC number and Driving License number are required.');
      }

      // Pakistani CNIC: 13 digits, typed with or without dashes/spaces; stored as 42101-1234567-1
      const cnicDigits = cnic_number.replace(/[\s-]/g, '');
      if (!/^\d{13}$/.test(cnicDigits) || /[^\d\s-]/.test(cnic_number)) {
        return reject(400, 'Invalid CNIC format. Expected 13 digits (e.g. 42101-1234567-1).');
      }
      const cleanCNIC = `${cnicDigits.slice(0, 5)}-${cnicDigits.slice(5, 12)}-${cnicDigits.slice(12)}`;

      const cleanLicense = license_number.trim();
      if (!/^[A-Za-z0-9][A-Za-z0-9 \-\/]{2,29}$/.test(cleanLicense)) {
        return reject(400, 'Invalid driving license number. Use 3-30 letters, digits, spaces, hyphens or slashes.');
      }

      // Check file presence
      const files = req.files || {};
      const frontFile = files.cnic_front ? files.cnic_front[0] : null;
      const backFile = files.cnic_back ? files.cnic_back[0] : null;
      const licFile = files.license_doc ? files.license_doc[0] : null;

      if (!frontFile || !backFile || !licFile) {
        return reject(400, 'All three documents are required: CNIC Front, CNIC Back, and Driving License.');
      }

      // Verify actual file contents, not just the name/MIME type the browser claimed
      if (![frontFile, backFile, licFile].every(f => hasValidSignature(f.path))) {
        return reject(400, 'One or more files are not genuine JPG, PNG, WEBP or PDF documents.');
      }

      // Move the checked files to permanent storage (S3 in the cloud) before recording them.
      // Done outside the transaction: uploading is slow and nothing else should wait for it.
      const docs = [frontFile, backFile, licFile];
      try {
        await Promise.all(docs.map(f => storage.save('kyc', f, CONTENT_TYPES[path.extname(f.filename).toLowerCase()])));
      } catch (err) {
        console.error('KYC storage error:', err.message);
        removeUploadedFiles(req.files);
        for (const f of docs) storage.remove('kyc', f.filename);
        return res.status(502).json({ success: false, message: 'Your documents could not be stored. Please try again.' });
      }
      const discardStored = () => { for (const f of docs) storage.remove('kyc', f.filename); };

      // The CNIC check and the save are one transaction, so two accounts can't claim the same CNIC at once
      const saved = await db.withTransaction(async () => {
        const currentUser = await db.users.findById(req.user.id);
        if (!currentUser) {
          return { error: 401, message: 'Your session has ended. Please sign in again.' };
        }
        // Once verified, an account cannot overwrite its government ID record or erase verified document scans
        if (currentUser.kyc_status === 'verified') {
          return { error: 409, message: 'Your identity is already verified and cannot be overwritten.' };
        }

        // One identity, one account: refuse a CNIC that another account is using (pending or verified).
        // A record that was rejected does not block the real holder from verifying later.
        const takenByAnother = (await db.kyc.findByCnic(cleanCNIC))
          .some(k => k.user_id !== req.user.id && (k.status === 'pending' || k.status === 'verified'));
        if (takenByAnother) {
          return { error: 409, message: 'This CNIC is already registered to another WayFare account. If this is your CNIC, contact WayFare support.' };
        }

        const previous = await db.kyc.findByUserId(req.user.id);

        // Save document record
        const kycRecord = await db.kyc.create({
          user_id: req.user.id,
          cnic_number: cleanCNIC,
          license_number: cleanLicense,
          cnic_front_path: frontFile.filename,
          cnic_back_path: backFile.filename,
          license_path: licFile.filename,
          status: 'pending'
        });

        // Update user KYC status to pending
        await db.users.update(req.user.id, {
          kyc_status: 'pending'
        });
        return { kycRecord, previous };
      });
      if (saved.error) {
        discardStored();
        return reject(saved.error, saved.message);
      }
      const { kycRecord, previous } = saved;

      // Re-submission of a pending/rejected record replaces the old unverified files
      if (previous && previous.status !== 'verified') {
        removeStoredKycFiles(previous);
      }

      return res.status(201).json({
        success: true,
        message: 'Documents uploaded successfully. Verification is pending administrative review.',
        kyc: {
          id: kycRecord.id,
          cnic_number: kycRecord.cnic_number,
          license_number: kycRecord.license_number,
          status: kycRecord.status,
          created_at: kycRecord.created_at
        }
      });
    } catch (err) {
      console.error('KYC upload error:', err);
      removeUploadedFiles(req.files);
      for (const f of Object.values(req.files || {}).flat()) storage.remove('kyc', f.filename);
      return res.status(500).json({ success: false, message: 'Failed to process document upload.' });
    }
  }
);

/**
 * GET /api/kyc/status
 */
router.get('/status', authenticate, async (req, res) => {
  const kyc = await db.kyc.findByUserId(req.user.id);
  const user = await db.users.findById(req.user.id);

  return res.json({
    success: true,
    kyc_status: user ? user.kyc_status : 'not_submitted',
    document: kyc ? {
      id: kyc.id,
      cnic_number: kyc.cnic_number,
      license_number: kyc.license_number,
      status: kyc.status,
      rejection_reason: kyc.rejection_reason,
      created_at: kyc.created_at,
      reviewed_at: kyc.reviewed_at
    } : null
  });
});

/**
 * GET /api/kyc/document/:docId/:fileType
 * SECURE PROTECTED VIEWER: Only the document owner or an Admin can access
 * fileType: 'front' | 'back' | 'license'
 */
router.get('/document/:docId/:fileType', authenticate, async (req, res) => {
  try {
    const { docId, fileType } = req.params;
    const kyc = await db.kyc.findById(docId);

    if (!kyc) {
      return res.status(404).json({ success: false, message: 'KYC record not found.' });
    }

    // Access control: User must own the record or be admin
    if (kyc.user_id !== req.user.id && req.user.role !== 'admin') {
      return res.status(403).json({ success: false, message: 'Access denied to sensitive identification file.' });
    }

    let targetFilename;
    if (fileType === 'front') targetFilename = kyc.cnic_front_path;
    else if (fileType === 'back') targetFilename = kyc.cnic_back_path;
    else if (fileType === 'license') targetFilename = kyc.license_path;
    else {
      return res.status(400).json({ success: false, message: 'Invalid file type requested.' });
    }

    // If it's sample dummy path from seeder
    if (isSampleFile(targetFilename)) {
      return res.json({
        success: true,
        sample: true,
        message: 'This is a pre-seeded verification demo file.',
        filename: targetFilename
      });
    }

    // Private identity document: never cache, isolate in a strict sandbox so uploaded PDFs cannot execute scripts/forms
    const ext = path.extname(targetFilename).toLowerCase();
    res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store, private');
    res.setHeader('Content-Type', CONTENT_TYPES[ext] || 'application/octet-stream');
    res.setHeader('Content-Disposition', `inline; filename="kyc-${fileType}${ext}"`);
    return storage.send(res, 'kyc', targetFilename, 'Document file not found in storage.');
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Error retrieving document.' });
  }
});

module.exports = router;
