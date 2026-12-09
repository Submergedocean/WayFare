// WayFare API integration tests.
// Runs against a throwaway database and upload folder in the OS temp directory, freshly seeded on every run,
// so the real data in server/db/data is never touched and results are the same every time.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const REAL_DATA_DIR = path.join(__dirname, '..', 'server', 'db', 'data');
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wayfare-test-'));

// `npm test` uses the JSON store; `npm run test:pg` runs the same checks against PostgreSQL.
// PostgreSQL mode uses TEST_DATABASE_URL, a separate database that is wiped on every run (never the real one).
const PG_MODE = process.argv.includes('--pg');
require('dotenv').config();
if (PG_MODE) {
  const testUrl = process.env.TEST_DATABASE_URL;
  if (!testUrl) {
    console.error('❌ npm run test:pg needs TEST_DATABASE_URL in .env (a separate test database; it is wiped on every run).');
    process.exit(1);
  }
  if (process.env.DATABASE_URL && testUrl === process.env.DATABASE_URL) {
    console.error('❌ TEST_DATABASE_URL must not be the same database as DATABASE_URL: the tests wipe it.');
    process.exit(1);
  }
  process.env.DATABASE_URL = testUrl;
}
// Set explicitly so a USE_POSTGRES=true in .env can never point plain `npm test` at a real database
process.env.USE_POSTGRES = PG_MODE ? 'true' : 'false';

// Must be set before any server module is loaded, because config is read at require time
process.env.NODE_ENV = 'test';
process.env.DATA_DIR = path.join(tempRoot, 'data');
process.env.UPLOAD_DIR = path.join(tempRoot, 'uploads');
process.env.DEMO_MODE = 'true';
process.env.HOST = ''; // ignore any HOST in a local .env so the default can be checked (SEC-16)

const { app } = require('../server/index');
const { seedDatabase } = require('../server/db/seed');
const db = require('../server/db');

let baseUrl;

async function request(method, urlPath, { body, token, form, headers: extraHeaders = {} } = {}) {
  const headers = { ...extraHeaders };
  if (token) headers.Authorization = `Bearer ${token}`;
  let payload;
  if (form) {
    payload = form;
  } else if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }

  const res = await fetch(baseUrl + urlPath, { method, headers, body: payload });
  const type = res.headers.get('content-type') || '';
  const data = type.includes('application/json') ? await res.json() : await res.text();
  return { status: res.status, body: data, headers: res.headers };
}

// YYYY-MM-DD for today + n days, so booking tests never fall into the past
function daysFromNow(n) {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

// Fingerprint of the real data files, to prove the suite never writes to them
function fingerprintRealData() {
  if (!fs.existsSync(REAL_DATA_DIR)) return '';
  const hash = crypto.createHash('sha256');
  for (const name of fs.readdirSync(REAL_DATA_DIR).sort()) {
    hash.update(name);
    hash.update(fs.readFileSync(path.join(REAL_DATA_DIR, name)));
  }
  return hash.digest('hex');
}

const PNG_1x1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

function kycForm(fileBuffer, { cnic = '42101-7654321-3', license = 'DL-KHI-55555', name = 'scan.png' } = {}) {
  const form = new FormData();
  form.append('cnic_number', cnic);
  form.append('license_number', license);
  for (const field of ['cnic_front', 'cnic_back', 'license_doc']) {
    form.append(field, new Blob([fileBuffer], { type: 'image/png' }), name);
  }
  return form;
}

const countKycFiles = () => {
  const dir = path.join(process.env.UPLOAD_DIR, 'kyc');
  return fs.existsSync(dir) ? fs.readdirSync(dir).length : 0;
};

async function runTests() {
  console.log('========================================================');
  console.log('🧪 Starting WayFare Automated Test Suite');
  console.log(`   Isolated test data: ${tempRoot}`);
  console.log(`   Data store: ${PG_MODE ? 'PostgreSQL (TEST_DATABASE_URL)' : 'JSON files'}`);
  console.log('========================================================');

  const realDataBefore = fingerprintRealData();
  let failed = 0;
  let passed = 0;

  function assert(condition, testName) {
    if (condition) {
      console.log(`  ✓ PASS: ${testName}`);
      passed++;
    } else {
      console.error(`  ✗ FAIL: ${testName}`);
      failed++;
    }
  }

  const quiet = () => {};
  await seedDatabase({ log: quiet });
  await seedDatabase({ log: quiet });
  const testServer = app.listen(0); // random free port, so tests never clash with a running dev server
  await new Promise(resolve => testServer.once('listening', resolve));
  baseUrl = `http://localhost:${testServer.address().port}`;

  try {
    // 0. Seed script
    assert((await db.users.list()).length === 4 && (await db.cars.list()).length === 8, 'Seeding twice leaves exactly 4 users and 8 cars (no duplicates)');

    // 1. Health check
    const health = await request('GET', '/api/health');
    assert(health.status === 200 && health.body.status === 'healthy', 'Health check returns 200 and healthy status');

    // 2. Authentication
    const customerLogin = await request('POST', '/api/auth/login', { body: { email: 'ahsan@wayfare.pk', password: 'password123' } });
    assert(customerLogin.status === 200 && customerLogin.body.token, 'Customer login succeeds with JWT');
    const customerToken = customerLogin.body.token;

    const ownerLogin = await request('POST', '/api/auth/login', { body: { email: 'owner@karachimotors.pk', password: 'password123' } });
    assert(ownerLogin.status === 200 && ownerLogin.body.user.role === 'owner', 'Owner login succeeds with role "owner"');
    const ownerToken = ownerLogin.body.token;

    const adminLogin = await request('POST', '/api/auth/login', { body: { email: 'admin@wayfare.pk', password: 'password123' } });
    assert(adminLogin.status === 200 && adminLogin.body.user.role === 'admin', 'Admin login succeeds with role "admin"');
    const adminToken = adminLogin.body.token;

    // 3. Cars API
    const carsList = await request('GET', '/api/cars');
    assert(carsList.status === 200 && Array.isArray(carsList.body.cars) && carsList.body.cars.length > 0, 'Cars catalog returns vehicle list');

    const filtered = await request('GET', '/api/cars?category=SUV');
    assert(filtered.status === 200 && filtered.body.cars.length > 0 && filtered.body.cars.every(c => c.category === 'SUV'), 'Cars filter by category "SUV" works');

    // 4. Availability Check
    const targetCar = carsList.body.cars[0];
    const start = daysFromNow(30);
    const end = daysFromNow(33);
    const avail = await request('GET', `/api/cars/${targetCar.id}/availability?start_date=${start}&end_date=${end}`);
    assert(avail.status === 200 && avail.body.available === true, 'Future date range availability returns true');

    // 5. Booking Creation
    const bookingRes = await request('POST', '/api/bookings', {
      token: customerToken,
      body: {
        car_id: targetCar.id,
        start_date: start,
        end_date: end,
        pickup_location: 'DHA Phase 6, Karachi',
        dropoff_location: 'DHA Phase 6, Karachi',
        payment_method: 'jazzcash',
        account_last4: '1234'
      }
    });
    assert(bookingRes.status === 201 && bookingRes.body.booking.id, 'Booking created and confirmed successfully');

    // 6. Concurrency / Double-booking Conflict Check
    const doubleBookingRes = await request('POST', '/api/bookings', {
      token: customerToken,
      body: {
        car_id: targetCar.id,
        start_date: daysFromNow(31), // overlaps the booking above
        end_date: daysFromNow(34),
        pickup_location: 'DHA Phase 6, Karachi',
        payment_method: 'jazzcash',
        account_last4: '1234'
      }
    });
    assert(doubleBookingRes.status === 409, 'Overlapping booking correctly rejected with HTTP 409 Conflict (Double booking prevented)');

    // 7. AI Assistant Chat
    const aiRes = await request('POST', '/api/ai/chat', { body: { message: 'Need a cheap economical car for university commute under 5000 PKR' } });
    assert(aiRes.status === 200 && aiRes.body.data.message.includes('Alto'), 'AI Assistant recommends Alto for university commute');

    // 8. Fleet Owner Portal
    const fleetCars = await request('GET', '/api/fleet/my-cars', { token: ownerToken });
    assert(fleetCars.status === 200 && fleetCars.body.cars.length > 0, 'Fleet owner can view their vehicles and revenue');

    const analytics = await request('GET', '/api/fleet/analytics', { token: ownerToken });
    assert(analytics.status === 200 && analytics.body.analytics.total_vehicles > 0, 'Owner analytics calculates fleet utilization and revenue');

    // 9. Admin Overview
    const adminOverview = await request('GET', '/api/admin/overview', { token: adminToken });
    assert(adminOverview.status === 200 && adminOverview.body.stats.total_users > 0, 'Admin can view platform-wide overview metrics');

    // 10. Admin KYC Queue
    const kycQueue = await request('GET', '/api/admin/kyc-queue', { token: adminToken });
    assert(kycQueue.status === 200 && Array.isArray(kycQueue.body.queue), 'Admin can view pending KYC verification queue');

    // 11. Security regressions (see docs/CLAUDE_REVIEW_AND_CHANGELOG.md)
    const forged = require('jsonwebtoken').sign({ id: 'usr_admin_01' }, 'wayfare_super_secret_jwt_key_change_in_production_2026');
    const forgedRes = await request('GET', '/api/admin/overview', { token: forged });
    assert(forgedRes.status === 403, 'SEC-03: token signed with the old example secret is rejected');

    const demoLogin = await request('POST', '/api/auth/demo-login', { body: { role: 'owner' } });
    const badRole = await request('POST', '/api/auth/demo-login', { body: { role: '__proto__' } });
    assert(demoLogin.status === 200 && demoLogin.body.user.role === 'owner' && badRole.status === 400, 'SEC-02: demo login works by role and rejects unknown roles');

    const newOwner = await request('POST', '/api/auth/register', {
      body: { name: 'Test Fleet Co', email: 'testfleet@test.local', password: 'secret123', phone: '+92 300 1111111', role: 'owner' }
    });
    const carBody = { title: 'Honda City Aspire 1.5', make: 'Honda', model: 'City', year: 2021, daily_rate: 6500, plate_number: 'TST-001', location_area: 'Clifton, Karachi' };
    const pendingCar = await request('POST', '/api/fleet/cars', { token: newOwner.body.token, body: carBody });
    assert(newOwner.body.user.owner_status === 'pending' && pendingCar.status === 403, 'SEC-04: new owner is pending and cannot list cars');

    const approve = await request('POST', '/api/admin/owner-review', { token: adminToken, body: { user_id: newOwner.body.user.id, action: 'approve' } });
    const approvedCar = await request('POST', '/api/fleet/cars', { token: newOwner.body.token, body: carBody });
    assert(approve.status === 200 && approvedCar.status === 201, 'SEC-04: owner can list cars after admin approval');

    const htmlTitle = await request('POST', '/api/fleet/cars', { token: ownerToken, body: { ...carBody, plate_number: 'TST-002', title: '<img src=x onerror=alert(1)>' } });
    const badStatus = await request('PUT', `/api/fleet/cars/${approvedCar.body.car.id}`, { token: newOwner.body.token, body: { status: 'hacked' } });
    const badRate = await request('PUT', `/api/fleet/cars/${approvedCar.body.car.id}`, { token: newOwner.body.token, body: { daily_rate: 'abc' } });
    assert(htmlTitle.status === 400 && badStatus.status === 400 && badRate.status === 400, 'SEC-05: HTML titles, unknown statuses and text prices are rejected');

    const kycUser = await request('POST', '/api/auth/register', {
      body: { name: 'KYC Tester', email: 'kyctester@test.local', password: 'secret123', phone: '+92 300 2222222' }
    });
    const fakeUpload = await request('POST', '/api/kyc/upload', { token: kycUser.body.token, form: kycForm(Buffer.from('<html><script>alert(1)</script></html>')) });
    await new Promise(resolve => setTimeout(resolve, 100)); // rejected files are deleted asynchronously
    assert(fakeUpload.status === 400 && countKycFiles() === 0, 'SEC-06/SEC-10: fake image rejected and its files deleted');

    const realUpload = await request('POST', '/api/kyc/upload', { token: kycUser.body.token, form: kycForm(PNG_1x1) });
    const docId = realUpload.body.kyc && realUpload.body.kyc.id;
    const adminDoc = await request('GET', `/api/kyc/document/${docId}/front`, { token: adminToken });
    const strangerDoc = await request('GET', `/api/kyc/document/${docId}/front`, { token: ownerToken });
    assert(
      realUpload.status === 201 && adminDoc.status === 200 && adminDoc.headers.get('cache-control').includes('no-store') && strangerDoc.status === 403,
      'SEC-06: real image accepted; admin can view it (no-store), other users cannot'
    );

    // 12. Karachi calendar dates (BUG-05)
    const { todayInKarachi } = require('../server/services/dates');
    assert(
      todayInKarachi(new Date('2026-10-15T18:59:00Z')) === '2026-10-15' && todayInKarachi(new Date('2026-10-15T19:00:00Z')) === '2026-10-16',
      'BUG-05: "today" follows the Karachi calendar (midnight PKT = 19:00 UTC)'
    );
    const karachiDay = n => {
      const d = new Date(`${todayInKarachi()}T00:00:00Z`);
      d.setUTCDate(d.getUTCDate() + n);
      return d.toISOString().slice(0, 10);
    };
    const [, sameDayCar, cancelCar] = carsList.body.cars;
    const pastAvail = await request('GET', `/api/cars/${sameDayCar.id}/availability?start_date=${karachiDay(-1)}&end_date=${karachiDay(1)}`);
    const impossibleAvail = await request('GET', `/api/cars/${sameDayCar.id}/availability?start_date=2026-02-31&end_date=2026-03-02`);
    assert(pastAvail.status === 400 && impossibleAvail.status === 400, 'BUG-05: yesterday (Karachi) and impossible dates are rejected');

    const bookingBody = (car, from, to) => ({ car_id: car.id, start_date: karachiDay(from), end_date: karachiDay(to), payment_method: 'card', account_last4: '4242' });
    const sameDay = await request('POST', '/api/bookings', { token: customerToken, body: bookingBody(sameDayCar, 0, 2) });
    assert(sameDay.status === 201 && sameDay.body.booking.status === 'active', 'BUG-05: a booking starting today (Karachi) is accepted and is on trip straight away');

    // 13. Cancellation rules (BUG-04)
    const customerCancelToday = await request('POST', `/api/bookings/${sameDay.body.booking.id}/cancel`, { token: customerToken });
    const adminCancelToday = await request('POST', `/api/bookings/${sameDay.body.booking.id}/cancel`, { token: adminToken });
    assert(customerCancelToday.status === 400 && adminCancelToday.status === 200, 'BUG-04: customer cannot cancel on pickup day; admin can');

    const tripsBefore = (await db.cars.findById(cancelCar.id)).total_trips;
    const futureBooking = await request('POST', '/api/bookings', { token: customerToken, body: bookingBody(cancelCar, 40, 42) });
    const cancelFuture = await request('POST', `/api/bookings/${futureBooking.body.booking.id}/cancel`, { token: customerToken });
    const refundedPayments = await db.payments.findByBookingId(futureBooking.body.booking.id);
    assert(
      cancelFuture.status === 200 && cancelFuture.body.booking.payment_status === 'refunded' &&
      refundedPayments.length > 0 && refundedPayments.every(p => p.status === 'refunded') &&
      (await db.cars.findById(cancelCar.id)).total_trips === tripsBefore,
      'BUG-04: cancelling a future booking refunds the payment record and restores the trip count'
    );

    // 14. Removing a vehicle (BUG-03)
    const blockingBooking = await request('POST', '/api/bookings', { token: customerToken, body: bookingBody(cancelCar, 50, 52) });
    const strangerDelete = await request('DELETE', `/api/fleet/cars/${cancelCar.id}`, { token: newOwner.body.token });
    const blockedDelete = await request('DELETE', `/api/fleet/cars/${cancelCar.id}`, { token: ownerToken });
    assert(strangerDelete.status === 403 && blockedDelete.status === 409, 'BUG-03: other owners get 403; a car with upcoming bookings cannot be removed (409)');

    await request('POST', `/api/bookings/${blockingBooking.body.booking.id}/cancel`, { token: customerToken });
    const okDelete = await request('DELETE', `/api/fleet/cars/${cancelCar.id}`, { token: ownerToken });
    const catalogAfter = await request('GET', '/api/cars');
    const ownerCarsAfter = await request('GET', '/api/fleet/my-cars', { token: ownerToken });
    const availAfter = await request('GET', `/api/cars/${cancelCar.id}/availability?start_date=${karachiDay(60)}&end_date=${karachiDay(61)}`);
    const deleteAgain = await request('DELETE', `/api/fleet/cars/${cancelCar.id}`, { token: ownerToken });
    assert(
      okDelete.status === 200 &&
      !catalogAfter.body.cars.some(c => c.id === cancelCar.id) &&
      !ownerCarsAfter.body.cars.some(c => c.id === cancelCar.id) &&
      availAfter.body.available === false &&
      deleteAgain.status === 404 &&
      (await db.bookings.list({ car_id: cancelCar.id })).length >= 2,
      'BUG-03: removed car disappears from catalog and fleet, cannot be booked, and its booking history is kept'
    );

    // 15. Admin sees the whole platform in the Owner Hub (BUG-06)
    const adminAnalytics = await request('GET', '/api/fleet/analytics', { token: adminToken });
    const overviewNow = await request('GET', '/api/admin/overview', { token: adminToken });
    const adminMaintenance = await request('GET', '/api/fleet/maintenance', { token: adminToken });
    assert(
      adminAnalytics.body.analytics.scope === 'platform' &&
      adminAnalytics.body.analytics.total_vehicles === overviewNow.body.stats.total_vehicles &&
      adminAnalytics.body.analytics.total_vehicles > 0 &&
      adminMaintenance.body.records.length === (await db.maintenance.list()).length,
      'BUG-06: admin fleet analytics and service log cover the whole platform'
    );

    // 16. Final local release: walkthrough fixes (BUG-09 to BUG-18, UX-01 to UX-16) and remaining hardening
    const healthNow = await request('GET', '/api/health');
    const csp = healthNow.headers.get('content-security-policy') || '';
    assert(
      Object.keys(healthNow.body).sort().join(',') === 'status,timestamp' && csp.includes("script-src 'self'") && !healthNow.headers.get('x-powered-by'),
      'SEC-08/SEC-12: strict CSP header, no X-Powered-By, health check reveals no configuration'
    );

    const badDates = await Promise.all([
      request('GET', `/api/cars?start_date=${karachiDay(-3)}&end_date=${karachiDay(-1)}`),
      request('GET', `/api/cars?start_date=${karachiDay(5)}&end_date=${karachiDay(3)}`),
      request('GET', '/api/cars?start_date=garbage&end_date=2026-99-99'),
      request('GET', `/api/cars?start_date=${karachiDay(5)}`)
    ]);
    assert(badDates.every(r => r.status === 400), 'BUG-12: catalog rejects past, reversed, invalid and half-filled date ranges');

    const noPayment = await request('POST', '/api/bookings', { token: customerToken, body: { car_id: sameDayCar.id, start_date: karachiDay(70), end_date: karachiDay(71) } });
    const badLast4 = await request('POST', '/api/bookings', { token: customerToken, body: { ...bookingBody(sameDayCar, 70, 71), account_last4: '12' } });
    assert(noPayment.status === 400 && badLast4.status === 400, 'UX-08: bookings need a real payment method and the last 4 digits');

    const freshBooking = await request('POST', '/api/bookings', { token: customerToken, body: bookingBody(sameDayCar, 80, 81), headers: { 'Idempotency-Key': 'test-fresh-booking-0001' } });
    assert(/^WF-[2-9A-HJKMNP-Z]{8}$/.test(freshBooking.body.booking && freshBooking.body.booking.id), 'AWS-04: booking references are long random IDs (e.g. WF-7K2M9QXD)');

    // Lifecycle: trips become active on the pickup day; only a recorded return completes them (BUG-26)
    const BookingEngine = require('../server/services/bookingEngine');
    const [pastCar, liveCar] = [carsList.body.cars[3], carsList.body.cars[4]];
    const pastTrip = await db.bookings.create({ car_id: pastCar.id, customer_id: 'usr_customer_01', start_date: karachiDay(-6), end_date: karachiDay(-4), pickup_location: 'x', dropoff_location: 'x', days: 3, daily_rate: 1000, total_price: 3000, security_deposit: 5000, status: 'confirmed' });
    const liveTrip = await db.bookings.create({ car_id: liveCar.id, customer_id: 'usr_customer_01', start_date: karachiDay(-1), end_date: karachiDay(1), pickup_location: 'x', dropoff_location: 'x', days: 3, daily_rate: 1000, total_price: 3000, security_deposit: 5000, status: 'confirmed' });
    // The status refresh on the past trip's pickup day starts it; today's refresh starts the live one. (A booking whose
    // whole period passes with no refresh at all is cancelled instead: see BUG-40.)
    await BookingEngine.refreshStatuses(karachiDay(-6));
    await BookingEngine.refreshStatuses();
    const pastBeforeReturn = await db.bookings.findById(pastTrip.id);
    const tripsBeforeReturn = (await db.cars.findById(pastCar.id)).total_trips;
    await BookingEngine.recordReturn({ bookingId: pastTrip.id, recordedBy: 'usr_owner_01', returnedOn: karachiDay(-4) });
    assert(
      pastBeforeReturn.status === 'active' && BookingEngine.isOverdue(pastBeforeReturn) && tripsBeforeReturn === 0 &&
      (await db.bookings.findById(liveTrip.id)).status === 'active' &&
      (await db.bookings.findById(pastTrip.id)).status === 'completed' && (await db.cars.findById(pastCar.id)).total_trips === 1,
      'BUG-10/BUG-26: trips start on the pickup day and stay active (overdue) until the return is recorded; then they complete and count'
    );

    const lifecycleStats = (await request('GET', '/api/fleet/analytics', { token: ownerToken })).body.analytics;
    const overviewLater = (await request('GET', '/api/admin/overview', { token: adminToken })).body.stats;
    assert(
      lifecycleStats.active_trips >= 1 && typeof lifecycleStats.upcoming_revenue_pkr === 'number' && lifecycleStats.fleet_utilization_percent > 0 &&
      overviewLater.active_bookings >= 1 && typeof overviewLater.upcoming_bookings === 'number',
      'BUG-17/UX-16: stats separate trips on the road from upcoming ones; utilization uses booked days'
    );

    const ownerBookings = await request('GET', '/api/fleet/bookings', { token: ownerToken });
    const firstOwnerBooking = ownerBookings.body.bookings[0];
    assert(
      ownerBookings.status === 200 && firstOwnerBooking && firstOwnerBooking.customer_name && 'transaction_reference' in firstOwnerBooking,
      'BUG-11: owners get their bookings with customer and payment details'
    );

    const editSeats = await request('PUT', `/api/fleet/cars/${approvedCar.body.car.id}`, { token: newOwner.body.token, body: { seats: 7, fuel_type: 'Diesel' } });
    assert(editSeats.status === 200 && editSeats.body.car.seats === 7 && editSeats.body.car.fuel_type === 'Diesel', 'BUG-15: seats and fuel type can be edited after listing');

    const myNotifs = await request('GET', '/api/notifications/my', { token: customerToken });
    assert(myNotifs.status === 200 && myNotifs.body.notifications.length > 0 && myNotifs.body.notifications.every(n => !('user_id' in n)), 'UX-06: customers can read their own notifications');

    const kycRetry = await request('POST', '/api/kyc/upload', { token: kycUser.body.token, form: kycForm(PNG_1x1, { cnic: '42101 7654321 3' }) });
    assert(kycRetry.status === 201 && kycRetry.body.kyc.cnic_number === '42101-7654321-3', 'UX-14: a CNIC typed with spaces is accepted and stored as 42101-7654321-3');

    await request('POST', '/api/admin/kyc-review', { token: adminToken, body: { kyc_id: kycRetry.body.kyc.id, action: 'reject', rejection_reason: 'Blurry photo' } });
    const rejectedStatus = await request('GET', '/api/kyc/status', { token: kycUser.body.token });
    assert(rejectedStatus.body.kyc_status === 'rejected' && rejectedStatus.body.document.rejection_reason === 'Blurry photo', 'BUG-16: a rejected customer can read the rejection reason');

    const weakPassword = await request('POST', '/api/auth/register', { body: { name: 'Weak Pass', email: 'weak@test.local', password: 'short1', phone: '+92 300 9999999' } });
    const unknownLogin = await request('POST', '/api/auth/login', { body: { email: 'nobody@test.local', password: 'whatever123' } });
    assert(weakPassword.status === 400 && unknownLogin.status === 401 && unknownLogin.body.message === 'Invalid email or password.', 'SEC-11: passwords need 8+ characters; unknown emails get the same answer as wrong passwords');

    const config = await request('GET', '/api/auth/config');
    assert(config.body.demo_mode === true && config.body.demo_personas.admin === 'admin@wayfare.pk' && !JSON.stringify(config.body).includes('password'), 'UX-03: demo config lists persona emails (never passwords)');

    const aiFamily = await request('POST', '/api/ai/chat', { body: { message: 'We are 7 people going to Hyderabad' } });
    const aiUrdu = await request('POST', '/api/ai/chat', { body: { message: 'mujhe kal ke liye sasti gari chahiye' } });
    const aiAvailability = await request('POST', '/api/ai/chat', { body: { message: 'Is the Fortuner available tomorrow?' } });
    assert(
      aiFamily.body.data.recommendedCars.length > 0 && aiFamily.body.data.recommendedCars.every(c => c.seats >= 7) &&
      aiUrdu.body.data.recommendedCars.length > 0 && aiUrdu.body.data.dates && aiUrdu.body.data.dates.start === karachiDay(1) &&
      /available|booked/.test(aiAvailability.body.data.message),
      'BUG-08: the assistant uses live seats, prices and availability, and understands Roman Urdu'
    );

    // 17. Second review, 2026-11-10 (SEC-13 to SEC-20, BUG-19 to BUG-24): see docs/REVIEW_2026-11-10.md
    // Note on rate limits: this suite makes exactly 10 booking requests and 10 password logins, which is each
    // limiter's allowance per minute. A new test that adds one more must call the service directly instead.

    // SEC-13: make/model typed by an owner must never break (or stall) the assistant
    const oddNameCar = await request('POST', '/api/fleet/cars', { token: ownerToken, body: { ...carBody, title: 'Toyota Vitz Test', make: 'Toyota', model: 'Vitz((((', plate_number: 'TST-003' } });
    const slowNameCar = await request('POST', '/api/fleet/cars', { token: ownerToken, body: { ...carBody, title: 'Pattern Test Car', make: 'Regex', model: '(a+)+$', plate_number: 'TST-004' } });
    const chatStarted = Date.now();
    const aiOddName = await request('POST', '/api/ai/chat', { body: { message: `is the vitz(((( free tomorrow ${'a'.repeat(40)}!` } });
    const chatMs = Date.now() - chatStarted;
    assert(
      oddNameCar.status === 201 && slowNameCar.status === 201 && aiOddName.status === 200 && chatMs < 2000 &&
      aiOddName.body.data.recommendedCars.some(c => c.id === oddNameCar.body.car.id),
      'SEC-13: a car model containing regex characters cannot crash or stall the assistant, and is still found by name'
    );
    await request('DELETE', `/api/fleet/cars/${oddNameCar.body.car.id}`, { token: ownerToken });
    await request('DELETE', `/api/fleet/cars/${slowNameCar.body.car.id}`, { token: ownerToken });

    // SEC-14: booking length and how far ahead are limited
    const limitCar = carsList.body.cars[5];
    const availabilityFor = (car, from, to) => request('GET', `/api/cars/${car.id}/availability?start_date=${karachiDay(from)}&end_date=${karachiDay(to)}`);
    const tooLong = await request('POST', '/api/bookings', { token: customerToken, body: bookingBody(limitCar, 100, 131) });
    const longestAllowed = await availabilityFor(limitCar, 100, 100 + BookingEngine.MAX_RENTAL_DAYS - 1); // 30 calendar days
    const oneDayTooLong = await availabilityFor(limitCar, 100, 100 + BookingEngine.MAX_RENTAL_DAYS);
    const tooFarAhead = await availabilityFor(limitCar, BookingEngine.MAX_ADVANCE_DAYS + 1, BookingEngine.MAX_ADVANCE_DAYS + 2);
    const farthestAllowed = await availabilityFor(limitCar, BookingEngine.MAX_ADVANCE_DAYS, BookingEngine.MAX_ADVANCE_DAYS + 1);
    const decadesSearch = await request('GET', '/api/cars?start_date=2090-01-01&end_date=2099-12-31');
    assert(
      tooLong.status === 400 && /at most 30 days/.test(tooLong.body.message) && longestAllowed.status === 200 && longestAllowed.body.available === true &&
      longestAllowed.body.pricing.days === 30 && oneDayTooLong.status === 400 &&
      tooFarAhead.status === 400 && farthestAllowed.status === 200 && decadesSearch.status === 400,
      'SEC-14: rentals longer than 30 days or more than 365 days ahead are rejected; the limits themselves are allowed'
    );

    // BUG-19: a car the owner paused ("Unavailable") or put in maintenance takes no new bookings
    const pause = await request('PUT', `/api/fleet/cars/${limitCar.id}`, { token: ownerToken, body: { status: 'rented' } });
    const pausedBooking = await request('POST', '/api/bookings', { token: customerToken, body: bookingBody(limitCar, 100, 101) });
    const pausedAvailability = await availabilityFor(limitCar, 100, 101);
    const pauseBookedCar = await request('PUT', `/api/fleet/cars/${sameDayCar.id}`, { token: ownerToken, body: { status: 'maintenance' } });
    await request('PUT', `/api/fleet/cars/${limitCar.id}`, { token: ownerToken, body: { status: 'available' } });
    await request('PUT', `/api/fleet/cars/${sameDayCar.id}`, { token: ownerToken, body: { status: 'available' } });
    const resumedAvailability = await availabilityFor(limitCar, 100, 101);
    assert(
      pause.status === 200 && pause.body.upcoming_bookings === 0 && pausedBooking.status === 409 && pausedAvailability.body.available === false &&
      pauseBookedCar.body.upcoming_bookings >= 1 && resumedAvailability.body.available === true,
      'BUG-19: a paused car cannot be booked even by a direct API call; pausing reports the bookings that still stand'
    );

    // BUG-20: a damaged data file stops requests (JSON files only: PostgreSQL has no data files to damage)
    const realConsoleError = console.error; // used again by later checks
    if (PG_MODE) {
      console.log('  - SKIP (PostgreSQL): BUG-20 damaged JSON data file');
    } else {
      // BUG-20: a damaged data file stops requests instead of being overwritten as if it were empty
      const maintenanceFile = path.join(process.env.DATA_DIR, 'maintenance.json');
      const maintenanceBackup = fs.readFileSync(maintenanceFile, 'utf-8');
      const damaged = maintenanceBackup.slice(0, -15);
      fs.writeFileSync(maintenanceFile, damaged);
      console.error = quiet; // the two expected 500s below would otherwise print stack traces
      const readDamaged = await request('GET', '/api/fleet/maintenance', { token: ownerToken });
      const writeDamaged = await request('POST', '/api/fleet/maintenance', { token: ownerToken, body: { car_id: limitCar.id, service_type: 'Oil change', cost: 5000, service_date: karachiDay(-1) } });
      console.error = realConsoleError;
      const untouched = fs.readFileSync(maintenanceFile, 'utf-8') === damaged;
      fs.writeFileSync(maintenanceFile, maintenanceBackup);
      const readRepaired = await request('GET', '/api/fleet/maintenance', { token: ownerToken });
      assert(
        readDamaged.status === 500 && writeDamaged.status === 500 && untouched &&
        readRepaired.status === 200 && readRepaired.body.records.length === JSON.parse(maintenanceBackup).length,
        'BUG-20: a damaged data file returns an error and is left untouched (no silent wipe); it works again once repaired'
      );
    }

    // BUG-21: the deposit is recorded as held, then refunded when the car is returned or the booking is cancelled
    const depositTrip = await db.bookings.create({ car_id: pastCar.id, customer_id: 'usr_customer_01', start_date: karachiDay(-12), end_date: karachiDay(-10), pickup_location: 'x', dropoff_location: 'x', days: 3, daily_rate: 1000, total_price: 3000, security_deposit: 5000, status: 'confirmed', deposit_status: 'held' });
    await db.payments.create({ booking_id: depositTrip.id, amount: 3000, deposit_amount: 5000, payment_method: 'card', account_or_card_last4: '4242', transaction_reference: 'TX-DEPOSIT-TEST' });
    const heldBefore = (await db.payments.findByBookingId(depositTrip.id))[0].deposit_status;
    await BookingEngine.refreshStatuses(karachiDay(-12)); // the refresh on its pickup day starts the trip
    await BookingEngine.refreshStatuses();
    const heldDuringTrip = (await db.bookings.findById(depositTrip.id)).status === 'active' && (await db.bookings.findById(depositTrip.id)).deposit_status === 'held';
    await BookingEngine.recordReturn({ bookingId: depositTrip.id, recordedBy: 'usr_owner_01', returnedOn: karachiDay(-10) });
    const depositPayment = (await db.payments.findByBookingId(depositTrip.id))[0];
    assert(
      heldBefore === 'held' && heldDuringTrip && (await db.bookings.findById(depositTrip.id)).deposit_status === 'refunded' &&
      depositPayment.deposit_refund_amount === 5000 &&
      depositPayment.deposit_status === 'refunded' && depositPayment.status === 'completed' &&
      (await db.bookings.findById(liveTrip.id)).deposit_status === 'held' &&
      (await db.payments.findByBookingId(freshBooking.body.booking.id))[0].deposit_status === 'held' &&
      (await db.payments.findByBookingId(futureBooking.body.booking.id)).every(p => p.deposit_status === 'refunded') &&
      (await db.bookings.findById('WF-KHI-8192')).deposit_status === 'refunded',
      'BUG-21: deposits are held during a trip and refunded when the return is recorded or the booking is cancelled; the rental fee stays paid'
    );

    // BUG-22: per-car revenue follows the same rule as the analytics card (started or finished trips only)
    const revenueCars = (await request('GET', '/api/fleet/my-cars', { token: ownerToken })).body.cars;
    const storedBookings = await db.bookings.list({});
    const sumFor = (carId, statuses) => storedBookings.filter(b => b.car_id === carId && statuses.includes(b.status)).reduce((sum, b) => sum + Number(b.total_price), 0);
    const liveCarRow = revenueCars.find(c => c.id === liveCar.id);
    const upcomingOnlyRow = revenueCars.find(c => c.id === sameDayCar.id);
    assert(
      revenueCars.every(c => c.total_revenue_pkr === sumFor(c.id, ['completed', 'active']) && c.upcoming_revenue_pkr === sumFor(c.id, ['confirmed'])) &&
      liveCarRow.total_revenue_pkr >= 2000 && upcomingOnlyRow.upcoming_revenue_pkr > 0,
      'BUG-22: per-car revenue counts active and completed trips; confirmed future trips are reported separately'
    );

    // BUG-23: requests without a body get a clear 400, and the unused simulate-payment route is gone
    const reviewNoBody = await request('POST', '/api/admin/kyc-review', { token: adminToken });
    const chatNoBody = await request('POST', '/api/ai/chat');
    const reviewBadReason = await request('POST', '/api/admin/kyc-review', { token: adminToken, body: { kyc_id: 'kyc_x', action: 'reject', rejection_reason: { a: 1 } } });
    const simulateGone = await request('POST', '/api/payments/simulate', { token: customerToken, body: { method: 'card', account_number: 1234, amount: 5 } });
    assert(
      reviewNoBody.status === 400 && chatNoBody.status === 400 && reviewBadReason.status === 400 && simulateGone.status === 404,
      'BUG-23: empty request bodies return 400 instead of 500; /api/payments/simulate no longer exists'
    );

    // SEC-17: one CNIC cannot verify a second account
    const cnicBorrower = await request('POST', '/api/auth/register', { body: { name: 'CNIC Borrower', email: 'borrower@test.local', password: 'secret123', phone: '+92 300 3333333' } });
    const kycFilesBefore = countKycFiles();
    const duplicateCnic = await request('POST', '/api/kyc/upload', { token: cnicBorrower.body.token, form: kycForm(PNG_1x1, { cnic: '4210112345671' }) }); // the seeded verified customer's CNIC
    await new Promise(resolve => setTimeout(resolve, 100)); // rejected files are deleted asynchronously
    assert(
      duplicateCnic.status === 409 && countKycFiles() === kycFilesBefore && await db.kyc.findByUserId(cnicBorrower.body.user.id) === null,
      'SEC-17: a CNIC already used by another account is refused (409) and the uploaded files are deleted'
    );

    // SEC-18: five wrong passwords lock that account for a while, even for the right password
    const wrongLogins = [];
    for (let i = 0; i < 5; i++) {
      wrongLogins.push(await request('POST', '/api/auth/login', { body: { email: 'saniya@wayfare.pk', password: `wrong-guess-${i}` } }));
    }
    const lockedLogin = await request('POST', '/api/auth/login', { body: { email: 'Saniya@WayFare.pk', password: 'password123' } });
    assert(
      wrongLogins.every(r => r.status === 401) && lockedLogin.status === 429 && /this account/.test(lockedLogin.body.message) && !lockedLogin.body.token,
      'SEC-18: after 5 wrong passwords the account is locked for 15 minutes (429), whatever the letter case of the email'
    );

    // SEC-16 / SEC-19: safe defaults for where the server listens and for seeding
    const { spawnSync } = require('child_process');
    const prodSeedDir = path.join(tempRoot, 'prod-seed-data');
    const prodSeed = spawnSync(process.execPath, [path.join(__dirname, '..', 'server', 'db', 'seed.js')], {
      env: { ...process.env, NODE_ENV: 'production', DATA_DIR: prodSeedDir, JWT_SECRET: crypto.randomBytes(48).toString('hex'), DEMO_MODE: 'false', ALLOW_PRODUCTION_SEED: '' },
      encoding: 'utf-8'
    });
    const seededUsersFile = path.join(prodSeedDir, 'users.json');
    assert(
      require('../server/config').host === '127.0.0.1' &&
      prodSeed.status === 1 && /Refusing to seed/.test(prodSeed.stderr) && !fs.existsSync(seededUsersFile),
      'SEC-16/SEC-19: the dev server listens on this computer only; the seed script refuses to run in production'
    );

    // 19. Third review, 2026-11-10 (Codex and Antigravity findings): BUG-25 to BUG-28, SEC-21, SEC-22, AWS-05, UX-17.
    // These call services directly where they would need more booking or password-login requests (see the note above).
    const NotificationService = require('../server/services/notificationService');
    const { acquireDataLock, assertNoSeededPasswords } = require('../server/services/startupChecks');
    const bcrypt = require('bcryptjs');
    const serviceBooking = (car, from, to, extra = {}) => BookingEngine.createBooking({
      carId: car.id, customerId: 'usr_customer_01', startDate: karachiDay(from), endDate: karachiDay(to),
      paymentMethod: 'card', accountLast4: '4242', ...extra
    });
    const engineCar = carsList.body.cars[6];

    // BUG-25: a booking whose confirmation message fails still stands, with its payment recorded
    const realSend = NotificationService.sendBookingConfirmation;
    NotificationService.sendBookingConfirmation = async () => { throw new Error('mail server down'); };
    console.error = quiet;
    let noMailBooking = null;
    try {
      noMailBooking = await serviceBooking(engineCar, 200, 201);
    } catch (err) {
      noMailBooking = null;
    } finally {
      NotificationService.sendBookingConfirmation = realSend;
      console.error = realConsoleError;
    }
    assert(
      noMailBooking && noMailBooking.booking.status === 'confirmed' && noMailBooking.booking.payment_status === 'paid' &&
      (await db.payments.findByBookingId(noMailBooking.booking.id))[0].status === 'completed',
      'BUG-25: if the confirmation email fails, the booking still stands as confirmed and paid (no error, no double booking on retry)'
    );

    // BUG-25: the same Idempotency-Key returns the first booking instead of a second one or a 409
    const replay = await serviceBooking(sameDayCar, 80, 81, { idempotencyKey: 'test-fresh-booking-0001' });
    let keyReuse = null;
    try {
      await serviceBooking(sameDayCar, 82, 83, { idempotencyKey: 'test-fresh-booking-0001' });
    } catch (err) {
      keyReuse = err;
    }
    assert(
      freshBooking.status === 201 && (await db.bookings.findById(freshBooking.body.booking.id)).idempotency_key === 'test-fresh-booking-0001' &&
      replay.replayed === true && replay.booking.id === freshBooking.body.booking.id &&
      (await db.bookings.list({})).filter(b => b.idempotency_key === 'test-fresh-booking-0001').length === 1 &&
      keyReuse && keyReuse.status === 422,
      'BUG-25: a repeated booking request (same Idempotency-Key) returns the original booking; reusing a key for other dates is refused'
    );

    // BUG-25: if the payment can't be recorded, the booking is cancelled and the car freed; a retry then succeeds
    const realPaymentCreate = db.payments.create;
    db.payments.create = () => { throw new Error('disk full'); };
    let paymentError = null;
    try {
      await serviceBooking(engineCar, 210, 211, { idempotencyKey: 'test-payment-failure-01' });
    } catch (err) {
      paymentError = err;
    } finally {
      db.payments.create = realPaymentCreate;
    }
    const failedAttempt = (await db.bookings.list({})).find(b => b.idempotency_key === 'test-payment-failure-01');
    const freedAfterFailure = (await BookingEngine.isCarAvailable(engineCar.id, karachiDay(210), karachiDay(211))).available;
    const retryAfterFailure = await serviceBooking(engineCar, 210, 211, { idempotencyKey: 'test-payment-failure-01' });
    assert(
      paymentError && failedAttempt && failedAttempt.status === 'cancelled' && failedAttempt.payment_status === 'failed' && freedAfterFailure &&
      retryAfterFailure.replayed === false && retryAfterFailure.booking.status === 'confirmed',
      'BUG-25: a booking whose payment fails is cancelled at once (the car is free again) and the retry books normally'
    );

    // BUG-25: a booking left waiting for payment (server stopped mid-booking) stops blocking the car after 15 minutes
    const stuck = await db.bookings.create({ car_id: engineCar.id, customer_id: 'usr_customer_01', start_date: karachiDay(220), end_date: karachiDay(221), pickup_location: 'x', dropoff_location: 'x', days: 2, daily_rate: 1000, total_price: 2000, security_deposit: 5000, status: 'pending_payment', payment_status: 'pending' });
    const blockedWhilePending = !(await BookingEngine.isCarAvailable(engineCar.id, karachiDay(220), karachiDay(221))).available;
    await db.bookings.update(stuck.id, { created_at: new Date(Date.now() - BookingEngine.PENDING_PAYMENT_TIMEOUT_MS - 60000).toISOString() });
    await BookingEngine.refreshStatuses();
    assert(
      blockedWhilePending && (await db.bookings.findById(stuck.id)).status === 'cancelled' &&
      (await BookingEngine.isCarAvailable(engineCar.id, karachiDay(220), karachiDay(221))).available,
      'BUG-25: a booking stuck waiting for payment is cancelled after 15 minutes and the car is free again'
    );

    // BUG-28: price and reservation cover the same calendar days (pickup and return day included)
    const threeDayQuote = await availabilityFor(engineCar, 230, 232);
    const oneDayQuote = await availabilityFor(engineCar, 230, 230);
    const calendarBooking = await serviceBooking(engineCar, 240, 242);
    const aiThreeDays = await request('POST', '/api/ai/chat', { body: { message: 'cheapest car for 3 days from tomorrow' } });
    const aiDates = aiThreeDays.body.data && aiThreeDays.body.data.dates;
    assert(
      threeDayQuote.body.pricing.days === 3 && threeDayQuote.body.pricing.total_rental === 3 * engineCar.daily_rate &&
      oneDayQuote.body.pricing.days === 1 &&
      calendarBooking.booking.days === 3 && calendarBooking.booking.total_price === 3 * engineCar.daily_rate &&
      !(await BookingEngine.isCarAvailable(engineCar.id, karachiDay(242), karachiDay(242))).available &&
      (await BookingEngine.isCarAvailable(engineCar.id, karachiDay(243), karachiDay(243))).available &&
      aiDates && BookingEngine.rentalDays(aiDates.start, aiDates.end) === 3,
      'BUG-28: 10-12 Oct is charged as 3 days and reserves exactly those 3 days; the assistant counts days the same way'
    );

    // BUG-27: a zero deposit stays zero (only a missing deposit uses the default)
    const zeroDeposit = BookingEngine.priceFor({ daily_rate: 4000, security_deposit: 0 }, 2);
    const missingDeposit = BookingEngine.priceFor({ daily_rate: 4000 }, 2);
    const noDepositSettlement = BookingEngine.settlementFor({ start_date: karachiDay(-3), end_date: karachiDay(-2), days: 2, daily_rate: 4000, security_deposit: 0, mileage_limit_km: 100, excess_km_rate: 20 }, { returnedOn: karachiDay(-2), kmDriven: 250, damageCharge: 0 });
    assert(
      zeroDeposit.refundableDeposit === 0 && zeroDeposit.grandTotal === 8000 && missingDeposit.refundableDeposit === BookingEngine.DEFAULT_SECURITY_DEPOSIT &&
      noDepositSettlement.amount_due === 1000 && noDepositSettlement.deposit_refund_amount === 0,
      'BUG-27: a Rs 0 deposit is kept as Rs 0 (not replaced by Rs 15,000); charges beyond the deposit become an amount due'
    );

    // BUG-26: an overdue car blocks today's bookings, shows as overdue, and the owner records the return with a settlement
    const returnCar = (await request('POST', '/api/fleet/cars', { token: ownerToken, body: { ...carBody, title: 'Return Test Car', plate_number: 'TST-RET', daily_rate: 5000, security_deposit: 20000, mileage_limit_km: 100, excess_km_rate: 25 } })).body.car;
    const overdueTrip = await db.bookings.create({ car_id: returnCar.id, customer_id: 'usr_customer_01', start_date: karachiDay(-5), end_date: karachiDay(-2), pickup_location: 'x', dropoff_location: 'x', days: 4, daily_rate: 5000, total_price: 20000, security_deposit: 20000, mileage_limit_km: 100, excess_km_rate: 25, status: 'confirmed', payment_status: 'paid', deposit_status: 'held' });
    await db.payments.create({ booking_id: overdueTrip.id, amount: 20000, deposit_amount: 20000, payment_method: 'card', account_or_card_last4: '4242', transaction_reference: 'TX-OVERDUE-TEST' });
    await BookingEngine.refreshStatuses(karachiDay(-5)); // the refresh on its pickup day starts the trip
    await BookingEngine.refreshStatuses();
    const todayQuote = await availabilityFor(returnCar, 0, 0);
    const tomorrowQuote = await availabilityFor(returnCar, 1, 1);
    const overdueRow = (await request('GET', '/api/fleet/bookings', { token: ownerToken })).body.bookings.find(b => b.id === overdueTrip.id);
    const overdueStats = (await request('GET', '/api/fleet/analytics', { token: ownerToken })).body.analytics;
    const overdueOverview = (await request('GET', '/api/admin/overview', { token: adminToken })).body.stats;
    const removeWhileOut = await request('DELETE', `/api/fleet/cars/${returnCar.id}`, { token: ownerToken });
    assert(
      todayQuote.body.available === false && /not been returned/.test(todayQuote.body.reason) && tomorrowQuote.body.available === true &&
      overdueRow && overdueRow.overdue === true && !('idempotency_key' in overdueRow) &&
      overdueStats.overdue_trips >= 1 && overdueOverview.overdue_bookings >= 1 && removeWhileOut.status === 409,
      'BUG-26: a car past its return date without a recorded return blocks today, is flagged overdue, and cannot be removed'
    );

    const returnPath = `/api/fleet/bookings/${overdueTrip.id}/return`;
    const preview = await request('GET', `/api/fleet/bookings/${overdueTrip.id}/return-preview?km_driven=1000&damage_charge=1000`, { token: ownerToken });
    const stillActiveAfterPreview = (await db.bookings.findById(overdueTrip.id)).status === 'active'; // a preview saves nothing
    const strangerReturn = await request('POST', returnPath, { token: newOwner.body.token, body: {} });
    const badKm = await request('POST', returnPath, { token: ownerToken, body: { km_driven: -5 } });
    const futureReturn = await request('POST', returnPath, { token: ownerToken, body: { returned_on: karachiDay(1) } });
    const notStarted = await request('POST', `/api/fleet/bookings/${freshBooking.body.booking.id}/return`, { token: ownerToken, body: {} });
    const recorded = await request('POST', returnPath, { token: ownerToken, body: { km_driven: 500, damage_charge: 0, notes: 'Fuel full' } });
    const recordedAgain = await request('POST', returnPath, { token: ownerToken, body: {} });
    const settledPayment = (await db.payments.findByBookingId(overdueTrip.id))[0];
    const settledStats = (await request('GET', '/api/fleet/analytics', { token: ownerToken })).body.analytics;
    const freeAfterReturn = await availabilityFor(returnCar, 0, 0);
    const settlementNote = (await db.notifications.list({ user_id: 'usr_customer_01' })).find(n => n.body.includes(overdueTrip.id) && /deposit/i.test(n.title));
    const p = preview.body.settlement || {};
    const r = recorded.body.settlement || {};
    assert(
      // preview: 2 late days (Rs 10,000), 6 days held x 100 km = 600 km included, 400 km extra (Rs 10,000), damage Rs 1,000
      preview.status === 200 && p.late_days === 2 && p.late_fee === 10000 && p.allowance_km === 600 && p.excess_km_charge === 10000 &&
      p.deposit_refund_amount === 0 && p.amount_due === 1000 && p.deposit_status === 'withheld' &&
      stillActiveAfterPreview &&
      strangerReturn.status === 404 && badKm.status === 400 && futureReturn.status === 400 && notStarted.status === 409 &&
      recorded.status === 200 && r.late_fee === 10000 && r.excess_km === 0 && r.deposit_refund_amount === 10000 && r.deposit_status === 'partially_refunded' &&
      recorded.body.booking.status === 'completed' && recorded.body.booking.return_notes === 'Fuel full' && recordedAgain.status === 409 &&
      settledPayment.deposit_status === 'partially_refunded' && settledPayment.deposit_refund_amount === 10000 &&
      (await db.cars.findById(returnCar.id)).total_trips === 1 && freeAfterReturn.body.available === true &&
      settledStats.extra_charges_pkr >= 10000 && Boolean(settlementNote),
      'BUG-26: recording a return settles late days, extra km and damage against the deposit, completes the trip and frees the car'
    );

    // SEC-21: production refuses demo mode and the published demo passwords
    const { spawnSync: spawnCheck } = require('child_process');
    const prodDemo = spawnCheck(process.execPath, ['-e', "require('./server/config')"], {
      cwd: path.join(__dirname, '..'),
      env: { ...process.env, NODE_ENV: 'production', DEMO_MODE: 'true', JWT_SECRET: crypto.randomBytes(48).toString('hex') },
      encoding: 'utf-8'
    });
    let seededPasswordError = null;
    try {
      await assertNoSeededPasswords({ isProduction: true });
    } catch (err) {
      seededPasswordError = err;
    }
    let devCheckError = null;
    try {
      await assertNoSeededPasswords({ isProduction: false });
    } catch (err) {
      devCheckError = err;
    }
    assert(
      prodDemo.status !== 0 && /DEMO_MODE=true/.test(prodDemo.stderr) &&
      seededPasswordError && /admin@wayfare\.pk/.test(seededPasswordError.message) && devCheckError === null,
      'SEC-21: production refuses to start with demo mode on, or while the seeded accounts keep the README password'
    );

    // AWS-05: only one server process can use a data folder; a lock left by a crashed server is replaced
    const lockDir = path.join(tempRoot, 'lock-test');
    const releaseLock = acquireDataLock(lockDir);
    const lockFile = path.join(lockDir, '.server.lock');
    const heldByUs = JSON.parse(fs.readFileSync(lockFile, 'utf-8')).pid === process.pid;
    const secondServer = spawnCheck(process.execPath, ['-e', "require('./server/services/startupChecks').acquireDataLock(process.argv[1])", lockDir], {
      cwd: path.join(__dirname, '..'), env: { ...process.env }, encoding: 'utf-8'
    });
    releaseLock();
    const releasedCleanly = !fs.existsSync(lockFile);
    fs.writeFileSync(lockFile, JSON.stringify({ pid: 2147483646, started_at: '2026-01-01T00:00:00.000Z' })); // a process that no longer exists
    const releaseStale = acquireDataLock(lockDir);
    const tookOverStale = JSON.parse(fs.readFileSync(lockFile, 'utf-8')).pid === process.pid;
    releaseStale();
    assert(
      heldByUs && secondServer.status !== 0 && /already using the data folder/.test(secondServer.stderr) && releasedCleanly && tookOverStale,
      'AWS-05: a second server on the same data folder is refused; the lock is released on exit and a stale lock is replaced'
    );

    // SEC-22: profile edits, password change (ends other sessions) and server-side sign-out
    const borrowerToken = cnicBorrower.body.token;
    const renamed = await request('PUT', '/api/auth/profile', { token: borrowerToken, body: { name: 'CNIC Borrower Renamed', phone: '+92 301 1111111' } });
    const badName = await request('PUT', '/api/auth/profile', { token: borrowerToken, body: { name: '<b>x</b>' } });
    const wrongCurrent = await request('POST', '/api/auth/change-password', { token: borrowerToken, body: { current_password: 'not-it-123', new_password: 'brandnew123' } });
    const tooShort = await request('POST', '/api/auth/change-password', { token: borrowerToken, body: { current_password: 'secret123', new_password: 'short' } });
    const changed = await request('POST', '/api/auth/change-password', { token: borrowerToken, body: { current_password: 'secret123', new_password: 'brandnew123' } });
    const oldTokenAfter = await request('GET', '/api/auth/me', { token: borrowerToken });
    const newTokenAfter = await request('GET', '/api/auth/me', { token: changed.body.token });
    const storedUser = await db.users.findById(cnicBorrower.body.user.id);
    assert(
      renamed.status === 200 && renamed.body.user.name === 'CNIC Borrower Renamed' && renamed.body.user.phone === '+92 301 1111111' &&
      badName.status === 400 && wrongCurrent.status === 400 && tooShort.status === 400 &&
      changed.status === 200 && oldTokenAfter.status === 401 && newTokenAfter.status === 200 &&
      bcrypt.compareSync('brandnew123', storedUser.password_hash) &&
      (await db.notifications.list({ user_id: storedUser.id })).some(n => /password was changed/.test(n.title)),
      'SEC-22: users can edit their name and phone and change their password; the change signs out every other session'
    );

    const sessionA = (await request('POST', '/api/auth/demo-login', { body: { role: 'customer' } })).body.token;
    const sessionB = (await request('POST', '/api/auth/demo-login', { body: { role: 'customer' } })).body.token;
    const signOut = await request('POST', '/api/auth/logout', { token: sessionA });
    const aAfter = await request('GET', '/api/auth/me', { token: sessionA });
    const bAfter = await request('GET', '/api/auth/me', { token: sessionB });
    assert(
      signOut.status === 200 && aAfter.status === 401 && bAfter.status === 200,
      'SEC-22: "Log out" ends that session on the server (the token stops working) without signing out other devices'
    );

    // UX-17: owners upload a photo of the actual car; the placeholder ships with the app
    const photoForm = (buffer, name = 'car.png', type = 'image/png') => {
      const form = new FormData();
      form.append('photo', new Blob([buffer], { type }), name);
      return form;
    };
    const carPhotoDir = path.join(process.env.UPLOAD_DIR, 'cars');
    const countPhotos = () => (fs.existsSync(carPhotoDir) ? fs.readdirSync(carPhotoDir).length : 0);
    const placeholder = await request('GET', returnCar.image_url);
    const uploadPhoto = await request('POST', `/api/fleet/cars/${returnCar.id}/photo`, { token: ownerToken, form: photoForm(PNG_1x1) });
    const servedPhoto = await fetch(`${baseUrl}/api/cars/${returnCar.id}/photo`);
    const servedBytes = Buffer.from(await servedPhoto.arrayBuffer());
    const photosAfterUpload = countPhotos();
    const fakePhoto = await request('POST', `/api/fleet/cars/${returnCar.id}/photo`, { token: ownerToken, form: photoForm(Buffer.from('not an image')) });
    const pdfPhoto = await request('POST', `/api/fleet/cars/${returnCar.id}/photo`, { token: ownerToken, form: photoForm(Buffer.from('%PDF-1.4'), 'car.pdf', 'application/pdf') });
    const strangerPhoto = await request('POST', `/api/fleet/cars/${returnCar.id}/photo`, { token: newOwner.body.token, form: photoForm(PNG_1x1) });
    await new Promise(resolve => setTimeout(resolve, 100)); // rejected files are deleted asynchronously
    const photosAfterRejects = countPhotos();
    const keepPhoto = await request('PUT', `/api/fleet/cars/${returnCar.id}`, { token: ownerToken, body: { image_url: uploadPhoto.body.car && uploadPhoto.body.car.image_url } });
    const badInternal = await request('PUT', `/api/fleet/cars/${returnCar.id}`, { token: ownerToken, body: { image_url: '/uploads/kyc/sample-cnic.png' } });
    const switchToLink = await request('PUT', `/api/fleet/cars/${returnCar.id}`, { token: ownerToken, body: { image_url: 'https://example.com/car.jpg' } });
    await new Promise(resolve => setTimeout(resolve, 100));
    const photoGone = await request('GET', `/api/cars/${returnCar.id}/photo`);
    assert(
      returnCar.image_url === '/assets/images/car-placeholder.svg' && placeholder.status === 200 &&
      uploadPhoto.status === 200 && /^\/api\/cars\/[^/]+\/photo\?v=\d+$/.test(uploadPhoto.body.car.image_url) &&
      servedPhoto.status === 200 && servedPhoto.headers.get('content-type') === 'image/png' && servedBytes.equals(PNG_1x1) &&
      fakePhoto.status === 400 && pdfPhoto.status === 400 && strangerPhoto.status === 403 && photosAfterRejects === photosAfterUpload &&
      keepPhoto.status === 200 && keepPhoto.body.car.photo_file && badInternal.status === 400 &&
      switchToLink.status === 200 && !switchToLink.body.car.photo_file && photoGone.status === 404 && countPhotos() === 0,
      'UX-17: owners can upload a real photo (images only, content-checked, owner only); switching to a link removes the old file'
    );

    // 20. Cloud phase, step 1 (AWS-01): the data layer answers with promises and supports transactions.
    // Ten bookings for one car and the same days, all started at the same moment
    const rush = await Promise.allSettled(Array.from({ length: 10 }, () => serviceBooking(engineCar, 250, 251)));
    const rushWon = rush.filter(r => r.status === 'fulfilled');
    const rushLost = rush.filter(r => r.status === 'rejected');
    const rushStored = (await db.bookings.list({ car_id: engineCar.id }))
      .filter(b => b.start_date === karachiDay(250) && b.status !== 'cancelled');
    assert(
      rushWon.length === 1 && rushLost.length === 9 && rushLost.every(r => r.reason.status === 409) && rushStored.length === 1,
      'AWS-01: ten bookings for the same car and days at the same moment give exactly one booking; the other nine get 409'
    );

    const order = [];
    const slowTransaction = db.withTransaction(async () => {
      order.push('transaction starts');
      await new Promise(resolve => setTimeout(resolve, 30));
      const usersSeenInside = await db.withTransaction(async () => (await db.users.list()).length); // nested: joins
      order.push('transaction ends');
      return usersSeenInside;
    });
    const outsideCall = db.users.list().then(list => {
      order.push('outside call answered');
      return list.length;
    });
    const [usersInside, usersOutside] = await Promise.all([slowTransaction, outsideCall]);
    let failedTransaction = null;
    try {
      await db.withTransaction(async () => { throw new Error('stop'); });
    } catch (err) {
      failedTransaction = err;
    }
    assert(
      db.users.findById('usr_customer_01') instanceof Promise &&
      order.join(' > ') === 'transaction starts > transaction ends > outside call answered' &&
      usersInside === usersOutside && failedTransaction && failedTransaction.message === 'stop' &&
      (await db.users.findById('usr_customer_01')).id === 'usr_customer_01',
      'AWS-01: a transaction has the data to itself until it ends, a nested one joins it, and a failed one does not block later calls'
    );

    const twinEmail = `twin-${Date.now()}@example.com`;
    const twinBody = { name: 'Twin Signup', email: twinEmail, password: 'twin-password-1', phone: '+92 300 5550101', role: 'customer' };
    const twins = await Promise.all([
      request('POST', '/api/auth/register', { body: twinBody }),
      request('POST', '/api/auth/register', { body: twinBody })
    ]);
    assert(
      twins.map(t => t.status).sort().join() === '201,409' &&
      (await db.users.list()).filter(u => u.email === twinEmail).length === 1,
      'AWS-01: two sign-ups with the same email at the same moment create one account (201 and 409)'
    );

    // Breaks the users JSON file on purpose, so this check applies to the JSON store only
    if (PG_MODE) {
      console.log('  - SKIP (PostgreSQL): AWS-01 damaged users JSON file');
    } else {
      const usersFile = path.join(process.env.DATA_DIR, 'users.json');
      const usersBackup = fs.readFileSync(usersFile, 'utf-8');
      fs.writeFileSync(usersFile, usersBackup.slice(0, -15));
      console.error = quiet; // the expected 500 below would otherwise print a stack trace
      const meWhileDataDown = await request('GET', '/api/auth/me', { token: adminToken });
      console.error = realConsoleError;
      fs.writeFileSync(usersFile, usersBackup);
      const meAfterRepair = await request('GET', '/api/auth/me', { token: adminToken });
      assert(
        meWhileDataDown.status === 500 && meWhileDataDown.body.message === 'Internal server error.' && meAfterRepair.status === 200,
        'AWS-01: when the data layer fails, a signed-in request gets a server error (500), not "forged token", and works again afterwards'
      );
    }

    // 20. Gemini cross-check, 2026-11-19: BUG-29 to BUG-33
    // BUG-29: a KYC or owner decision whose notification can't be stored is still saved and reported as done
    const realKycNotice = NotificationService.sendKYCNotification;
    const realOwnerNotice = NotificationService.sendOwnerApplicationNotification;
    NotificationService.sendKYCNotification = async () => { throw new Error('mail server down'); };
    NotificationService.sendOwnerApplicationNotification = async () => { throw new Error('mail server down'); };
    console.error = quiet;
    let kycNoMail;
    let ownerNoMail;
    try {
      kycNoMail = await request('POST', '/api/admin/kyc-review', { token: adminToken, body: { kyc_id: kycRetry.body.kyc.id, action: 'reject', rejection_reason: 'Still blurry' } });
      ownerNoMail = await request('POST', '/api/admin/owner-review', { token: adminToken, body: { user_id: newOwner.body.user.id, action: 'approve' } });
    } finally {
      NotificationService.sendKYCNotification = realKycNotice;
      NotificationService.sendOwnerApplicationNotification = realOwnerNotice;
      console.error = realConsoleError;
    }
    assert(
      kycNoMail.status === 200 && (await db.kyc.findById(kycRetry.body.kyc.id)).rejection_reason === 'Still blurry' &&
      ownerNoMail.status === 200 && (await db.users.findById(newOwner.body.user.id)).owner_status === 'approved',
      'BUG-29: a KYC or owner review is saved and answered 200 even when its notification cannot be stored'
    );

    // BUG-30: a car removed while its photo was uploading gets no photo, and the uploaded file is not left behind
    const photosBeforeRace = countPhotos();
    const realFindCar = db.cars.findById;
    let carLookups = 0;
    db.cars.findById = async (id) => {
      const car = await realFindCar(id);
      carLookups += 1;
      return carLookups > 1 && car ? { ...car, archived: true } : car; // archived after the first check
    };
    let raceUpload;
    try {
      raceUpload = await request('POST', `/api/fleet/cars/${returnCar.id}/photo`, { token: ownerToken, form: photoForm(PNG_1x1) });
    } finally {
      db.cars.findById = realFindCar;
    }
    // The refused file is deleted in the background; give it up to a second
    for (let i = 0; i < 20 && countPhotos() !== photosBeforeRace; i++) await new Promise(r => setTimeout(r, 50));
    assert(
      raceUpload.status === 404 && countPhotos() === photosBeforeRace && !(await db.cars.findById(returnCar.id)).photo_file,
      'BUG-30: a photo uploaded for a car that was removed meanwhile is refused (404) and the file is deleted'
    );

    // BUG-31: two password changes at the same moment: one wins, the other is refused, sessions end once
    const versionBefore = (await db.users.findById(cnicBorrower.body.user.id)).token_version || 0;
    const racingChanges = await Promise.all(['racer-one-123', 'racer-two-123'].map(next =>
      request('POST', '/api/auth/change-password', { token: changed.body.token, body: { current_password: 'brandnew123', new_password: next } })
    ));
    const winners = racingChanges.filter(r => r.status === 200);
    const raced = await db.users.findById(cnicBorrower.body.user.id);
    assert(
      winners.length === 1 && racingChanges.some(r => [400, 401, 409].includes(r.status)) &&
      raced.token_version === versionBefore + 1 &&
      (await request('GET', '/api/auth/me', { token: winners[0].body.token })).status === 200,
      'BUG-31: two password changes at the same moment: exactly one succeeds and its new session works'
    );

    // BUG-33: a car saved without an image gets the placeholder that ships with the app
    const bareCar = await db.cars.create({ owner_id: 'usr_owner_01', title: 'Bare Car', make: 'Test', model: 'Bare', year: 2020, daily_rate: 5000, plate_number: 'TST-BARE' });
    assert(
      bareCar.image_url === '/assets/images/car-placeholder.svg' &&
      fs.existsSync(path.join(__dirname, '..', 'public', bareCar.image_url)),
      'BUG-33: a car saved without an image points at the placeholder file that exists'
    );
    await db.cars.update(bareCar.id, { archived: true });

    // 21. Final local security & logic hardening (2026-11-25: BUG-34 to BUG-38, SEC-24 to SEC-28)
    const { assertDataUnlocked } = require('../server/services/startupChecks');

    // AWS-01 / BUG-37: failed multi-step transaction rolls back writes, and a rolled-back status refresh does not count as done
    const usersCountBeforeRollback = (await db.users.list()).length;
    try {
      await db.withTransaction(async () => {
        await db.users.create({ name: 'Ghost User', email: 'ghost@rollback.local', password_hash: 'x', phone: '+92 300 0000000' });
        throw new Error('abort mid-transaction');
      });
    } catch (e) {
      // expected
    }
    const rollbackCar = (await request('POST', '/api/fleet/cars', {
      token: ownerToken,
      body: { ...carBody, title: 'Handover Guard Car', plate_number: 'TST-HDV', daily_rate: 6000, security_deposit: 15000 }
    })).body.car;
    assert(
      (await db.users.list()).length === usersCountBeforeRollback && !(await db.users.findByEmail('ghost@rollback.local')),
      'AWS-01/BUG-37: an uncaught error mid-transaction rolls back earlier writes in that transaction'
    );

    // BUG-34: an overdue car never creates two simultaneous active trips; a waiting customer can cancel online while
    // their dates are still live, and a held-back booking whose return date passes is cancelled & refunded (never charged late fees)
    const handoverCar = rollbackCar;
    const stuckOverdue = await db.bookings.create({
      car_id: handoverCar.id, customer_id: 'usr_customer_01', start_date: karachiDay(-10), end_date: karachiDay(-8),
      pickup_location: 'x', dropoff_location: 'x', days: 3, daily_rate: 6000, total_price: 18000, security_deposit: 15000,
      status: 'active', payment_status: 'paid', deposit_status: 'held'
    });
    const expiredHeldBack = await db.bookings.create({
      car_id: handoverCar.id, customer_id: 'usr_customer_01', start_date: karachiDay(-5), end_date: karachiDay(-3),
      pickup_location: 'x', dropoff_location: 'x', days: 3, daily_rate: 6000, total_price: 18000, security_deposit: 15000,
      status: 'confirmed', payment_status: 'paid', deposit_status: 'held'
    });
    await db.payments.create({
      booking_id: expiredHeldBack.id, amount: 18000, deposit_amount: 15000,
      payment_method: 'jazzcash', account_or_card_last4: '9998', transaction_reference: 'JC-EXPIRED-HELD'
    });
    const nextCustomerBooking = await db.bookings.create({
      car_id: handoverCar.id, customer_id: 'usr_customer_01', start_date: karachiDay(0), end_date: karachiDay(2),
      pickup_location: 'x', dropoff_location: 'x', days: 3, daily_rate: 6000, total_price: 18000, security_deposit: 15000,
      status: 'confirmed', payment_status: 'paid', deposit_status: 'held'
    });
    await db.payments.create({
      booking_id: nextCustomerBooking.id, amount: 18000, deposit_amount: 15000,
      payment_method: 'jazzcash', account_or_card_last4: '9999', transaction_reference: 'JC-DELAYED-TEST'
    });
    await BookingEngine.refreshStatuses();
    const stillConfirmedWhileBlocked = (await db.bookings.findById(nextCustomerBooking.id)).status === 'confirmed';
    const myBookingsDelayed = (await request('GET', '/api/bookings/my', { token: customerToken })).body.bookings.find(b => b.id === nextCustomerBooking.id);
    const cancelDelayed = await request('POST', `/api/bookings/${nextCustomerBooking.id}/cancel`, { token: customerToken });
    await BookingEngine.recordReturn({ bookingId: stuckOverdue.id, recordedBy: 'usr_owner_01', returnedOn: karachiDay(0) });
    const expiredAfterReturn = await db.bookings.findById(expiredHeldBack.id);
    const expiredPayAfterReturn = (await db.payments.findByBookingId(expiredHeldBack.id))[0];
    const expiredCancelNotice = (await db.notifications.list({ user_id: 'usr_customer_01' })).some(n => n.body.includes(expiredHeldBack.id) && /refund/i.test(n.body));
    assert(
      stillConfirmedWhileBlocked &&
      myBookingsDelayed && myBookingsDelayed.handover_delayed === true &&
      cancelDelayed.status === 200 && cancelDelayed.body.booking.payment_status === 'refunded' &&
      expiredAfterReturn.status === 'cancelled' && expiredAfterReturn.payment_status === 'refunded' &&
      expiredAfterReturn.deposit_status === 'refunded' && !expiredAfterReturn.late_fee &&
      expiredPayAfterReturn.status === 'refunded' && expiredPayAfterReturn.deposit_status === 'refunded' && expiredCancelNotice,
      'BUG-34: held-back bookings do not double-start; live ones can cancel online, and expired ones auto-cancel with full refund and notice'
    );

    // BUG-39: a booking that waited for a late car starts as soon as the car is back, even after its pickup day.
    // BUG-40: a booking whose dates all passed without a status refresh (server off) is never started as overdue.
    const lateHandoverCar = (await request('POST', '/api/fleet/cars', {
      token: ownerToken,
      body: { ...carBody, title: 'Late Handover Car', plate_number: 'TST-LHO', daily_rate: 6000, security_deposit: 15000 }
    })).body.car;
    const lateRenter = await db.bookings.create({
      car_id: lateHandoverCar.id, customer_id: 'usr_customer_01', start_date: karachiDay(-6), end_date: karachiDay(-2),
      pickup_location: 'x', dropoff_location: 'x', days: 5, daily_rate: 6000, total_price: 30000, security_deposit: 15000,
      status: 'active', payment_status: 'paid', deposit_status: 'held'
    });
    const waitingRenter = await db.bookings.create({
      car_id: lateHandoverCar.id, customer_id: 'usr_customer_01', start_date: karachiDay(-1), end_date: karachiDay(5),
      pickup_location: 'x', dropoff_location: 'x', days: 7, daily_rate: 6000, total_price: 42000, security_deposit: 15000,
      status: 'confirmed', payment_status: 'paid', deposit_status: 'held'
    });
    await BookingEngine.refreshStatuses();
    const waitedWhileCarOut = (await db.bookings.findById(waitingRenter.id)).status === 'confirmed';
    await BookingEngine.recordReturn({ bookingId: lateRenter.id, recordedBy: 'usr_owner_01', returnedOn: karachiDay(0) });
    await BookingEngine.refreshStatuses();
    const startedAfterCarBack = await db.bookings.findById(waitingRenter.id);

    const missedPeriodCar = (await request('POST', '/api/fleet/cars', {
      token: ownerToken,
      body: { ...carBody, title: 'Missed Period Car', plate_number: 'TST-MSP', daily_rate: 6000, security_deposit: 15000 }
    })).body.car;
    const missedPeriod = await db.bookings.create({
      car_id: missedPeriodCar.id, customer_id: 'usr_customer_01', start_date: karachiDay(-5), end_date: karachiDay(-3),
      pickup_location: 'x', dropoff_location: 'x', days: 3, daily_rate: 6000, total_price: 18000, security_deposit: 15000,
      status: 'confirmed', payment_status: 'paid', deposit_status: 'held'
    });
    await db.payments.create({
      booking_id: missedPeriod.id, amount: 18000, deposit_amount: 15000,
      payment_method: 'card', account_or_card_last4: '5555', transaction_reference: 'TX-MISSED-PERIOD'
    });
    await BookingEngine.refreshStatuses();
    const missedAfter = await db.bookings.findById(missedPeriod.id);
    const missedPayment = (await db.payments.findByBookingId(missedPeriod.id))[0];
    assert(
      waitedWhileCarOut &&
      startedAfterCarBack.status === 'active' && !BookingEngine.isOverdue(startedAfterCarBack) &&
      missedAfter.status === 'cancelled' && missedAfter.payment_status === 'refunded' &&
      missedAfter.deposit_status === 'refunded' && missedPayment.status === 'refunded',
      'BUG-39/BUG-40: a booking that waited for a late car starts once the car is back; a booking is never started after its return date'
    );
    // Leave these cars out of the later owner checks
    await BookingEngine.recordReturn({ bookingId: waitingRenter.id, recordedBy: 'usr_owner_01', returnedOn: karachiDay(0) });
    await db.cars.update(lateHandoverCar.id, { archived: true });
    await db.cars.update(missedPeriodCar.id, { archived: true });

    // BUG-35 & SEC-24: pausing a car still lets standing bookings start and return; rejecting an owner pauses their cars,
    // cancels/refunds future bookings with notice, and blocks the suspended owner from recording returns (admins still can)
    await request('PUT', `/api/fleet/cars/${handoverCar.id}`, { token: ownerToken, body: { status: 'maintenance' } });
    const standingOnPaused = await db.bookings.create({
      car_id: handoverCar.id, customer_id: 'usr_customer_01', start_date: karachiDay(0), end_date: karachiDay(1),
      pickup_location: 'x', dropoff_location: 'x', days: 2, daily_rate: 6000, total_price: 12000, security_deposit: 15000,
      status: 'confirmed', payment_status: 'paid', deposit_status: 'held'
    });
    await db.payments.create({
      booking_id: standingOnPaused.id, amount: 12000, deposit_amount: 15000,
      payment_method: 'card', account_or_card_last4: '3333', transaction_reference: 'TX-PAUSED-START'
    });
    await BookingEngine.refreshStatuses();
    const startedOnPaused = (await db.bookings.findById(standingOnPaused.id)).status === 'active';
    const returnedOnPaused = await request('POST', `/api/fleet/bookings/${standingOnPaused.id}/return`, {
      token: ownerToken, body: { km_driven: 80, damage_charge: 0 }
    });
    await request('PUT', `/api/fleet/cars/${handoverCar.id}`, { token: ownerToken, body: { status: 'available' } });

    const utilCarId = approvedCar.body.car.id;
    const futureOnNewOwner = await db.bookings.create({
      car_id: utilCarId, customer_id: 'usr_customer_01', start_date: karachiDay(15), end_date: karachiDay(17),
      pickup_location: 'x', dropoff_location: 'x', days: 3, daily_rate: 6500, total_price: 19500, security_deposit: 15000,
      status: 'confirmed', payment_status: 'paid', deposit_status: 'held'
    });
    await db.payments.create({
      booking_id: futureOnNewOwner.id, amount: 19500, deposit_amount: 15000,
      payment_method: 'card', account_or_card_last4: '4444', transaction_reference: 'TX-OWNER-REJ-FUT'
    });
    const activeOnSuspendedOwner = await db.bookings.create({
      car_id: utilCarId, customer_id: 'usr_customer_01', start_date: karachiDay(-1), end_date: karachiDay(1),
      pickup_location: 'x', dropoff_location: 'x', days: 3, daily_rate: 6500, total_price: 19500, security_deposit: 15000,
      status: 'active', payment_status: 'paid', deposit_status: 'held'
    });
    await db.payments.create({
      booking_id: activeOnSuspendedOwner.id, amount: 19500, deposit_amount: 15000,
      payment_method: 'easypaisa', account_or_card_last4: '8888', transaction_reference: 'EP-SUSP-RET'
    });
    const suspendOwner = await request('POST', '/api/admin/owner-review', {
      token: adminToken, body: { user_id: newOwner.body.user.id, action: 'reject', reason: 'Policy violation' }
    });
    const pausedAfterReject = (await db.cars.findById(utilCarId)).status === 'rented';
    const futureAfterReject = await db.bookings.findById(futureOnNewOwner.id);
    const futurePayAfterReject = (await db.payments.findByBookingId(futureOnNewOwner.id))[0];
    const rejectCancelNotice = (await db.notifications.list({ user_id: 'usr_customer_01' })).some(n => n.body.includes(futureOnNewOwner.id) && /suspended/i.test(n.body));
    const suspendedReturnAbuse = await request('POST', `/api/fleet/bookings/${activeOnSuspendedOwner.id}/return`, {
      token: newOwner.body.token, body: { km_driven: 100, damage_charge: 2000000 }
    });
    const adminReturnForSuspended = await request('POST', `/api/fleet/bookings/${activeOnSuspendedOwner.id}/return`, {
      token: adminToken, body: { km_driven: 100, damage_charge: 0 }
    });
    const reapproveOwner = await request('POST', '/api/admin/owner-review', {
      token: adminToken, body: { user_id: newOwner.body.user.id, action: 'approve' }
    });
    const restoredAfterReapprove = (await db.cars.findById(utilCarId)).status === 'available';
    assert(
      startedOnPaused && returnedOnPaused.status === 200 &&
      suspendOwner.status === 200 && pausedAfterReject &&
      futureAfterReject.status === 'cancelled' && futureAfterReject.payment_status === 'refunded' &&
      futurePayAfterReject.status === 'refunded' && rejectCancelNotice &&
      suspendedReturnAbuse.status === 403 && (await db.bookings.findById(activeOnSuspendedOwner.id)).deposit_status === 'refunded' &&
      adminReturnForSuspended.status === 200 && reapproveOwner.status === 200 && restoredAfterReapprove,
      'BUG-35/SEC-24: paused cars keep standing trips working; rejecting an owner refunds future trips and blocks suspended owner returns (403)'
    );

    // SEC-26 & SEC-27: verified users cannot overwrite their KYC record; duplicate-CNIC approval is refused; direct KYC responses carry sandbox CSP
    const kycFilesBeforeVerifiedAttempt = countKycFiles();
    const verifiedOverwrite = await request('POST', '/api/kyc/upload', {
      token: customerToken,
      form: kycForm(PNG_1x1, { cnic: '42999-9999999-9', license: 'DL-FAKE-001' })
    });
    for (let i = 0; i < 20 && countKycFiles() !== kycFilesBeforeVerifiedAttempt; i++) await new Promise(r => setTimeout(r, 50));
    await db.kyc.update(kycRetry.body.kyc.id, { cnic_number: '42101-1234567-1' }); // already verified on usr_customer_01
    const dupCnicApprove = await request('POST', '/api/admin/kyc-review', {
      token: adminToken, body: { kyc_id: kycRetry.body.kyc.id, action: 'approve' }
    });
    const sandboxDoc = await request('GET', `/api/kyc/document/${kycRetry.body.kyc.id}/front`, { token: adminToken });
    assert(
      verifiedOverwrite.status === 409 &&
      (await db.users.findById('usr_customer_01')).kyc_status === 'verified' &&
      (await db.kyc.findByUserId('usr_customer_01')).cnic_number === '42101-1234567-1' &&
      countKycFiles() === kycFilesBeforeVerifiedAttempt &&
      dupCnicApprove.status === 409 &&
      (sandboxDoc.headers.get('content-security-policy') || '').includes('sandbox'),
      'SEC-26/SEC-27: verified KYC records cannot be overwritten, duplicate-CNIC approval is refused (409), and direct KYC responses set sandbox CSP'
    );

    // BUG-38: block owner self-booking, cancelled idempotency replay, implausible km_driven, uncollected profit inflation, and >100% utilization
    let selfBookErr = null;
    try {
      await BookingEngine.createBooking({
        carId: handoverCar.id, customerId: 'usr_owner_01', startDate: karachiDay(120), endDate: karachiDay(121),
        paymentMethod: 'card', accountLast4: '1111'
      });
    } catch (err) {
      selfBookErr = err;
    }
    const cancelIdemBooking = await serviceBooking(handoverCar, 125, 126, { idempotencyKey: 'test-cancelled-idem-01' });
    await request('POST', `/api/bookings/${cancelIdemBooking.booking.id}/cancel`, { token: customerToken });
    let cancelledReplayErr = null;
    try {
      await serviceBooking(handoverCar, 125, 126, { idempotencyKey: 'test-cancelled-idem-01' });
    } catch (err) {
      cancelledReplayErr = err;
    }
    const activeForKm = await db.bookings.create({
      car_id: handoverCar.id, customer_id: 'usr_customer_01', start_date: karachiDay(-1), end_date: karachiDay(0),
      pickup_location: 'x', dropoff_location: 'x', days: 2, daily_rate: 6000, total_price: 12000, security_deposit: 15000,
      mileage_limit_km: 150, excess_km_rate: 30, status: 'active', payment_status: 'paid', deposit_status: 'held'
    });
    await db.payments.create({
      booking_id: activeForKm.id, amount: 12000, deposit_amount: 15000,
      payment_method: 'card', account_or_card_last4: '7777', transaction_reference: 'TX-DAMAGE-CAP'
    });
    const absurdKm = await request('POST', `/api/fleet/bookings/${activeForKm.id}/return`, {
      token: ownerToken, body: { km_driven: 50000, damage_charge: 0 }
    });
    const statsBeforeDamage = (await request('GET', '/api/fleet/analytics', { token: ownerToken })).body.analytics;
    const hugeDamageReturn = await request('POST', `/api/fleet/bookings/${activeForKm.id}/return`, {
      token: ownerToken, body: { km_driven: 200, damage_charge: 200000, notes: 'Major bumper damage' }
    });
    await db.bookings.create({
      car_id: utilCarId, customer_id: 'usr_customer_01', start_date: karachiDay(-10), end_date: karachiDay(-1),
      returned_on: karachiDay(-9), pickup_location: 'x', dropoff_location: 'x', days: 10, daily_rate: 6500, total_price: 65000,
      security_deposit: 15000, status: 'completed', payment_status: 'paid', deposit_status: 'refunded'
    });
    await db.bookings.create({
      car_id: utilCarId, customer_id: 'usr_customer_01', start_date: karachiDay(-10), end_date: karachiDay(-1),
      returned_on: karachiDay(-1), pickup_location: 'x', dropoff_location: 'x', days: 10, daily_rate: 6500, total_price: 65000,
      security_deposit: 15000, status: 'completed', payment_status: 'paid', deposit_status: 'refunded'
    });
    const statsAfterDamage = (await request('GET', '/api/fleet/analytics', { token: ownerToken })).body.analytics;
    const singleCarUtil = (await request('GET', '/api/fleet/analytics', { token: newOwner.body.token })).body.analytics;
    assert(
      selfBookErr && selfBookErr.status === 400 && /own vehicle/.test(selfBookErr.message) &&
      cancelledReplayErr && cancelledReplayErr.status === 422 &&
      absurdKm.status === 400 && /cannot exceed/.test(absurdKm.body.message) &&
      hugeDamageReturn.status === 200 &&
      statsAfterDamage.extra_charges_pkr - statsBeforeDamage.extra_charges_pkr === 15000 &&
      statsAfterDamage.outstanding_amount_due_pkr >= 185000 &&
      // utilCarId has 11 unique occupied days in the 30-day window (-10..-1 from the two overlapping trips + today from activeOnSuspendedOwner)
      singleCarUtil.fleet_utilization_percent <= 100 && singleCarUtil.fleet_utilization_percent === Math.round((11 / 30) * 100),
      'BUG-38: blocks owner self-booking, cancelled key replay, implausible km, unpaid-debt profit inflation, and >100% utilization'
    );

    // SEC-28: cross-car photo URL & private IP URL rejected; owner booking detail hides customer card last4; archived car detail 404s
    const crossCarPhoto = await request('PUT', `/api/fleet/cars/${handoverCar.id}`, {
      token: ownerToken, body: { image_url: `/api/cars/${returnCar.id}/photo` }
    });
    const privateIpPhoto = await request('PUT', `/api/fleet/cars/${handoverCar.id}`, {
      token: ownerToken, body: { image_url: 'https://127.0.0.1/internal.jpg' }
    });
    const ownerBookingView = await request('GET', `/api/bookings/${activeForKm.id}`, { token: ownerToken });
    const customerBookingView = await request('GET', `/api/bookings/${activeForKm.id}`, { token: customerToken });
    const archivedCarDetail = await request('GET', `/api/cars/${bareCar.id}`);
    const publicCarDetail = await request('GET', `/api/cars/${handoverCar.id}`);
    assert(
      crossCarPhoto.status === 400 && privateIpPhoto.status === 400 &&
      ownerBookingView.status === 200 && !('idempotency_key' in ownerBookingView.body.booking) &&
      !('account_or_card_last4' in ownerBookingView.body.booking.payments[0]) &&
      customerBookingView.body.booking.payments[0].account_or_card_last4 === '7777' &&
      archivedCarDetail.status === 404 && publicCarDetail.status === 200 && !('photo_file' in publicCarDetail.body.car),
      'SEC-28: cross-car/loopback image URLs rejected, owner view redacts payment last4, and archived/internal car fields are hidden'
    );

    // SEC-25 & BUG-36: two-tier lockout (5 per IP+email, 50 global per email across many IPs) + cross-host lock staleness expiry
    app.set('trust proxy', 1);
    let attackerLocked;
    let realAdminAllowed;
    let distributedSprayLocked;
    try {
      for (let i = 0; i < 5; i++) {
        await request('POST', '/api/auth/login', {
          headers: { 'X-Forwarded-For': '203.0.113.50' },
          body: { email: 'admin@wayfare.pk', password: `attacker-wrong-${i}` }
        });
      }
      attackerLocked = await request('POST', '/api/auth/login', {
        headers: { 'X-Forwarded-For': '203.0.113.50' },
        body: { email: 'admin@wayfare.pk', password: 'password123' }
      });
      realAdminAllowed = await request('POST', '/api/auth/login', {
        headers: { 'X-Forwarded-For': '203.0.113.51' },
        body: { email: 'admin@wayfare.pk', password: 'password123' }
      });
      // 50 failed attempts spread across 25 IPs (2 each) trigger the global per-account cap on attempt 51
      for (let ipIdx = 0; ipIdx < 25; ipIdx++) {
        const ip = `198.51.100.${10 + ipIdx}`;
        await Promise.all([0, 1].map(k => request('POST', '/api/auth/login', {
          headers: { 'X-Forwarded-For': ip },
          body: { email: 'spray-target@wayfare.local', password: `spray-${ipIdx}-${k}` }
        })));
      }
      distributedSprayLocked = await request('POST', '/api/auth/login', {
        headers: { 'X-Forwarded-For': '198.51.100.250' },
        body: { email: 'spray-target@wayfare.local', password: 'any-password' }
      });
    } finally {
      app.set('trust proxy', false);
    }

    const seedLockDir = path.join(tempRoot, 'seed-lock-check');
    fs.mkdirSync(seedLockDir, { recursive: true });
    const testLockPath = path.join(seedLockDir, '.server.lock');
    fs.writeFileSync(testLockPath, JSON.stringify({
      pid: process.pid, hostname: 'other-container-host', started_at: new Date().toISOString(), updated_at: new Date().toISOString()
    }));
    let freshOtherHostBlocks = false;
    try {
      assertDataUnlocked(seedLockDir);
    } catch (err) {
      freshOtherHostBlocks = err.code === 'DATA_DIR_LOCKED';
    }
    const threeMinutesAgo = new Date(Date.now() - 3 * 60 * 1000).toISOString();
    fs.writeFileSync(testLockPath, JSON.stringify({
      pid: 1, hostname: 'old-dhcp-or-container-host', started_at: threeMinutesAgo, updated_at: threeMinutesAgo
    }));
    let staleOtherHostAllowed = false;
    try {
      assertDataUnlocked(seedLockDir);
      const releaseRecovered = acquireDataLock(seedLockDir);
      staleOtherHostAllowed = JSON.parse(fs.readFileSync(testLockPath, 'utf-8')).pid === process.pid;
      releaseRecovered();
    } catch (err) {
      staleOtherHostAllowed = false;
    }
    assert(
      attackerLocked.status === 429 && realAdminAllowed.status === 200 && Boolean(realAdminAllowed.body.token) &&
      distributedSprayLocked.status === 429 && freshOtherHostBlocks && staleOtherHostAllowed,
      'SEC-25/BUG-36: 5 wrong logins lock that IP only while 50 across IPs lock the account; stale cross-host locks expire after 2 min'
    );

    // 18. Isolation
    assert(fingerprintRealData() === realDataBefore, 'Real database files in server/db/data were not modified');
  } catch (err) {
    console.error('Test execution error:', err);
    failed++;
  } finally {
    testServer.closeAllConnections(); // drop fetch keep-alive sockets so close() returns promptly
    await new Promise(resolve => testServer.close(resolve));
    fs.rmSync(tempRoot, { recursive: true, force: true });
    console.log('========================================================');
    console.log(`Results: ${passed} passed, ${failed} failed`);
    console.log('========================================================');
    process.exit(failed > 0 ? 1 : 0);
  }
}

runTests();
