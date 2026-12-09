const fs = require('fs');
const path = require('path');
const bcrypt = require('bcryptjs');
const config = require('../config');
const db = require('./index');

// Delete files uploaded through the app (KYC scans, car photos); their DB records are about to be wiped
function clearUploadedFiles() {
  let removed = 0;
  for (const [sub, prefix] of [['kyc', 'kyc_'], ['cars', 'car_']]) {
    const dir = path.join(config.uploadDir, sub);
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir)) {
      if (name.startsWith(prefix)) {
        fs.rmSync(path.join(dir, name), { force: true });
        removed++;
      }
    }
  }
  return removed;
}

// Resets the database to the demo data set. Safe to run any number of times.
async function seedDatabase({ log = console.log } = {}) {
  // Seeding wipes all data and creates accounts (including an admin) with a password printed in the README.
  // That must never happen to a live deployment by accident.
  if (config.isProduction && process.env.ALLOW_PRODUCTION_SEED !== 'true') {
    throw new Error('Refusing to seed while NODE_ENV=production: it deletes all data and creates demo accounts with a publicly known password. Set ALLOW_PRODUCTION_SEED=true only if you really mean it.');
  }

  log(`--- Seeding WayFare Database (${db.backend === 'postgres' ? 'PostgreSQL' : 'JSON files'}) ---`);

  // PostgreSQL: make sure the tables exist first (schema.sql is safe to re-run)
  if (db.backend === 'postgres') await require('./migrate').runSchema({ log });

  await db.resetAll();
  const removedFiles = clearUploadedFiles();
  log(`✓ Cleared existing data (${removedFiles} uploaded file(s) removed)`);

  // Password hash for 'password123'
  const defaultHash = await bcrypt.hash('password123', 10);

  // 1. Seed Users
  const customer = await db.users.create({
    id: 'usr_customer_01',
    name: 'Ahsanullah Rauf',
    email: 'ahsan@wayfare.pk',
    password_hash: defaultHash,
    phone: '+92 300 1234567',
    role: 'customer',
    kyc_status: 'verified'
  });

  const customer2 = await db.users.create({
    id: 'usr_customer_02',
    name: 'Saniya Raza',
    email: 'saniya@wayfare.pk',
    password_hash: defaultHash,
    phone: '+92 312 9876543',
    role: 'customer',
    kyc_status: 'pending'
  });

  const owner = await db.users.create({
    id: 'usr_owner_01',
    name: 'Tariq Mahmood (Karachi Fleet Hub)',
    email: 'owner@karachimotors.pk',
    password_hash: defaultHash,
    phone: '+92 321 5556677',
    role: 'owner',
    kyc_status: 'verified',
    owner_status: 'approved'
  });

  const admin = await db.users.create({
    id: 'usr_admin_01',
    name: 'WayFare Executive Admin',
    email: 'admin@wayfare.pk',
    password_hash: defaultHash,
    phone: '+92 333 0001122',
    role: 'admin',
    kyc_status: 'verified'
  });

  log('✓ Users seeded: Customer, Owner, Admin');

  // 2. Seed KYC records
  await db.kyc.create({
    id: 'kyc_doc_01',
    user_id: 'usr_customer_01',
    cnic_number: '42101-1234567-1',
    license_number: 'DL-KHI-98421',
    cnic_front_path: '/uploads/kyc/sample-cnic-front.jpg',
    cnic_back_path: '/uploads/kyc/sample-cnic-back.jpg',
    license_path: '/uploads/kyc/sample-license.jpg',
    status: 'verified'
  });

  await db.kyc.create({
    id: 'kyc_doc_02',
    user_id: 'usr_customer_02',
    cnic_number: '42201-9876543-2',
    license_number: 'DL-KHI-44321',
    cnic_front_path: '/uploads/kyc/sample-cnic-front.jpg',
    cnic_back_path: '/uploads/kyc/sample-cnic-back.jpg',
    license_path: '/uploads/kyc/sample-license.jpg',
    status: 'pending'
  });

  log('✓ KYC documents seeded');

  // 3. Seed Realistic Karachi Cars
  const sampleCars = [
    {
      id: 'car_corolla_01',
      owner_id: 'usr_owner_01',
      title: 'Toyota Corolla Altis Grande 1.8 CVT-i',
      make: 'Toyota',
      model: 'Corolla Altis Grande',
      year: 2023,
      category: 'Sedan',
      transmission: 'Automatic',
      fuel_type: 'Petrol',
      seats: 5,
      luggage_capacity: 3,
      daily_rate: 9500,
      security_deposit: 25000,
      location_area: 'DHA Phase 6, Karachi',
      plate_number: 'BFB-824',
      image_url: 'https://images.unsplash.com/photo-1621007947382-bb3c3994e3fb?auto=format&fit=crop&w=900&q=80',
      features: ['Dual AC', 'Sunroof', 'Tiptronic Transmission', 'Realtime GPS Tracker', 'Dashcam', 'Android Auto'],
      mileage_limit_km: 150,
      excess_km_rate: 35,
      status: 'available',
    },
    {
      id: 'car_alto_02',
      owner_id: 'usr_owner_01',
      title: 'Suzuki Alto VXL AGS (Economical)',
      make: 'Suzuki',
      model: 'Alto VXL',
      year: 2024,
      category: 'Hatchback',
      transmission: 'Automatic',
      fuel_type: 'Petrol',
      seats: 4,
      luggage_capacity: 1,
      daily_rate: 4500,
      security_deposit: 15000,
      location_area: 'Gulshan-e-Iqbal Block 13-D, Karachi',
      plate_number: 'KJ-3912',
      image_url: 'https://images.unsplash.com/photo-1549399542-7e3f8b79c341?auto=format&fit=crop&w=900&q=80',
      features: ['Chilled AC', 'Power Steering', 'Keyless Entry', 'Bluetooth Stereo', '20+ KM/L Fuel Avg', 'GPS Tracker'],
      mileage_limit_km: 150,
      excess_km_rate: 25,
      status: 'available',
    },
    {
      id: 'car_sportage_03',
      owner_id: 'usr_owner_01',
      title: 'KIA Sportage Alpha 2.0 FWD',
      make: 'KIA',
      model: 'Sportage Alpha',
      year: 2023,
      category: 'SUV',
      transmission: 'Automatic',
      fuel_type: 'Petrol',
      seats: 5,
      luggage_capacity: 4,
      daily_rate: 16000,
      security_deposit: 35000,
      location_area: 'Clifton Block 4 (Near Boat Basin), Karachi',
      plate_number: 'BMR-709',
      image_url: 'https://images.unsplash.com/photo-1606016159991-dfe4f2746ad5?auto=format&fit=crop&w=900&q=80',
      features: ['Panoramic Roof', 'Cruise Control', 'Rear AC Vents', 'High Ground Clearance', 'Active GPS', 'Leather Interior'],
      mileage_limit_km: 180,
      excess_km_rate: 45,
      status: 'available',
    },
    {
      id: 'car_fortuner_04',
      owner_id: 'usr_owner_01',
      title: 'Toyota Fortuner 2.8 Sigma 4 4x4 (Executive)',
      make: 'Toyota',
      model: 'Fortuner Sigma 4',
      year: 2023,
      category: 'Luxury',
      transmission: 'Automatic',
      fuel_type: 'Diesel',
      seats: 7,
      luggage_capacity: 5,
      daily_rate: 32000,
      security_deposit: 60000,
      location_area: 'Jinnah International Airport (Terminal 1), Karachi',
      plate_number: 'BD-5500',
      image_url: 'https://images.unsplash.com/photo-1533473359331-0135ef1b58bf?auto=format&fit=crop&w=900&q=80',
      features: ['4x4 Terrain Mode', '7 Leather Seats', 'Dual Climate Zone', 'JBL Sound System', 'Security Tracker', 'VIP Protocol Ready'],
      mileage_limit_km: 200,
      excess_km_rate: 70,
      status: 'available',
    },
    {
      id: 'car_civic_05',
      owner_id: 'usr_owner_01',
      title: 'Honda Civic RS 1.5 Turbo VTEC',
      make: 'Honda',
      model: 'Civic RS Turbo',
      year: 2022,
      category: 'Sedan',
      transmission: 'Automatic',
      fuel_type: 'Petrol',
      seats: 5,
      luggage_capacity: 3,
      daily_rate: 13500,
      security_deposit: 30000,
      location_area: 'Bahria Town Karachi (Main Gate)',
      plate_number: 'BZ-9921',
      image_url: 'https://images.unsplash.com/photo-1590362891991-f776e747a588?auto=format&fit=crop&w=900&q=80',
      features: ['Paddle Shifters', 'Honda Sensing', 'Bose Sound', 'Turbocharged', 'Satellite Tracker', 'Sunroof'],
      mileage_limit_km: 150,
      excess_km_rate: 40,
      status: 'available',
    },
    {
      id: 'car_cultus_06',
      owner_id: 'usr_owner_01',
      title: 'Suzuki Cultus Auto Gear Shift (AGS)',
      make: 'Suzuki',
      model: 'Cultus VXL',
      year: 2023,
      category: 'Hatchback',
      transmission: 'Automatic',
      fuel_type: 'Petrol',
      seats: 5,
      luggage_capacity: 2,
      daily_rate: 5500,
      security_deposit: 15000,
      location_area: 'North Nazimabad Block H, Karachi',
      plate_number: 'AMX-442',
      image_url: 'https://images.unsplash.com/photo-1502877338535-766e1452684a?auto=format&fit=crop&w=900&q=80',
      features: ['ABS Brakes', 'Alloy Rims', 'Fog Lights', 'Cold AC', 'Tracker Installed'],
      mileage_limit_km: 150,
      excess_km_rate: 25,
      status: 'available',
    },
    {
      id: 'car_tucson_07',
      owner_id: 'usr_owner_01',
      title: 'Hyundai Tucson AWD Ultimate',
      make: 'Hyundai',
      model: 'Tucson AWD',
      year: 2023,
      category: 'SUV',
      transmission: 'Automatic',
      fuel_type: 'Petrol',
      seats: 5,
      luggage_capacity: 4,
      daily_rate: 17500,
      security_deposit: 35000,
      location_area: 'Shahrah-e-Faisal / PECHS, Karachi',
      plate_number: 'CW-7731',
      image_url: '/assets/images/car-placeholder.svg', // its stock photo link stopped working; owners upload real photos
      features: ['All Wheel Drive', 'Wireless Charger', 'Electronic Parking Brake', 'Panoramic Sunroof', 'Full Insurance Included'],
      mileage_limit_km: 180,
      excess_km_rate: 45,
      status: 'available',
    },
    {
      id: 'car_yaris_08',
      owner_id: 'usr_owner_01',
      title: 'Toyota Yaris ATIV X 1.5 CVT',
      make: 'Toyota',
      model: 'Yaris ATIV X',
      year: 2024,
      category: 'Sedan',
      transmission: 'Automatic',
      fuel_type: 'Petrol',
      seats: 5,
      luggage_capacity: 3,
      daily_rate: 7500,
      security_deposit: 20000,
      location_area: 'Saddar / Saddar Downtown, Karachi',
      plate_number: 'DX-1144',
      image_url: 'https://images.unsplash.com/photo-1552519507-da3b142c6e3d?auto=format&fit=crop&w=900&q=80',
      features: ['Push Start', 'Eco Mode', 'Digital Climate Control', 'GPS Tracker', 'Dual Airbags'],
      mileage_limit_km: 150,
      excess_km_rate: 30,
      status: 'available',
    }
  ];

  for (const car of sampleCars) {
    await db.cars.create(car);
  }
  log(`✓ ${sampleCars.length} Karachi vehicles seeded`);

  // 4. Seed a completed sample booking and payment
  const booking1 = await db.bookings.create({
    id: 'WF-KHI-8192',
    car_id: 'car_corolla_01',
    customer_id: 'usr_customer_01',
    start_date: '2026-10-10',
    end_date: '2026-10-12', // 10, 11 and 12 Oct: 3 calendar days
    pickup_location: 'DHA Phase 6, Karachi',
    dropoff_location: 'DHA Phase 6, Karachi',
    days: 3,
    daily_rate: 9500,
    total_price: 28500,
    security_deposit: 25000,
    mileage_limit_km: 150,
    excess_km_rate: 35,
    status: 'completed',
    payment_status: 'paid',
    deposit_status: 'refunded',
    special_requests: 'Require baby child-seat and airport drop-off'
  });

  // The owner recorded the return: on time, within the 450 km allowance, no damage, so the full deposit went back
  await db.bookings.update(booking1.id, {
    returned_on: '2026-10-12',
    return_recorded_by: 'usr_owner_01',
    return_recorded_at: '2026-10-12T15:30:00.000Z',
    completed_at: '2026-10-12T15:30:00.000Z',
    km_driven: 410,
    allowance_km: 450,
    late_days: 0,
    late_fee: 0,
    excess_km: 0,
    excess_km_charge: 0,
    damage_charge: 0,
    deposit_deductions: 0,
    deposit_refund_amount: 25000,
    amount_due: 0,
    return_notes: '',
    deposit_refunded_at: '2026-10-12T15:30:00.000Z'
  });

  await db.payments.create({
    booking_id: 'WF-KHI-8192',
    amount: 28500,
    deposit_amount: 25000,
    payment_method: 'jazzcash',
    account_or_card_last4: '4567',
    transaction_reference: 'JC-992019482',
    status: 'completed',
    deposit_status: 'refunded'
  });
  await db.payments.updateByBookingId('WF-KHI-8192', { deposit_refund_amount: 25000, deposit_refunded_at: '2026-10-12T15:30:00.000Z' });

  // 5. Seed Maintenance Log for Owner
  await db.maintenance.create({
    car_id: 'car_corolla_01',
    service_type: '20,000 KM Periodic Service & Synthetic Oil Change',
    cost: 14500,
    service_date: '2026-09-28',
    notes: 'Mobil 1 5W-30 synthetic oil, genuine Toyota oil & air filter replaced.',
    status: 'completed'
  });

  await db.maintenance.create({
    car_id: 'car_sportage_03',
    service_type: 'Front Brake Pads Replacement',
    cost: 18000,
    service_date: '2026-10-02',
    notes: 'Replaced OEM Kia ceramic brake pads and rotor resurfacing.',
    status: 'completed'
  });

  // 6. Seed Notifications Log (AWS SES/SNS audit)
  await db.notifications.create({
    user_id: 'usr_customer_01',
    channel: 'ses_email',
    recipient: 'ahsan@wayfare.pk',
    title: 'Booking Confirmed: WF-KHI-8192',
    body: 'Your booking for Toyota Corolla Altis Grande has been confirmed for Oct 10 - Oct 12.'
  });

  await db.notifications.create({
    user_id: 'usr_customer_01',
    channel: 'sns_sms',
    recipient: '+92 300 1234567',
    title: 'WayFare Pickup Alert',
    body: 'Reminder: your pickup is on Sat 10 Oct at the DHA Phase 6 hub. Booking: WF-KHI-8192.'
  });

  await db.notifications.create({
    user_id: 'usr_customer_01',
    channel: 'ses_email',
    recipient: 'ahsan@wayfare.pk',
    title: 'WayFare: car returned, deposit settled (WF-KHI-8192)',
    body: 'Hello Ahsanullah Rauf, the Toyota Corolla Altis Grande was returned on 12 Oct, on time and within the 450 km included. Your full deposit of Rs 25,000 is on its way back to you.'
  });

  log('✓ Sample bookings, payments, maintenance and notifications seeded');
  log('--- Seeding Completed Successfully! ---');
}

if (require.main === module) {
  const { assertDataUnlocked } = require('../services/startupChecks');
  Promise.resolve()
    .then(() => assertDataUnlocked(config.dataDir))
    .then(() => seedDatabase())
    .then(() => db.close()) // PostgreSQL: close the connections so the script can finish
    .catch(err => {
      console.error('Seeding error:', err.message || err);
      process.exit(1);
    });
}

module.exports = { seedDatabase };
