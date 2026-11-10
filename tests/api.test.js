// WayFare API integration tests.
// Runs against a throwaway database and upload folder in the OS temp directory, freshly seeded on every run,
// so the real data in server/db/data is never touched and results are the same every time.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const REAL_DATA_DIR = path.join(__dirname, '..', 'server', 'db', 'data');
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wayfare-test-'));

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

async function request(method, urlPath, { body, token, form } = {}) {
  const headers = {};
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
    assert(db.users.list().length === 4 && db.cars.list().length === 8, 'Seeding twice leaves exactly 4 users and 8 cars (no duplicates)');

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
    assert(sameDay.status === 201, 'BUG-05: a booking starting today (Karachi) is accepted');

    // 13. Cancellation rules (BUG-04)
    const customerCancelToday = await request('POST', `/api/bookings/${sameDay.body.booking.id}/cancel`, { token: customerToken });
    const adminCancelToday = await request('POST', `/api/bookings/${sameDay.body.booking.id}/cancel`, { token: adminToken });
    assert(customerCancelToday.status === 400 && adminCancelToday.status === 200, 'BUG-04: customer cannot cancel on pickup day; admin can');

    const tripsBefore = db.cars.findById(cancelCar.id).total_trips;
    const futureBooking = await request('POST', '/api/bookings', { token: customerToken, body: bookingBody(cancelCar, 40, 42) });
    const cancelFuture = await request('POST', `/api/bookings/${futureBooking.body.booking.id}/cancel`, { token: customerToken });
    const refundedPayments = db.payments.findByBookingId(futureBooking.body.booking.id);
    assert(
      cancelFuture.status === 200 && cancelFuture.body.booking.payment_status === 'refunded' &&
      refundedPayments.length > 0 && refundedPayments.every(p => p.status === 'refunded') &&
      db.cars.findById(cancelCar.id).total_trips === tripsBefore,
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
      db.bookings.list({ car_id: cancelCar.id }).length >= 2,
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
      adminMaintenance.body.records.length === db.maintenance.list().length,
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

    const freshBooking = await request('POST', '/api/bookings', { token: customerToken, body: bookingBody(sameDayCar, 80, 81) });
    assert(/^WF-[2-9A-HJKMNP-Z]{8}$/.test(freshBooking.body.booking && freshBooking.body.booking.id), 'AWS-04: booking references are long random IDs (e.g. WF-7K2M9QXD)');

    // Lifecycle: a trip in the past becomes completed, one spanning today becomes active
    const BookingEngine = require('../server/services/bookingEngine');
    const [pastCar, liveCar] = [carsList.body.cars[3], carsList.body.cars[4]];
    const pastTrip = db.bookings.create({ car_id: pastCar.id, customer_id: 'usr_customer_01', start_date: karachiDay(-6), end_date: karachiDay(-4), pickup_location: 'x', dropoff_location: 'x', days: 2, daily_rate: 1000, total_price: 2000, security_deposit: 5000, status: 'confirmed' });
    const liveTrip = db.bookings.create({ car_id: liveCar.id, customer_id: 'usr_customer_01', start_date: karachiDay(-1), end_date: karachiDay(1), pickup_location: 'x', dropoff_location: 'x', days: 2, daily_rate: 1000, total_price: 2000, security_deposit: 5000, status: 'confirmed' });
    BookingEngine.refreshStatuses();
    assert(
      db.bookings.findById(pastTrip.id).status === 'completed' && db.bookings.findById(liveTrip.id).status === 'active' &&
      db.cars.findById(pastCar.id).total_trips === 1,
      'BUG-10: bookings move to active on the pickup day and completed after the return day; trip counts follow'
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
    const longestAllowed = await availabilityFor(limitCar, 100, 100 + BookingEngine.MAX_RENTAL_DAYS);
    const tooFarAhead = await availabilityFor(limitCar, BookingEngine.MAX_ADVANCE_DAYS + 1, BookingEngine.MAX_ADVANCE_DAYS + 2);
    const farthestAllowed = await availabilityFor(limitCar, BookingEngine.MAX_ADVANCE_DAYS, BookingEngine.MAX_ADVANCE_DAYS + 1);
    const decadesSearch = await request('GET', '/api/cars?start_date=2090-01-01&end_date=2099-12-31');
    assert(
      tooLong.status === 400 && /at most 30 days/.test(tooLong.body.message) && longestAllowed.status === 200 && longestAllowed.body.available === true &&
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

    // BUG-20: a damaged data file stops requests instead of being overwritten as if it were empty
    const maintenanceFile = path.join(process.env.DATA_DIR, 'maintenance.json');
    const maintenanceBackup = fs.readFileSync(maintenanceFile, 'utf-8');
    const damaged = maintenanceBackup.slice(0, -15);
    fs.writeFileSync(maintenanceFile, damaged);
    const realConsoleError = console.error;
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

    // BUG-21: the deposit is recorded as held, then refunded when the trip completes or the booking is cancelled
    const depositTrip = db.bookings.create({ car_id: pastCar.id, customer_id: 'usr_customer_01', start_date: karachiDay(-12), end_date: karachiDay(-10), pickup_location: 'x', dropoff_location: 'x', days: 2, daily_rate: 1000, total_price: 2000, security_deposit: 5000, status: 'confirmed' });
    db.payments.create({ booking_id: depositTrip.id, amount: 2000, deposit_amount: 5000, payment_method: 'card', account_or_card_last4: '4242', transaction_reference: 'TX-DEPOSIT-TEST' });
    const heldBefore = db.payments.findByBookingId(depositTrip.id)[0].deposit_status;
    BookingEngine.refreshStatuses();
    const depositPayment = db.payments.findByBookingId(depositTrip.id)[0];
    assert(
      heldBefore === 'held' && db.bookings.findById(depositTrip.id).deposit_status === 'refunded' &&
      depositPayment.deposit_status === 'refunded' && depositPayment.status === 'completed' &&
      db.bookings.findById(liveTrip.id).deposit_status === 'held' &&
      db.payments.findByBookingId(freshBooking.body.booking.id)[0].deposit_status === 'held' &&
      db.payments.findByBookingId(futureBooking.body.booking.id).every(p => p.deposit_status === 'refunded') &&
      db.bookings.findById('WF-KHI-8192').deposit_status === 'refunded',
      'BUG-21: deposits are held during a trip and recorded as refunded on completion or cancellation; the rental fee stays paid'
    );

    // BUG-22: per-car revenue follows the same rule as the analytics card (started or finished trips only)
    const revenueCars = (await request('GET', '/api/fleet/my-cars', { token: ownerToken })).body.cars;
    const sumFor = (carId, statuses) => db.bookings.list({ car_id: carId }).filter(b => statuses.includes(b.status)).reduce((sum, b) => sum + Number(b.total_price), 0);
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
      duplicateCnic.status === 409 && countKycFiles() === kycFilesBefore && db.kyc.findByUserId(cnicBorrower.body.user.id) === null,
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
