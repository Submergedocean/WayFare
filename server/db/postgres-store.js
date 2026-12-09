const crypto = require('crypto');
const { AsyncLocalStorage } = require('async_hooks');
const { Pool, types } = require('pg');
const config = require('../config');

// The PostgreSQL backend of the data layer (used when USE_POSTGRES=true).
// It has the same collections and methods as json-store.js and returns objects of exactly the same shape,
// so the routes cannot tell which store they are talking to. The difference: every method here is async,
// because PostgreSQL answers over a network connection. server/db/index.js wraps both stores the same way.

// ---------------------------------------------------------------------
// 1. Make PostgreSQL values look like the JSON store's values
// ---------------------------------------------------------------------
// DATE (OID 1082): keep the 'YYYY-MM-DD' text. Turning it into a JS Date can shift it by a day across time zones.
types.setTypeParser(1082, value => value);
// NUMERIC (OID 1700): pg returns money as text ("4500.00") so no precision is lost; the app expects numbers.
types.setTypeParser(1700, value => parseFloat(value));
// TIMESTAMPTZ (OID 1184): the app stores and compares ISO strings like '2026-12-09T13:04:00.000Z'.
const parseTimestamp = types.getTypeParser(1184);
types.setTypeParser(1184, value => parseTimestamp(value).toISOString());

// ---------------------------------------------------------------------
// 2. Connection pool (a few open connections that requests take turns using)
// ---------------------------------------------------------------------
// SSL: Amazon RDS requires it; a local PostgreSQL usually does not support it.
// DATABASE_SSL=true or false decides; when it is not set, SSL is used for RDS addresses only.
function sslOption(url) {
  const setting = (process.env.DATABASE_SSL || '').trim().toLowerCase();
  const wantSsl = setting ? setting === 'true' : /\.rds\.amazonaws\.com/i.test(url);
  // rejectUnauthorized: false encrypts the connection without checking RDS's certificate chain.
  // Stricter option: download the RDS CA bundle and pass it as { ca: fs.readFileSync(path) }.
  return wantSsl ? { rejectUnauthorized: false } : false;
}

const pool = new Pool({
  connectionString: config.databaseUrl,
  ssl: sslOption(config.databaseUrl),
  max: parseInt(process.env.DATABASE_POOL_MAX, 10) || 10,
  connectionTimeoutMillis: 10000
});
// An idle connection that drops (e.g. RDS restarts) must not crash the server; the pool replaces it
pool.on('error', err => console.error('PostgreSQL connection error:', err.message));

// ---------------------------------------------------------------------
// 3. Transactions
// ---------------------------------------------------------------------
// server/db/index.js keeps the active transaction in AsyncLocalStorage and hands us a way to read it.
// Inside db.withTransaction(...) every query must run on that transaction's own connection (client);
// outside one, any free connection from the pool will do.
let getContext = () => undefined;
// A short transaction opened by one store method for itself (see atomic below)
const methodTransaction = new AsyncLocalStorage();

function activeClient() {
  const own = methodTransaction.getStore();
  if (own) return own;
  const context = getContext();
  return context && context.active && context.client ? context.client : null;
}

async function query(text, params = []) {
  try {
    return await (activeClient() || pool).query(text, params);
  } catch (err) {
    throw translateError(err);
  }
}

// Methods that need several statements to act as one (delete-then-insert, many updates) run inside the
// current transaction if there is one, otherwise inside a short transaction of their own.
async function atomic(work) {
  if (activeClient()) return work();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await methodTransaction.run(client, work);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw translateError(err);
  } finally {
    client.release();
  }
}

// A database rule broken by a request becomes a clear 409 for the user instead of a crash (500)
function translateError(err) {
  if (err && err.status) return err;
  if (err && err.code === '23P01') { // exclusion constraint: overlapping booking for the same car
    const clean = new Error('This vehicle is already booked for some or all of the selected dates.');
    clean.status = 409;
    clean.cause = err;
    return clean;
  }
  return err;
}

// ---------------------------------------------------------------------
// 4. Rows in, records out
// ---------------------------------------------------------------------
// Columns every JSON record has from the moment it is created (they stay in the object even when null).
// Any other column is only set later by an update, so the JSON store has no such key until then: we leave
// those out while they are NULL (or still at their "never set" default in unsetValues, e.g. archived = false).
// Some app code checks `field !== undefined`, so this matters.
const TABLES = {
  users: {
    table: 'users',
    base: ['id', 'name', 'email', 'password_hash', 'phone', 'role', 'kyc_status', 'created_at', 'updated_at'],
    columns: ['id', 'name', 'email', 'password_hash', 'phone', 'role', 'kyc_status', 'owner_status', 'owner_reviewed_by',
      'token_version', 'password_changed_at', 'created_at', 'updated_at'],
    unsetValues: { token_version: 0 }
  },
  revoked_tokens: {
    table: 'revoked_tokens',
    base: ['jti', 'expires_at'],
    columns: ['jti', 'expires_at']
  },
  kyc: {
    table: 'kyc_documents',
    base: ['id', 'user_id', 'cnic_number', 'license_number', 'cnic_front_path', 'cnic_back_path', 'license_path', 'status',
      'reviewed_by', 'rejection_reason', 'created_at', 'reviewed_at'],
    columns: ['id', 'user_id', 'cnic_number', 'license_number', 'cnic_front_path', 'cnic_back_path', 'license_path', 'status',
      'reviewed_by', 'rejection_reason', 'created_at', 'reviewed_at']
  },
  cars: {
    table: 'cars',
    base: ['id', 'owner_id', 'title', 'make', 'model', 'year', 'category', 'transmission', 'fuel_type', 'seats',
      'luggage_capacity', 'daily_rate', 'security_deposit', 'location_area', 'plate_number', 'image_url', 'features',
      'mileage_limit_km', 'excess_km_rate', 'status', 'total_trips', 'created_at'],
    columns: ['id', 'owner_id', 'title', 'make', 'model', 'year', 'category', 'transmission', 'fuel_type', 'seats',
      'luggage_capacity', 'daily_rate', 'security_deposit', 'location_area', 'plate_number', 'image_url', 'photo_file',
      'features', 'mileage_limit_km', 'excess_km_rate', 'status', 'total_trips', 'archived', 'archived_at', 'archived_by',
      'paused_by_rejection', 'created_at'],
    json: ['features'],
    unsetValues: { archived: false, paused_by_rejection: false }
  },
  bookings: {
    table: 'bookings',
    base: ['id', 'car_id', 'customer_id', 'start_date', 'end_date', 'pickup_location', 'dropoff_location', 'days',
      'daily_rate', 'total_price', 'security_deposit', 'mileage_limit_km', 'excess_km_rate', 'status', 'payment_status',
      'deposit_status', 'idempotency_key', 'special_requests', 'created_at'],
    columns: ['id', 'car_id', 'customer_id', 'start_date', 'end_date', 'pickup_location', 'dropoff_location', 'days',
      'daily_rate', 'total_price', 'security_deposit', 'mileage_limit_km', 'excess_km_rate', 'status', 'payment_status',
      'deposit_status', 'idempotency_key', 'special_requests', 'held_by_overdue', 'paid_at', 'started_at', 'cancelled_at',
      'cancelled_by', 'cancel_reason', 'completed_at', 'returned_on', 'return_recorded_by', 'return_recorded_at',
      'return_notes', 'km_driven', 'allowance_km', 'late_days', 'late_fee', 'excess_km', 'excess_km_charge',
      'damage_charge', 'deposit_deductions', 'deposit_withheld', 'deposit_refund_amount', 'amount_due',
      'deposit_refunded_at', 'created_at'],
    unsetValues: { held_by_overdue: false }
  },
  payments: {
    table: 'payments',
    base: ['id', 'booking_id', 'amount', 'deposit_amount', 'payment_method', 'account_or_card_last4',
      'transaction_reference', 'status', 'deposit_status', 'created_at'],
    columns: ['id', 'booking_id', 'amount', 'deposit_amount', 'payment_method', 'account_or_card_last4',
      'transaction_reference', 'status', 'deposit_status', 'deposit_refund_amount', 'deposit_refunded_at', 'refunded_at',
      'created_at']
  },
  maintenance: {
    table: 'maintenance_records',
    base: ['id', 'car_id', 'service_type', 'cost', 'service_date', 'notes', 'status', 'created_at'],
    columns: ['id', 'car_id', 'service_type', 'cost', 'service_date', 'notes', 'status', 'created_at']
  },
  notifications: {
    table: 'notifications',
    base: ['id', 'user_id', 'channel', 'recipient', 'title', 'body', 'sent_at'],
    columns: ['id', 'user_id', 'channel', 'recipient', 'title', 'body', 'sent_at']
  }
};
for (const spec of Object.values(TABLES)) {
  spec.baseSet = new Set(spec.base);
  spec.columnSet = new Set(spec.columns);
  spec.jsonSet = new Set(spec.json || []);
  spec.unsetValues = spec.unsetValues || {};
}

// System notifications belong to no user: NULL in the database, 'system' in the app (as in the JSON store)
const SYSTEM_USER = 'system';

function toRecord(spec, row) {
  if (!row) return null;
  const record = {};
  for (const column of spec.columns) {
    const value = row[column];
    if (!spec.baseSet.has(column) && (value === null || spec.unsetValues[column] === value)) continue;
    record[column] = value;
  }
  if (spec === TABLES.notifications && record.user_id === null) record.user_id = SYSTEM_USER;
  return record;
}

const toRecords = (spec, rows) => rows.map(row => toRecord(spec, row));

// A value going into the database. undefined means "not set" (NULL), arrays/objects go into JSONB as text.
function toDb(spec, column, value) {
  if (value === undefined) return null;
  // parseInt/parseFloat of a missing value gives NaN; store "no value" so NOT NULL columns refuse it clearly
  if (typeof value === 'number' && Number.isNaN(value)) return null;
  if (spec.jsonSet.has(column)) return JSON.stringify(value ?? []);
  if (spec === TABLES.notifications && column === 'user_id' && value === SYSTEM_USER) return null;
  return value;
}

function checkColumn(spec, column) {
  if (!spec.columnSet.has(column)) {
    // A field the schema does not know would be silently lost; fail loudly so it is added to schema.sql
    throw new Error(`The ${spec.table} table has no column "${column}". Add it to server/db/schema.sql.`);
  }
}

async function insert(spec, record) {
  const columns = Object.keys(record);
  columns.forEach(c => checkColumn(spec, c));
  const values = columns.map(c => toDb(spec, c, record[c]));
  const placeholders = columns.map((_, i) => `$${i + 1}`);
  const { rows } = await query(
    `INSERT INTO ${spec.table} (${columns.join(', ')}) VALUES (${placeholders.join(', ')}) RETURNING *`,
    values
  );
  return toRecord(spec, rows[0]);
}

// UPDATE ... SET only the given fields. Column names come from our own list (never from the user), and every
// value is a $n parameter, so nothing a user types can change the SQL (no SQL injection).
async function updateWhere(spec, updates, whereSql, whereParams) {
  const columns = Object.keys(updates);
  columns.forEach(c => checkColumn(spec, c));
  const offset = whereParams.length;
  const setSql = columns.map((c, i) => `${c} = $${offset + i + 1}`);
  const values = columns.map(c => toDb(spec, c, updates[c]));
  if (setSql.length === 0) {
    return query(`SELECT * FROM ${spec.table} WHERE ${whereSql} ORDER BY row_order`, whereParams);
  }
  return query(
    `UPDATE ${spec.table} SET ${setSql.join(', ')} WHERE ${whereSql} RETURNING *`,
    [...whereParams, ...values]
  );
}

async function updateById(spec, id, updates) {
  const { rows } = await updateWhere(spec, updates, 'id = $1', [id]);
  return toRecord(spec, rows[0]);
}

async function findOne(spec, whereSql, params) {
  const { rows } = await query(`SELECT * FROM ${spec.table} WHERE ${whereSql} LIMIT 1`, params);
  return toRecord(spec, rows[0]);
}

// ---------------------------------------------------------------------
// 5. IDs in the same formats as the JSON store
// ---------------------------------------------------------------------
async function idIsFree(spec, id) {
  const { rows } = await query(`SELECT 1 FROM ${spec.table} WHERE id = $1`, [id]);
  return rows.length === 0;
}

// <prefix>_<16 hex chars>, e.g. car_9f2c4b1a7d3e8f60
async function newEntityId(spec, prefix) {
  for (;;) {
    const id = `${prefix}_${crypto.randomBytes(8).toString('hex')}`;
    if (await idIsFree(spec, id)) return id;
  }
}

// Booking references like WF-7K2M9QXD: 8 characters from a 31-symbol alphabet (no 0/O/1/I/L)
const BOOKING_ID_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
async function newBookingId() {
  for (;;) {
    let suffix = '';
    for (let i = 0; i < 8; i++) {
      suffix += BOOKING_ID_ALPHABET[crypto.randomInt(0, BOOKING_ID_ALPHABET.length)];
    }
    const id = `WF-${suffix}`;
    if (await idIsFree(TABLES.bookings, id)) return id;
  }
}

// ---------------------------------------------------------------------
// 6. The store: same collections and methods as json-store.js
// ---------------------------------------------------------------------
const nowIso = () => new Date().toISOString();

const db = {
  // Called once by server/db/index.js so queries can find the active transaction
  _useContext(getter) {
    getContext = getter;
  },

  // BEGIN / COMMIT / ROLLBACK for db.withTransaction: one connection for the whole transaction
  async _beginTransaction(context) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
    } catch (err) {
      client.release();
      throw err;
    }
    context.client = client;
  },

  async _commitTransaction(context) {
    const client = context.client;
    if (!client) return;
    try {
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw translateError(err);
    } finally {
      context.client = null;
      client.release();
    }
  },

  async _rollbackTransaction(context) {
    const client = context.client;
    if (!client) return;
    try {
      await client.query('ROLLBACK');
    } catch (err) {
      console.error('Transaction rollback failed:', err.message);
    } finally {
      context.client = null;
      client.release();
    }
  },

  // Is the database reachable? (SELECT 1)
  async _ping() {
    await pool.query('SELECT 1');
    return true;
  },

  // Close every connection (end of the seed script, tests, server shutdown)
  async _close() {
    await pool.end();
  },

  // Empty every table (used by the seed script so re-seeding never duplicates records)
  async resetAll() {
    await query(`TRUNCATE ${Object.values(TABLES).map(t => t.table).join(', ')} RESTART IDENTITY CASCADE`);
  },

  // --- USERS ---
  users: {
    async findById(id) {
      return findOne(TABLES.users, 'id = $1', [id]);
    },
    async findByEmail(email) {
      const target = email.toLowerCase().trim();
      return findOne(TABLES.users, 'LOWER(email) = $1', [target]);
    },
    async create(userData) {
      return insert(TABLES.users, {
        id: userData.id || await newEntityId(TABLES.users, 'usr'),
        name: userData.name,
        email: userData.email.toLowerCase().trim(),
        password_hash: userData.password_hash,
        phone: userData.phone,
        role: userData.role || 'customer',
        kyc_status: userData.kyc_status || 'not_submitted',
        ...(userData.owner_status ? { owner_status: userData.owner_status } : {}),
        created_at: nowIso(),
        updated_at: nowIso()
      });
    },
    async update(id, updates) {
      return updateById(TABLES.users, id, { ...updates, updated_at: nowIso() });
    },
    async list(filter = {}) {
      const where = [];
      const params = [];
      if (filter.role) { params.push(filter.role); where.push(`role::text = $${params.length}`); }
      if (filter.kyc_status) { params.push(filter.kyc_status); where.push(`kyc_status::text = $${params.length}`); }
      const { rows } = await query(
        `SELECT * FROM users ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY row_order`, params);
      return toRecords(TABLES.users, rows);
    }
  },

  // --- SIGNED-OUT SESSIONS ---
  revokedTokens: {
    async add(jti, expiresAt) {
      await atomic(async () => {
        // Drop entries whose token would have expired anyway, then remember this one
        await query('DELETE FROM revoked_tokens WHERE expires_at <= $1', [nowIso()]);
        await query('INSERT INTO revoked_tokens (jti, expires_at) VALUES ($1, $2) ON CONFLICT (jti) DO NOTHING', [jti, expiresAt]);
      });
    },
    async has(jti) {
      const { rows } = await query('SELECT 1 FROM revoked_tokens WHERE jti = $1 AND expires_at > $2', [jti, nowIso()]);
      return rows.length > 0;
    }
  },

  // --- CARS ---
  cars: {
    // Every filter the JSON store applies in JavaScript, written as a WHERE condition
    async list(filters = {}) {
      const where = [];
      const params = [];
      const add = (value, sql) => { params.push(value); where.push(sql.replace(/\?/g, `$${params.length}`)); };

      // Removed (archived) cars stay in storage for booking history but are hidden unless asked for
      if (!filters.includeArchived) where.push('NOT archived');
      if (filters.category && filters.category !== 'All') add(filters.category.toLowerCase(), 'LOWER(category::text) = ?');
      if (filters.transmission && filters.transmission !== 'All') add(filters.transmission.toLowerCase(), 'LOWER(transmission::text) = ?');
      if (filters.status) add(filters.status, 'status::text = ?');
      if (filters.owner_id) add(filters.owner_id, 'owner_id = ?');
      // "contains" text searches use POSITION, not LIKE, so % and _ typed by a user are plain characters
      if (filters.location_area && filters.location_area !== 'All') {
        add(filters.location_area.toLowerCase(), 'POSITION(? IN LOWER(location_area)) > 0');
      }
      if (filters.max_price) {
        const max = Number(filters.max_price);
        if (Number.isNaN(max)) return []; // the JSON store's comparison with NaN matches nothing
        add(max, 'daily_rate <= ?');
      }
      if (filters.min_seats) {
        const min = Number(filters.min_seats);
        if (Number.isNaN(min)) return [];
        add(min, 'seats >= ?');
      }
      if (filters.search) {
        add(filters.search.toLowerCase(),
          '(POSITION(? IN LOWER(title)) > 0 OR POSITION(? IN LOWER(make)) > 0 OR POSITION(? IN LOWER(model)) > 0 OR POSITION(? IN LOWER(location_area)) > 0)');
      }
      const { rows } = await query(
        `SELECT * FROM cars ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY row_order`, params);
      return toRecords(TABLES.cars, rows);
    },
    async findById(id) {
      return findOne(TABLES.cars, 'id = $1', [id]);
    },
    async create(carData) {
      return insert(TABLES.cars, {
        id: carData.id || await newEntityId(TABLES.cars, 'car'),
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
        created_at: nowIso()
      });
    },
    async update(id, updates) {
      return updateById(TABLES.cars, id, updates);
    },
    // Apply many updates together: Map of car id -> fields
    async applyUpdates(updatesById) {
      await atomic(async () => {
        for (const [id, updates] of updatesById) {
          await updateById(TABLES.cars, id, updates);
        }
      });
    },
    async delete(id) {
      await query('DELETE FROM cars WHERE id = $1', [id]);
      return true;
    }
  },

  // --- BOOKINGS (overlap rules live in BookingEngine.blockingBookings; the exclusion constraint is the backstop) ---
  bookings: {
    async create(data) {
      return insert(TABLES.bookings, {
        id: data.id || await newBookingId(),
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
        created_at: nowIso()
      });
    },
    async findById(id) {
      return findOne(TABLES.bookings, 'id = $1', [id]);
    },
    // Newest first; bookings made in the same millisecond keep the order they were added in
    async list(filter = {}) {
      const where = [];
      const params = [];
      if (filter.customer_id) { params.push(filter.customer_id); where.push(`customer_id = $${params.length}`); }
      if (filter.car_id) { params.push(filter.car_id); where.push(`car_id = $${params.length}`); }
      if (filter.status) { params.push(filter.status); where.push(`status::text = $${params.length}`); }
      const { rows } = await query(
        `SELECT * FROM bookings ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY created_at DESC, row_order`, params);
      return toRecords(TABLES.bookings, rows);
    },
    async update(id, updates) {
      return updateById(TABLES.bookings, id, updates);
    },
    // Apply many updates together: Map of booking id -> fields
    async applyUpdates(updatesById) {
      await atomic(async () => {
        for (const [id, updates] of updatesById) {
          await updateById(TABLES.bookings, id, updates);
        }
      });
    }
  },

  // --- KYC DOCUMENTS ---
  kyc: {
    async create(data) {
      // A resubmission replaces the user's earlier document (one document per user)
      return atomic(async () => {
        await query('DELETE FROM kyc_documents WHERE user_id = $1', [data.user_id]);
        return insert(TABLES.kyc, {
          id: data.id || await newEntityId(TABLES.kyc, 'kyc'),
          user_id: data.user_id,
          cnic_number: data.cnic_number,
          license_number: data.license_number,
          cnic_front_path: data.cnic_front_path,
          cnic_back_path: data.cnic_back_path,
          license_path: data.license_path,
          status: data.status || 'pending',
          reviewed_by: null,
          rejection_reason: null,
          created_at: nowIso(),
          reviewed_at: null
        });
      });
    },
    async findByUserId(userId) {
      return findOne(TABLES.kyc, 'user_id = $1', [userId]);
    },
    async findById(id) {
      return findOne(TABLES.kyc, 'id = $1', [id]);
    },
    // Records holding this CNIC (stored as XXXXX-XXXXXXX-X), used to stop one identity verifying several accounts
    async findByCnic(cnicNumber) {
      const { rows } = await query('SELECT * FROM kyc_documents WHERE cnic_number = $1 ORDER BY row_order', [cnicNumber]);
      return toRecords(TABLES.kyc, rows);
    },
    async list(filter = {}) {
      const params = [];
      let where = '';
      if (filter.status) { params.push(filter.status); where = 'WHERE status::text = $1'; }
      const { rows } = await query(`SELECT * FROM kyc_documents ${where} ORDER BY created_at DESC, row_order`, params);
      return toRecords(TABLES.kyc, rows);
    },
    async update(id, updates) {
      return updateById(TABLES.kyc, id, { ...updates, reviewed_at: nowIso() });
    }
  },

  // --- PAYMENTS ---
  payments: {
    async create(data) {
      return insert(TABLES.payments, {
        id: data.id || await newEntityId(TABLES.payments, 'pay'),
        booking_id: data.booking_id,
        amount: data.amount,
        deposit_amount: data.deposit_amount,
        payment_method: data.payment_method,
        account_or_card_last4: data.account_or_card_last4,
        transaction_reference: data.transaction_reference,
        status: data.status || 'completed',
        // 'held' until the trip is completed or the booking is cancelled, then 'refunded'
        deposit_status: data.deposit_status || 'held',
        created_at: nowIso()
      });
    },
    async findByBookingId(bookingId) {
      const { rows } = await query('SELECT * FROM payments WHERE booking_id = $1 ORDER BY row_order', [bookingId]);
      return toRecords(TABLES.payments, rows);
    },
    // Returns how many payments changed, like the JSON store
    async updateByBookingId(bookingId, updates) {
      const { rowCount } = await updateWhere(TABLES.payments, updates, 'booking_id = $1', [bookingId]);
      return rowCount;
    },
    // Apply the same fields to the payments of many bookings at once
    async updateForBookings(bookingIds, updates) {
      const ids = [...new Set(bookingIds)];
      if (ids.length === 0) return 0;
      const { rowCount } = await updateWhere(TABLES.payments, updates, 'booking_id = ANY($1::varchar[])', [ids]);
      return rowCount;
    },
    async list() {
      const { rows } = await query('SELECT * FROM payments ORDER BY row_order');
      return toRecords(TABLES.payments, rows);
    }
  },

  // --- MAINTENANCE ---
  maintenance: {
    async listByCar(carId) {
      const { rows } = await query('SELECT * FROM maintenance_records WHERE car_id = $1 ORDER BY row_order', [carId]);
      return toRecords(TABLES.maintenance, rows);
    },
    async create(data) {
      return insert(TABLES.maintenance, {
        id: data.id || await newEntityId(TABLES.maintenance, 'maint'),
        car_id: data.car_id,
        service_type: data.service_type,
        cost: parseFloat(data.cost),
        service_date: data.service_date,
        notes: data.notes || '',
        status: data.status || 'completed',
        created_at: nowIso()
      });
    },
    async list() {
      const { rows } = await query('SELECT * FROM maintenance_records ORDER BY row_order');
      return toRecords(TABLES.maintenance, rows);
    }
  },

  // --- NOTIFICATIONS ---
  notifications: {
    async create(data) {
      return insert(TABLES.notifications, {
        id: data.id || await newEntityId(TABLES.notifications, 'notif'),
        user_id: data.user_id,
        channel: data.channel || 'ses_email',
        recipient: data.recipient,
        title: data.title,
        body: data.body,
        sent_at: nowIso()
      });
    },
    // Newest first
    async list(filter = {}) {
      let where = '';
      const params = [];
      if (filter.user_id === SYSTEM_USER) {
        where = 'WHERE user_id IS NULL';
      } else if (filter.user_id) {
        params.push(filter.user_id);
        where = 'WHERE user_id = $1';
      }
      const { rows } = await query(`SELECT * FROM notifications ${where} ORDER BY sent_at DESC, row_order`, params);
      return toRecords(TABLES.notifications, rows);
    }
  }
};

// Exported for the migration script, which copies JSON records into these same tables
db._tables = TABLES;
db._pool = pool;
db._toDb = toDb;

module.exports = db;
