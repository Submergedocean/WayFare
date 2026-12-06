const express = require('express');
const db = require('../db');
const { authenticate, requireVerifiedKYC } = require('../middleware/auth');
const BookingEngine = require('../services/bookingEngine');
const rateLimiter = require('../middleware/rateLimiter');
const { todayInKarachi } = require('../services/dates');

const PAYMENT_METHODS = ['jazzcash', 'easypaisa', 'card'];
const UNSAFE_TEXT = /[\u0000-\u001f\u007f<>]/;

// Returns an error message for invalid optional booking fields, or null
function validateBookingExtras({ pickup_location, dropoff_location, special_requests, payment_method, account_last4 }) {
  if (!PAYMENT_METHODS.includes(payment_method)) {
    return `payment_method must be one of: ${PAYMENT_METHODS.join(', ')}.`;
  }
  if (typeof account_last4 !== 'string' || !/^\d{4}$/.test(account_last4)) {
    return 'account_last4 must be the last 4 digits of the wallet number or card.';
  }
  for (const [label, value, max] of [['Pickup location', pickup_location, 150], ['Drop-off location', dropoff_location, 150]]) {
    if (value === undefined || value === '') continue;
    if (typeof value !== 'string' || value.length > max || UNSAFE_TEXT.test(value)) {
      return `${label} must be text of at most ${max} characters without < or >.`;
    }
  }
  if (special_requests !== undefined && (typeof special_requests !== 'string' || special_requests.length > 500)) {
    return 'Special requests must be text of at most 500 characters.';
  }
  return null;
}

const router = express.Router();

// Stops reservation spamming (each booking blocks a car and sends email + SMS)
const bookingLimiter = rateLimiter({
  name: 'bookings-create',
  windowMs: 60 * 1000,
  max: 10,
  message: 'Too many booking attempts. Please wait a minute before trying again.'
});

/**
 * POST /api/bookings
 * Creates booking with atomic overlap check and simulated payment
 */
router.post('/', bookingLimiter, authenticate, requireVerifiedKYC, async (req, res) => {
  try {
    const { car_id, start_date, end_date, pickup_location, dropoff_location, special_requests, payment_method, account_last4 } = req.body || {};

    if (typeof car_id !== 'string' || typeof start_date !== 'string' || typeof end_date !== 'string') {
      return res.status(400).json({
        success: false,
        message: 'car_id, start_date, and end_date are required.'
      });
    }

    const inputError = validateBookingExtras({ pickup_location, dropoff_location, special_requests, payment_method, account_last4 });
    if (inputError) {
      return res.status(400).json({ success: false, message: inputError });
    }

    // Optional retry key: the browser sends one per booking form, so a repeated request returns the same booking
    const idempotencyKey = req.get('Idempotency-Key') || null;
    if (idempotencyKey !== null && !/^[A-Za-z0-9-]{8,64}$/.test(idempotencyKey)) {
      return res.status(400).json({ success: false, message: 'Idempotency-Key must be 8-64 letters, digits or dashes.' });
    }

    const result = await BookingEngine.createBooking({
      carId: car_id,
      customerId: req.user.id,
      startDate: start_date,
      endDate: end_date,
      pickupLocation: pickup_location,
      dropoffLocation: dropoff_location,
      specialRequests: special_requests,
      paymentMethod: payment_method,
      accountLast4: account_last4,
      idempotencyKey
    });

    const payment = result.payment;
    const { idempotency_key: _idemKey, ...publicBooking } = result.booking;
    const { photo_file: _pf, archived: _arch, archived_at: _archAt, archived_by: _archBy, paused_by_rejection: _pbr, ...publicCar } = result.car || {};
    return res.status(result.replayed ? 200 : 201).json({
      success: true,
      message: result.replayed
        ? 'This booking was already confirmed.'
        : 'Booking confirmed. Payment recorded (simulated: no money was charged).',
      replayed: result.replayed,
      booking: publicBooking,
      car: result.car ? publicCar : null,
      breakdown: result.breakdown,
      payment: payment ? {
        id: payment.id,
        method: payment.payment_method,
        transaction_reference: payment.transaction_reference,
        amount: payment.amount,
        deposit_amount: payment.deposit_amount,
        status: payment.status
      } : null
    });
  } catch (err) {
    // Client errors (bad dates, 409 double-booking conflicts) are expected outcomes, not server faults
    if (err.status && err.status < 500) {
      return res.status(err.status).json({ success: false, message: err.message });
    }
    console.error('Booking creation error:', err);
    return res.status(500).json({ success: false, message: 'Failed to create booking.' });
  }
});

/**
 * GET /api/bookings/my
 * Returns all bookings for the authenticated user
 */
router.get('/my', authenticate, async (req, res) => {
  try {
    const bookings = await db.bookings.list({ customer_id: req.user.id });
    const carsById = new Map((await db.cars.list({ includeArchived: true })).map(c => [c.id, c]));
    const myIds = new Set(bookings.map(b => b.id));
    const paymentsByBooking = new Map();
    for (const p of await db.payments.list()) {
      if (!myIds.has(p.booking_id)) continue;
      if (!paymentsByBooking.has(p.booking_id)) paymentsByBooking.set(p.booking_id, []);
      paymentsByBooking.get(p.booking_id).push(p);
    }

    // Attach car details to each booking
    const today = todayInKarachi();
    const enriched = bookings.map(({ idempotency_key, ...b }) => {
      const car = carsById.get(b.car_id);
      const payments = paymentsByBooking.get(b.id) || [];
      return {
        ...b,
        car: car ? {
          title: car.title,
          category: car.category,
          plate_number: car.plate_number,
          image_url: car.image_url,
          location_area: car.location_area
        } : null,
        payments,
        overdue: BookingEngine.isOverdue(b, today),
        handover_delayed: b.status === 'confirmed' && b.start_date <= today
      };
    });

    return res.json({
      success: true,
      count: enriched.length,
      bookings: enriched
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to retrieve bookings.' });
  }
});

/**
 * GET /api/bookings/:id
 */
router.get('/:id', authenticate, async (req, res) => {
  try {
    const booking = await db.bookings.findById(req.params.id);
    if (!booking) {
      return res.status(404).json({ success: false, message: 'Booking not found.' });
    }

    // Access check: only booking customer, car owner, or admin can inspect
    const car = await db.cars.findById(booking.car_id);
    const isOwner = car && car.owner_id === req.user.id;
    const isCustomer = booking.customer_id === req.user.id;
    const isAdmin = req.user.role === 'admin';

    if (!isCustomer && !isOwner && !isAdmin) {
      return res.status(403).json({ success: false, message: 'Forbidden. You do not have permission to view this booking.' });
    }

    const payments = await db.payments.findByBookingId(booking.id);
    const customer = await db.users.findById(booking.customer_id);
    const { idempotency_key: _unusedIdem, ...safeBooking } = booking;
    const safeCar = car ? (() => {
      const { photo_file, archived, archived_at, archived_by, paused_by_rejection, ...rest } = car;
      return rest;
    })() : null;
    // Fleet owners see payment method and reference, never the customer's card/wallet digits
    const safePayments = (isCustomer || isAdmin)
      ? payments
      : payments.map(({ account_or_card_last4, ...p }) => p);
    const today = todayInKarachi();

    return res.json({
      success: true,
      booking: {
        ...safeBooking,
        customer_name: customer ? customer.name : 'Unknown',
        customer_phone: customer ? customer.phone : 'Unknown',
        car: safeCar,
        payments: safePayments,
        overdue: BookingEngine.isOverdue(booking, today),
        handover_delayed: booking.status === 'confirmed' && booking.start_date <= today
      }
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch booking.' });
  }
});

/**
 * POST /api/bookings/:id/cancel
 * Customers may cancel a confirmed booking up to the day before pickup (Karachi time).
 * Admins may also cancel trips that have started, e.g. to resolve a dispute.
 */
router.post('/:id/cancel', authenticate, async (req, res) => {
  try {
    const isAdmin = req.user.role === 'admin';

    // Reading the booking and cancelling it are one transaction, so its status can't change in between
    const outcome = await db.withTransaction(async () => {
      // Promote due 'confirmed' trips first; a trip that stays 'confirmed' on/after pickup day is delayed because
      // the car is unavailable (e.g. overdue from a prior renter or in maintenance), so the customer may still cancel
      await BookingEngine.refreshStatuses();

      const booking = await db.bookings.findById(req.params.id);
      if (!booking) return { status: 404, message: 'Booking not found.' };

      if (booking.customer_id !== req.user.id && !isAdmin) {
        return { status: 403, message: 'You can only cancel your own bookings.' };
      }

      if (!['confirmed', 'pending_payment', 'active'].includes(booking.status)) {
        return { status: 400, message: `Cannot cancel a booking with status '${booking.status}'.` };
      }

      // Once the trip has genuinely started ('active'), only an admin can cancel
      const tripStarted = booking.status === 'active';
      if (tripStarted && !isAdmin) {
        return {
          status: 400,
          message: 'This booking can no longer be cancelled online because the pickup day has arrived. Please contact WayFare support.'
        };
      }

      const wasPaid = booking.payment_status === 'paid';
      const now = new Date().toISOString();

      const updated = await db.bookings.update(booking.id, {
        status: 'cancelled',
        payment_status: wasPaid ? 'refunded' : booking.payment_status,
        ...(wasPaid ? { deposit_status: 'refunded', deposit_refunded_at: now } : {}),
        cancelled_at: now,
        cancelled_by: req.user.id
      });

      // Keep the payment ledger consistent with the booking
      if (wasPaid) {
        await db.payments.updateByBookingId(booking.id, { status: 'refunded', refunded_at: now, deposit_status: 'refunded', deposit_refunded_at: now });
      }
      return { updated, wasPaid };
    });

    if (outcome.status) {
      return res.status(outcome.status).json({ success: false, message: outcome.message });
    }

    return res.json({
      success: true,
      message: outcome.wasPaid
        ? 'Booking cancelled. Rental fee and security deposit marked for refund.'
        : 'Booking cancelled.',
      booking: outcome.updated
    });
  } catch (err) {
    console.error('Booking cancellation error:', err);
    return res.status(500).json({ success: false, message: 'Failed to cancel booking.' });
  }
});

module.exports = router;
