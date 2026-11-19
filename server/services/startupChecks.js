// Checks run once when the server starts (not when tests load the app):
// - only one server process may use a data folder at a time, because each process keeps the JSON files cached
//   in memory and would overwrite the other's changes
// - production refuses to run with the demo accounts' published password still in place
const fs = require('fs');
const path = require('path');
const bcrypt = require('bcryptjs');
const db = require('../db');

const LOCK_FILE = '.server.lock';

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

/**
 * Claims the data folder for this process. Throws when another running server holds it; a lock left behind by a
 * server that crashed is replaced. The lock is removed when this process exits.
 */
function acquireDataLock(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const lockPath = path.join(dataDir, LOCK_FILE);

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, started_at: new Date().toISOString() }), { flag: 'wx' });
      break;
    } catch (err) {
      if (err.code !== 'EEXIST' || attempt === 1) throw err;
      let holder = null;
      try {
        holder = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      } catch (readErr) {
        // unreadable lock: treat it as stale
      }
      if (holder && Number.isInteger(holder.pid) && holder.pid !== process.pid && isRunning(holder.pid)) {
        const error = new Error(`Another WayFare server (process ${holder.pid}) is already using the data folder ${dataDir}. ` +
          `Stop that server first (or use a different DATA_DIR). If no server is running, delete ${lockPath}.`);
        error.code = 'DATA_DIR_LOCKED';
        throw error;
      }
      fs.rmSync(lockPath, { force: true }); // left behind by a server that is no longer running
    }
  }

  const release = () => {
    try {
      const holder = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      if (holder.pid === process.pid) fs.rmSync(lockPath, { force: true });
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

module.exports = { acquireDataLock, assertNoSeededPasswords, LOCK_FILE, SEEDED_ACCOUNTS };
