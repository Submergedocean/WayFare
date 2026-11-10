const db = require('../db');
const NotificationService = require('./notificationService');
const { todayInKarachi, parseDateOnly, daysBetween } = require('./dates');

function clientError(message, status = 400) {
  const err = new Error(message);
  err.status = status;
  return err;
}

// Bookings move confirmed -> active (pickup day reached) -> completed (day after the return date), by Karachi date
function lifecycleStatus(booking, today) {
  if (booking.status !== 'confirmed' && booking.status !== 'active') return booking.status;
  if (today > booking.end_date) return 'completed';
  if (today >= booking.start_date) return 'active';
  return 'confirmed';
}

const REFRESH_INTERVAL_MS = 60 * 1000;
let lastRefreshAt = 0;

// Booking limits. Without them one request could reserve a car for decades (and block it for everyone else).
// The frontend date pickers use the same numbers (BOOKING_RULES in public/js/api.js); the server is the authority.
const MAX_RENTAL_DAYS = 30;     // longest single rental, in priced days
const MAX_ADVANCE_DAYS = 365;   // how far ahead a pickup date may be

class BookingEngine {
  /**
   * Brings stored booking statuses in line with today's date and recomputes each car's
   * completed-trip count. Cheap enough to run often; writes only when something changed.
   */
  static refreshStatuses(today = todayInKarachi()) {
    const now = new Date().toISOString();
    const bookings = db.bookings.list({});

    const bookingUpdates = new Map();
    const depositsReleased = [];
    for (const b of bookings) {
      const next = lifecycleStatus(b, today);
      const updates = {};
      if (next !== b.status) {
        updates.status = next;
        updates[next === 'completed' ? 'completed_at' : 'started_at'] = now;
        b.status = next;
      }
      // The security deposit goes back to the customer once the trip is completed. Recording it here keeps
      // what the customer sees ("deposit refunded") backed by the booking and the payment ledger.
      if (b.status === 'completed' && b.deposit_status !== 'refunded') {
        updates.deposit_status = 'refunded';
        updates.deposit_refunded_at = now;
        depositsReleased.push(b.id);
      }
      if (Object.keys(updates).length > 0) bookingUpdates.set(b.id, updates);
    }
    if (bookingUpdates.size > 0) db.bookings.applyUpdates(bookingUpdates);
    if (depositsReleased.length > 0) {
      db.payments.updateForBookings(depositsReleased, { deposit_status: 'refunded', deposit_refunded_at: now });
    }

    const completedPerCar = new Map();
    for (const b of bookings) {
      if (b.status === 'completed') completedPerCar.set(b.car_id, (completedPerCar.get(b.car_id) || 0) + 1);
    }
    const carUpdates = new Map();
    for (const car of db.cars.list({ includeArchived: true })) {
      const trips = completedPerCar.get(car.id) || 0;
      if (car.total_trips !== trips) carUpdates.set(car.id, { total_trips: trips });
    }
    if (carUpdates.size > 0) db.cars.applyUpdates(carUpdates);

    lastRefreshAt = Date.now();
    return { bookingsUpdated: bookingUpdates.size, carsUpdated: carUpdates.size };
  }

  // Throttled version used on every API request
  static refreshStatusesIfDue() {
    if (Date.now() - lastRefreshAt >= REFRESH_INTERVAL_MS) {
      BookingEngine.refreshStatuses();
    }
  }

  /**
   * Validates date parameters and calculates duration in days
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

    const days = Math.max(1, daysBetween(startDateStr, endDateStr));

    if (days > MAX_RENTAL_DAYS) {
      throw clientError(`A single rental can be at most ${MAX_RENTAL_DAYS} days. For a longer hire, make a second booking or contact WayFare support.`);
    }

    if (daysBetween(todayInKarachi(), startDateStr) > MAX_ADVANCE_DAYS) {
      throw clientError(`Pickup dates can be at most ${MAX_ADVANCE_DAYS} days ahead.`);
    }

    return { startStr: startDateStr, endStr: endDateStr, days };
  }

  /**
   * Checks if car is available for the given date range
   */
  static isCarAvailable(carId, startDateStr, endDateStr, excludeBookingId = null) {
    const car = db.cars.findById(carId);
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

    const overlapping = db.bookings.findOverlapping(carId, startDateStr, endDateStr, excludeBookingId);
    if (overlapping.length > 0) {
      return {
        available: false,
        reason: `Car is already reserved from ${overlapping[0].start_date} to ${overlapping[0].end_date}.`,
        conflictingBooking: overlapping[0]
      };
    }

    return { available: true };
  }

  /**
   * Creates a booking with atomic overlap check
   */
  static async createBooking({ carId, customerId, startDate, endDate, pickupLocation, dropoffLocation, specialRequests }) {
    const { startStr, endStr, days } = this.validateDates(startDate, endDate);

    // Overlap collision verification
    const availability = this.isCarAvailable(carId, startStr, endStr);
    if (!availability.available) {
      const err = new Error(availability.reason);
      err.status = 409; // Conflict
      throw err;
    }

    const car = db.cars.findById(carId);
    const customer = db.users.findById(customerId);

    const dailyRate = Number(car.daily_rate);
    const totalPrice = dailyRate * days;
    const securityDeposit = Number(car.security_deposit || 15000);

    const booking = db.bookings.create({
      car_id: carId,
      customer_id: customerId,
      start_date: startStr,
      end_date: endStr,
      pickup_location: pickupLocation || car.location_area,
      dropoff_location: dropoffLocation || car.location_area,
      days,
      daily_rate: dailyRate,
      total_price: totalPrice,
      security_deposit: securityDeposit,
      status: 'confirmed',
      payment_status: 'paid',
      special_requests: specialRequests || ''
    });

    // Dispatch notifications
    await NotificationService.sendBookingConfirmation({ user: customer, booking, car });
    if (customer.phone) {
      await NotificationService.sendSmsAlert({
        user: customer,
        phone: customer.phone,
        message: `WayFare: Booking ${booking.id} confirmed for ${car.title}. Pickup on ${booking.start_date}.`
      });
    }

    return {
      booking,
      car,
      breakdown: {
        days,
        dailyRate,
        rentalTotal: totalPrice,
        refundableDeposit: securityDeposit,
        grandTotal: totalPrice + securityDeposit
      }
    };
  }
}

BookingEngine.MAX_RENTAL_DAYS = MAX_RENTAL_DAYS;
BookingEngine.MAX_ADVANCE_DAYS = MAX_ADVANCE_DAYS;

module.exports = BookingEngine;
