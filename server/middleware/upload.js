const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { v4: uuidv4 } = require('uuid');
const config = require('../config');

const uploadBaseDir = config.uploadDir;
const kycDir = path.join(uploadBaseDir, 'kyc');
const carPhotoDir = path.join(uploadBaseDir, 'cars');

[uploadBaseDir, kycDir, carPhotoDir].forEach(dir => {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
});

// Allowed file extensions and mimes
const ALLOWED_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];
const ALLOWED_EXTENSIONS = ['.jpg', '.jpeg', '.png', '.webp', '.pdf'];

// Storage engine for KYC documents
const kycStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, kycDir);
  },
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const sanitizedName = `kyc_${uuidv4()}${ext}`;
    cb(null, sanitizedName);
  }
});

function fileFilter(req, file, cb) {
  const ext = path.extname(file.originalname).toLowerCase();
  if (!ALLOWED_EXTENSIONS.includes(ext) || !ALLOWED_MIME_TYPES.includes(file.mimetype) || CONTENT_TYPES[ext] !== file.mimetype) {
    const err = new Error('Invalid file type. Only JPG, PNG, WEBP, and PDF documents are permitted.');
    err.status = 400;
    return cb(err, false);
  }
  cb(null, true);
}

// The browser-supplied MIME type and file name can be faked, so check each saved file's first bytes ("magic number")
const FILE_SIGNATURES = {
  '.jpg': buf => buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff,
  '.jpeg': buf => buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff,
  '.png': buf => buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  '.webp': buf => buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP',
  '.pdf': buf => buf.toString('ascii', 0, 5) === '%PDF-'
};

const CONTENT_TYPES = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.pdf': 'application/pdf'
};

function hasValidSignature(filePath) {
  const check = FILE_SIGNATURES[path.extname(filePath).toLowerCase()];
  if (!check) return false;
  const fd = fs.openSync(filePath, 'r');
  try {
    const header = Buffer.alloc(12);
    const bytesRead = fs.readSync(fd, header, 0, 12, 0);
    return bytesRead >= 4 && check(header);
  } finally {
    fs.closeSync(fd);
  }
}

// Flattens multer's req.files ({ field: [file] } or [file]) into a list
function listUploadedFiles(files) {
  if (!files) return [];
  return Array.isArray(files) ? files : Object.values(files).flat();
}

function removeUploadedFiles(files) {
  for (const file of listUploadedFiles(files)) {
    fs.rm(file.path, { force: true }, err => {
      if (err) console.error('Failed to remove uploaded file:', err.message);
    });
  }
}

const uploadKYC = multer({
  storage: kycStorage,
  limits: {
    fileSize: 5 * 1024 * 1024, // 5 MB max per file
    files: 3,
    fields: 6,
    fieldSize: 4096,
    parts: 10
  },
  fileFilter
});

// Car photos: images only, one per request. Served publicly by GET /api/cars/:id/photo.
const PHOTO_EXTENSIONS = ['.jpg', '.jpeg', '.png', '.webp'];
const PHOTO_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp'];

const uploadCarPhoto = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, carPhotoDir),
    filename: (req, file, cb) => cb(null, `car_${uuidv4()}${path.extname(file.originalname).toLowerCase()}`)
  }),
  limits: {
    fileSize: 5 * 1024 * 1024,
    files: 1,
    fields: 2,
    fieldSize: 1024,
    parts: 4
  },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (!PHOTO_EXTENSIONS.includes(ext) || !PHOTO_MIME_TYPES.includes(file.mimetype) || CONTENT_TYPES[ext] !== file.mimetype) {
      const err = new Error('The photo must be a JPG, PNG or WEBP image.');
      err.status = 400;
      return cb(err, false);
    }
    cb(null, true);
  }
});

module.exports = {
  uploadKYC,
  uploadCarPhoto,
  carPhotoDir,
  kycDir,
  CONTENT_TYPES,
  hasValidSignature,
  listUploadedFiles,
  removeUploadedFiles
};
