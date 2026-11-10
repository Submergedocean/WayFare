const path = require('path');
const crypto = require('crypto');
require('dotenv').config();

const env = process.env.NODE_ENV || 'development';
const isProduction = env === 'production';

// Secrets that have been published in this repo's docs or source and must never sign real tokens
const KNOWN_PUBLIC_SECRETS = [
  'wayfare_super_secret_jwt_key_change_in_production_2026',
  'wayfare_dev_secret_key_928347',
  'change_me'
];
const MIN_SECRET_LENGTH = 32;

// Production refuses to start without a strong secret; development falls back to a random per-process secret
function resolveJwtSecret() {
  const secret = (process.env.JWT_SECRET || '').trim();
  const problem = !secret
    ? 'JWT_SECRET is not set'
    : KNOWN_PUBLIC_SECRETS.includes(secret)
      ? 'JWT_SECRET is a publicly known example value'
      : secret.length < MIN_SECRET_LENGTH
        ? `JWT_SECRET is shorter than ${MIN_SECRET_LENGTH} characters`
        : null;

  if (!problem) return secret;

  const howToFix = `Generate one with: node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"`;
  if (isProduction) {
    throw new Error(`[config] Refusing to start in production: ${problem}. ${howToFix}`);
  }

  console.warn(`⚠️  [config] ${problem}. Using a random secret for this process only (sessions reset on restart). ${howToFix}`);
  return crypto.randomBytes(48).toString('hex');
}

// Express 'trust proxy': how many proxy hops in front of the app may set X-Forwarded-For.
// Local: unset (false). Behind one AWS ALB: 1. CloudFront -> ALB: 2. Never 'true' (lets clients spoof their IP).
function resolveTrustProxy() {
  const raw = (process.env.TRUST_PROXY || '').trim();
  if (!raw || raw === 'false') return false;
  if (/^\d+$/.test(raw)) return parseInt(raw, 10);
  if (raw === 'true') {
    throw new Error("[config] TRUST_PROXY=true would trust any client-supplied X-Forwarded-For. Use the number of proxy hops (e.g. 1 for an ALB).");
  }
  return raw; // e.g. 'loopback' or a comma-separated list of subnets
}

// Demo persona switcher (1-click login as seeded accounts). On by default in development, off in production.
const demoMode = process.env.DEMO_MODE !== undefined ? process.env.DEMO_MODE === 'true' : !isProduction;
if (isProduction && demoMode) {
  throw new Error('[config] Refusing to start in production with DEMO_MODE=true: anyone could sign in as the demo admin. Remove DEMO_MODE or set it to false.');
}

module.exports = {
  port: parseInt(process.env.PORT, 10) || 3000,
  // Network interface to listen on. In development only this computer can reach the app (127.0.0.1), because demo
  // mode lets anyone who can reach it sign in as the admin. Production listens on all interfaces (0.0.0.0) so a
  // load balancer can reach it. Set HOST=0.0.0.0 to show the app to other devices on your Wi-Fi.
  host: (process.env.HOST || '').trim() || (isProduction ? '0.0.0.0' : '127.0.0.1'),
  env,
  isProduction,
  jwtSecret: resolveJwtSecret(),
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || '7d',
  trustProxy: resolveTrustProxy(),

  // Extra origins allowed to call the API from a browser (comma-separated). Empty = same-origin only.
  corsOrigins: (process.env.CORS_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean),

  demoMode,

  // Database configuration
  usePostgres: process.env.USE_POSTGRES === 'true',
  databaseUrl: process.env.DATABASE_URL || 'postgresql://postgres:postgres@localhost:5432/wayfare_db',

  // Local JSON database folder (DATA_DIR lets tests use a throwaway copy instead of the real data)
  dataDir: process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(__dirname, 'db', 'data'),

  // Storage
  storageDriver: process.env.STORAGE_DRIVER || 'local',
  uploadDir: process.env.UPLOAD_DIR ? path.resolve(process.env.UPLOAD_DIR) : path.join(__dirname, 'uploads'),

  // AWS Configuration (for Cloud migration)
  aws: {
    region: process.env.AWS_REGION || 'ap-southeast-1',
    s3Bucket: process.env.AWS_S3_BUCKET_NAME || 'wayfare-documents-karachi',
    bedrockModel: process.env.AWS_BEDROCK_MODEL_ID || 'anthropic.claude-3-haiku-20240307-v1:0',
    sesSender: process.env.AWS_SES_SENDER_EMAIL || 'no-reply@wayfare.pk'
  },

  // AI Assistant mode
  aiDriver: process.env.AI_DRIVER || 'local',
  notificationDriver: process.env.NOTIFICATION_DRIVER || 'mock'
};
