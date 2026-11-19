const jwt = require('jsonwebtoken');
const config = require('../config');
const db = require('../db');

// Fleet owners start as 'pending' until an admin approves them. Owners created before this
// workflow existed (e.g. seeded accounts without the field) count as approved.
function ownerStatus(user) {
  if (user.role !== 'owner') return null;
  return user.owner_status || 'approved';
}

// Verify JWT token from Authorization header
async function authenticate(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({
      success: false,
      message: 'Access denied. Missing or malformed authorization header.'
    });
  }

  const token = authHeader.split(' ')[1];
  let decoded;
  try {
    decoded = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] });
  } catch (err) {
    if (err.name === 'TokenExpiredError') {
      return res.status(401).json({
        success: false,
        message: 'Session expired. Please log in again.'
      });
    }
    return res.status(403).json({
      success: false,
      message: 'Invalid or forged authentication token.'
    });
  }

  // The token is genuine. From here on a failure is the data layer's (answered as a server error by the error
  // handler), never a reason to tell the browser its token is forged.
  const user = await db.users.findById(decoded.id);
  if (!user) {
    return res.status(401).json({
      success: false,
      message: 'Invalid session: User account no longer exists.'
    });
  }

  // A password change ends every older session (token_version goes up); "Log out" ends this one (its jti is revoked)
  if ((decoded.tv || 0) !== (user.token_version || 0) || (decoded.jti && await db.revokedTokens.has(decoded.jti))) {
    return res.status(401).json({
      success: false,
      message: 'Your session has ended. Please sign in again.'
    });
  }
  req.auth = { jti: decoded.jti || null, exp: decoded.exp || null };

  req.user = {
    id: user.id,
    name: user.name,
    email: user.email,
    role: user.role,
    kyc_status: user.kyc_status,
    owner_status: ownerStatus(user)
  };

  return next();
}

// Restrict access by roles
function requireRole(...allowedRoles) {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ success: false, message: 'Unauthenticated.' });
    }
    if (!allowedRoles.includes(req.user.role)) {
      return res.status(403).json({
        success: false,
        message: `Forbidden: This resource requires [${allowedRoles.join(' or ')}] privileges.`
      });
    }
    next();
  };
}

// Require verified KYC before booking
function requireVerifiedKYC(req, res, next) {
  if (!req.user) {
    return res.status(401).json({ success: false, message: 'Unauthenticated.' });
  }
  // Admins bypass KYC
  if (req.user.role === 'admin') {
    return next();
  }
  if (req.user.kyc_status !== 'verified') {
    return res.status(403).json({
      success: false,
      requires_kyc: true,
      message: 'Identity verification required. Please complete paperless CNIC & Driving License upload first.'
    });
  }
  next();
}

// Only approved fleet owners (or admins) may list or change vehicles
function requireApprovedOwner(req, res, next) {
  if (!req.user) {
    return res.status(401).json({ success: false, message: 'Unauthenticated.' });
  }
  if (req.user.role === 'admin' || req.user.owner_status === 'approved') {
    return next();
  }
  return res.status(403).json({
    success: false,
    requires_owner_approval: true,
    owner_status: req.user.owner_status,
    message: req.user.owner_status === 'rejected'
      ? 'Your fleet partner application was not approved. Contact WayFare support for details.'
      : 'Your fleet partner account is awaiting admin approval. You can list vehicles once it is approved.'
  });
}

module.exports = {
  authenticate,
  requireRole,
  requireVerifiedKYC,
  requireApprovedOwner,
  ownerStatus
};
