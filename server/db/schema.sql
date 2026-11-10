-- ====================================================================
-- WayFare Database Schema for PostgreSQL / Amazon RDS
-- Bahria University CSC-490 Cloud Computing Project
-- Authors: Ahsanullah Muhammad Rauf, Saniya Raza, Aiesha Asad
-- ====================================================================

-- 1. Create Enums / Types
CREATE TYPE user_role AS ENUM ('customer', 'owner', 'admin');
CREATE TYPE kyc_status AS ENUM ('not_submitted', 'pending', 'verified', 'rejected');
CREATE TYPE car_category AS ENUM ('Sedan', 'SUV', 'Hatchback', 'Luxury');
CREATE TYPE transmission_type AS ENUM ('Automatic', 'Manual');
CREATE TYPE fuel_type AS ENUM ('Petrol', 'Hybrid', 'Diesel', 'Electric');
CREATE TYPE car_status AS ENUM ('available', 'maintenance', 'rented');
CREATE TYPE booking_status AS ENUM ('pending_payment', 'confirmed', 'active', 'completed', 'cancelled');
CREATE TYPE payment_status AS ENUM ('unpaid', 'paid', 'refunded');
CREATE TYPE payment_method AS ENUM ('jazzcash', 'easypaisa', 'card');

-- 2. Users Table
CREATE TABLE IF NOT EXISTS users (
    id VARCHAR(64) PRIMARY KEY,
    name VARCHAR(150) NOT NULL,
    email VARCHAR(255) UNIQUE NOT NULL,
    password_hash VARCHAR(255) NOT NULL,
    phone VARCHAR(30) NOT NULL,
    role user_role DEFAULT 'customer',
    kyc_status kyc_status DEFAULT 'not_submitted',
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);
CREATE INDEX IF NOT EXISTS idx_users_role ON users(role);

-- 3. KYC Documents Table (Protected Government Identification)
CREATE TABLE IF NOT EXISTS kyc_documents (
    id VARCHAR(64) PRIMARY KEY,
    user_id VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    cnic_number VARCHAR(20) NOT NULL,
    license_number VARCHAR(50) NOT NULL,
    cnic_front_path VARCHAR(255) NOT NULL,
    cnic_back_path VARCHAR(255) NOT NULL,
    license_path VARCHAR(255) NOT NULL,
    status kyc_status DEFAULT 'pending',
    reviewed_by VARCHAR(64) REFERENCES users(id),
    rejection_reason TEXT,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    reviewed_at TIMESTAMP WITH TIME ZONE
);

CREATE INDEX IF NOT EXISTS idx_kyc_user ON kyc_documents(user_id);
CREATE INDEX IF NOT EXISTS idx_kyc_status ON kyc_documents(status);

-- 4. Cars & Fleet Inventory Table
CREATE TABLE IF NOT EXISTS cars (
    id VARCHAR(64) PRIMARY KEY,
    owner_id VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    title VARCHAR(150) NOT NULL,
    make VARCHAR(50) NOT NULL,
    model VARCHAR(50) NOT NULL,
    year INT NOT NULL,
    category car_category DEFAULT 'Sedan',
    transmission transmission_type DEFAULT 'Automatic',
    fuel_type fuel_type DEFAULT 'Petrol',
    seats INT DEFAULT 5,
    luggage_capacity INT DEFAULT 2,
    daily_rate NUMERIC(10, 2) NOT NULL,
    security_deposit NUMERIC(10, 2) NOT NULL DEFAULT 15000,
    location_area VARCHAR(100) NOT NULL,
    plate_number VARCHAR(30) UNIQUE NOT NULL,
    image_url VARCHAR(500) NOT NULL,
    features JSONB DEFAULT '[]'::jsonb,
    mileage_limit_km INT DEFAULT 150,
    excess_km_rate NUMERIC(6, 2) DEFAULT 30.00,
    status car_status DEFAULT 'available',
    rating NUMERIC(3, 2) DEFAULT 5.0,
    total_trips INT DEFAULT 0,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_cars_owner ON cars(owner_id);
CREATE INDEX IF NOT EXISTS idx_cars_status ON cars(status);
CREATE INDEX IF NOT EXISTS idx_cars_category ON cars(category);
CREATE INDEX IF NOT EXISTS idx_cars_location ON cars(location_area);

-- 5. Bookings Table (With Overlap Prevention Constraints)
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
    status booking_status DEFAULT 'pending_payment',
    payment_status payment_status DEFAULT 'unpaid',
    special_requests TEXT,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT chk_booking_dates CHECK (end_date >= start_date)
);

CREATE INDEX IF NOT EXISTS idx_bookings_car_dates ON bookings(car_id, start_date, end_date);
CREATE INDEX IF NOT EXISTS idx_bookings_customer ON bookings(customer_id);
CREATE INDEX IF NOT EXISTS idx_bookings_status ON bookings(status);

-- 6. Payments Table (JazzCash, EasyPaisa, Card Ledger)
CREATE TABLE IF NOT EXISTS payments (
    id VARCHAR(64) PRIMARY KEY,
    booking_id VARCHAR(64) NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
    amount NUMERIC(10, 2) NOT NULL,
    deposit_amount NUMERIC(10, 2) NOT NULL,
    payment_method payment_method NOT NULL,
    account_or_card_last4 VARCHAR(10) NOT NULL,
    transaction_reference VARCHAR(100) UNIQUE NOT NULL,
    status VARCHAR(20) DEFAULT 'completed',
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_payments_booking ON payments(booking_id);

-- 7. Fleet Maintenance Records
CREATE TABLE IF NOT EXISTS maintenance_records (
    id VARCHAR(64) PRIMARY KEY,
    car_id VARCHAR(64) NOT NULL REFERENCES cars(id) ON DELETE CASCADE,
    service_type VARCHAR(150) NOT NULL,
    cost NUMERIC(10, 2) NOT NULL,
    service_date DATE NOT NULL,
    notes TEXT,
    status VARCHAR(20) DEFAULT 'completed',
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_maintenance_car ON maintenance_records(car_id);

-- 8. Notifications Log (SES & SNS Audit Trail)
CREATE TABLE IF NOT EXISTS notifications (
    id VARCHAR(64) PRIMARY KEY,
    user_id VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    channel VARCHAR(20) NOT NULL, -- 'ses_email' or 'sns_sms'
    recipient VARCHAR(150) NOT NULL,
    title VARCHAR(200) NOT NULL,
    body TEXT NOT NULL,
    sent_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);
