const express = require('express');
const db = require('../db');
const { authenticate, requireRole, requireApprovedOwner } = require('../middleware/auth');
const { ValidationError, validateNewCar, validateCarUpdate, validateMaintenance } = require('../services/validation');
const { todayInKarachi, addDays, overlapDays } = require('../services/dates');

const UTILIZATION_WINDOW_DAYS = 30;

const router = express.Router();

// Validation problems go back to the client as 400 with details; anything else is a generic 500
function sendFleetError(res, err, fallbackMessage) {
  if (err instanceof ValidationError) {
    return res.status(400).json({ success: false, message: err.message, errors: err.errors });
  }
  console.error(fallbackMessage, err);
  return res.status(500).json({ success: false, message: fallbackMessage });
}

// Owners see their own cars; admins see every car on the platform.
// includeArchived adds removed cars, whose bookings and service costs still count towards history.
function fleetCarsFor(user, { includeArchived = false } = {}) {
  const filter = { includeArchived };
  if (user.role !== 'admin') filter.owner_id = user.id;
  return db.cars.list(filter);
}

// All routes in this router require 'owner' or 'admin' role
router.use(authenticate, requireRole('owner', 'admin'));

/**
 * GET /api/fleet/my-cars
 */
router.get('/my-cars', (req, res) => {
  try {
    const cars = fleetCarsFor(req.user);

    // Enrich each car with its bookings and revenue. "Earned" uses the same rule as /analytics
    // (trips that have started or finished); confirmed future trips are reported separately.
    const sumPrice = list => list.reduce((acc, b) => acc + Number(b.total_price), 0);
    const enriched = cars.map(car => {
      const carBookings = db.bookings.list({ car_id: car.id });
      const maintenance = db.maintenance.listByCar(car.id);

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
router.post('/cars', requireApprovedOwner, (req, res) => {
  try {
    const car = validateNewCar(req.body);

    // Check duplicate plate (removed cars keep their plate, as bookings still reference them)
    const existingCars = db.cars.list({ includeArchived: true });
    if (existingCars.some(c => c.plate_number.toUpperCase() === car.plate_number)) {
      return res.status(409).json({
        success: false,
        message: 'A vehicle with this license plate number is already registered.'
      });
    }

    const newCar = db.cars.create({
      ...car,
      owner_id: req.user.id,
      status: 'available'
    });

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
router.put('/cars/:id', requireApprovedOwner, (req, res) => {
  try {
    const car = db.cars.findById(req.params.id);
    if (!car || car.archived) {
      return res.status(404).json({ success: false, message: 'Car not found.' });
    }

    if (car.owner_id !== req.user.id && req.user.role !== 'admin') {
      return res.status(403).json({ success: false, message: 'Forbidden. You do not own this vehicle.' });
    }

    const updates = validateCarUpdate(req.body);
    const updated = db.cars.update(car.id, updates);

    // Pausing a car stops new bookings but does not cancel existing ones; tell the owner how many still stand
    let upcomingBookings = 0;
    if (updates.status && updates.status !== 'available') {
      const today = todayInKarachi();
      upcomingBookings = db.bookings.list({ car_id: car.id })
        .filter(b => ['confirmed', 'active'].includes(b.status) && b.end_date >= today).length;
    }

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
 * DELETE /api/fleet/cars/:id
 * Removes a vehicle from the fleet. The record is archived rather than erased so past bookings,
 * payments and service history stay intact. Refused while the car has upcoming or ongoing trips.
 */
router.delete('/cars/:id', requireApprovedOwner, (req, res) => {
  try {
    const car = db.cars.findById(req.params.id);
    if (!car || car.archived) {
      return res.status(404).json({ success: false, message: 'Car not found.' });
    }

    if (car.owner_id !== req.user.id && req.user.role !== 'admin') {
      return res.status(403).json({ success: false, message: 'Forbidden. You do not own this vehicle.' });
    }

    const today = todayInKarachi();
    const openBookings = db.bookings.list({ car_id: car.id })
      .filter(b => ['pending_payment', 'confirmed', 'active'].includes(b.status) && b.end_date >= today);

    if (openBookings.length > 0) {
      return res.status(409).json({
        success: false,
        message: `This vehicle has ${openBookings.length} upcoming or ongoing booking(s). Cancel or complete them before removing it.`
      });
    }

    db.cars.update(car.id, {
      archived: true,
      archived_at: new Date().toISOString(),
      archived_by: req.user.id
    });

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
router.get('/bookings', (req, res) => {
  try {
    const carsById = new Map(fleetCarsFor(req.user, { includeArchived: true }).map(c => [c.id, c]));

    const usersById = new Map(db.users.list({}).map(u => [u.id, u]));
    const paymentsByBooking = new Map();
    for (const p of db.payments.list()) paymentsByBooking.set(p.booking_id, p);

    const ownerBookings = db.bookings.list({})
      .filter(b => carsById.has(b.car_id))
      .sort((a, b) => (a.start_date < b.start_date ? 1 : a.start_date > b.start_date ? -1 : 0))
      .map(b => {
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
          transaction_reference: payment ? payment.transaction_reference : null
        };
      });

    return res.json({ success: true, count: ownerBookings.length, bookings: ownerBookings });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch owner bookings.' });
  }
});

/**
 * GET /api/fleet/maintenance
 */
router.get('/maintenance', (req, res) => {
  try {
    const carsById = new Map(fleetCarsFor(req.user, { includeArchived: true }).map(c => [c.id, c]));
    const allRecords = db.maintenance.list();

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
router.post('/maintenance', requireApprovedOwner, (req, res) => {
  try {
    const record = validateMaintenance(req.body);

    const car = db.cars.findById(record.car_id);
    if (!car || car.archived) {
      return res.status(404).json({ success: false, message: 'Car not found.' });
    }

    if (car.owner_id !== req.user.id && req.user.role !== 'admin') {
      return res.status(403).json({ success: false, message: 'Forbidden. You do not own this vehicle.' });
    }

    const created = db.maintenance.create({ ...record, status: 'completed' });

    return res.status(201).json({ success: true, message: 'Maintenance record added.', record: created });
  } catch (err) {
    return sendFleetError(res, err, 'Failed to create maintenance record.');
  }
});

/**
 * GET /api/fleet/analytics
 * Performance metrics for the owner's fleet (whole platform for admins)
 */
router.get('/analytics', (req, res) => {
  try {
    const today = todayInKarachi();
    const windowStart = addDays(today, -(UTILIZATION_WINDOW_DAYS - 1));

    // Current fleet for vehicle counts; removed cars still count towards revenue and service spend
    const ownerCars = fleetCarsFor(req.user);
    const carIds = new Set(fleetCarsFor(req.user, { includeArchived: true }).map(c => c.id));
    const allBookings = db.bookings.list({}).filter(b => carIds.has(b.car_id));
    const sumPrice = list => list.reduce((sum, b) => sum + Number(b.total_price), 0);

    // Earned = trips that have started or finished; upcoming = confirmed trips not yet started
    const earned = allBookings.filter(b => b.status === 'completed' || b.status === 'active');
    const upcoming = allBookings.filter(b => b.status === 'confirmed');
    const totalRevenue = sumPrice(earned);

    const maintenanceLogs = db.maintenance.list().filter(r => carIds.has(r.car_id));
    const totalMaintenanceExpense = maintenanceLogs.reduce((sum, r) => sum + Number(r.cost), 0);

    // Utilization = share of car-days in the last 30 days covered by trips (current fleet only)
    const currentIds = new Set(ownerCars.map(c => c.id));
    const bookedDays = allBookings
      .filter(b => currentIds.has(b.car_id) && ['confirmed', 'active', 'completed'].includes(b.status))
      .reduce((sum, b) => sum + overlapDays(b.start_date, b.end_date, windowStart, today), 0);
    const capacity = ownerCars.length * UTILIZATION_WINDOW_DAYS;

    return res.json({
      success: true,
      analytics: {
        scope: req.user.role === 'admin' ? 'platform' : 'owner',
        total_revenue_pkr: totalRevenue,
        upcoming_revenue_pkr: sumPrice(upcoming),
        net_profit_pkr: totalRevenue - totalMaintenanceExpense,
        total_maintenance_expense_pkr: totalMaintenanceExpense,
        total_vehicles: ownerCars.length,
        available_vehicles: ownerCars.filter(c => c.status === 'available').length,
        maintenance_vehicles: ownerCars.filter(c => c.status === 'maintenance').length,
        active_trips: allBookings.filter(b => b.status === 'active').length,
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
