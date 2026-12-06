const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('../config');

// The JSON-file backend of the data layer. Every method here answers at once (synchronously); the rest of the app
// never requires this file directly. It goes through server/db/index.js, which gives both backends (this one and
// PostgreSQL) the same promise-based interface.
// Files live in server/db/data/ (or DATA_DIR when set, e.g. by the test suite).
const DATA_DIR = config.dataDir;
const COLLECTIONS = ['users', 'cars', 'bookings', 'kyc', 'payments', 'maintenance', 'notifications', 'revoked_tokens'];
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

// Parsed collections are cached in memory and only re-read when the file changes on disk
// (e.g. `npm run seed` while the server is running). Callers always get their own copy.
const cache = new Map(); // name -> { mtimeMs, size, data }

// Active transaction snapshot: collection name -> pre-transaction data array (or null if file didn't exist yet)
let txSnapshot = null;

function unreadableDataFile(name, reason) {
  const file = path.join(DATA_DIR, `${name}.json`);
  const err = new Error(`Data file ${file} is damaged (${reason}). Nothing was changed. Repair the file, or run "npm run seed" to reset to the demo data.`);
  err.code = 'DATA_FILE_UNREADABLE';
  err.status = 500;
  return err;
}

// Returns the live cached array for internal read-only lookups; callers that return data outside must clone
function peekCollection(name) {
  const file = path.join(DATA_DIR, `${name}.json`);
  let stat;
  try {
    stat = fs.statSync(file);
  } catch (err) {
    writeCollection(name, []);
    return [];
  }

  let entry = cache.get(name);
  if (!entry || entry.mtimeMs !== stat.mtimeMs || entry.size !== stat.size) {
    // A damaged file must stop the request. Treating it as empty would let the next write replace the file
    // and silently erase every record in it. The file is left untouched so it can be repaired or re-seeded.
    let data;
    try {
      data = JSON.parse(fs.readFileSync(file, 'utf-8'));
    } catch (err) {
      throw unreadableDataFile(name, err.message);
    }
    if (!Array.isArray(data)) {
      throw unreadableDataFile(name, 'it does not contain a list of records');
    }
    entry = { mtimeMs: stat.mtimeMs, size: stat.size, data };
    cache.set(name, entry);
  }
  return entry.data;
}

function readCollection(name) {
  return structuredClone(peekCollection(name));
}

// Helper to safely write a collection atomically
function writeCollection(name, data) {
  const file = path.join(DATA_DIR, `${name}.json`);
  if (txSnapshot && !txSnapshot.has(name)) {
    if (fs.existsSync(file)) {
      const existing = cache.get(name);
      txSnapshot.set(name, existing ? structuredClone(existing.data) : JSON.parse(fs.readFileSync(file, 'utf-8')));
    } else {
      txSnapshot.set(name, null);
    }
  }
  const tmpFile = path.join(DATA_DIR, `${name}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`);
  fs.writeFileSync(tmpFile, JSON.stringify(data, null, 2), 'utf-8');
  fs.renameSync(tmpFile, file);
  const stat = fs.statSync(file);
  cache.set(name, { mtimeMs: stat.mtimeMs, size: stat.size, data: structuredClone(data) });
}

// Collision-safe 64-bit random hex suffix (16 hex chars = ~1.8e19 space), plus explicit collision guard
function newEntityId(prefix, existingList) {
  const existingIds = new Set(existingList.map(item => item.id));
  for (;;) {
    const id = `${prefix}_${crypto.randomBytes(8).toString('hex')}`;
    if (!existingIds.has(id)) return id;
  }
}

// Booking references like WF-7K2M9QXD: 8 unbiased characters from a 31-symbol alphabet (no 0/O/1/I/L), ~850B values
const BOOKING_ID_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
function newBookingId(existingIds) {
  for (;;) {
    let suffix = '';
    for (let i = 0; i < 8; i++) {
      suffix += BOOKING_ID_ALPHABET[crypto.randomInt(0, BOOKING_ID_ALPHABET.length)];
    }
    const id = `WF-${suffix}`;
    if (!existingIds.has(id)) return id;
  }
}

// ---------------------------------------------------------------------
// Unified Repository Interface
// ---------------------------------------------------------------------
const db = {
  _beginTransaction() {
    txSnapshot = new Map();
  },

  _commitTransaction() {
    txSnapshot = null;
  },

  _rollbackTransaction() {
    const snap = txSnapshot;
    txSnapshot = null;
    if (!snap || snap.size === 0) return;
    for (const [name, previousData] of snap.entries()) {
      const file = path.join(DATA_DIR, `${name}.json`);
      try {
        if (previousData === null) {
          fs.rmSync(file, { force: true });
          cache.delete(name);
        } else {
          writeCollection(name, previousData);
        }
      } catch (err) {
        console.error(`Transaction rollback failed for ${name}:`, err.message);
      }
    }
  },

  // Empty every collection (used by the seed script so re-seeding never duplicates records)
  resetAll() {
    for (const name of COLLECTIONS) {
      writeCollection(name, []);
    }
  },

  // --- USERS ---
  users: {
    findById(id) {
      const found = peekCollection('users').find(u => u.id === id);
      return found ? structuredClone(found) : null;
    },
    findByEmail(email) {
      const target = email.toLowerCase().trim();
      const found = peekCollection('users').find(u => u.email.toLowerCase() === target);
      return found ? structuredClone(found) : null;
    },
    create(userData) {
      const users = readCollection('users');
      const newUser = {
        id: userData.id || newEntityId('usr', users),
        name: userData.name,
        email: userData.email.toLowerCase().trim(),
        password_hash: userData.password_hash,
        phone: userData.phone,
        role: userData.role || 'customer',
        kyc_status: userData.kyc_status || 'not_submitted',
        ...(userData.owner_status ? { owner_status: userData.owner_status } : {}),
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      };
      users.push(newUser);
      writeCollection('users', users);
      return newUser;
    },
    update(id, updates) {
      const users = readCollection('users');
      const idx = users.findIndex(u => u.id === id);
      if (idx === -1) return null;
      users[idx] = { ...users[idx], ...updates, updated_at: new Date().toISOString() };
      writeCollection('users', users);
      return users[idx];
    },
    list(filter = {}) {
      let list = readCollection('users');
      if (filter.role) list = list.filter(u => u.role === filter.role);
      if (filter.kyc_status) list = list.filter(u => u.kyc_status === filter.kyc_status);
      return list;
    }
  },

  // --- SIGNED-OUT SESSIONS ---
  // Tokens ended by "Log out" before they expire. Entries are dropped once the token would have expired anyway.
  revokedTokens: {
    add(jti, expiresAt) {
      const now = Date.now();
      const list = readCollection('revoked_tokens').filter(t => new Date(t.expires_at).getTime() > now);
      if (!list.some(t => t.jti === jti)) list.push({ jti, expires_at: expiresAt });
      writeCollection('revoked_tokens', list);
    },
    has(jti) {
      const now = Date.now();
      return peekCollection('revoked_tokens').some(t => t.jti === jti && new Date(t.expires_at).getTime() > now);
    }
  },

  // --- CARS ---
  cars: {
    list(filters = {}) {
      let cars = readCollection('cars');
      // Removed (archived) cars stay in storage for booking history but are hidden unless asked for
      if (!filters.includeArchived) {
        cars = cars.filter(c => !c.archived);
      }
      if (filters.category && filters.category !== 'All') {
        cars = cars.filter(c => c.category.toLowerCase() === filters.category.toLowerCase());
      }
      if (filters.transmission && filters.transmission !== 'All') {
        cars = cars.filter(c => c.transmission.toLowerCase() === filters.transmission.toLowerCase());
      }
      if (filters.status) {
        cars = cars.filter(c => c.status === filters.status);
      }
      if (filters.owner_id) {
        cars = cars.filter(c => c.owner_id === filters.owner_id);
      }
      if (filters.location_area && filters.location_area !== 'All') {
        cars = cars.filter(c => c.location_area.toLowerCase().includes(filters.location_area.toLowerCase()));
      }
      if (filters.max_price) {
        cars = cars.filter(c => Number(c.daily_rate) <= Number(filters.max_price));
      }
      if (filters.min_seats) {
        cars = cars.filter(c => Number(c.seats) >= Number(filters.min_seats));
      }
      if (filters.search) {
        const q = filters.search.toLowerCase();
        cars = cars.filter(c =>
          c.title.toLowerCase().includes(q) ||
          c.make.toLowerCase().includes(q) ||
          c.model.toLowerCase().includes(q) ||
          c.location_area.toLowerCase().includes(q)
        );
      }
      return cars;
    },
    findById(id) {
      const found = peekCollection('cars').find(c => c.id === id);
      return found ? structuredClone(found) : null;
    },
    create(carData) {
      const cars = readCollection('cars');
      const newCar = {
        id: carData.id || newEntityId('car', cars),
        owner_id: carData.owner_id,
        title: carData.title,
        make: carData.make,
        model: carData.model,
        year: parseInt(carData.year, 10),
        category: carData.category || 'Sedan',
        transmission: carData.transmission || 'Automatic',
        fuel_type: carData.fuel_type || 'Petrol',
        seats: parseInt(carData.seats, 10) || 5,
        luggage_capacity: parseInt(carData.luggage_capacity, 10) || 2,
        daily_rate: parseFloat(carData.daily_rate),
        security_deposit: parseFloat(carData.security_deposit ?? 15000), // 0 is a real value, so `??` not `||`
        location_area: carData.location_area || 'Karachi',
        plate_number: carData.plate_number.toUpperCase().trim(),
        image_url: carData.image_url || '/assets/images/car-placeholder.svg',
        features: Array.isArray(carData.features) ? carData.features : [],
        mileage_limit_km: parseInt(carData.mileage_limit_km, 10) || 150,
        excess_km_rate: parseFloat(carData.excess_km_rate || 30),
        status: carData.status || 'available',
        total_trips: 0,
        created_at: new Date().toISOString()
      };
      cars.push(newCar);
      writeCollection('cars', cars);
      return newCar;
    },
    update(id, updates) {
      const cars = readCollection('cars');
      const idx = cars.findIndex(c => c.id === id);
      if (idx === -1) return null;
      cars[idx] = { ...cars[idx], ...updates };
      writeCollection('cars', cars);
      return cars[idx];
    },
    // Apply many updates in one write: Map of car id -> fields
    applyUpdates(updatesById) {
      const cars = readCollection('cars');
      for (let i = 0; i < cars.length; i++) {
        const updates = updatesById.get(cars[i].id);
        if (updates) cars[i] = { ...cars[i], ...updates };
      }
      writeCollection('cars', cars);
    },
    delete(id) {
      const cars = readCollection('cars');
      const filtered = cars.filter(c => c.id !== id);
      writeCollection('cars', filtered);
      return true;
    }
  },

  // --- BOOKINGS (overlap rules live in BookingEngine.blockingBookings) ---
  bookings: {
    create(data) {
      const bookings = readCollection('bookings');
      const newBooking = {
        id: data.id || newBookingId(new Set(bookings.map(b => b.id))),
        car_id: data.car_id,
        customer_id: data.customer_id,
        start_date: data.start_date,
        end_date: data.end_date,
        pickup_location: data.pickup_location,
        dropoff_location: data.dropoff_location,
        days: data.days,
        daily_rate: data.daily_rate,
        total_price: data.total_price,
        security_deposit: data.security_deposit,
        mileage_limit_km: data.mileage_limit_km ?? null,
        excess_km_rate: data.excess_km_rate ?? null,
        status: data.status || 'confirmed',
        payment_status: data.payment_status || 'paid',
        deposit_status: data.deposit_status || 'held',
        idempotency_key: data.idempotency_key || null,
        special_requests: data.special_requests || '',
        created_at: new Date().toISOString()
      };
      bookings.push(newBooking);
      writeCollection('bookings', bookings);
      return newBooking;
    },
    findById(id) {
      const found = peekCollection('bookings').find(b => b.id === id);
      return found ? structuredClone(found) : null;
    },
    list(filter = {}) {
      let list = readCollection('bookings');
      if (filter.customer_id) list = list.filter(b => b.customer_id === filter.customer_id);
      if (filter.car_id) list = list.filter(b => b.car_id === filter.car_id);
      if (filter.status) list = list.filter(b => b.status === filter.status);
      return list.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
    },
    update(id, updates) {
      const bookings = readCollection('bookings');
      const idx = bookings.findIndex(b => b.id === id);
      if (idx === -1) return null;
      bookings[idx] = { ...bookings[idx], ...updates };
      writeCollection('bookings', bookings);
      return bookings[idx];
    },
    // Apply many updates in one write: Map of booking id -> fields
    applyUpdates(updatesById) {
      const bookings = readCollection('bookings');
      for (let i = 0; i < bookings.length; i++) {
        const updates = updatesById.get(bookings[i].id);
        if (updates) bookings[i] = { ...bookings[i], ...updates };
      }
      writeCollection('bookings', bookings);
    }
  },

  // --- KYC DOCUMENTS ---
  kyc: {
    create(data) {
      const kycDocs = readCollection('kyc');
      // Archive or remove existing pending document if user resubmits
      const filtered = kycDocs.filter(k => k.user_id !== data.user_id);
      const newDoc = {
        id: data.id || newEntityId('kyc', kycDocs),
        user_id: data.user_id,
        cnic_number: data.cnic_number,
        license_number: data.license_number,
        cnic_front_path: data.cnic_front_path,
        cnic_back_path: data.cnic_back_path,
        license_path: data.license_path,
        status: data.status || 'pending',
        reviewed_by: null,
        rejection_reason: null,
        created_at: new Date().toISOString(),
        reviewed_at: null
      };
      filtered.push(newDoc);
      writeCollection('kyc', filtered);
      return newDoc;
    },
    findByUserId(userId) {
      const found = peekCollection('kyc').find(k => k.user_id === userId);
      return found ? structuredClone(found) : null;
    },
    findById(id) {
      const found = peekCollection('kyc').find(k => k.id === id);
      return found ? structuredClone(found) : null;
    },
    // Records holding this CNIC (stored as XXXXX-XXXXXXX-X), used to stop one identity verifying several accounts
    findByCnic(cnicNumber) {
      const kycDocs = readCollection('kyc');
      return kycDocs.filter(k => k.cnic_number === cnicNumber);
    },
    list(filter = {}) {
      let list = readCollection('kyc');
      if (filter.status) list = list.filter(k => k.status === filter.status);
      return list.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
    },
    update(id, updates) {
      const kycDocs = readCollection('kyc');
      const idx = kycDocs.findIndex(k => k.id === id);
      if (idx === -1) return null;
      kycDocs[idx] = { ...kycDocs[idx], ...updates, reviewed_at: new Date().toISOString() };
      writeCollection('kyc', kycDocs);
      return kycDocs[idx];
    }
  },

  // --- PAYMENTS ---
  payments: {
    create(data) {
      const payments = readCollection('payments');
      const newPayment = {
        id: data.id || newEntityId('pay', payments),
        booking_id: data.booking_id,
        amount: data.amount,
        deposit_amount: data.deposit_amount,
        payment_method: data.payment_method,
        account_or_card_last4: data.account_or_card_last4,
        transaction_reference: data.transaction_reference,
        status: data.status || 'completed',
        // 'held' until the trip is completed or the booking is cancelled, then 'refunded'
        deposit_status: data.deposit_status || 'held',
        created_at: new Date().toISOString()
      };
      payments.push(newPayment);
      writeCollection('payments', payments);
      return newPayment;
    },
    findByBookingId(bookingId) {
      const payments = readCollection('payments');
      return payments.filter(p => p.booking_id === bookingId);
    },
    updateByBookingId(bookingId, updates) {
      const payments = readCollection('payments');
      let changed = 0;
      for (let i = 0; i < payments.length; i++) {
        if (payments[i].booking_id === bookingId) {
          payments[i] = { ...payments[i], ...updates };
          changed++;
        }
      }
      if (changed > 0) writeCollection('payments', payments);
      return changed;
    },
    // Apply the same fields to the payments of many bookings in one write
    updateForBookings(bookingIds, updates) {
      const ids = new Set(bookingIds);
      const payments = readCollection('payments');
      let changed = 0;
      for (let i = 0; i < payments.length; i++) {
        if (ids.has(payments[i].booking_id)) {
          payments[i] = { ...payments[i], ...updates };
          changed++;
        }
      }
      if (changed > 0) writeCollection('payments', payments);
      return changed;
    },
    list() {
      return readCollection('payments');
    }
  },

  // --- MAINTENANCE ---
  maintenance: {
    listByCar(carId) {
      const records = readCollection('maintenance');
      return records.filter(r => r.car_id === carId);
    },
    create(data) {
      const records = readCollection('maintenance');
      const newRecord = {
        id: data.id || newEntityId('maint', records),
        car_id: data.car_id,
        service_type: data.service_type,
        cost: parseFloat(data.cost),
        service_date: data.service_date,
        notes: data.notes || '',
        status: data.status || 'completed',
        created_at: new Date().toISOString()
      };
      records.push(newRecord);
      writeCollection('maintenance', records);
      return newRecord;
    },
    list() {
      return readCollection('maintenance');
    }
  },

  // --- NOTIFICATIONS ---
  notifications: {
    create(data) {
      const notifications = readCollection('notifications');
      const newNotif = {
        id: data.id || newEntityId('notif', notifications),
        user_id: data.user_id,
        channel: data.channel || 'ses_email',
        recipient: data.recipient,
        title: data.title,
        body: data.body,
        sent_at: new Date().toISOString()
      };
      notifications.push(newNotif);
      writeCollection('notifications', notifications);
      return newNotif;
    },
    list(filter = {}) {
      let list = readCollection('notifications');
      if (filter.user_id) list = list.filter(n => n.user_id === filter.user_id);
      return list.sort((a, b) => new Date(b.sent_at) - new Date(a.sent_at));
    }
  }
};

module.exports = db;
