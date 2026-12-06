// Checks run once when the server starts (not when tests load the app):
// - only one server process may use a data folder at a time, because each process keeps the JSON files cached
//   in memory and would overwrite the other's changes
// - production refuses to run with the demo accounts' published password still in place
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const db = require('../db');

const LOCK_FILE = '.server.lock';
const LOCK_HEARTBEAT_MS = 30 * 1000;
const LOCK_STALE_MS = 2 * 60 * 1000;
const HOSTNAME = os.hostname();

// Accounts created by `npm run seed`, whose password (password123) is printed in the README
const SEEDED_ACCOUNTS = ['ahsan@wayfare.pk', 'saniya@wayfare.pk', 'owner@karachimotors.pk', 'admin@wayfare.pk'];
const SEEDED_PASSWORD = 'password123';

function isRunning(pid) {
  try {
    process.kill(pid, 0); // signal 0 only checks that the process exists
    return true;
  } catch (err) {
    return err.code === 'EPERM'; // exists, but belongs to another user
  }
}

function isLiveLockHolder(holder, nowMs = Date.now()) {
  if (!holder || !Number.isInteger(holder.pid)) return false;
  // When the lock carries a different hostname (another container on a shared volume, or this Mac after a network
  // change), PID checks don't apply across hosts; treat it as live only while its heartbeat is fresh (< 2 min).
  if (holder.hostname && holder.hostname !== HOSTNAME) {
    const lastBeat = Date.parse(holder.updated_at || holder.started_at || '');
    return Number.isFinite(lastBeat) && (nowMs - lastBeat) < LOCK_STALE_MS;
  }
  return holder.pid !== process.pid && isRunning(holder.pid);
}

/**
 * Ensures no active WayFare server currently holds the data folder (used by CLI maintenance scripts such as seed).
 */
function assertDataUnlocked(dataDir, nowMs = Date.now()) {
  const lockPath = path.join(dataDir, LOCK_FILE);
  if (!fs.existsSync(lockPath)) return;
  let holder = null;
  try {
    holder = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  } catch (err) {
    return;
  }
  if (isLiveLockHolder(holder, nowMs)) {
    const error = new Error(`A running WayFare server (process ${holder.pid}) is currently using ${dataDir}. Stop the server before seeding.`);
    error.code = 'DATA_DIR_LOCKED';
    throw error;
  }
}

/**
 * Claims the data folder for this process. Throws when another running server holds it; a lock left behind by a
 * server that crashed is replaced. The lock is refreshed periodically and removed when this process exits.
 */
function acquireDataLock(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const lockPath = path.join(dataDir, LOCK_FILE);
  const instanceId = crypto.randomUUID();
  const startedAt = new Date().toISOString();
  const lockPayload = () => JSON.stringify({
    pid: process.pid,
    hostname: os.hostname(),
    instance_id: instanceId,
    started_at: startedAt,
    updated_at: new Date().toISOString()
  });

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(lockPath, lockPayload(), { flag: 'wx' });
      break;
    } catch (err) {
      if (err.code !== 'EEXIST' || attempt === 1) throw err;
      let holder = null;
      try {
        holder = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      } catch (readErr) {
        // unreadable lock: treat it as stale
      }
      if (isLiveLockHolder(holder)) {
        const error = new Error(`Another WayFare server (process ${holder.pid}) is already using the data folder ${dataDir}. ` +
          `Stop that server first (or use a different DATA_DIR). If no server is running, delete ${lockPath}.`);
        error.code = 'DATA_DIR_LOCKED';
        throw error;
      }
      fs.rmSync(lockPath, { force: true }); // left behind by a server that is no longer running
    }
  }

  const heartbeat = setInterval(() => {
    try {
      const holder = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      if (holder.instance_id === instanceId) {
        const tmp = `${lockPath}.tmp.${process.pid}`;
        fs.writeFileSync(tmp, lockPayload());
        fs.renameSync(tmp, lockPath);
      }
    } catch (err) {
      // lock removed on shutdown
    }
  }, LOCK_HEARTBEAT_MS);
  heartbeat.unref();

  const release = () => {
    clearInterval(heartbeat);
    try {
      const holder = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      if (holder.instance_id ? holder.instance_id === instanceId : holder.pid === process.pid) {
        fs.rmSync(lockPath, { force: true });
      }
    } catch (err) {
      // already gone
    }
  };
  process.on('exit', release);
  return release;
}

/**
 * In production, refuses to start while any seeded demo account can still be opened with the published password.
 */
async function assertNoSeededPasswords({ isProduction }) {
  if (!isProduction) return;
  const exposed = [];
  for (const email of SEEDED_ACCOUNTS) {
    const user = await db.users.findByEmail(email);
    if (user && user.password_hash && bcrypt.compareSync(SEEDED_PASSWORD, user.password_hash)) exposed.push(user.email);
  }
  if (exposed.length > 0) {
    throw new Error(`[startup] Refusing to start in production: ${exposed.join(', ')} still use the demo password from the README. ` +
      'Change those passwords first (run the app without NODE_ENV=production, sign in, Account → Change password), ' +
      'or start production with an empty DATA_DIR.');
  }
}

module.exports = { acquireDataLock, assertDataUnlocked, assertNoSeededPasswords, LOCK_FILE, SEEDED_ACCOUNTS };
