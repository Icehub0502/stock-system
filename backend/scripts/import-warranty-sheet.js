// Replace a branch's rack warranty numbers (เลขประกันแร็ค) with the branch's Excel sheet.
//
//   node scripts/import-warranty-sheet.js <file.xlsx> --shop=champpowerspk            dry run: reads only, prints the report
//   node scripts/import-warranty-sheet.js <file.xlsx> --shop=champpowerspk --apply    deletes the branch's numbers, loads the sheet
//
// Sheet (first sheet, header on row 2): ที่ | รหัสขาย (SPK-001 / SPK1182) | รหัสประกอบ | วันที่ | รายการ | ลูกค้า | หมายเหตุ | (H: more notes)
// - A row without a number ("x" or empty) is not a number and is skipped (listed in the report).
// - A number the sheet gave to two cars is kept twice: the second row gets dup_seq 1.
// - A row whose code or date says "ข้าม", or whose item starts with it, is loaded as a voided number, so it is never handed out.
// - A number that was on a job here keeps that job when the sheet's car is the job's car (same plate, or one letter apart
//   on the same number), or when the sheet left that number's row blank:
//   the job's repair notice and receipt still show it. Other old numbers are dropped; the report lists them.
// - Numbers the system gave after the sheet's highest one are left as they are.
// - The branch then counts on: shops.warranty_start_no = highest number (sheet or newer) + 1.
// One transaction: any error rolls everything back. Take a database backup before --apply.
const path = require('path');

const XLSX = require(require.resolve('xlsx', { paths: [path.join(__dirname, '../../frontend')] }));

const NEWER_RANGE = 200;
const NUMBER_RE = /^[A-Z]{3}-?(\d+)$/i;
const THAI_CONSONANTS = '\u0E01-\u0E2E';

const clean = (value, max) => {
  if (value === null || value === undefined) return null;
  const text = String(value).replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\s+/g, ' ').trim();
  return text ? text.slice(0, max) : null;
};

// The plate's core (1กข1234), without spaces, dashes or province: how the sheet and the system are matched
function plateKey(value) {
  const text = String(value || '').replace(new RegExp(`[^0-9${THAI_CONSONANTS}]`, 'g'), '');
  const match = text.match(new RegExp(`^\\d?[${THAI_CONSONANTS}]{1,3}\\d{1,4}`));
  return match ? match[0] : null;
}

const iso = (y, m, d) => {
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return null;
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
};

// Excel serial dates, or the typed d/m/y text a few rows have ("6/6/206", "28/112026"). The sheet covers 2026 only;
// anything else is kept as text in the note.
function parseSheetDate(value) {
  if (typeof value === 'number') {
    const parts = XLSX.SSF.parse_date_code(value);
    // a Buddhist-era year typed short (10/12/69) is read by Excel as 1969: 2569 BE = 2026
    const year = parts && parts.y >= 1960 && parts.y <= 1979 ? parts.y + 600 - 543 : parts?.y;
    if (parts && year >= 2025 && year <= 2027) return { date: iso(year, parts.m, parts.d) };
    return { date: null, raw: parts ? `${parts.d}/${parts.m}/${parts.y}` : String(value) };
  }
  const text = clean(value, 50);
  if (!text) return { date: null };
  const typed = text.match(/^(\d{1,2})\/(\d{1,2})\/+\d*$/) || text.match(/^(\d{1,2})\/(\d{1,2})(?:20)?26$/);
  if (typed) {
    const date = iso(2026, Number(typed[2]), Number(typed[1]));
    if (date) return { date };
  }
  return { date: null, raw: text };
}

function readSheet(file) {
  const book = XLSX.readFile(file);
  const rows = XLSX.utils.sheet_to_json(book.Sheets[book.SheetNames[0]], { header: 1, defval: null, raw: true });
  const records = [];
  const skipped = [];
  const seen = new Map();
  rows.slice(2).forEach((row, index) => {
    const line = index + 3;
    if (!row.slice(1).some((v) => clean(v, 10))) return; // an empty row (only the running "ที่")
    const match = String(row[1] ?? '').trim().match(NUMBER_RE);
    if (!match) {
      skipped.push({ line, code: clean(row[1], 20), item: clean(row[4], 60) });
      return;
    }
    const warrantyNo = Number(match[1]);
    const dupSeq = seen.get(warrantyNo) || 0;
    seen.set(warrantyNo, dupSeq + 1);
    // "ข้าม" in the code or date cell, or an item that starts with it ("ข้าม SPK นี้เพราะคืนเงินลูกค้าแล้ว")
    const skip = [row[2], row[3]].some((v) => typeof v === 'string' && v.includes('ข้าม'))
      || (typeof row[4] === 'string' && /^\s*ข้าม/.test(row[4]));
    const { date, raw } = skip ? { date: null } : parseSheetDate(row[3]);
    const notes = [clean(row[6], 255), ...row.slice(7).map((v) => clean(v, 100)), raw ? `วันที่ในไฟล์: ${raw}` : null].filter(Boolean);
    records.push({
      line,
      warrantyNo,
      dupSeq,
      voided: skip,
      rackCode: skip ? null : clean(row[2], 100),
      itemText: clean(row[4], 255),
      customerText: clean(row[5], 100),
      note: (skip ? ['ข้ามเลขนี้ในไฟล์ Excel', ...notes] : notes).join(' · ').slice(0, 255) || null,
      soldDate: date,
      plate: plateKey(row[5]),
    });
  });
  return { records, skipped };
}

// Same plate, or one letter typed differently (9ทต1111 / 9ทด1111): same length and digits, at most one character apart
function samePlate(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.length !== b.length || a.replace(/\D/g, '') !== b.replace(/\D/g, '')) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) diff += 1;
  return diff <= 1;
}

// Which sheet row takes each old number's job. First pass: the sheet row with the same number, when it is the same car
// (or a near-identical plate), or the row is still blank (a number staff gave in the system and left empty in the sheet).
// Second pass: same plate elsewhere in the sheet, the closest number.
function matchOldJobs(records, oldRows) {
  const byPlate = new Map();
  const byNo = new Map();
  records.forEach((r) => {
    if (r.voided) return;
    if (!byNo.has(r.warrantyNo)) byNo.set(r.warrantyNo, []);
    byNo.get(r.warrantyNo).push(r);
    if (!r.plate) return;
    if (!byPlate.has(r.plate)) byPlate.set(r.plate, []);
    byPlate.get(r.plate).push(r);
  });
  const kept = [];
  const dropped = [];
  const take = (old, target) => {
    target.jobId = old.job_id || null;
    target.receiptId = old.job_id ? null : old.receipt_id;
    target.createdBy = old.created_by;
    kept.push({ old: old.warranty_no, now: target.warrantyNo, jobId: old.job_id });
  };
  const free = (r) => !r.jobId && !r.receiptId;
  const linked = oldRows.filter((old) => (old.job_id || old.receipt_id) && !old.voided_at);
  const rest = [];
  for (const old of linked) {
    const key = plateKey(old.license_plate);
    const same = (byNo.get(old.warranty_no) || []).find((r) => free(r)
      && (samePlate(r.plate, key) || (!r.itemText && !r.customerText)));
    if (same) take(old, same);
    else rest.push(old);
  }
  for (const old of oldRows) {
    if (!old.job_id && !old.receipt_id) continue;
    if (!old.voided_at && !rest.includes(old)) continue; // placed in the first pass
    const key = plateKey(old.license_plate);
    const candidates = (key && byPlate.get(key) || []).filter((r) => !r.jobId && !r.receiptId);
    if (old.voided_at || candidates.length === 0) {
      dropped.push(old);
      continue;
    }
    candidates.sort((a, b) => Math.abs(a.warrantyNo - old.warranty_no) - Math.abs(b.warrantyNo - old.warranty_no));
    take(old, candidates[0]);
  }
  return { kept, dropped };
}

async function run(db, file, shopCode, apply) {
  const { records, skipped } = readSheet(file);
  if (records.length === 0) throw new Error('ไม่พบเลขในไฟล์');
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const [[shop]] = await conn.query('SELECT id, code FROM shops WHERE code = ? FOR UPDATE', [shopCode]);
    if (!shop) throw new Error(`no shop ${shopCode}`);
    const [oldRows] = await conn.query(
      `SELECT n.id, n.warranty_no, n.job_id, n.receipt_id, n.created_by, n.voided_at,
              COALESCE(v.license_plate, rv.license_plate) AS license_plate
       FROM warranty_numbers n
       LEFT JOIN jobs j ON j.id = n.job_id AND j.shop_id = n.shop_id
       LEFT JOIN vehicles v ON v.id = j.vehicle_id AND v.shop_id = n.shop_id
       LEFT JOIN receipts rc ON rc.id = n.receipt_id AND rc.shop_id = n.shop_id
       LEFT JOIN vehicles rv ON rv.id = rc.vehicle_id AND rv.shop_id = n.shop_id
       WHERE n.shop_id = ?
       ORDER BY n.warranty_no`,
      [shop.id]
    );
    const maxNo = Math.max(...records.map((r) => r.warrantyNo));
    // Numbers the system gave after the sheet's last one stay as they are, on their jobs. A number far past the
    // sheet (11145 typed for 1145) is a typo: it goes through the matching like the rest and must not move the counter.
    const isNewer = (o) => o.warranty_no > maxNo && o.warranty_no <= maxNo + NEWER_RANGE;
    const newer = oldRows.filter(isNewer);
    const { kept, dropped } = matchOldJobs(records, oldRows.filter((o) => !isNewer(o)));
    const nextNo = Math.max(maxNo, ...newer.map((o) => o.warranty_no)) + 1;

    if (apply) {
      await conn.query('DELETE FROM warranty_numbers WHERE shop_id = ? AND NOT (warranty_no > ? AND warranty_no <= ?)',
        [shop.id, maxNo, maxNo + NEWER_RANGE]);
      for (const r of records) {
        await conn.execute(
          `INSERT INTO warranty_numbers
             (shop_id, warranty_no, dup_seq, job_id, receipt_id, created_by, voided_at, voided_by,
              rack_code, item_text, customer_text, note, sold_date, source)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'excel')`,
          [shop.id, r.warrantyNo, r.dupSeq, r.jobId || null, r.receiptId || null, r.createdBy || null,
            r.voided ? new Date() : null, r.voided ? 'ไฟล์ Excel' : null,
            r.rackCode, r.itemText, r.customerText, r.note, r.soldDate]
        );
      }
      await conn.execute('UPDATE shops SET warranty_start_no = ? WHERE id = ?', [nextNo, shop.id]);
      await conn.commit();
    } else {
      await conn.rollback();
    }

    return {
      shop: shop.code,
      applied: apply,
      oldNumbers: oldRows.length,
      sheetNumbers: records.length,
      distinct: new Set(records.map((r) => r.warrantyNo)).size,
      sharedNumbers: records.filter((r) => r.dupSeq > 0).map((r) => r.warrantyNo),
      voided: records.filter((r) => r.voided).map((r) => r.warrantyNo),
      undated: records.filter((r) => !r.soldDate && !r.voided).map((r) => r.warrantyNo),
      skippedRows: skipped,
      jobsKept: kept.length,
      jobsKeptOnOtherNumber: kept.filter((k) => k.old !== k.now),
      oldDropped: dropped.map((d) => ({ no: d.warranty_no, job: d.job_id, voided: Boolean(d.voided_at) })),
      keptAfterSheet: newer.map((o) => ({ no: o.warranty_no, job: o.job_id, voided: Boolean(o.voided_at) })),
      nextNumber: nextNo,
    };
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

module.exports = { readSheet, plateKey, parseSheetDate, matchOldJobs, run };

if (require.main === module) {
  const args = process.argv.slice(2);
  const file = args.find((a) => !a.startsWith('--'));
  const shopCode = (args.find((a) => a.startsWith('--shop=')) || '').slice(7);
  if (!file || !shopCode) {
    console.error('usage: node scripts/import-warranty-sheet.js <file.xlsx> --shop=<shop code> [--apply]');
    process.exit(1);
  }
  const pool = require('../src/db/pool');
  run(pool, file, shopCode, args.includes('--apply'))
    .then((report) => console.log(JSON.stringify(report, null, 1)))
    .catch((err) => { console.error('failed:', err.message); process.exitCode = 1; })
    .finally(() => pool.end());
}
