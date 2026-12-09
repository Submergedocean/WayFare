// One-off move of the existing JSON data into PostgreSQL.
//   npm run db:import-json                 (reads server/db/data, or DATA_DIR)
//   npm run db:import-json -- --force      (empties the PostgreSQL tables first if they already hold data)
//   node server/db/migrate-json-to-pg.js path/to/data-folder
//
// Steps: 1) create the tables (schema.sql), 2) copy every JSON record in foreign-key order, parents before
// children: users, cars, kyc, bookings, payments, maintenance, notifications, revoked_tokens.
// Everything runs in ONE transaction: if any record fails, nothing is copied and the error says which one.
const fs = require('fs');
const path = require('path');
const { Client } = require('pg');
const config = require('../config');
const { runSchema, sslFor, describe } = require('./migrate');

// JSON file -> table, in the order they must be copied
const PLAN = [
  { file: 'users', table: 'users' },
  { file: 'cars', table: 'cars' },
  { file: 'kyc', table: 'kyc_documents' },
  { file: 'bookings', table: 'bookings' },
  { file: 'payments', table: 'payments' },
  { file: 'maintenance', table: 'maintenance_records' },
  { file: 'notifications', table: 'notifications' },
  { file: 'revoked_tokens', table: 'revoked_tokens' }
];
const JSON_COLUMNS = { cars: ['features'] };

function readJson(dir, name) {
  const file = path.join(dir, `${name}.json`);
  if (!fs.existsSync(file)) return [];
  const data = JSON.parse(fs.readFileSync(file, 'utf-8'));
  if (!Array.isArray(data)) throw new Error(`${file} does not contain a list of records`);
  return data;
}

async function tableColumns(client, table) {
  const { rows } = await client.query(
    "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1", [table]);
  return new Set(rows.map(r => r.column_name).filter(c => c !== 'row_order'));
}

async function importJson({ dataDir = config.dataDir, databaseUrl = config.databaseUrl, force = false, log = console.log } = {}) {
  if (!fs.existsSync(dataDir)) throw new Error(`Data folder not found: ${dataDir}`);
  await runSchema({ databaseUrl, log });

  const client = new Client({ connectionString: databaseUrl, ssl: sslFor(databaseUrl) });
  await client.connect();
  const counts = {};
  try {
    await client.query('BEGIN');

    // Refuse to mix JSON data into a database that already has records, unless --force
    const { rows: [{ n }] } = await client.query('SELECT (SELECT COUNT(*) FROM users) + (SELECT COUNT(*) FROM cars) AS n');
    if (Number(n) > 0) {
      if (!force) {
        throw new Error('The PostgreSQL tables already contain data. Run again with --force to replace it with the JSON data.');
      }
      await client.query(`TRUNCATE ${PLAN.map(p => p.table).join(', ')} RESTART IDENTITY CASCADE`);
      log('✓ Emptied the existing PostgreSQL tables (--force)');
    }

    const reviewedBy = []; // users.owner_reviewed_by points at other users: filled in after all users exist
    for (const { file, table } of PLAN) {
      const records = readJson(dataDir, file);
      const columns = await tableColumns(client, table);
      const skipped = new Set();
      for (const record of records) {
        const row = { ...record };
        if (table === 'users' && row.owner_reviewed_by) {
          reviewedBy.push([row.id, row.owner_reviewed_by]);
          delete row.owner_reviewed_by;
        }
        // System notifications have user 'system' in JSON and an empty (NULL) user in PostgreSQL
        if (table === 'notifications' && row.user_id === 'system') row.user_id = null;
        for (const key of Object.keys(row)) {
          if (!columns.has(key)) { skipped.add(key); delete row[key]; }
        }
        const keys = Object.keys(row);
        const values = keys.map(k => ((JSON_COLUMNS[table] || []).includes(k) ? JSON.stringify(row[k] ?? []) : row[k]));
        try {
          await client.query(
            `INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')})`, values);
        } catch (err) {
          throw new Error(`Could not copy ${file}.json record ${record.id || record.jti}: ${err.message}`);
        }
      }
      if (skipped.size > 0) log(`⚠️  ${file}.json: field(s) not in the ${table} table were left out: ${[...skipped].join(', ')}`);
      counts[file] = records.length;
      log(`✓ ${file}: ${records.length} record(s) copied`);
    }
    for (const [id, reviewer] of reviewedBy) {
      await client.query('UPDATE users SET owner_reviewed_by = $2 WHERE id = $1', [id, reviewer]);
    }

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    await client.end();
  }
  return counts;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const force = args.includes('--force');
  const folder = args.find(a => !a.startsWith('--'));
  const dataDir = folder ? path.resolve(folder) : config.dataDir;
  console.log(`--- Copying JSON data from ${dataDir} to PostgreSQL at ${describe(config.databaseUrl)} ---`);
  importJson({ dataDir, force })
    .then(() => console.log('--- Done. Start the app with USE_POSTGRES=true ---'))
    .catch(err => {
      console.error(`❌ Import failed, nothing was copied: ${err.message}`);
      process.exit(1);
    });
}

module.exports = { importJson };
