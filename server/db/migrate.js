// Creates (or updates) the WayFare tables in PostgreSQL by running schema.sql.
//   npm run db:migrate
// Uses DATABASE_URL from .env. Safe to run any number of times: schema.sql only adds what is missing.
// Written in Node so it works on Windows and a fresh EC2 server without installing the psql tool.
const fs = require('fs');
const path = require('path');
const { Client } = require('pg');
const config = require('../config');

function sslFor(url) {
  const setting = (process.env.DATABASE_SSL || '').trim().toLowerCase();
  const wantSsl = setting ? setting === 'true' : /\.rds\.amazonaws\.com/i.test(url);
  return wantSsl ? { rejectUnauthorized: false } : false;
}

// Where we are connecting, without the password (safe to print)
function describe(url) {
  try {
    const u = new URL(url);
    return `${u.hostname}:${u.port || 5432}${u.pathname}`;
  } catch {
    return '(DATABASE_URL is not a valid URL)';
  }
}

async function runSchema({ databaseUrl = config.databaseUrl, log = console.log } = {}) {
  const sql = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf-8');
  const client = new Client({ connectionString: databaseUrl, ssl: sslFor(databaseUrl) });
  await client.connect();
  try {
    // All of schema.sql in one transaction: it either fully applies or changes nothing
    await client.query('BEGIN');
    await client.query(sql);
    await client.query('COMMIT');
    log(`✓ Schema applied to ${describe(databaseUrl)}`);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    await client.end();
  }
}

if (require.main === module) {
  console.log(`--- Applying schema.sql to ${describe(config.databaseUrl)} ---`);
  runSchema().catch(err => {
    console.error(`❌ Migration failed: ${err.message}`);
    if (err.code === 'ECONNREFUSED') console.error('   Is PostgreSQL running, and is DATABASE_URL in .env correct?');
    if (err.code === '28P01') console.error('   Wrong password in DATABASE_URL.');
    if (err.code === '3D000') console.error('   That database does not exist yet. Create it first (pgAdmin or CREATE DATABASE).');
    process.exit(1);
  });
}

module.exports = { runSchema, sslFor, describe };
