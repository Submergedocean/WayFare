-- ====================================================================
-- WayFare Database Schema for PostgreSQL / Amazon RDS
-- Bahria University CSC-490 Cloud Computing Project
-- Authors: Ahsanullah Muhammad Rauf, Saniya Raza, Aiesha Asad
-- ====================================================================

-- Required for GiST date-range overlap exclusion constraints on bookings
CREATE EXTENSION IF NOT EXISTS btree_gist;

-- 1. Create Enums / Types
CREATE TYPE user_role AS ENUM ('customer', 'owner', 'admin');
CREATE TYPE kyc_status AS ENUM ('not_submitted', 'pending', 'verified', 'rejected');
CREATE TYPE owner_status_type AS ENUM ('pending', 'approved', 'rejected');
CREATE TYPE car_category AS ENUM ('Sedan', 'SUV', 'Hatchback', 'Luxury');
CREATE TYPE transmission_type AS ENUM ('Automatic', 'Manual');
CREATE TYPE fuel_type AS ENUM ('Petrol', 'Hybrid', 'Diesel', 'Electric');
CREATE TYPE car_status AS ENUM ('available', 'maintenance', 'rented');
CREATE TYPE booking_status AS ENUM ('pending_payment', 'confirmed', 'active', 'completed', 'cancelled');
CREATE TYPE payment_status AS ENUM ('pending', 'unpaid', 'paid', 'failed', 'refunded');
CREATE TYPE deposit_status_type AS ENUM ('held', 'refunded', 'partially_refunded', 'withheld');
CREATE TYPE payment_method AS ENUM ('jazzcash', 'easypaisa', 'card');

-- 2. Users Table
CREATE TABLE IF NOT EXISTS users (
    id VARCHAR(64) PRIMARY KEY,
    name VARCHAR(150) NOT NULL,
    email VARCHAR(255) UNIQUE NOT NULL,
    password_hash VARCHAR(255) NOT NULL,
    phone VARCHAR(30) NOT NULL,
    role user_role NOT NULL DEFAULT 'customer',
    kyc_status kyc_status NOT NULL DEFAULT 'not_submitted',
    owner_status owner_status_type,
    owner_reviewed_by VARCHAR(64) REFERENCES users(id),
    token_version INT NOT NULL DEFAULT 0,
    password_changed_at TIMESTAMP WITH TIME ZONE,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_users_email ON users(LOWER(email));
CREATE INDEX IF NOT EXISTS idx_users_role ON users(role);
CREATE INDEX IF NOT EXISTS idx_users_owner_status ON users(owner_status) WHERE role = 'owner';

-- 3. Signed-Out JWT Sessions (Revoked Before Expiry)
CREATE TABLE IF NOT EXISTS revoked_tokens (
    jti VARCHAR(64) PRIMARY KEY,
    expires_at TIMESTAMP WITH TIME ZONE NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_revoked_tokens_expires ON revoked_tokens(expires_at);

-- 4. KYC Documents Table (Protected Government Identification)
CREATE TABLE IF NOT EXISTS kyc_documents (
    id VARCHAR(64) PRIMARY KEY,
    user_id VARCHAR(64) UNIQUE NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    cnic_number VARCHAR(20) NOT NULL,
    license_number VARCHAR(50) NOT NULL,
    cnic_front_path VARCHAR(255) NOT NULL,
    cnic_back_path VARCHAR(255) NOT NULL,
    license_path VARCHAR(255) NOT NULL,
    status kyc_status NOT NULL DEFAULT 'pending',
    reviewed_by VARCHAR(64) REFERENCES users(id),
    rejection_reason TEXT,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    reviewed_at TIMESTAMP WITH TIME ZONE
);

CREATE INDEX IF NOT EXISTS idx_kyc_status ON kyc_documents(status);
-- One identity, one account: a CNIC can be pending or verified on at most one account
CREATE UNIQUE INDEX IF NOT EXISTS idx_kyc_unique_active_cnic
    ON kyc_documents(cnic_number)
    WHERE status IN ('pending', 'verified');

-- 5. Cars & Fleet Inventory Table
CREATE TABLE IF NOT EXISTS cars (
    id VARCHAR(64) PRIMARY KEY,
    owner_id VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    title VARCHAR(150) NOT NULL,
    make VARCHAR(50) NOT NULL,
    model VARCHAR(50) NOT NULL,
    year INT NOT NULL,
    category car_category NOT NULL DEFAULT 'Sedan',
    transmission transmission_type NOT NULL DEFAULT 'Automatic',
    fuel_type fuel_type NOT NULL DEFAULT 'Petrol',
    seats INT NOT NULL DEFAULT 5,
    luggage_capacity INT NOT NULL DEFAULT 2,
    daily_rate NUMERIC(10, 2) NOT NULL,
    security_deposit NUMERIC(10, 2) NOT NULL DEFAULT 15000,
    location_area VARCHAR(100) NOT NULL,
    plate_number VARCHAR(30) UNIQUE NOT NULL,
    image_url VARCHAR(500) NOT NULL DEFAULT '/assets/images/car-placeholder.svg',
    photo_file VARCHAR(255),
    features JSONB NOT NULL DEFAULT '[]'::jsonb,
    mileage_limit_km INT NOT NULL DEFAULT 150,
    excess_km_rate NUMERIC(8, 2) NOT NULL DEFAULT 30.00,
    status car_status NOT NULL DEFAULT 'available',
    total_trips INT NOT NULL DEFAULT 0,
    archived BOOLEAN NOT NULL DEFAULT FALSE,
    archived_at TIMESTAMP WITH TIME ZONE,
    archived_by VARCHAR(64) REFERENCES users(id),
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_cars_owner ON cars(owner_id) WHERE NOT archived;
CREATE INDEX IF NOT EXISTS idx_cars_status ON cars(status) WHERE NOT archived;
CREATE INDEX IF NOT EXISTS idx_cars_category ON cars(category) WHERE NOT archived;
CREATE INDEX IF NOT EXISTS idx_cars_location ON cars(location_area) WHERE NOT archived;

-- 6. Bookings Table (With Database-Level Overlap Exclusion & Settlement Fields)
CREATE TABLE IF NOT EXISTS bookings (
    id VARCHAR(64) PRIMARY KEY,
    car_id VARCHAR(64) NOT NULL REFERENCES cars(id) ON DELETE RESTRICT,
    customer_id VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    start_date DATE NOT NULL,
    end_date DATE NOT NULL,
    pickup_location VARCHAR(150) NOT NULL,
    dropoff_location VARCHAR(150) NOT NULL,
    days INT NOT NULL,
    daily_rate NUMERIC(10, 2) NOT NULL,
    total_price NUMERIC(10, 2) NOT NULL,
    security_deposit NUMERIC(10, 2) NOT NULL,
    mileage_limit_km INT,
    excess_km_rate NUMERIC(8, 2),
    status booking_status NOT NULL DEFAULT 'pending_payment',
    payment_status payment_status NOT NULL DEFAULT 'pending',
    deposit_status deposit_status_type NOT NULL DEFAULT 'held',
    idempotency_key VARCHAR(64),
    special_requests TEXT NOT NULL DEFAULT '',
    paid_at TIMESTAMP WITH TIME ZONE,
    started_at TIMESTAMP WITH TIME ZONE,
    cancelled_at TIMESTAMP WITH TIME ZONE,
    cancelled_by VARCHAR(64) REFERENCES users(id),
    cancel_reason TEXT,
    completed_at TIMESTAMP WITH TIME ZONE,
    returned_on DATE,
    return_recorded_by VARCHAR(64) REFERENCES users(id),
    return_recorded_at TIMESTAMP WITH TIME ZONE,
    return_notes TEXT,
    km_driven INT,
    allowance_km INT,
    late_days INT,
    late_fee NUMERIC(10, 2),
    excess_km INT,
    excess_km_charge NUMERIC(10, 2),
    damage_charge NUMERIC(10, 2),
    deposit_deductions NUMERIC(10, 2),
    deposit_withheld NUMERIC(10, 2),
    deposit_refund_amount NUMERIC(10, 2),
    amount_due NUMERIC(10, 2),
    deposit_refunded_at TIMESTAMP WITH TIME ZONE,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT chk_booking_dates CHECK (end_date >= start_date),
    CONSTRAINT excl_bookings_no_overlap EXCLUDE USING gist (
        car_id WITH =,
        daterange(start_date, end_date, '[]') WITH &&
    ) WHERE (status IN ('pending_payment', 'confirmed', 'active'))
);

CREATE INDEX IF NOT EXISTS idx_bookings_car_dates ON bookings(car_id, start_date, end_date);
CREATE INDEX IF NOT EXISTS idx_bookings_customer ON bookings(customer_id);
CREATE INDEX IF NOT EXISTS idx_bookings_status ON bookings(status);
CREATE UNIQUE INDEX IF NOT EXISTS idx_bookings_idempotency
    ON bookings(customer_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL AND payment_status <> 'failed';

-- 7. Payments Table (JazzCash, EasyPaisa, Card Ledger)
CREATE TABLE IF NOT EXISTS payments (
    id VARCHAR(64) PRIMARY KEY,
    booking_id VARCHAR(64) NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
    amount NUMERIC(10, 2) NOT NULL,
    deposit_amount NUMERIC(10, 2) NOT NULL,
    payment_method payment_method NOT NULL,
    account_or_card_last4 VARCHAR(10) NOT NULL,
    transaction_reference VARCHAR(100) UNIQUE NOT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'completed',
    deposit_status deposit_status_type NOT NULL DEFAULT 'held',
    deposit_refund_amount NUMERIC(10, 2),
    deposit_refunded_at TIMESTAMP WITH TIME ZONE,
    refunded_at TIMESTAMP WITH TIME ZONE,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_payments_booking ON payments(booking_id);

-- 8. Fleet Maintenance Records
CREATE TABLE IF NOT EXISTS maintenance_records (
    id VARCHAR(64) PRIMARY KEY,
    car_id VARCHAR(64) NOT NULL REFERENCES cars(id) ON DELETE CASCADE,
    service_type VARCHAR(150) NOT NULL,
    cost NUMERIC(10, 2) NOT NULL,
    service_date DATE NOT NULL,
    notes TEXT NOT NULL DEFAULT '',
    status VARCHAR(20) NOT NULL DEFAULT 'completed',
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_maintenance_car ON maintenance_records(car_id);

-- 9. Notifications Log (SES & SNS Audit Trail)
CREATE TABLE IF NOT EXISTS notifications (
    id VARCHAR(64) PRIMARY KEY,
    user_id VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    channel VARCHAR(20) NOT NULL, -- 'ses_email' or 'sns_sms'
    recipient VARCHAR(150) NOT NULL,
    title VARCHAR(200) NOT NULL,
    body TEXT NOT NULL,
    sent_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_notifications_user_sent ON notifications(user_id, sent_at DESC);
