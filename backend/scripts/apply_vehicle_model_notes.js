// Body codes and nicknames for the vehicle model book (owner's sheet "รถยนต์ในไทย-ยี่ห้อ-รุ่น-ปี", 2026-12-26), following
// backend/data/vehicle_model_notes.json:
//   notes: catalogue entries get their international body / chassis code ("FD") and what technicians call the car or a
//          remark from the sheet ("นางฟ้า"), so staff find the car by either name. Matched by (brand, model, year_range).
//   add:   generations the book did not have (old cars that still come in, new models) are added as approved entries,
//          pickups one entry per body / drive type like the rest of the book.
//
//   node scripts/apply_vehicle_model_notes.js            dry run: does everything inside a transaction, prints the real
//                                                        counts, then rolls back (nothing is written)
//   node scripts/apply_vehicle_model_notes.js --apply    the same, committed
//
// Nothing is deleted or renamed: names, year ranges, prices and linked cars stay as they are. Safe to run again: an entry
// that already has the same code and note, or an added generation that exists, is skipped.
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

const PLAN_PATH = path.join(__dirname, '..', 'data', 'vehicle_model_notes.json');

async function runPlan(conn, plan) {
  const stats = { noted: 0, alreadyNoted: 0, missing: 0, added: 0, alreadyThere: 0 };
  const notes = [];
  for (const e of plan.notes || []) {
    const [rows] = await conn.query(
      "SELECT id, code, note FROM vehicle_models WHERE brand = ? AND model = ? AND year_range <=> ? AND status = 'approved'",
      [e.brand, e.model, e.year_range]
    );
    if (rows.length === 0) {
      stats.missing += 1;
      notes.push(`not in the book: ${e.brand} ${e.model} ${e.year_range}`);
      continue;
    }
    for (const row of rows) {
      if ((row.code || null) === (e.code || null) && (row.note || null) === (e.note || null)) { stats.alreadyNoted += 1; continue; }
      await conn.query('UPDATE vehicle_models SET code = ?, note = ? WHERE id = ?', [e.code || null, e.note || null, row.id]);
      stats.noted += 1;
    }
  }
  for (const e of plan.add || []) {
    // the unique key is (brand, model, year_range): an entry of any status with it (a model staff typed in and the
    // administrator still has to review, or one retired on purpose) is left for the administrator, not duplicated
    const [[existing]] = await conn.query(
      'SELECT id, status FROM vehicle_models WHERE brand = ? AND model = ? AND year_range <=> ?',
      [e.brand, e.model, e.year_range]
    );
    if (existing) {
      stats.alreadyThere += 1;
      if (existing.status !== 'approved') notes.push(`exists as ${existing.status}, left as it is: ${e.brand} ${e.model} ${e.year_range}`);
      continue;
    }
    await conn.query(
      "INSERT INTO vehicle_models (brand, model, year_range, status, code, note) VALUES (?, ?, ?, 'approved', ?, ?)",
      [e.brand, e.model, e.year_range, e.code || null, e.note || null]
    );
    stats.added += 1;
  }
  return { stats, notes };
}

async function main() {
  const apply = process.argv.includes('--apply');
  const plan = JSON.parse(fs.readFileSync(PLAN_PATH, 'utf8'));
  const conn = await mysql.createConnection({
    host: process.env.DB_HOST || 'localhost',
    port: process.env.DB_PORT || 3306,
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    database: process.env.DB_NAME || 'champpower-stock2',
  });
  try {
    await conn.beginTransaction();
    const { stats, notes } = await runPlan(conn, plan);
    notes.forEach((n) => console.log(n));
    console.log(JSON.stringify(stats));
    if (apply) {
      await conn.query(
        "INSERT INTO dev_audit_log (username, action, detail) VALUES ('script', 'catalog_model_notes', ?)",
        [JSON.stringify(stats)]
      );
      await conn.commit();
      console.log('APPLIED: committed');
    } else {
      await conn.rollback();
      console.log('DRY RUN: nothing was written (run again with --apply to save)');
    }
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    await conn.end();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error('Model notes error:', err.message);
    process.exit(1);
  });
}

module.exports = { runPlan };
