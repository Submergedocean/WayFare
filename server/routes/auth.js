const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const config = require('../config');
const db = require('../db');
const { authenticate, ownerStatus } = require('../middleware/auth');
const rateLimiter = require('../middleware/rateLimiter');

const router = express.Router();

// Brute-force protection on password login (per IP)
const loginLimiter = rateLimiter({
  name: 'auth-login',
  windowMs: 60 * 1000,
  max: 10,
  message: 'Too many login attempts. Please wait a minute before retrying.'
});

// Demo persona switching is password-less, so a looser limit keeps a lab of evaluators on one network working
const demoLoginLimiter = rateLimiter({
  name: 'auth-demo-login',
  windowMs: 60 * 1000,
  max: 60,
  message: 'Too many persona switches. Please wait a minute before retrying.'
});

// Sign-ups are expensive (bcrypt) and create data, so limit account creation per IP
const registerLimiter = rateLimiter({
  name: 'auth-register',
  windowMs: 15 * 60 * 1000,
  max: 20,
  message: 'Too many accounts created from this network. Please try again later.'
});

// Seeded accounts behind the 1-click persona switcher (passwords never leave the server)
const DEMO_PERSONAS = {
  customer: 'ahsan@wayfare.pk',
  owner: 'owner@karachimotors.pk',
  admin: 'admin@wayfare.pk'
};

// Per-account guard on top of the per-IP limit: after 5 wrong passwords for one email, that email is locked for
// 15 minutes, whichever network the guesses come from. Unknown emails are counted the same way, so the lock
// never reveals whether an account exists. (Counters live in this process, like the rate limiter.)
const MAX_FAILED_LOGINS = 5;
const FAILED_LOGIN_WINDOW_MS = 15 * 60 * 1000;
const failedLogins = new Map(); // email -> { count, resetTime }

const loginKey = email => email.toLowerCase().trim();

function lockedOutSeconds(email) {
  const record = failedLogins.get(loginKey(email));
  if (!record) return 0;
  if (Date.now() > record.resetTime) {
    failedLogins.delete(loginKey(email));
    return 0;
  }
  return record.count >= MAX_FAILED_LOGINS ? Math.ceil((record.resetTime - Date.now()) / 1000) : 0;
}

function recordFailedLogin(email) {
  if (email.length > 254) return; // not a real address; don't let junk fill the map
  const key = loginKey(email);
  const record = failedLogins.get(key);
  if (!record || Date.now() > record.resetTime) {
    failedLogins.set(key, { count: 1, resetTime: Date.now() + FAILED_LOGIN_WINDOW_MS });
  } else {
    record.count += 1;
  }
}

setInterval(() => {
  const now = Date.now();
  for (const [key, record] of failedLogins.entries()) {
    if (now > record.resetTime) failedLogins.delete(key);
  }
}, 5 * 60 * 1000).unref();

// Hash of a random string; compared against when the email is unknown (see /login)
const DUMMY_PASSWORD_HASH = bcrypt.hashSync(require('crypto').randomBytes(16).toString('hex'), 10);

// The user fields safe to return to the client
function publicUser(user) {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    phone: user.phone,
    role: user.role,
    kyc_status: user.kyc_status,
    owner_status: ownerStatus(user)
  };
}

function signToken(user) {
  return jwt.sign(
    { id: user.id, email: user.email, role: user.role },
    config.jwtSecret,
    { algorithm: 'HS256', expiresIn: config.jwtExpiresIn }
  );
}

/**
 * GET /api/auth/config
 * Public client configuration (whether the demo persona switcher is enabled)
 */
router.get('/config', (req, res) => {
  return res.json({
    success: true,
    demo_mode: config.demoMode,
    // Lets the persona bar highlight the exact demo account that is signed in (emails only, never passwords)
    demo_personas: config.demoMode ? DEMO_PERSONAS : {}
  });
});

/**
 * POST /api/auth/demo-login
 * Body: { role: 'customer' | 'owner' | 'admin' }. Only available when DEMO_MODE is enabled.
 */
router.post('/demo-login', demoLoginLimiter, (req, res) => {
  if (!config.demoMode) {
    return res.status(404).json({ success: false, message: 'Demo login is disabled on this deployment.' });
  }

  const role = req.body && req.body.role;
  const email = Object.hasOwn(DEMO_PERSONAS, role) ? DEMO_PERSONAS[role] : null;
  if (!email) {
    return res.status(400).json({ success: false, message: "role must be 'customer', 'owner' or 'admin'." });
  }

  const user = db.users.findByEmail(email);
  if (!user) {
    return res.status(404).json({ success: false, message: 'Demo account not found. Run `npm run seed` first.' });
  }

  return res.json({
    success: true,
    message: 'Demo login successful.',
    token: signToken(user),
    user: publicUser(user)
  });
});

/**
 * POST /api/auth/register
 */
router.post('/register', registerLimiter, async (req, res) => {
  try {
    const { name, email, password, phone, role } = req.body || {};

    if ([name, email, password, phone].some(v => typeof v !== 'string' || !v.trim())) {
      return res.status(400).json({
        success: false,
        message: 'Name, email, password, and phone number are required.'
      });
    }

    const cleanName = name.trim();
    if (cleanName.length < 2 || cleanName.length > 100 || /[\u0000-\u001f\u007f<>]/.test(cleanName)) {
      return res.status(400).json({ success: false, message: 'Name must be 2-100 characters without < or >.' });
    }

    // Email validation
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (email.length > 254 || !emailRegex.test(email.trim())) {
      return res.status(400).json({ success: false, message: 'Invalid email address.' });
    }

    const cleanPhone = phone.trim();
    if (!/^\+?[0-9][0-9 ()-]{6,19}$/.test(cleanPhone)) {
      return res.status(400).json({ success: false, message: 'Enter a valid phone number, e.g. +92 300 1234567.' });
    }

    if (password.length < 8 || password.length > 128) {
      return res.status(400).json({ success: false, message: 'Password must be 8-128 characters.' });
    }

    // Check duplicate
    const existing = db.users.findByEmail(email);
    if (existing) {
      return res.status(409).json({
        success: false,
        message: 'An account with this email address already exists.'
      });
    }

    const password_hash = await bcrypt.hash(password, 10);
    const validRole = ['customer', 'owner'].includes(role) ? role : 'customer';

    const newUser = db.users.create({
      name: cleanName,
      email,
      password_hash,
      phone: cleanPhone,
      role: validRole,
      kyc_status: 'not_submitted',
      // New fleet owners must be approved by an admin before they can list cars
      owner_status: validRole === 'owner' ? 'pending' : undefined
    });

    const token = signToken(newUser);

    return res.status(201).json({
      success: true,
      message: validRole === 'owner'
        ? 'Account created. Your fleet partner application is pending admin approval.'
        : 'Account created successfully.',
      token,
      user: publicUser(newUser)
    });
  } catch (err) {
    console.error('Registration error:', err);
    return res.status(500).json({ success: false, message: 'Failed to complete registration.' });
  }
});

/**
 * POST /api/auth/login
 */
router.post('/login', loginLimiter, async (req, res) => {
  try {
    const { email, password } = req.body || {};
    if (typeof email !== 'string' || typeof password !== 'string' || !email || !password) {
      return res.status(400).json({ success: false, message: 'Email and password are required.' });
    }

    const lockedFor = lockedOutSeconds(email);
    if (lockedFor > 0) {
      res.setHeader('Retry-After', lockedFor);
      return res.status(429).json({
        success: false,
        message: `Too many failed sign-in attempts for this account. Try again in ${Math.ceil(lockedFor / 60)} minute(s).`,
        retryAfterSeconds: lockedFor
      });
    }

    // Always run bcrypt, even for unknown emails, so response time doesn't reveal which emails are registered
    const user = db.users.findByEmail(email);
    const match = await bcrypt.compare(password, user ? user.password_hash : DUMMY_PASSWORD_HASH);
    if (!user || !match) {
      recordFailedLogin(email);
      return res.status(401).json({ success: false, message: 'Invalid email or password.' });
    }
    failedLogins.delete(loginKey(email));

    const token = signToken(user);

    return res.json({
      success: true,
      message: 'Login successful.',
      token,
      user: publicUser(user)
    });
  } catch (err) {
    console.error('Login error:', err);
    return res.status(500).json({ success: false, message: 'Server error during login.' });
  }
});

/**
 * GET /api/auth/me
 */
router.get('/me', authenticate, (req, res) => {
  const user = db.users.findById(req.user.id);
  if (!user) {
    return res.status(404).json({ success: false, message: 'User not found.' });
  }

  const kyc = db.kyc.findByUserId(user.id);

  return res.json({
    success: true,
    user: {
      id: user.id,
      name: user.name,
      email: user.email,
      phone: user.phone,
      role: user.role,
      kyc_status: user.kyc_status,
      owner_status: ownerStatus(user),
      created_at: user.created_at
    },
    kyc_document: kyc ? {
      id: kyc.id,
      cnic_number: kyc.cnic_number,
      license_number: kyc.license_number,
      status: kyc.status,
      rejection_reason: kyc.rejection_reason,
      created_at: kyc.created_at
    } : null
  });
});

module.exports = router;
