const crypto = require('crypto');
const db = require('../db');
const NotificationService = require('./notificationService');
const { todayInKarachi, parseDateOnly, daysBetween } = require('./dates');

function clientError(message, status = 400) {
  const err = new Error(message);
  err.status = status;
  return err;
}

// Booking limits. Without them one request could reserve a car for decades (and block it for everyone else).
// The frontend date pickers use the same numbers (BOOKING_RULES in public/js/api.js); the server is the authority.
const MAX_RENTAL_DAYS = 30;     // longest single rental, in calendar days
const MAX_ADVANCE_DAYS = 365;   // how far ahead a pickup date may be
const MAX_KM_PER_DAY = 2000;    // physical plausibility ceiling when recording odometer km on return

// Used only when a car record has no deposit at all. A deposit of 0 is a real value and is kept (`??`, not `||`).
const DEFAULT_SECURITY_DEPOSIT = 15000;

// A booking stays 'pending_payment' only for the moment between saving it and recording its payment. If the server
// stopped in between, the booking is resolved on the next status refresh once it is older than this.
const PENDING_PAYMENT_TIMEOUT_MS = 15 * 60 * 1000;

const REFRESH_INTERVAL_MS = 60 * 1000;
let lastRefreshAt = 0;
let refreshInFlight = null;

/**
 * Pricing and availability policy: CALENDAR-DAY RENTAL.
 * The customer pays for every calendar day the car is theirs, pickup day and return day included,
 * and the car is reserved for exactly those days. 10 → 11 Nov is 2 days; a same-day rental is 1 day.
 * Pricing, overlap checks, receipts, late fees and the frontend all use this one rule.
 */
function rentalDays(startDate, endDate) {
  return daysBetween(startDate, endDate) + 1;
}

// Trips move confirmed -> active automatically on the pickup day. They only become 'completed' when an owner or
// admin records the actual return (recordReturn). A trip past its return date without a recorded return is overdue.
function isOverdue(booking, today = todayInKarachi()) {
  return booking.status === 'active' && today > booking.end_date;
}

const BLOCKING_STATUSES = ['pending_payment', 'confirmed', 'active'];

class BookingEngine {
  /**
   * Keeps stored statuses in line with today's date:
   * - confirmed bookings whose pickup day has come become 'active', unless the previous trip on that car is still
   *   out (then they wait, and start as soon as the car is back while their dates are still running)
   * - a confirmed booking is never started after its return date: it is cancelled and refunded in full instead
   * - bookings stuck in 'pending_payment' (the server stopped mid-booking) are confirmed if their payment exists,
   *   otherwise cancelled so they stop blocking the car
   * - each car's trip count is the number of completed (returned) trips
   * Cheap enough to run often; writes only when something changed.
   */
  static async refreshStatuses(today = todayInKarachi()) {
    const autoCancelledToNotify = [];

    // One transaction: the statuses read here must still be the stored ones when the updates are written
    const stats = await db.withTransaction(async () => {
      const now = new Date();
      const nowIso = now.toISOString();
      const bookings = await db.bookings.list({});
      const bookingUpdates = new Map();

      const stalePending = bookings.filter(b => b.status === 'pending_payment' &&
        now - new Date(b.created_at) > PENDING_PAYMENT_TIMEOUT_MS);
      const paidBookingIds = new Set();
      if (stalePending.length > 0) {
        for (const p of await db.payments.list()) {
          if (p.status === 'completed') paidBookingIds.add(p.booking_id);
        }
      }
      for (const b of stalePending) {
        const updates = paidBookingIds.has(b.id)
          ? { status: 'confirmed', payment_status: 'paid', paid_at: nowIso }
          : { status: 'cancelled', payment_status: 'failed', cancelled_at: nowIso, cancel_reason: 'The payment was never completed.' };
        bookingUpdates.set(b.id, updates);
        Object.assign(b, updates);
      }

      const cars = await db.cars.list({ includeArchived: true });
      const carsById = new Map(cars.map(c => [c.id, c]));
      const activeCarIds = new Set(bookings.filter(b => b.status === 'active').map(b => b.car_id));
      const refundedBookingIds = [];

      // Process in pickup-date order so an earlier trip claims the car before a later one
      const ordered = [...bookings].sort((a, b) => (a.start_date < b.start_date ? -1 : a.start_date > b.start_date ? 1 : 0));

      for (const b of ordered) {
        if (b.status !== 'confirmed' || today < b.start_date) continue;

        // BUG-34 / BUG-40: a confirmed booking is never started after its return date. It would be overdue at once and
        // charged late fees for days the customer never had the car. This happens when the previous renter kept the car
        // past this booking's dates, or when no status refresh ran during them (server off). Cancel and refund instead.
        if (today > b.end_date) {
          const wasPaid = b.payment_status === 'paid';
          const reason = b.held_by_overdue || activeCarIds.has(b.car_id)
            ? 'The vehicle was not returned from its previous trip in time for your booking.'
            : 'Your booking period ended before the trip was started.';
          const updates = {
            ...(bookingUpdates.get(b.id) || {}),
            status: 'cancelled',
            payment_status: wasPaid ? 'refunded' : b.payment_status,
            ...(wasPaid ? { deposit_status: 'refunded', deposit_refunded_at: nowIso } : {}),
            cancelled_at: nowIso,
            cancel_reason: reason
          };
          bookingUpdates.set(b.id, updates);
          Object.assign(b, updates);
          if (wasPaid) refundedBookingIds.push(b.id);
          autoCancelledToNotify.push({ booking: { ...b }, car: carsById.get(b.car_id) || null, reason });
          continue;
        }

        // The previous trip on this car is still out (its renter is late): keep waiting as 'confirmed'. Meanwhile the
        // customer can cancel online for a full refund (handover_delayed in booking responses).
        if (activeCarIds.has(b.car_id)) {
          if (!b.held_by_overdue) {
            const updates = { ...(bookingUpdates.get(b.id) || {}), held_by_overdue: true };
            bookingUpdates.set(b.id, updates);
            b.held_by_overdue = true;
          }
          continue;
        }

        // BUG-35: pausing a car ('maintenance' / 'rented') stops NEW bookings only; existing confirmed bookings still
        // start on their pickup day unless another active trip holds the car
        const car = carsById.get(b.car_id);
        if (!car || car.archived) continue;

        // BUG-39: the car is free, so the trip starts now, also when it waited past its pickup day for the car to come
        // back. The return date stays the same, so late days still count only after end_date.
        const updates = { ...(bookingUpdates.get(b.id) || {}), status: 'active', started_at: nowIso };
        bookingUpdates.set(b.id, updates);
        b.status = 'active';
        activeCarIds.add(b.car_id);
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

      const completedPerCar = new Map();
      for (const b of bookings) {
        if (b.status === 'completed') completedPerCar.set(b.car_id, (completedPerCar.get(b.car_id) || 0) + 1);
      }
      const carUpdates = new Map();
      for (const car of cars) {
        const trips = completedPerCar.get(car.id) || 0;
        if (car.total_trips !== trips) carUpdates.set(car.id, { total_trips: trips });
      }
      if (carUpdates.size > 0) await db.cars.applyUpdates(carUpdates);

      // BUG-37: mark refresh complete and dispatch any auto-cancellation notices only once the outermost transaction commits
      db.onCommit(async () => {
        lastRefreshAt = Date.now();
        for (const { booking, car, reason } of autoCancelledToNotify) {
          try {
            const user = await db.users.findById(booking.customer_id);
            if (user) await NotificationService.sendBookingCancellation({ user, booking, car, reason });
          } catch (err) {
            console.error(`Auto-cancellation notice for ${booking.id} could not be stored:`, err.message);
          }
        }
      });
      return { bookingsUpdated: bookingUpdates.size, carsUpdated: carUpdates.size };
    });

    return stats;
  }

  // Throttled version used on every API request
  static async refreshStatusesIfDue() {
    if (Date.now() - lastRefreshAt < REFRESH_INTERVAL_MS) return;
    // Requests that arrive while a refresh is running wait for that one instead of starting their own
    if (!refreshInFlight) {
      refreshInFlight = BookingEngine.refreshStatuses().finally(() => { refreshInFlight = null; });
    }
    await refreshInFlight;
  }

  /**
   * Validates a pickup/return pair and returns the number of calendar days it covers
   */
  static validateDates(startDateStr, endDateStr) {
    if (!parseDateOnly(startDateStr) || !parseDateOnly(endDateStr)) {
      throw clientError('Invalid date format. Expected a real calendar date as YYYY-MM-DD.');
    }

    // "Today" is the calendar date in Karachi, not the server's (UTC) date
    if (startDateStr < todayInKarachi()) {
      throw clientError('Pickup date cannot be in the past.');
    }

    if (endDateStr < startDateStr) {
      throw clientError('Drop-off date cannot precede pickup date.');
    }

    const days = rentalDays(startDateStr, endDateStr);

    if (days > MAX_RENTAL_DAYS) {
      throw clientError(`A single rental can be at most ${MAX_RENTAL_DAYS} days. For a longer hire, make a second booking or contact WayFare support.`);
    }

    if (daysBetween(todayInKarachi(), startDateStr) > MAX_ADVANCE_DAYS) {
      throw clientError(`Pickup dates can be at most ${MAX_ADVANCE_DAYS} days ahead.`);
    }

    return { startStr: startDateStr, endStr: endDateStr, days };
  }

  /**
   * Bookings that hold this car on any day of [startDate, endDate]. Cancelled and completed (returned) trips free
   * the car. A trip whose return hasn't been recorded keeps holding the car past its scheduled return date,
   * because the car isn't back yet.
   */
  static async blockingBookings(carId, startDateStr, endDateStr, excludeBookingId = null) {
    const today = todayInKarachi();
    return (await db.bookings.list({ car_id: carId })).filter(b => {
      if (b.id === excludeBookingId || !BLOCKING_STATUSES.includes(b.status)) return false;
      const heldUntil = isOverdue(b, today) ? today : b.end_date;
      return startDateStr <= heldUntil && endDateStr >= b.start_date;
    });
  }

  /**
   * Checks if car is available for the given date range
   */
  static async isCarAvailable(carId, startDateStr, endDateStr, excludeBookingId = null) {
    const car = await db.cars.findById(carId);
    if (!car) {
      throw clientError(`Car with ID ${carId} not found.`, 404);
    }

    if (car.archived) {
      return { available: false, reason: 'This vehicle has been removed from the fleet.' };
    }

    if (car.status === 'maintenance') {
      return { available: false, reason: 'Car is currently undergoing scheduled maintenance.' };
    }

    // Only 'available' cars take new bookings. Owners use 'rented' ("Unavailable" in the Owner Hub) to pause a car;
    // checking for exactly 'available' also covers any status added later.
    if (car.status !== 'available') {
      return { available: false, reason: 'This car is not taking new bookings at the moment.' };
    }

    const overlapping = await BookingEngine.blockingBookings(carId, startDateStr, endDateStr, excludeBookingId);
    if (overlapping.length > 0) {
      const b = overlapping[0];
      return {
        available: false,
        reason: isOverdue(b)
          ? 'This car has not been returned from its previous trip yet.'
          : `Car is already reserved from ${b.start_date} to ${b.end_date}.`,
        conflictingBooking: b
      };
    }

    return { available: true };
  }

  static priceFor(car, days) {
    const dailyRate = Number(car.daily_rate);
    const rentalTotal = dailyRate * days;
    const refundableDeposit = Number(car.security_deposit ?? DEFAULT_SECURITY_DEPOSIT);
    return { days, dailyRate, rentalTotal, refundableDeposit, grandTotal: rentalTotal + refundableDeposit };
  }

  /**
   * Creates a booking and its (simulated) payment as one unit.
   *
   * Order of events, so a failure can never leave a "paid" booking without a payment:
   * 1. save the booking as 'pending_payment' (this also reserves the car)
   * 2. record the payment; only then mark the booking 'confirmed' / 'paid'
   *    (if step 2 fails, the booking is cancelled so the car is released, and the error is returned)
   * 3. send notifications. A failed email or SMS is logged and never undoes or fails the booking.
   *
   * idempotencyKey: when the same customer repeats a request with the same key (e.g. a retry after a dropped
   * connection), the existing booking is returned instead of a "car already reserved" error or a second booking.
   */
  static async createBooking({
    carId, customerId, startDate, endDate, pickupLocation, dropoffLocation, specialRequests,
    paymentMethod, accountLast4, idempotencyKey = null
  }) {
    // Steps 1 and 2 are one transaction: nothing else reads or writes bookings until they are done
    const saved = await db.withTransaction(async () => {
      if (idempotencyKey) {
        // A booking whose payment failed doesn't count: retrying it with the same key should try again
        const previous = (await db.bookings.list({ customer_id: customerId }))
          .find(b => b.idempotency_key === idempotencyKey && b.payment_status !== 'failed');
        if (previous) {
          if (previous.status === 'cancelled') {
            throw clientError('This request key belongs to a cancelled booking. Reload the page to make a new booking.', 422);
          }
          if (previous.car_id !== carId || previous.start_date !== startDate || previous.end_date !== endDate) {
            throw clientError('This request key was already used for a different booking. Reload the page and try again.', 422);
          }
          return BookingEngine.describe(previous, { replayed: true });
        }
      }

      const { startStr, endStr, days } = this.validateDates(startDate, endDate);

      const car = await db.cars.findById(carId);
      if (!car) {
        throw clientError(`Car with ID ${carId} not found.`, 404);
      }
      if (car.owner_id === customerId) {
        throw clientError('You cannot book your own vehicle.', 400);
      }

      // Overlap collision verification. This check and the save below run inside one transaction, so no other
      // request can book the same car in between.
      const availability = await this.isCarAvailable(carId, startStr, endStr);
      if (!availability.available) {
        throw clientError(availability.reason, 409);
      }

      const customer = await db.users.findById(customerId);
      if (!customer) {
        throw clientError('Customer account not found.', 401);
      }
      const price = BookingEngine.priceFor(car, days);

      const pending = await db.bookings.create({
        car_id: carId,
        customer_id: customerId,
        start_date: startStr,
        end_date: endStr,
        pickup_location: pickupLocation || car.location_area,
        dropoff_location: dropoffLocation || car.location_area,
        days,
        daily_rate: price.dailyRate,
        total_price: price.rentalTotal,
        security_deposit: price.refundableDeposit,
        // The mileage terms in force when the customer booked, so later edits to the car don't change this trip
        mileage_limit_km: Number(car.mileage_limit_km) || 0,
        excess_km_rate: Number(car.excess_km_rate) || 0,
        status: 'pending_payment',
        payment_status: 'pending',
        deposit_status: 'held',
        idempotency_key: idempotencyKey || null,
        special_requests: specialRequests || ''
      });

      let booking;
      let payment;
      try {
        // Simulated gateway: the payment is approved immediately. A real gateway would confirm it here.
        const prefix = paymentMethod === 'jazzcash' ? 'JC' : paymentMethod === 'easypaisa' ? 'EP' : 'TX';
        payment = await db.payments.create({
          booking_id: pending.id,
          amount: price.rentalTotal,
          deposit_amount: price.refundableDeposit,
          payment_method: paymentMethod,
          account_or_card_last4: accountLast4,
          transaction_reference: `${prefix}-${crypto.randomInt(100000000, 1000000000)}`,
          status: 'completed'
        });
        // A trip that starts today is under way at once (isCarAvailable already verified no active trip holds the car)
        const paidAt = new Date().toISOString();
        const startsToday = startStr <= todayInKarachi();
        booking = await db.bookings.update(pending.id, {
          status: startsToday ? 'active' : 'confirmed',
          payment_status: 'paid',
          paid_at: paidAt,
          ...(startsToday ? { started_at: paidAt } : {})
        });
      } catch (err) {
        // Release the car and commit the cancelled/failed record (do not throw inside withTransaction, which would roll it back)
        try {
          if (payment) await db.payments.updateByBookingId(pending.id, { status: 'failed' });
          await db.bookings.update(pending.id, {
            status: 'cancelled',
            payment_status: 'failed',
            cancelled_at: new Date().toISOString(),
            cancel_reason: 'The payment could not be recorded.'
          });
        } catch (releaseErr) {
          console.error('Could not release a booking whose payment failed (the next status refresh will):', releaseErr.message);
          throw err;
        }
        return { paymentFailed: err };
      }

      return { booking, car, customer, payment, price };
    });
    if (saved.paymentFailed) throw saved.paymentFailed;
    if (saved.replayed) return saved;
    const { booking, car, customer, payment, price } = saved;

    // From here on the booking stands. Notifications are best effort.
    try {
      await NotificationService.sendBookingConfirmation({ user: customer, booking, car });
      if (customer.phone) {
        await NotificationService.sendSmsAlert({
          user: customer,
          phone: customer.phone,
          message: `WayFare: Booking ${booking.id} confirmed for ${car.title}. Pickup on ${booking.start_date}.`
        });
      }
    } catch (err) {
      console.error(`Booking ${booking.id} was confirmed, but its notification could not be sent:`, err.message);
    }

    return { booking, car, payment, breakdown: price, replayed: false };
  }

  // The same response shape for a booking that already exists (used when a request is repeated)
  static async describe(booking, { replayed = false } = {}) {
    const car = await db.cars.findById(booking.car_id);
    const payment = (await db.payments.findByBookingId(booking.id))[0] || null;
    return {
      booking,
      car,
      payment,
      breakdown: {
        days: booking.days,
        dailyRate: Number(booking.daily_rate),
        rentalTotal: Number(booking.total_price),
        refundableDeposit: Number(booking.security_deposit),
        grandTotal: Number(booking.total_price) + Number(booking.security_deposit)
      },
      replayed
    };
  }

  /**
   * Works out what is owed when a car comes back: late days, kilometres beyond the allowance and any damage
   * charge are taken from the deposit. Used for the owner's preview and for the final settlement.
   */
  static settlementFor(booking, { returnedOn, kmDriven = null, damageCharge = 0 }) {
    const lateDays = Math.max(0, daysBetween(booking.end_date, returnedOn));
    const lateFee = lateDays * Number(booking.daily_rate);
    // The allowance covers every day the customer had the car: the days paid for, plus any late days
    const daysHeld = Math.max(Number(booking.days) || 0, rentalDays(booking.start_date, returnedOn));
    const allowanceKm = (Number(booking.mileage_limit_km) || 0) * daysHeld;
    const excessKm = kmDriven === null || !allowanceKm ? 0 : Math.max(0, kmDriven - allowanceKm);
    const excessKmCharge = excessKm * (Number(booking.excess_km_rate) || 0);
    const deductions = lateFee + excessKmCharge + damageCharge;
    const deposit = Number(booking.security_deposit) || 0;
    const refund = Math.max(0, deposit - deductions);
    const withheld = Math.min(deposit, deductions);
    return {
      late_days: lateDays,
      late_fee: lateFee,
      allowance_km: allowanceKm,
      km_driven: kmDriven,
      excess_km: excessKm,
      excess_km_charge: excessKmCharge,
      damage_charge: damageCharge,
      deposit_deductions: deductions,
      deposit_withheld: withheld,
      deposit_refund_amount: refund,
      amount_due: Math.max(0, deductions - deposit),
      deposit_status: deductions === 0 ? 'refunded' : refund > 0 ? 'partially_refunded' : 'withheld'
    };
  }

  /**
   * Records the actual return of a car and settles the deposit. This, not the calendar, completes a trip.
   * returnedOn defaults to today; it can't be before pickup or in the future.
   */
  // Checks that a return can be recorded for this booking on this date; returns { booking, returned }
  static async checkReturn(bookingId, returnedOn, kmDriven = null) {
    await BookingEngine.refreshStatuses(); // a trip whose pickup day has just arrived becomes 'active' first

    const booking = await db.bookings.findById(bookingId);
    if (!booking) throw clientError('Booking not found.', 404);
    if (booking.status !== 'active') {
      throw clientError(booking.status === 'confirmed'
        ? 'This trip has not started yet; a return can be recorded from the pickup day.'
        : `A return can only be recorded for a trip in progress (this booking is ${booking.status}).`, 409);
    }

    const today = todayInKarachi();
    const returned = returnedOn || today;
    if (!parseDateOnly(returned)) throw clientError('Return date must be a real date (YYYY-MM-DD).');
    if (returned < booking.start_date) throw clientError('The return date cannot be before the pickup date.');
    if (returned > today) throw clientError('The return date cannot be in the future.');

    if (kmDriven !== null && kmDriven !== undefined) {
      const daysHeld = Math.max(Number(booking.days) || 1, rentalDays(booking.start_date, returned));
      const maxPlausibleKm = daysHeld * MAX_KM_PER_DAY;
      if (kmDriven > maxPlausibleKm) {
        throw clientError(`Kilometres driven cannot exceed ${maxPlausibleKm.toLocaleString('en-US')} km for a ${daysHeld}-day trip.`, 400);
      }
    }
    return { booking, returned };
  }

  // What recording this return would settle, without saving anything (the owner's live preview)
  static async previewReturn({ bookingId, returnedOn, kmDriven = null, damageCharge = 0 }) {
    const { booking, returned } = await BookingEngine.checkReturn(bookingId, returnedOn, kmDriven);
    return { returned_on: returned, ...BookingEngine.settlementFor(booking, { returnedOn: returned, kmDriven, damageCharge }) };
  }

  static async recordReturn({ bookingId, recordedBy, returnedOn, kmDriven = null, damageCharge = 0, notes = '' }) {
    // Checking the trip and settling it are one transaction, so a return can't be recorded twice
    const { booking, updated, settlement } = await db.withTransaction(async () => {
      const { booking, returned } = await BookingEngine.checkReturn(bookingId, returnedOn, kmDriven);
      const settlement = BookingEngine.settlementFor(booking, { returnedOn: returned, kmDriven, damageCharge });
      const now = new Date().toISOString();
      const updated = await db.bookings.update(booking.id, {
        ...settlement,
        status: 'completed',
        completed_at: now,
        returned_on: returned,
        return_recorded_by: recordedBy,
        return_recorded_at: now,
        return_notes: notes || '',
        deposit_refunded_at: settlement.deposit_refund_amount > 0 ? now : null
      });
      await db.payments.updateByBookingId(booking.id, {
        deposit_status: settlement.deposit_status,
        deposit_refund_amount: settlement.deposit_refund_amount,
        deposit_refunded_at: settlement.deposit_refund_amount > 0 ? now : null
      });
      // Re-run status refresh now that this car is back: updates total_trips, cancels/refunds any held-back booking
      // whose dates have already passed, or starts a same-day booking waiting for this car
      await BookingEngine.refreshStatuses();
      return { booking, updated, settlement };
    });

    try {
      const customer = await db.users.findById(booking.customer_id);
      const car = await db.cars.findById(booking.car_id);
      if (customer && car) await NotificationService.sendReturnSettlement({ user: customer, booking: updated, car });
    } catch (err) {
      console.error(`Return for ${booking.id} was recorded, but its notification could not be sent:`, err.message);
    }

    return { booking: updated, settlement };
  }
}

BookingEngine.MAX_RENTAL_DAYS = MAX_RENTAL_DAYS;
BookingEngine.MAX_ADVANCE_DAYS = MAX_ADVANCE_DAYS;
BookingEngine.DEFAULT_SECURITY_DEPOSIT = DEFAULT_SECURITY_DEPOSIT;
BookingEngine.PENDING_PAYMENT_TIMEOUT_MS = PENDING_PAYMENT_TIMEOUT_MS;
BookingEngine.rentalDays = rentalDays;
BookingEngine.isOverdue = isOverdue;

module.exports = BookingEngine;
