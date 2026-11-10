const express = require('express');
const db = require('../db');
const BookingEngine = require('../services/bookingEngine');

const router = express.Router();

/**
 * GET /api/cars
 * Query filters: category, transmission, max_price, location_area, search, start_date, end_date
 */
// Query values can arrive as arrays (?a=1&a=2); only plain strings are accepted
const queryString = value => (typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined);

router.get('/', (req, res) => {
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

    let cars = db.cars.list({
      category,
      transmission,
      max_price,
      location_area,
      search,
      status: 'available'
    });

    // If a date range is given, filter out cars with conflicting bookings
    if (range) {
      cars = cars.filter(car => BookingEngine.isCarAvailable(car.id, range.startStr, range.endStr).available);
    }

    return res.json({
      success: true,
      count: cars.length,
      cars
    });
  } catch (err) {
    console.error('Error fetching cars:', err);
    return res.status(500).json({ success: false, message: 'Failed to retrieve cars list.' });
  }
});

/**
 * GET /api/cars/:id
 */
router.get('/:id', (req, res) => {
  try {
    const car = db.cars.findById(req.params.id);
    if (!car) {
      return res.status(404).json({ success: false, message: 'Car not found.' });
    }

    // Owner details (public info only)
    const owner = db.users.findById(car.owner_id);

    return res.json({
      success: true,
      car: {
        ...car,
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
router.get('/:id/availability', (req, res) => {
  try {
    const { start_date, end_date } = req.query;
    if (!start_date || !end_date) {
      return res.status(400).json({
        success: false,
        message: 'start_date and end_date query parameters are required (YYYY-MM-DD).'
      });
    }

    const { startStr, endStr, days } = BookingEngine.validateDates(start_date, end_date);
    const availability = BookingEngine.isCarAvailable(req.params.id, startStr, endStr);

    const car = db.cars.findById(req.params.id);
    if (!car) {
      return res.status(404).json({ success: false, message: 'Car not found.' });
    }

    const totalRental = Number(car.daily_rate) * days;
    const deposit = Number(car.security_deposit || 15000);

    return res.json({
      success: true,
      available: availability.available,
      reason: availability.reason || null,
      pricing: {
        days,
        daily_rate: Number(car.daily_rate),
        total_rental: totalRental,
        security_deposit: deposit,
        grand_total: totalRental + deposit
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

module.exports = router;
