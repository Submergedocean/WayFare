const express = require('express');
const cors = require('cors');
const path = require('path');
const config = require('./config');
const { acquireDataLock, assertNoSeededPasswords } = require('./services/startupChecks');
const errorHandler = require('./middleware/errorHandler');
const rateLimiter = require('./middleware/rateLimiter');

// Route imports
const authRoutes = require('./routes/auth');
const carsRoutes = require('./routes/cars');
const bookingsRoutes = require('./routes/bookings');
const kycRoutes = require('./routes/kyc');
const fleetRoutes = require('./routes/fleet');
const aiRoutes = require('./routes/ai');
const adminRoutes = require('./routes/admin');
const notificationRoutes = require('./routes/notifications');

const app = express();

// Behind AWS ALB / CloudFront, req.ip must come from X-Forwarded-For (see TRUST_PROXY in .env.example)
app.set('trust proxy', config.trustProxy);

app.disable('x-powered-by');

// The frontend is served by this same server, so cross-origin API access is off unless CORS_ORIGINS lists origins
if (config.corsOrigins.length > 0) {
  app.use(cors({ origin: config.corsOrigins }));
}

// JSON bodies are small (file uploads go through multer separately)
app.use(express.json({ limit: '100kb' }));

// A request without a JSON body leaves req.body undefined; routes can then read fields safely and answer 400
app.use((req, res, next) => {
  if (req.body === undefined) req.body = {};
  next();
});

// Security headers. The CSP only allows this site's own scripts, so injected HTML can't run code.
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com",
  "img-src 'self' https: data: blob:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'"
].join('; ');

app.use((req, res, next) => {
  res.setHeader('Content-Security-Policy', CONTENT_SECURITY_POLICY);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (config.isProduction) {
    // Only meaningful over HTTPS; never sent locally so localhost isn't pinned to HTTPS
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
});

// Serve frontend static assets
const publicDir = path.join(__dirname, '..', 'public');
app.use(express.static(publicDir));

// Health check endpoint (for load balancer probes); deliberately reveals no configuration
app.get('/api/health', (req, res) => {
  res.json({ status: 'healthy', timestamp: new Date().toISOString() });
});

// Broad per-IP ceiling for the whole API; individual routes add stricter limits.
// It comes first so requests that are turned away never reach the status refresh below.
app.use('/api', rateLimiter({
  name: 'api',
  windowMs: 60 * 1000,
  max: 600,
  message: 'Too many requests from this network. Please slow down and try again shortly.'
}));

// Keep booking statuses (confirmed -> active -> completed) in line with the calendar; runs at most once a minute
const BookingEngine = require('./services/bookingEngine');
app.use('/api', async (req, res, next) => {
  try {
    await BookingEngine.refreshStatusesIfDue();
  } catch (err) {
    console.error('Booking status refresh failed:', err);
  }
  next();
});

// API Routes
app.use('/api/auth', authRoutes);
app.use('/api/cars', carsRoutes);
app.use('/api/bookings', bookingsRoutes);
app.use('/api/kyc', kycRoutes);
app.use('/api/fleet', fleetRoutes);
app.use('/api/ai', aiRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/notifications', notificationRoutes);

// Fallback to index.html for SPA client navigation
app.use((req, res, next) => {
  if (req.path.startsWith('/api')) {
    return res.status(404).json({ success: false, message: `Endpoint ${req.method} ${req.path} not found.` });
  }
  res.sendFile(path.join(publicDir, 'index.html'));
});

// Centralized error handling
app.use(errorHandler);

// Start the HTTP server only when run directly (npm start / npm run dev), not when imported by tests
// Starts the HTTP server. Tests load `app` directly and skip these start-up checks.
async function start(port = config.port, host = config.host) {
  acquireDataLock(config.dataDir);
  await assertNoSeededPasswords(config);

  const server = app.listen(port, host, () => {
    console.log('========================================================');
    console.log(`🚀 WayFare Server is running at http://localhost:${port}`);
    console.log(`🔌 Reachable from: ${host === '0.0.0.0' ? 'any device on this network' : 'this computer only'} (HOST=${host})`);
    console.log(`📍 Mode: ${config.usePostgres ? 'PostgreSQL (RDS)' : 'Local File Persistence'}`);
    console.log(`🤖 AI Fleet Assistant: ${config.aiDriver}`);
    console.log(`🗄️  File storage: ${config.storageDriver === 's3' ? `S3 (${config.aws.s3Bucket})` : 'local disk'}`);
    console.log(`📬 Notifications: ${config.notificationDriver}`);
    console.log(`🎭 Demo persona switcher: ${config.demoMode ? 'ENABLED' : 'disabled'}`);
    console.log('========================================================');
    if (config.demoMode && host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') {
      console.warn('⚠️  DEMO_MODE is on and the app is reachable from other devices: anyone on this network can sign in as the demo admin.');
    }
  });

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`❌ Port ${port} is already in use. Stop the other program (or WayFare server) using it, or set PORT in .env.`);
      process.exit(1);
    }
    throw err;
  });

  const statusInterval = setInterval(() => {
    BookingEngine.refreshStatuses().catch(err => console.error('Scheduled booking status refresh failed:', err));
  }, 60 * 1000).unref();

  // Ctrl+C, `npm run dev` restarts and service managers: finish open requests, then exit (which releases the data lock)
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => {
      clearInterval(statusInterval);
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 3000).unref();
    });
  }
  return server;
}

if (require.main === module) {
  start().catch(err => {
    console.error(`❌ ${err.message}`);
    process.exit(1);
  });
}

module.exports = { app, start };
