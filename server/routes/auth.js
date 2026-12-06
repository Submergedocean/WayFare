const express = require('express');
const crypto = require('crypto');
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

// Password changes need the current password, so limit guesses with a stolen session
const passwordChangeLimiter = rateLimiter({
  name: 'auth-change-password',
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: 'Too many password change attempts. Please try again later.'
});

// Cap logout churn so repeated requests cannot bloat revoked_tokens storage
const logoutLimiter = rateLimiter({
  name: 'auth-logout',
  windowMs: 15 * 60 * 1000,
  max: 30,
  message: 'Too many sign-out requests. Please try again later.'
});

// Seeded accounts behind the 1-click persona switcher (passwords never leave the server)
const DEMO_PERSONAS = {
  customer: 'ahsan@wayfare.pk',
  owner: 'owner@karachimotors.pk',
  admin: 'admin@wayfare.pk'
};

// Two-tier brute-force guard on top of the per-IP rate limit:
// 1) 5 wrong passwords from the same (IP, email) lock that IP out of that email for 15 minutes (stops single-IP
//    guessing without letting one stranger lock the admin out from another network).
// 2) 50 wrong passwords across ALL IPs for one email in 15 minutes lock that email globally (stops distributed
//    multi-IP password spraying). Unknown emails are counted the same way so lockouts never reveal registered emails.
const MAX_FAILED_LOGINS = 5;
const MAX_FAILED_LOGINS_PER_ACCOUNT = 50;
const FAILED_LOGIN_WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILED_LOGIN_ENTRIES = 10000;
const failedLogins = new Map();        // "ip|email" -> { count, resetTime }
const accountFailedLogins = new Map(); // "email"    -> { count, resetTime }

const clientIp = req => (req && (req.ip || (req.socket && req.socket.remoteAddress))) || 'unknown';
const emailKey = email => email.toLowerCase().trim();
const loginKey = (req, email) => `${clientIp(req)}|${emailKey(email)}`;

function remainingLockSeconds(map, key, threshold) {
  const record = map.get(key);
  if (!record) return 0;
  if (Date.now() > record.resetTime) {
    map.delete(key);
    return 0;
  }
  return record.count >= threshold ? Math.ceil((record.resetTime - Date.now()) / 1000) : 0;
}

function incrementBucket(map, key) {
  const record = map.get(key);
  if (!record || Date.now() > record.resetTime) {
    if (!record && map.size >= MAX_FAILED_LOGIN_ENTRIES) {
      const oldestKey = map.keys().next().value;
      if (oldestKey !== undefined) map.delete(oldestKey);
    }
    map.set(key, { count: 1, resetTime: Date.now() + FAILED_LOGIN_WINDOW_MS });
  } else {
    record.count += 1;
  }
}

function lockedOutSeconds(req, email) {
  if (email.length > 254) return 0;
  const byIp = remainingLockSeconds(failedLogins, loginKey(req, email), MAX_FAILED_LOGINS);
  const byAccount = remainingLockSeconds(accountFailedLogins, emailKey(email), MAX_FAILED_LOGINS_PER_ACCOUNT);
  return Math.max(byIp, byAccount);
}

function recordFailedLogin(req, email) {
  if (email.length > 254) return; // not a real address; don't let junk fill the maps
  incrementBucket(failedLogins, loginKey(req, email));
  incrementBucket(accountFailedLogins, emailKey(email));
}

setInterval(() => {
  const now = Date.now();
  for (const map of [failedLogins, accountFailedLogins]) {
    for (const [key, record] of map.entries()) {
      if (now > record.resetTime) map.delete(key);
    }
  }
}, 5 * 60 * 1000).unref();

// Hash of a random string; compared against when the email is unknown (see /login)
const DUMMY_PASSWORD_HASH = bcrypt.hashSync(crypto.randomBytes(16).toString('hex'), 10);

const NAME_PATTERN_BAD = /[\u0000-\u001f\u007f<>]/;
const PHONE_PATTERN = /^\+?[0-9][0-9 ()-]{6,19}$/;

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

// tv (token version) ties the token to the user's current password; jti lets "Log out" end just this session
function signToken(user) {
  return jwt.sign(
    { id: user.id, email: user.email, role: user.role, tv: user.token_version || 0, jti: crypto.randomUUID() },
    config.jwtSecret,
    { algorithm: 'HS256', expiresIn: config.jwtExpiresIn }
  );
}

/**
 * GET /api/auth/config
 * Public client configuration (whether the demo persona switcher is enabled)
 */
router.get('/config', async (req, res) => {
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
router.post('/demo-login', demoLoginLimiter, async (req, res) => {
  if (!config.demoMode) {
    return res.status(404).json({ success: false, message: 'Demo login is disabled on this deployment.' });
  }

  const role = req.body && req.body.role;
  const email = Object.hasOwn(DEMO_PERSONAS, role) ? DEMO_PERSONAS[role] : null;
  if (!email) {
    return res.status(400).json({ success: false, message: "role must be 'customer', 'owner' or 'admin'." });
  }

  const user = await db.users.findByEmail(email);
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
    if (cleanName.length < 2 || cleanName.length > 100 || NAME_PATTERN_BAD.test(cleanName)) {
      return res.status(400).json({ success: false, message: 'Name must be 2-100 characters without < or >.' });
    }

    // Email validation
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (email.length > 254 || !emailRegex.test(email.trim())) {
      return res.status(400).json({ success: false, message: 'Invalid email address.' });
    }

    const cleanPhone = phone.trim();
    if (!PHONE_PATTERN.test(cleanPhone)) {
      return res.status(400).json({ success: false, message: 'Enter a valid phone number, e.g. +92 300 1234567.' });
    }

    if (password.length < 8 || password.length > 128) {
      return res.status(400).json({ success: false, message: 'Password must be 8-128 characters.' });
    }

    // Check duplicate
    const existing = await db.users.findByEmail(email);
    if (existing) {
      return res.status(409).json({
        success: false,
        message: 'An account with this email address already exists.'
      });
    }

    const password_hash = await bcrypt.hash(password, 10);
    const validRole = ['customer', 'owner'].includes(role) ? role : 'customer';

    // Hashing takes a moment, so the email is checked again together with the save: two sign-ups with the same
    // email at the same moment can't both succeed
    const newUser = await db.withTransaction(async () => {
      if (await db.users.findByEmail(email)) return null;
      return db.users.create({
        name: cleanName,
        email,
        password_hash,
        phone: cleanPhone,
        role: validRole,
        kyc_status: 'not_submitted',
        // New fleet owners must be approved by an admin before they can list cars
        owner_status: validRole === 'owner' ? 'pending' : undefined
      });
    });
    if (!newUser) {
      return res.status(409).json({
        success: false,
        message: 'An account with this email address already exists.'
      });
    }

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

    const lockedFor = lockedOutSeconds(req, email);
    if (lockedFor > 0) {
      res.setHeader('Retry-After', lockedFor);
      return res.status(429).json({
        success: false,
        message: `Too many failed sign-in attempts for this account. Try again in ${Math.ceil(lockedFor / 60)} minute(s).`,
        retryAfterSeconds: lockedFor
      });
    }

    // Always run bcrypt, even for unknown emails, so response time doesn't reveal which emails are registered
    const user = await db.users.findByEmail(email);
    const match = await bcrypt.compare(password, user ? user.password_hash : DUMMY_PASSWORD_HASH);
    if (!user || !match) {
      recordFailedLogin(req, email);
      return res.status(401).json({ success: false, message: 'Invalid email or password.' });
    }
    failedLogins.delete(loginKey(req, email));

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
router.get('/me', authenticate, async (req, res) => {
  const user = await db.users.findById(req.user.id);
  if (!user) {
    return res.status(404).json({ success: false, message: 'User not found.' });
  }

  const kyc = await db.kyc.findByUserId(user.id);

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

/**
 * POST /api/auth/logout
 * Ends this session on the server, so the token stops working even if it was copied.
 */
router.post('/logout', logoutLimiter, authenticate, async (req, res) => {
  if (req.auth.jti && req.auth.exp) {
    await db.revokedTokens.add(req.auth.jti, new Date(req.auth.exp * 1000).toISOString());
  }
  return res.json({ success: true, message: 'Signed out.' });
});

/**
 * PUT /api/auth/profile
 * body { name?, phone? }. The email is the sign-in name and stays fixed.
 */
router.put('/profile', authenticate, async (req, res) => {
  const { name, phone } = req.body || {};
  const updates = {};
  const errors = [];

  if (name !== undefined) {
    const cleanName = typeof name === 'string' ? name.trim() : '';
    if (cleanName.length < 2 || cleanName.length > 100 || NAME_PATTERN_BAD.test(cleanName)) {
      errors.push('Name must be 2-100 characters without < or >.');
    } else {
      updates.name = cleanName;
    }
  }
  if (phone !== undefined) {
    const cleanPhone = typeof phone === 'string' ? phone.trim() : '';
    if (!PHONE_PATTERN.test(cleanPhone)) errors.push('Enter a valid phone number, e.g. +92 300 1234567.');
    else updates.phone = cleanPhone;
  }
  if (errors.length > 0) return res.status(400).json({ success: false, message: errors.join(' '), errors });
  if (Object.keys(updates).length === 0) {
    return res.status(400).json({ success: false, message: 'Nothing to update. Send a name or a phone number.' });
  }

  const user = await db.users.update(req.user.id, updates);
  if (!user) return res.status(401).json({ success: false, message: 'Your session has ended. Please sign in again.' });
  return res.json({ success: true, message: 'Profile updated.', user: publicUser(user) });
});

/**
 * POST /api/auth/change-password
 * body { current_password, new_password }. Every other session of this account ends; this one gets a new token.
 */
router.post('/change-password', passwordChangeLimiter, authenticate, async (req, res) => {
  try {
    const { current_password: currentPassword, new_password: newPassword } = req.body || {};
    if (typeof currentPassword !== 'string' || typeof newPassword !== 'string' || !currentPassword) {
      return res.status(400).json({ success: false, message: 'Current and new password are required.' });
    }
    if (newPassword.length < 8 || newPassword.length > 128) {
      return res.status(400).json({ success: false, message: 'The new password must be 8-128 characters.' });
    }

    const user = await db.users.findById(req.user.id);
    if (!user) return res.status(401).json({ success: false, message: 'Your session has ended. Please sign in again.' });
    if (!(await bcrypt.compare(currentPassword, user.password_hash))) {
      return res.status(400).json({ success: false, message: 'Your current password is not correct.' });
    }
    if (await bcrypt.compare(newPassword, user.password_hash)) {
      return res.status(400).json({ success: false, message: 'The new password must be different from the current one.' });
    }

    // Hashing is slow, so it runs before the transaction. Inside it the user is read again: if the password
    // changed in the meantime (another request), the check above no longer holds and this change is refused.
    const newHash = await bcrypt.hash(newPassword, 10);
    const updated = await db.withTransaction(async () => {
      const current = await db.users.findById(user.id);
      if (!current || current.password_hash !== user.password_hash) return null;
      return db.users.update(user.id, {
        password_hash: newHash,
        token_version: (current.token_version || 0) + 1,
        password_changed_at: new Date().toISOString()
      });
    });
    if (!updated) {
      return res.status(409).json({ success: false, message: 'Your password was just changed from another session. Sign in again.' });
    }
    try {
      await db.notifications.create({
        user_id: user.id,
        channel: 'ses_email',
        recipient: user.email,
        title: 'Your WayFare password was changed',
        body: `Hello ${user.name}, the password for your WayFare account was just changed and other devices were signed out. If this wasn't you, contact WayFare support.`
      });
    } catch (err) {
      console.error('Password change notification could not be stored:', err.message);
    }

    return res.json({
      success: true,
      message: 'Password changed. Other devices have been signed out.',
      token: signToken(updated),
      user: publicUser(updated)
    });
  } catch (err) {
    console.error('Password change error:', err);
    return res.status(500).json({ success: false, message: 'Failed to change the password.' });
  }
});

module.exports = router;
