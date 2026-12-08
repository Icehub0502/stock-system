// Move sale / service items (service_items) to the approved categories, from a reviewed CSV
// (docs/plans/service-item-categories-2026-12-08.csv: branch,id,product_name,old_category,new_category,status).
//
//   node scripts/apply_service_item_categories.js <csv>             dry run: reads only, prints the report
//   node scripts/apply_service_item_categories.js <csv> --apply     moves old_category -> new_category
//   node scripts/apply_service_item_categories.js <csv> --revert    moves new_category -> old_category
//
// Only the category column changes, always WHERE id = ? AND shop_id = ?. A row is changed only when the name and the
// current category in the database (zero-width characters and outer spaces removed, inner runs of spaces counted as
// one) match the file; anything else is
// skipped and listed. One transaction per run: any error rolls back every row. Nothing is deleted.
const fs = require('fs');
const path = require('path');
const { cleanCategoryText, isServiceCategory, SERVICE_CATEGORIES, FALLBACK_SERVICE_CATEGORY } = require('../src/utils/serviceCategories');

const BRANCH_SHOP_IDS = { SPK: 1, PKS: 2 };
const COLUMNS = ['branch', 'id', 'product_name', 'old_category', 'new_category', 'status'];

// How the file and the database are compared: zero-width characters and outer spaces removed, and runs of spaces
// inside a name counted as one (the reviewed file collapsed them; some names in the database still have two)
const matchKey = (value) => cleanCategoryText(value).replace(/\s+/g, ' ');

// RFC 4180-style parser: quoted fields, doubled quotes, commas and newlines inside quotes
function parseCsv(text) {
  const src = text.replace(/^﻿/, '');
  const records = [];
  let field = '';
  let record = [];
  let inQuotes = false;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"' && src[i + 1] === '"') { field += '"'; i += 1; } else if (ch === '"') inQuotes = false;
      else field += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === ',') { record.push(field); field = ''; } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i += 1;
      record.push(field); field = '';
      if (record.some((f) => f !== '')) records.push(record);
      record = [];
    } else field += ch;
  }
  record.push(field);
  if (record.some((f) => f !== '')) records.push(record);

  const [header, ...body] = records;
  if (!header || COLUMNS.some((c, i) => header[i]?.trim() !== c)) {
    throw new Error(`CSV header must be: ${COLUMNS.join(',')}`);
  }
  return body.map((r, index) => {
    if (r.length !== COLUMNS.length) throw new Error(`CSV line ${index + 2}: expected ${COLUMNS.length} columns, got ${r.length}`);
    const row = Object.fromEntries(COLUMNS.map((c, i) => [c, r[i]]));
    return {
      line: index + 2,
      branch: row.branch.trim(),
      id: Number(row.id),
      product_name: cleanCategoryText(row.product_name),
      old_category: cleanCategoryText(row.old_category),
      new_category: cleanCategoryText(row.new_category),
      status: row.status.trim(),
    };
  });
}

function emptyBranchReport() {
  return { changed: [], unchanged: [], unchangedMismatch: [], skipped: [], unchangedStillDirty: 0, notInFile: 0, countsAfter: {} };
}

// rows: parsed CSV rows; mode: 'dry-run' | 'apply' | 'revert'. conn must already be in a transaction when writing.
async function runCategoryPlan(conn, rows, mode = 'dry-run', branchShopIds = BRANCH_SHOP_IDS) {
  if (!['dry-run', 'apply', 'revert'].includes(mode)) throw new Error(`unknown mode ${mode}`);
  const writing = mode !== 'dry-run';
  const report = {};
  const branches = [...new Set(rows.map((r) => r.branch))];

  for (const branch of branches) {
    const branchReport = emptyBranchReport();
    report[branch] = branchReport;
    const shopId = branchShopIds[branch];
    const branchRows = rows.filter((r) => r.branch === branch);
    if (!shopId) {
      branchRows.forEach((r) => branchReport.skipped.push({ ...r, reason: `ไม่รู้จักสาขา ${branch}` }));
      continue;
    }

    // every item of the shop, locked while writing so nobody edits one between the check and the update
    const [dbRows] = await conn.query(
      `SELECT id, product_name, category, is_active FROM service_items WHERE shop_id = ?${writing ? ' FOR UPDATE' : ''}`,
      [shopId]
    );
    const byId = new Map(dbRows.map((r) => [Number(r.id), r]));
    const finalCategory = new Map(dbRows.map((r) => [Number(r.id), r.category]));
    const seen = new Set();

    for (const row of branchRows) {
      const from = mode === 'revert' ? row.new_category : row.old_category;
      const to = mode === 'revert' ? row.old_category : row.new_category;
      if (!Number.isInteger(row.id) || row.id <= 0) {
        branchReport.skipped.push({ ...row, reason: 'id ไม่ถูกต้อง' });
        continue;
      }
      if (seen.has(row.id)) {
        branchReport.skipped.push({ ...row, reason: 'id ซ้ำในไฟล์' });
        continue;
      }
      seen.add(row.id);
      if (!to) {
        branchReport.skipped.push({ ...row, reason: 'หมวดปลายทางว่าง' });
        continue;
      }
      const current = byId.get(row.id);
      if (row.old_category === row.new_category) {
        // nothing to write; still worth knowing when the database no longer looks like the file
        if (!current) {
          branchReport.unchangedMismatch.push({ ...row, reason: 'ไม่พบ id นี้ในสาขานี้' });
        } else if (matchKey(current.product_name) !== matchKey(row.product_name)) {
          branchReport.unchangedMismatch.push({ ...row, reason: `ชื่อใน DB ไม่ตรง: "${cleanCategoryText(current.product_name)}"` });
        } else if (matchKey(current.category) !== matchKey(row.old_category)) {
          branchReport.unchangedMismatch.push({ ...row, reason: `หมวดใน DB เป็น "${cleanCategoryText(current.category)}"` });
        }
        if (current && current.category !== cleanCategoryText(current.category)) branchReport.unchangedStillDirty += 1;
        branchReport.unchanged.push(row);
        continue;
      }
      if (!current) {
        branchReport.skipped.push({ ...row, reason: 'ไม่พบ id นี้ในสาขานี้' });
        continue;
      }
      const currentName = matchKey(current.product_name);
      const currentCategory = matchKey(current.category);
      if (currentName !== matchKey(row.product_name)) {
        branchReport.skipped.push({ ...row, reason: `ชื่อใน DB ไม่ตรง: "${currentName}"` });
        continue;
      }
      if (currentCategory !== matchKey(from)) {
        const reason = currentCategory === matchKey(to)
          ? `หมวดใน DB เป็น "${to}" อยู่แล้ว`
          : `หมวดใน DB ไม่ตรง: "${currentCategory}" (ไฟล์: "${from}")`;
        branchReport.skipped.push({ ...row, reason });
        continue;
      }
      if (mode === 'apply' && !isServiceCategory(to)) {
        branchReport.skipped.push({ ...row, reason: `หมวดใหม่ "${to}" ไม่อยู่ในรายชื่อมาตรฐาน` });
        continue;
      }

      if (writing) {
        // the raw current value guards against a change made after the SELECT; anything but one row aborts the run
        const [result] = await conn.execute(
          'UPDATE service_items SET category = ? WHERE id = ? AND shop_id = ? AND category = ?',
          [to, row.id, shopId, current.category]
        );
        if (result.affectedRows !== 1) throw new Error(`update of id ${row.id} (shop ${shopId}) touched ${result.affectedRows} rows`);
      }
      finalCategory.set(row.id, to);
      branchReport.changed.push({ ...row, from, to });
    }

    branchReport.notInFile = dbRows.filter((r) => !seen.has(Number(r.id))).length;
    // counts after the run, active items only (what the item picker shows), by the category as it will be stored
    const counts = {};
    dbRows.filter((r) => Number(r.is_active) === 1).forEach((r) => {
      const category = cleanCategoryText(finalCategory.get(Number(r.id)));
      counts[category] = (counts[category] || 0) + 1;
    });
    branchReport.countsAfter = counts;
  }
  return report;
}

function formatReport(report, mode) {
  const out = [];
  const title = { 'dry-run': 'DRY RUN (ยังไม่เขียนอะไร)', apply: 'APPLY', revert: 'REVERT' }[mode];
  out.push(`=== ${title} ===`);
  for (const [branch, r] of Object.entries(report)) {
    out.push('');
    out.push(`--- สาขา ${branch} ---`);
    out.push(`แก้: ${r.changed.length}   ไม่ต้องแก้: ${r.unchanged.length}   ข้าม: ${r.skipped.length}`);
    if (r.unchangedStillDirty) out.push(`(ในกลุ่มไม่ต้องแก้ มี ${r.unchangedStillDirty} แถวที่หมวดใน DB ยังมีตัวล่องหน/ช่องว่างหัวท้าย — ไม่ได้แตะ)`);
    if (r.unchangedMismatch.length) {
      out.push('ไม่ต้องแก้ตามไฟล์ แต่ใน DB ไม่ตรงไฟล์ (ไม่ได้แตะ):');
      r.unchangedMismatch.forEach((s) => out.push(`  - id ${s.id} "${s.product_name}" (บรรทัด ${s.line}): ${s.reason}`));
    }
    if (r.notInFile) out.push(`รายการในสาขานี้ที่ไม่อยู่ในไฟล์: ${r.notInFile}`);
    if (r.skipped.length) {
      out.push('รายการที่ข้าม:');
      r.skipped.forEach((s) => out.push(`  - id ${s.id} "${s.product_name}" (บรรทัด ${s.line}): ${s.reason}`));
    }
    out.push('จำนวนรายการ (ที่เปิดใช้) ต่อหมวด หลังแก้:');
    const known = SERVICE_CATEGORIES.filter((c) => r.countsAfter[c]);
    const unknown = Object.keys(r.countsAfter).filter((c) => !SERVICE_CATEGORIES.includes(c)).sort((a, b) => a.localeCompare(b, 'th'));
    known.forEach((c) => out.push(`  ${c}: ${r.countsAfter[c]}`));
    unknown.forEach((c) => out.push(`  ${c || '(ว่าง)'}: ${r.countsAfter[c]}   <- ไม่อยู่ในรายชื่อมาตรฐาน จะนับเป็น "${FALLBACK_SERVICE_CATEGORY}"`));
  }
  return out.join('\n');
}

// Reads the file, runs one transaction (writing modes) and returns { report, text }. db: a mysql2 pool.
// branchShopIds is only overridden by tests (the test database has no PKS shop).
async function applyFile(db, csvPath, mode = 'dry-run', branchShopIds = BRANCH_SHOP_IDS) {
  const rows = parseCsv(fs.readFileSync(csvPath, 'utf8'));
  const conn = await db.getConnection();
  try {
    if (mode === 'dry-run') {
      const report = await runCategoryPlan(conn, rows, mode, branchShopIds);
      return { report, text: formatReport(report, mode) };
    }
    await conn.beginTransaction();
    try {
      const report = await runCategoryPlan(conn, rows, mode, branchShopIds);
      const totals = Object.fromEntries(Object.entries(report).map(([b, r]) => [b, { changed: r.changed.length, skipped: r.skipped.length }]));
      await conn.query(
        "INSERT INTO dev_audit_log (username, action, detail) VALUES ('script', ?, ?)",
        [`service_item_categories_${mode}`, JSON.stringify({ file: path.basename(csvPath), totals })]
      );
      await conn.commit();
      return { report, text: formatReport(report, mode) };
    } catch (err) {
      await conn.rollback();
      throw err;
    }
  } finally {
    conn.release();
  }
}

async function main() {
  const args = process.argv.slice(2);
  const csvPath = args.find((a) => !a.startsWith('--'));
  if (!csvPath) {
    console.error('usage: node scripts/apply_service_item_categories.js <csv> [--apply | --revert]');
    process.exit(1);
  }
  if (args.includes('--apply') && args.includes('--revert')) {
    console.error('use either --apply or --revert, not both');
    process.exit(1);
  }
  const mode = args.includes('--apply') ? 'apply' : args.includes('--revert') ? 'revert' : 'dry-run';
  const pool = require('../src/db/pool');
  try {
    const { text } = await applyFile(pool, path.resolve(csvPath), mode);
    console.log(text);
    console.log(mode === 'dry-run' ? '\nDRY RUN: ไม่ได้เขียนอะไร (ใส่ --apply เพื่อบันทึก)' : '\nบันทึกแล้ว (commit)');
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error('ไม่สำเร็จ ย้อนกลับทั้งหมดแล้ว:', err.code || '', err.message || String(err));
    process.exit(1);
  });
}

module.exports = { parseCsv, runCategoryPlan, formatReport, applyFile, BRANCH_SHOP_IDS };
