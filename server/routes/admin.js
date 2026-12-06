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
router.get('/overview', async (req, res) => {
  try {
    const users = await db.users.list({});
    const cars = await db.cars.list({});
    const bookings = await db.bookings.list({});
    const kycDocs = await db.kyc.list({});
    const payments = await db.payments.list();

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
router.get('/kyc-queue', async (req, res) => {
  try {
    const queue = await db.kyc.list({ status: 'pending' });
    const usersById = new Map((await db.users.list({})).map(u => [u.id, u]));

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

    const newStatus = action === 'approve' ? 'verified' : 'rejected';

    // The record is looked up, and the document and the user's status change together, in one transaction:
    // a customer re-submitting KYC meanwhile replaces the record, and the review must not land on the user alone
    const outcome = await db.withTransaction(async () => {
      const doc = await db.kyc.findById(kyc_id);
      if (!doc) return { error: 404, message: 'KYC record not found. The customer may have submitted new documents; reload the queue.' };

      const user = await db.users.findById(doc.user_id);
      if (!user) return { error: 404, message: 'Associated applicant user not found.' };

      if (action === 'approve') {
        // Re-verify CNIC uniqueness at approval time in case an earlier rejected submission is reviewed later
        const takenByAnother = (await db.kyc.findByCnic(doc.cnic_number))
          .some(k => k.user_id !== doc.user_id && (k.status === 'pending' || k.status === 'verified'));
        if (takenByAnother) {
          return { error: 409, message: 'Another WayFare account is already pending or verified with this CNIC.' };
        }
      }

      const saved = await db.kyc.update(doc.id, {
        status: newStatus,
        reviewed_by: req.user.id,
        rejection_reason: action === 'reject' ? (rejection_reason || 'Documents failed verification checks.') : null
      });
      await db.users.update(user.id, { kyc_status: newStatus });
      return { user, document: saved };
    });
    if (outcome.error) {
      return res.status(outcome.error).json({ success: false, message: outcome.message });
    }

    // The review is saved; a notification that can't be stored must not turn it into an error
    let notified = true;
    try {
      await NotificationService.sendKYCNotification({ user: outcome.user, status: newStatus, reason: rejection_reason });
    } catch (err) {
      notified = false;
      console.error('KYC review notification could not be stored:', err.message);
    }

    return res.json({
      success: true,
      message: `KYC document has been successfully ${newStatus.toUpperCase()}.` +
        (notified ? ' Notification dispatched.' : ' The customer could not be notified.'),
      document: outcome.document
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to process KYC review.' });
  }
});

/**
 * GET /api/admin/owner-applications
 * Fleet owners waiting for approval before they can list vehicles
 */
router.get('/owner-applications', async (req, res) => {
  try {
    const applications = (await db.users.list({ role: 'owner' }))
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

    const newStatus = action === 'approve' ? 'approved' : 'rejected';
    const cleanReason = typeof reason === 'string' ? reason.trim().slice(0, 500) : '';

    const outcome = await db.withTransaction(async () => {
      const found = await db.users.findById(user_id);
      if (!found || found.role !== 'owner') return null;
      const saved = await db.users.update(found.id, { owner_status: newStatus, owner_reviewed_by: req.user.id });

      const ownerCars = await db.cars.list({ owner_id: found.id, includeArchived: true });
      const carsById = new Map(ownerCars.map(c => [c.id, c]));
      const carUpdates = new Map();
      const cancelledForNotify = [];

      if (newStatus === 'rejected') {
        // Pause available vehicles so no new bookings can be made, and cancel + refund any unstarted bookings
        for (const car of ownerCars) {
          if (!car.archived && car.status === 'available') {
            carUpdates.set(car.id, { status: 'rented', paused_by_rejection: true });
          }
        }
        const nowIso = new Date().toISOString();
        const bookingUpdates = new Map();
        const refundedBookingIds = [];
        const cancelReason = 'The fleet partner account was suspended by WayFare.';
        for (const b of await db.bookings.list({})) {
          if (!carsById.has(b.car_id) || !['confirmed', 'pending_payment'].includes(b.status)) continue;
          const wasPaid = b.payment_status === 'paid';
          const fields = {
            status: 'cancelled',
            payment_status: wasPaid ? 'refunded' : b.payment_status,
            ...(wasPaid ? { deposit_status: 'refunded', deposit_refunded_at: nowIso } : {}),
            cancelled_at: nowIso,
            cancelled_by: req.user.id,
            cancel_reason: cancelReason
          };
          bookingUpdates.set(b.id, fields);
          if (wasPaid) refundedBookingIds.push(b.id);
          cancelledForNotify.push({ booking: { ...b, ...fields }, car: carsById.get(b.car_id) || null, reason: cancelReason });
        }
        if (bookingUpdates.size > 0) await db.bookings.applyUpdates(bookingUpdates);
        if (refundedBookingIds.length > 0) {
          await db.payments.updateForBookings(refundedBookingIds, {
            status: 'refunded',
            refunded_at: nowIso,
            deposit_status: 'refunded',
            deposit_refunded_at: nowIso
          });
        }
      } else if (newStatus === 'approved') {
        // Re-approving restores vehicles that were paused only because of an earlier rejection
        for (const car of ownerCars) {
          if (!car.archived && car.status === 'rented' && car.paused_by_rejection) {
            carUpdates.set(car.id, { status: 'available', paused_by_rejection: false });
          }
        }
      }

      if (carUpdates.size > 0) await db.cars.applyUpdates(carUpdates);
      return { user: found, updated: saved, cancelledForNotify };
    });
    if (!outcome) {
      return res.status(404).json({ success: false, message: 'Fleet owner account not found.' });
    }
    const { user, updated, cancelledForNotify } = outcome;

    // The decision is saved; notifications that can't be stored must not turn it into an error
    try {
      await NotificationService.sendOwnerApplicationNotification({ user, status: newStatus, reason: cleanReason });
    } catch (err) {
      console.error('Owner review notification could not be stored:', err.message);
    }
    for (const { booking, car, reason: cancelReason } of cancelledForNotify) {
      try {
        const customer = await db.users.findById(booking.customer_id);
        if (customer) await NotificationService.sendBookingCancellation({ user: customer, booking, car, reason: cancelReason });
      } catch (err) {
        console.error(`Owner-rejection cancellation notice for ${booking.id} could not be stored:`, err.message);
      }
    }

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
router.get('/users', async (req, res) => {
  try {
    const users = (await db.users.list({})).map(u => ({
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
router.get('/audit-notifications', async (req, res) => {
  try {
    const logs = await db.notifications.list();
    return res.json({ success: true, count: logs.length, notifications: logs });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch notification logs.' });
  }
});

module.exports = router;
