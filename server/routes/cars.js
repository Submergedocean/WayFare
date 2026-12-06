const express = require('express');
const path = require('path');
const db = require('../db');
const BookingEngine = require('../services/bookingEngine');
const { carPhotoDir, CONTENT_TYPES } = require('../middleware/upload');

const router = express.Router();

/**
 * GET /api/cars
 * Query filters: category, transmission, max_price, location_area, search, start_date, end_date
 */
// Strip internal persistence/archival fields before returning a vehicle to public callers
function publicCar(car) {
  const { photo_file, archived, archived_at, archived_by, paused_by_rejection, ...rest } = car;
  return rest;
}

// Query values can arrive as arrays (?a=1&a=2); only plain strings are accepted
const queryString = value => (typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined);

router.get('/', async (req, res) => {
  try {
    const [category, transmission, max_price, location_area, search, start_date, end_date] =
      ['category', 'transmission', 'max_price', 'location_area', 'search', 'start_date', 'end_date'].map(k => queryString(req.query[k]));

    // A date search must be a complete, valid, future range; otherwise "available" would be meaningless
    let range = null;
    if (start_date || end_date) {
      if (!start_date || !end_date) {
        return res.status(400).json({ success: false, message: 'Provide both a pickup date and a return date.' });
      }
      try {
        range = BookingEngine.validateDates(start_date, end_date);
      } catch (err) {
        return res.status(err.status || 400).json({ success: false, message: err.message });
      }
    }

    let cars = await db.cars.list({
      category,
      transmission,
      max_price,
      location_area,
      search,
      status: 'available'
    });

    // If a date range is given, filter out cars with conflicting bookings
    if (range) {
      const free = [];
      for (const car of cars) {
        if ((await BookingEngine.isCarAvailable(car.id, range.startStr, range.endStr)).available) free.push(car);
      }
      cars = free;
    }

    return res.json({
      success: true,
      count: cars.length,
      cars: cars.map(publicCar)
    });
  } catch (err) {
    console.error('Error fetching cars:', err);
    return res.status(500).json({ success: false, message: 'Failed to retrieve cars list.' });
  }
});

/**
 * GET /api/cars/:id
 */
router.get('/:id', async (req, res) => {
  try {
    const car = await db.cars.findById(req.params.id);
    if (!car || car.archived) {
      return res.status(404).json({ success: false, message: 'Car not found.' });
    }

    // Owner details (public info only)
    const owner = await db.users.findById(car.owner_id);

    return res.json({
      success: true,
      car: {
        ...publicCar(car),
        owner_name: owner ? owner.name : 'WayFare Verified Partner'
      }
    });
  } catch (err) {
    console.error('Car details error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch car details.' });
  }
});

/**
 * GET /api/cars/:id/availability?start_date=YYYY-MM-DD&end_date=YYYY-MM-DD
 */
router.get('/:id/availability', async (req, res) => {
  try {
    const { start_date, end_date } = req.query;
    if (!start_date || !end_date) {
      return res.status(400).json({
        success: false,
        message: 'start_date and end_date query parameters are required (YYYY-MM-DD).'
      });
    }

    const { startStr, endStr, days } = BookingEngine.validateDates(start_date, end_date);
    const availability = await BookingEngine.isCarAvailable(req.params.id, startStr, endStr);

    const car = await db.cars.findById(req.params.id);
    if (!car) {
      return res.status(404).json({ success: false, message: 'Car not found.' });
    }

    const price = BookingEngine.priceFor(car, days);

    return res.json({
      success: true,
      available: availability.available,
      reason: availability.reason || null,
      pricing: {
        days,
        daily_rate: price.dailyRate,
        total_rental: price.rentalTotal,
        security_deposit: price.refundableDeposit,
        grand_total: price.grandTotal
      }
    });
  } catch (err) {
    if (err.status && err.status < 500) {
      return res.status(err.status).json({ success: false, message: err.message });
    }
    console.error('Availability error:', err);
    return res.status(500).json({ success: false, message: 'Failed to check availability.' });
  }
});

/**
 * GET /api/cars/:id/photo
 * The photo the owner uploaded for this car (public, like the listing itself)
 */
router.get('/:id/photo', async (req, res) => {
  const car = await db.cars.findById(req.params.id);
  if (!car || car.archived || !car.photo_file) {
    return res.status(404).json({ success: false, message: 'This car has no uploaded photo.' });
  }
  const fileName = path.basename(car.photo_file);
  const type = CONTENT_TYPES[path.extname(fileName).toLowerCase()];
  if (!type || type === 'application/pdf') {
    return res.status(404).json({ success: false, message: 'This car has no uploaded photo.' });
  }
  res.setHeader('Content-Type', type);
  // Each upload gets a new ?v= URL, so a cached copy is never stale
  res.setHeader('Cache-Control', 'public, max-age=604800');
  return res.sendFile(path.join(carPhotoDir, fileName), err => {
    if (err && !res.headersSent) res.status(404).json({ success: false, message: 'Photo file is missing.' });
  });
});

module.exports = router;
