const express = require('express');
const db = require('../db');
const { authenticate, requireRole, ownerStatus } = require('../middleware/auth');
const NotificationService = require('../services/notificationService');
const BookingEngine = require('../services/bookingEngine');

const router = express.Router();

// Strict admin-only protection
router.use(authenticate, requireRole('admin'));

/**
 * GET /api/admin/overview
 */
router.get('/overview', (req, res) => {
  try {
    const users = db.users.list({});
    const cars = db.cars.list({});
    const bookings = db.bookings.list({});
    const kycDocs = db.kyc.list({});
    const payments = db.payments.list();

    // Volume counts trips that have started or finished; confirmed future trips are reported separately
    const sumPrice = list => list.reduce((sum, b) => sum + Number(b.total_price), 0);
    const totalVolume = sumPrice(bookings.filter(b => b.status === 'completed' || b.status === 'active'));
    const upcomingVolume = sumPrice(bookings.filter(b => b.status === 'confirmed'));

    const pendingKycCount = kycDocs.filter(k => k.status === 'pending').length;

    return res.json({
      success: true,
      stats: {
        total_users: users.length,
        customers_count: users.filter(u => u.role === 'customer').length,
        owners_count: users.filter(u => u.role === 'owner').length,
        total_vehicles: cars.length,
        available_vehicles: cars.filter(c => c.status === 'available').length,
        maintenance_vehicles: cars.filter(c => c.status === 'maintenance').length,
        total_bookings: bookings.length,
        active_bookings: bookings.filter(b => b.status === 'active').length,
        overdue_bookings: bookings.filter(b => BookingEngine.isOverdue(b)).length,
        upcoming_bookings: bookings.filter(b => b.status === 'confirmed').length,
        upcoming_volume_pkr: upcomingVolume,
        completed_bookings: bookings.filter(b => b.status === 'completed').length,
        pending_kyc_verifications: pendingKycCount,
        pending_owner_applications: users.filter(u => ownerStatus(u) === 'pending').length,
        total_platform_volume_pkr: totalVolume,
        total_payments_processed: payments.length
      }
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to retrieve admin overview.' });
  }
});

/**
 * GET /api/admin/kyc-queue
 */
router.get('/kyc-queue', (req, res) => {
  try {
    const queue = db.kyc.list({ status: 'pending' });
    const usersById = new Map(db.users.list({}).map(u => [u.id, u]));

    const enriched = queue.map(doc => {
      const user = usersById.get(doc.user_id);
      return {
        ...doc,
        user_name: user ? user.name : 'Unknown User',
        user_email: user ? user.email : 'Unknown Email',
        user_phone: user ? user.phone : 'Unknown Phone'
      };
    });

    return res.json({
      success: true,
      count: enriched.length,
      queue: enriched
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch KYC queue.' });
  }
});

/**
 * POST /api/admin/kyc-review
 * Body: { kyc_id: string, action: 'approve' | 'reject', rejection_reason?: string }
 */
router.post('/kyc-review', async (req, res) => {
  try {
    const { kyc_id, action } = req.body || {};

    if (typeof kyc_id !== 'string' || !['approve', 'reject'].includes(action)) {
      return res.status(400).json({
        success: false,
        message: "kyc_id and action ('approve' or 'reject') are required."
      });
    }

    // The reason is shown to the customer, so it must be plain text of a sensible length
    const rawReason = req.body.rejection_reason;
    if (rawReason !== undefined && rawReason !== null && typeof rawReason !== 'string') {
      return res.status(400).json({ success: false, message: 'rejection_reason must be text.' });
    }
    const rejection_reason = typeof rawReason === 'string' ? rawReason.trim().slice(0, 500) : '';

    const doc = db.kyc.findById(kyc_id);
    if (!doc) {
      return res.status(404).json({ success: false, message: 'KYC record not found.' });
    }

    const user = db.users.findById(doc.user_id);
    if (!user) {
      return res.status(404).json({ success: false, message: 'Associated applicant user not found.' });
    }

    const newStatus = action === 'approve' ? 'verified' : 'rejected';

    // Update document record
    const updatedDoc = db.kyc.update(doc.id, {
      status: newStatus,
      reviewed_by: req.user.id,
      rejection_reason: action === 'reject' ? (rejection_reason || 'Documents failed verification checks.') : null
    });

    // Update user profile status
    db.users.update(user.id, {
      kyc_status: newStatus
    });

    // Dispatch notification to user
    await NotificationService.sendKYCNotification({
      user,
      status: newStatus,
      reason: rejection_reason
    });

    return res.json({
      success: true,
      message: `KYC document has been successfully ${newStatus.toUpperCase()}. Notification dispatched.`,
      document: updatedDoc
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to process KYC review.' });
  }
});

/**
 * GET /api/admin/owner-applications
 * Fleet owners waiting for approval before they can list vehicles
 */
router.get('/owner-applications', (req, res) => {
  try {
    const applications = db.users.list({ role: 'owner' })
      .filter(u => ownerStatus(u) === 'pending')
      .map(u => ({
        id: u.id,
        name: u.name,
        email: u.email,
        phone: u.phone,
        kyc_status: u.kyc_status,
        created_at: u.created_at
      }));

    return res.json({ success: true, count: applications.length, applications });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch owner applications.' });
  }
});

/**
 * POST /api/admin/owner-review
 * Body: { user_id: string, action: 'approve' | 'reject', reason?: string }
 */
router.post('/owner-review', async (req, res) => {
  try {
    const { user_id, action, reason } = req.body || {};

    if (typeof user_id !== 'string' || !['approve', 'reject'].includes(action)) {
      return res.status(400).json({
        success: false,
        message: "user_id and action ('approve' or 'reject') are required."
      });
    }

    const user = db.users.findById(user_id);
    if (!user || user.role !== 'owner') {
      return res.status(404).json({ success: false, message: 'Fleet owner account not found.' });
    }

    const newStatus = action === 'approve' ? 'approved' : 'rejected';
    const cleanReason = typeof reason === 'string' ? reason.trim().slice(0, 500) : '';
    const updated = db.users.update(user.id, { owner_status: newStatus, owner_reviewed_by: req.user.id });

    await NotificationService.sendOwnerApplicationNotification({ user, status: newStatus, reason: cleanReason });

    return res.json({
      success: true,
      message: `Fleet partner ${user.name} has been ${newStatus.toUpperCase()}.`,
      user: { id: updated.id, name: updated.name, owner_status: updated.owner_status }
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to process owner application review.' });
  }
});

/**
 * GET /api/admin/users
 */
router.get('/users', (req, res) => {
  try {
    const users = db.users.list({}).map(u => ({
      id: u.id,
      name: u.name,
      email: u.email,
      phone: u.phone,
      role: u.role,
      kyc_status: u.kyc_status,
      owner_status: ownerStatus(u),
      created_at: u.created_at
    }));

    return res.json({ success: true, count: users.length, users });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch users.' });
  }
});

/**
 * GET /api/admin/audit-notifications
 */
router.get('/audit-notifications', (req, res) => {
  try {
    const logs = db.notifications.list();
    return res.json({ success: true, count: logs.length, notifications: logs });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch notification logs.' });
  }
});

module.exports = router;
