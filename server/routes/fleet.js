const express = require('express');
const db = require('../db');
const { authenticate, requireRole, requireApprovedOwner } = require('../middleware/auth');
const { ValidationError, validateNewCar, validateCarUpdate, validateMaintenance, validateReturn } = require('../services/validation');
const BookingEngine = require('../services/bookingEngine');
const path = require('path');
const rateLimiter = require('../middleware/rateLimiter');
const { uploadCarPhoto, CONTENT_TYPES, hasValidSignature, removeUploadedFiles } = require('../middleware/upload');
const storage = require('../services/fileStorage');

const photoLimiter = rateLimiter({
  name: 'car-photo-upload',
  windowMs: 15 * 60 * 1000,
  max: 30,
  message: 'Too many photo uploads. Please wait a few minutes before trying again.'
});

// Deletes a car's uploaded photo from storage (local disk or S3)
function removeCarPhoto(fileName) {
  if (!fileName) return;
  storage.remove('cars', fileName);
}
const { todayInKarachi, addDays, overlapDays } = require('../services/dates');

const UTILIZATION_WINDOW_DAYS = 30;

const router = express.Router();

// Validation problems go back to the client as 400 with details; anything else is a generic 500
function sendFleetError(res, err, fallbackMessage) {
  if (err instanceof ValidationError) {
    return res.status(400).json({ success: false, message: err.message, errors: err.errors });
  }
  if (err.status && err.status < 500) {
    return res.status(err.status).json({ success: false, message: err.message });
  }
  console.error(fallbackMessage, err);
  return res.status(500).json({ success: false, message: fallbackMessage });
}

// Owners see their own cars; admins see every car on the platform.
// includeArchived adds removed cars, whose bookings and service costs still count towards history.
async function fleetCarsFor(user, { includeArchived = false } = {}) {
  const filter = { includeArchived };
  if (user.role !== 'admin') filter.owner_id = user.id;
  return await db.cars.list(filter);
}

// A booking on one of this owner's cars (any car for admins), or null. Other owners' bookings look like missing ones.
async function fleetBookingFor(user, bookingId) {
  const booking = await db.bookings.findById(bookingId);
  if (!booking) return null;
  const car = await db.cars.findById(booking.car_id);
  if (!car || (user.role !== 'admin' && car.owner_id !== user.id)) return null;
  return { booking, car };
}

// Trips that still tie up a car: anything not yet started, plus every trip in progress (even past its return
// date, since an overdue car has not come back)
async function openBookingsFor(carId, today = todayInKarachi()) {
  return (await db.bookings.list({ car_id: carId }))
    .filter(b => b.status === 'active' || (['pending_payment', 'confirmed'].includes(b.status) && b.end_date >= today));
}

// All routes in this router require 'owner' or 'admin' role
router.use(authenticate, requireRole('owner', 'admin'));

/**
 * GET /api/fleet/my-cars
 */
router.get('/my-cars', async (req, res) => {
  try {
    const cars = await fleetCarsFor(req.user);

    // Enrich each car with its bookings and revenue. "Earned" uses the same rule as /analytics
    // (trips that have started or finished); confirmed future trips are reported separately.
    const sumPrice = list => list.reduce((acc, b) => acc + Number(b.total_price), 0);
    const allBookings = await db.bookings.list({});
    const allMaintenance = await db.maintenance.list();
    const enriched = cars.map(car => {
      const carBookings = allBookings.filter(b => b.car_id === car.id);
      const maintenance = allMaintenance.filter(r => r.car_id === car.id);

      return {
        ...car,
        total_bookings: carBookings.length,
        total_revenue_pkr: sumPrice(carBookings.filter(b => b.status === 'completed' || b.status === 'active')),
        upcoming_revenue_pkr: sumPrice(carBookings.filter(b => b.status === 'confirmed')),
        maintenance_records_count: maintenance.length
      };
    });

    return res.json({ success: true, count: enriched.length, cars: enriched });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch owner fleet.' });
  }
});

/**
 * POST /api/fleet/cars
 * Add a new car to owner's fleet
 */
router.post('/cars', requireApprovedOwner, async (req, res) => {
  try {
    const car = validateNewCar(req.body);

    // The plate check and the save are one transaction, so the same plate can't be registered twice at once
    const newCar = await db.withTransaction(async () => {
      // Check duplicate plate (removed cars keep their plate, as bookings still reference them)
      const existingCars = await db.cars.list({ includeArchived: true });
      if (existingCars.some(c => c.plate_number.toUpperCase() === car.plate_number)) return null;

      return db.cars.create({
        ...car,
        owner_id: req.user.id,
        status: 'available'
      });
    });
    if (!newCar) {
      return res.status(409).json({
        success: false,
        message: 'A vehicle with this license plate number is already registered.'
      });
    }

    return res.status(201).json({
      success: true,
      message: 'Vehicle listed successfully in WayFare fleet.',
      car: newCar
    });
  } catch (err) {
    return sendFleetError(res, err, 'Failed to add vehicle.');
  }
});

/**
 * PUT /api/fleet/cars/:id
 * Update vehicle details or status
 */
router.put('/cars/:id', requireApprovedOwner, async (req, res) => {
  try {
    const updates = validateCarUpdate(req.body, { carId: req.params.id });
    // Manual status edits clear any automatic rejection-pause marker
    if (updates.status) updates.paused_by_rejection = false;

    // Read and update inside one transaction so concurrent photo uploads or car archival cannot race
    const outcome = await db.withTransaction(async () => {
      const car = await db.cars.findById(req.params.id);
      if (!car || car.archived) return { error: 404 };
      if (car.owner_id !== req.user.id && req.user.role !== 'admin') return { error: 403 };

      const keepsUploadedPhoto = !updates.image_url || updates.image_url.startsWith(`/api/cars/${car.id}/photo`);
      const writeFields = { ...updates };
      const retiredPhoto = car.photo_file && !keepsUploadedPhoto ? car.photo_file : null;
      if (retiredPhoto) writeFields.photo_file = null;

      const updated = await db.cars.update(car.id, writeFields);
      let upcomingBookings = 0;
      if (writeFields.status && writeFields.status !== 'available') {
        upcomingBookings = (await openBookingsFor(car.id)).length;
      }
      return { updated, retiredPhoto, upcomingBookings };
    });

    if (outcome.error === 404) {
      return res.status(404).json({ success: false, message: 'Car not found.' });
    }
    if (outcome.error === 403) {
      return res.status(403).json({ success: false, message: 'Forbidden. You do not own this vehicle.' });
    }
    if (outcome.retiredPhoto) removeCarPhoto(outcome.retiredPhoto);
    const { updated, upcomingBookings } = outcome;

    return res.json({
      success: true,
      message: upcomingBookings > 0
        ? `Vehicle updated. ${upcomingBookings} existing booking(s) for this car still stand.`
        : 'Vehicle updated successfully.',
      upcoming_bookings: upcomingBookings,
      car: updated
    });
  } catch (err) {
    return sendFleetError(res, err, 'Failed to update vehicle.');
  }
});

/**
 * POST /api/fleet/cars/:id/photo (multipart, field "photo": JPG/PNG/WEBP up to 5 MB)
 * Stores a photo of the actual car and makes it the listing image.
 */
router.post('/cars/:id/photo', requireApprovedOwner, photoLimiter, async (req, res, next) => {
  // Check the car before accepting any file
  const car = await db.cars.findById(req.params.id);
  if (!car || car.archived) {
    return res.status(404).json({ success: false, message: 'Car not found.' });
  }
  if (car.owner_id !== req.user.id && req.user.role !== 'admin') {
    return res.status(403).json({ success: false, message: 'Forbidden. You do not own this vehicle.' });
  }
  return next();
}, uploadCarPhoto.single('photo'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ success: false, message: 'Choose a photo to upload (field "photo").' });
    }
    if (!hasValidSignature(req.file.path)) {
      removeUploadedFiles([req.file]);
      return res.status(400).json({ success: false, message: 'That file is not a real JPG, PNG or WEBP image.' });
    }

    // Move the checked photo to permanent storage (S3 in the cloud) before pointing the listing at it
    try {
      await storage.save('cars', req.file, CONTENT_TYPES[path.extname(req.file.filename).toLowerCase()]);
    } catch (err) {
      console.error('Car photo storage error:', err.message);
      removeUploadedFiles([req.file]);
      removeCarPhoto(req.file.filename);
      return res.status(502).json({ success: false, message: 'The photo could not be stored. Please try again.' });
    }

    // Checked again: the car may have been removed while the file was uploading
    const saved = await db.withTransaction(async () => {
      const car = await db.cars.findById(req.params.id);
      if (!car || car.archived) return null;
      const updated = await db.cars.update(car.id, {
        photo_file: req.file.filename,
        // The version number makes browsers fetch the new photo instead of a cached old one
        image_url: `/api/cars/${car.id}/photo?v=${Date.now()}`
      });
      return { previousFile: car.photo_file, updated };
    });
    if (!saved) {
      removeUploadedFiles([req.file]);
      removeCarPhoto(req.file.filename);
      return res.status(404).json({ success: false, message: 'Car not found.' });
    }
    const { previousFile, updated } = saved;
    if (previousFile && previousFile !== req.file.filename) removeCarPhoto(previousFile);

    return res.json({ success: true, message: 'Photo uploaded.', car: updated });
  } catch (err) {
    if (req.file) {
      removeUploadedFiles([req.file]);
      removeCarPhoto(req.file.filename);
    }
    return sendFleetError(res, err, 'Failed to save the photo.');
  }
});

/**
 * DELETE /api/fleet/cars/:id
 * Removes a vehicle from the fleet. The record is archived rather than erased so past bookings,
 * payments and service history stay intact. Refused while the car has upcoming or ongoing trips.
 */
router.delete('/cars/:id', requireApprovedOwner, async (req, res) => {
  try {
    // One transaction: the car is looked up, and no booking can be made for it, between the checks and its removal
    const outcome = await db.withTransaction(async () => {
      const found = await db.cars.findById(req.params.id);
      if (!found || found.archived) return { error: 404 };
      if (found.owner_id !== req.user.id && req.user.role !== 'admin') return { error: 403 };

      const openBookings = await openBookingsFor(found.id);
      if (openBookings.length > 0) return { car: found, openCount: openBookings.length };

      const retiredPhoto = found.photo_file || null;
      await db.cars.update(found.id, {
        archived: true,
        archived_at: new Date().toISOString(),
        archived_by: req.user.id,
        ...(retiredPhoto ? { photo_file: null, image_url: '/assets/images/car-placeholder.svg' } : {})
      });
      return { car: found, openCount: 0, retiredPhoto };
    });
    if (outcome.error === 404) {
      return res.status(404).json({ success: false, message: 'Car not found.' });
    }
    if (outcome.error === 403) {
      return res.status(403).json({ success: false, message: 'Forbidden. You do not own this vehicle.' });
    }
    const { car, openCount, retiredPhoto } = outcome;
    if (openCount > 0) {
      return res.status(409).json({
        success: false,
        message: `This vehicle has ${openCount} upcoming or ongoing booking(s). Cancel them, or record the car's return, before removing it.`
      });
    }
    if (retiredPhoto) removeCarPhoto(retiredPhoto);

    return res.json({ success: true, message: `${car.title} has been removed from the fleet.` });
  } catch (err) {
    console.error('Vehicle removal error:', err);
    return res.status(500).json({ success: false, message: 'Failed to remove vehicle.' });
  }
});

/**
 * GET /api/fleet/bookings
 * Bookings for the owner's cars (all cars for admins), including removed cars
 */
router.get('/bookings', async (req, res) => {
  try {
    const carsById = new Map((await fleetCarsFor(req.user, { includeArchived: true })).map(c => [c.id, c]));

    const usersById = new Map((await db.users.list({})).map(u => [u.id, u]));
    const paymentsByBooking = new Map();
    for (const p of await db.payments.list()) paymentsByBooking.set(p.booking_id, p);

    const today = todayInKarachi();
    const ownerBookings = (await db.bookings.list({}))
      .filter(b => carsById.has(b.car_id))
      .sort((a, b) => (a.start_date < b.start_date ? 1 : a.start_date > b.start_date ? -1 : 0))
      .map(({ idempotency_key, ...b }) => {
        const car = carsById.get(b.car_id);
        const customer = usersById.get(b.customer_id);
        const payment = paymentsByBooking.get(b.id);
        return {
          ...b,
          car_title: car ? car.title : 'Unknown Car',
          car_plate: car ? car.plate_number : 'Unknown',
          customer_name: customer ? customer.name : 'Unknown User',
          customer_phone: customer ? customer.phone : 'N/A',
          payment_method: payment ? payment.payment_method : null,
          transaction_reference: payment ? payment.transaction_reference : null,
          overdue: BookingEngine.isOverdue(b, today)
        };
      });

    return res.json({ success: true, count: ownerBookings.length, bookings: ownerBookings });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch owner bookings.' });
  }
});

/**
 * GET /api/fleet/bookings/:id/return-preview?returned_on=&km_driven=&damage_charge=
 * What recording the return would settle (late days, extra km, damage, deposit refund). Saves nothing.
 */
router.get('/bookings/:id/return-preview', requireApprovedOwner, async (req, res) => {
  try {
    if (!await fleetBookingFor(req.user, req.params.id)) {
      return res.status(404).json({ success: false, message: 'Booking not found.' });
    }
    const input = validateReturn(req.query);
    const settlement = await BookingEngine.previewReturn({ bookingId: req.params.id, ...input });
    return res.json({ success: true, settlement });
  } catch (err) {
    return sendFleetError(res, err, 'Failed to work out the settlement.');
  }
});

/**
 * POST /api/fleet/bookings/:id/return
 * body { returned_on?, km_driven?, damage_charge?, notes? }
 * Records that the car is back, completes the trip and settles the deposit.
 */
router.post('/bookings/:id/return', requireApprovedOwner, async (req, res) => {
  try {
    if (!await fleetBookingFor(req.user, req.params.id)) {
      return res.status(404).json({ success: false, message: 'Booking not found.' });
    }
    const input = validateReturn(req.body);
    const { booking, settlement } = await BookingEngine.recordReturn({
      bookingId: req.params.id,
      recordedBy: req.user.id,
      ...input
    });

    let message = 'Return recorded. The full deposit goes back to the customer.';
    if (settlement.deposit_status === 'partially_refunded') {
      message = `Return recorded. Rs ${settlement.deposit_refund_amount.toLocaleString('en-US')} of the deposit goes back to the customer.`;
    } else if (settlement.deposit_status === 'withheld') {
      message = settlement.amount_due > 0
        ? `Return recorded. The deposit is kept and the customer still owes Rs ${settlement.amount_due.toLocaleString('en-US')}.`
        : 'Return recorded. The deposit is kept to cover the charges.';
    }
    return res.json({ success: true, message, booking, settlement });
  } catch (err) {
    return sendFleetError(res, err, 'Failed to record the return.');
  }
});

/**
 * GET /api/fleet/maintenance
 */
router.get('/maintenance', async (req, res) => {
  try {
    const carsById = new Map((await fleetCarsFor(req.user, { includeArchived: true })).map(c => [c.id, c]));
    const allRecords = await db.maintenance.list();

    const filtered = allRecords
      .filter(r => carsById.has(r.car_id))
      .map(r => {
        const car = carsById.get(r.car_id);
        return {
          ...r,
          car_title: car ? car.title : 'Unknown Car',
          car_plate: car ? car.plate_number : 'Unknown'
        };
      });

    return res.json({ success: true, count: filtered.length, records: filtered });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch maintenance records.' });
  }
});

/**
 * POST /api/fleet/maintenance
 * Add new maintenance log
 */
router.post('/maintenance', requireApprovedOwner, async (req, res) => {
  try {
    const record = validateMaintenance(req.body);

    const car = await db.cars.findById(record.car_id);
    if (!car || car.archived) {
      return res.status(404).json({ success: false, message: 'Car not found.' });
    }

    if (car.owner_id !== req.user.id && req.user.role !== 'admin') {
      return res.status(403).json({ success: false, message: 'Forbidden. You do not own this vehicle.' });
    }

    const created = await db.maintenance.create({ ...record, status: 'completed' });

    return res.status(201).json({ success: true, message: 'Maintenance record added.', record: created });
  } catch (err) {
    return sendFleetError(res, err, 'Failed to create maintenance record.');
  }
});

/**
 * GET /api/fleet/analytics
 * Performance metrics for the owner's fleet (whole platform for admins)
 */
router.get('/analytics', async (req, res) => {
  try {
    const today = todayInKarachi();
    const windowStart = addDays(today, -(UTILIZATION_WINDOW_DAYS - 1));

    // Current fleet for vehicle counts; removed cars still count towards revenue and service spend
    const ownerCars = await fleetCarsFor(req.user);
    const carIds = new Set((await fleetCarsFor(req.user, { includeArchived: true })).map(c => c.id));
    const allBookings = (await db.bookings.list({})).filter(b => carIds.has(b.car_id));
    const sumPrice = list => list.reduce((sum, b) => sum + Number(b.total_price), 0);

    // Earned = trips that have started or finished; upcoming = confirmed trips not yet started
    const earned = allBookings.filter(b => b.status === 'completed' || b.status === 'active');
    const upcoming = allBookings.filter(b => b.status === 'confirmed');
    const totalRevenue = sumPrice(earned);
    // Realized return charges actually withheld from deposits (uncollected amount_due is tracked separately)
    const completedBookings = allBookings.filter(b => b.status === 'completed');
    const extraCharges = completedBookings.reduce((sum, b) => {
      const withheld = b.deposit_withheld !== undefined
        ? Number(b.deposit_withheld)
        : Math.min(Number(b.security_deposit) || 0, Number(b.deposit_deductions) || 0);
      return sum + (withheld || 0);
    }, 0);
    const outstandingDue = completedBookings.reduce((sum, b) => sum + (Number(b.amount_due) || 0), 0);

    const maintenanceLogs = (await db.maintenance.list()).filter(r => carIds.has(r.car_id));
    const totalMaintenanceExpense = maintenanceLogs.reduce((sum, r) => sum + Number(r.cost), 0);

    // Utilization = deduplicated share of car-days in the last 30 days covered by trips (current fleet only).
    // Uses actual returned_on for completed trips and includes overdue days up to today for active trips.
    const occupiedByCar = new Map(ownerCars.map(c => [c.id, new Set()]));
    for (const b of allBookings) {
      const daysSet = occupiedByCar.get(b.car_id);
      if (!daysSet || !['confirmed', 'active', 'completed'].includes(b.status)) continue;
      const effectiveEnd = b.status === 'completed'
        ? (b.returned_on || b.end_date)
        : b.status === 'active' && today > b.end_date
          ? today
          : b.end_date;
      const from = b.start_date > windowStart ? b.start_date : windowStart;
      const to = effectiveEnd < today ? effectiveEnd : today;
      for (let d = from; d <= to; d = addDays(d, 1)) {
        daysSet.add(d);
      }
    }
    let bookedDays = 0;
    for (const daysSet of occupiedByCar.values()) bookedDays += daysSet.size;
    const capacity = ownerCars.length * UTILIZATION_WINDOW_DAYS;

    return res.json({
      success: true,
      analytics: {
        scope: req.user.role === 'admin' ? 'platform' : 'owner',
        total_revenue_pkr: totalRevenue,
        upcoming_revenue_pkr: sumPrice(upcoming),
        extra_charges_pkr: extraCharges,
        outstanding_amount_due_pkr: outstandingDue,
        net_profit_pkr: totalRevenue + extraCharges - totalMaintenanceExpense,
        total_maintenance_expense_pkr: totalMaintenanceExpense,
        total_vehicles: ownerCars.length,
        available_vehicles: ownerCars.filter(c => c.status === 'available').length,
        maintenance_vehicles: ownerCars.filter(c => c.status === 'maintenance').length,
        active_trips: allBookings.filter(b => b.status === 'active').length,
        overdue_trips: allBookings.filter(b => BookingEngine.isOverdue(b, today)).length,
        upcoming_trips: upcoming.length,
        completed_trips: allBookings.filter(b => b.status === 'completed').length,
        fleet_utilization_percent: capacity > 0 ? Math.round((bookedDays / capacity) * 100) : 0,
        utilization_window_days: UTILIZATION_WINDOW_DAYS
      }
    });
  } catch (err) {
    console.error('Analytics error:', err);
    return res.status(500).json({ success: false, message: 'Failed to generate analytics.' });
  }
});

module.exports = router;
