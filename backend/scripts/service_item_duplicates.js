// Switch off duplicate sale / service items (service_items) — plan step 3 of docs/plans/repair-worksheet-part-images.md.
// Two rows are duplicates when their names are the same once case, spaces, punctuation and zero-width characters are
// ignored (normalizeName), inside one shop. The item picker shows such rows twice, and the LINE bot cannot pick one of
// two rows with the same name, so it gives neither a category nor a warranty.
//
//   node scripts/service_item_duplicates.js plan <out.csv>        reads only: writes the proposal for review
//   node scripts/service_item_duplicates.js <csv>                 dry run of the reviewed file: reads only
//   node scripts/service_item_duplicates.js <csv> --apply         rows marked "deactivate": is_active 1 -> 0
//   node scripts/service_item_duplicates.js <csv> --revert        the same rows: is_active 0 -> 1
//
// Nothing is deleted (bills point at service_items.id). Only is_active changes, always WHERE id = ? AND shop_id = ?, and
// only when the name in the database still matches the file and the group's kept row is still active. One
// transaction per run: any error rolls back every row. Groups whose rows carry different warranties or categories, or mix
// a promo set with a plain item, are marked "decide" and left alone until someone edits the file.
const fs = require('fs');
const path = require('path');
const { parseCsvRecords, toCsv } = require('./lib/csv');
const { normalizeName } = require('../src/utils/normalizeName');
const { cleanCategoryText } = require('../src/utils/serviceCategories');

const BRANCH_SHOP_IDS = { SPK: 1, PKS: 2 };
const COLUMNS = ['branch', 'group', 'id', 'product_name', 'category', 'warranty_id', 'is_set', 'bill_lines', 'action', 'reason'];
const ACTIONS = ['keep', 'deactivate', 'decide'];

const groupKey = (name) => normalizeName(cleanCategoryText(name));
// how the file and the database names are compared (Excel may trim or collapse spaces)
const matchKey = (value) => cleanCategoryText(value).replace(/\s+/g, ' ');
// "- ลูกหมาก…" or a name with zero-width characters is the worse spelling of the same item
const tidyName = (name) => /^[\p{L}\p{N}]/u.test(name) && name === cleanCategoryText(name);

// rows of one group -> the same rows with action and reason
function decideGroup(rows) {
  const warranties = new Set(rows.map((r) => r.warranty_id).filter(Boolean));
  const categories = new Set(rows.map((r) => cleanCategoryText(r.category)));
  const kinds = new Set(rows.map((r) => r.is_set));
  if (warranties.size > 1 || categories.size > 1 || kinds.size > 1) {
    const what = warranties.size > 1 ? 'ประกันต่างกัน' : categories.size > 1 ? 'หมวดต่างกัน' : 'แถวหนึ่งเป็นชุดโปร อีกแถวไม่ใช่';
    const reason = `${what} — เลือกเองว่าเก็บแถวไหน`;
    return rows.map((r) => ({ ...r, action: 'decide', reason }));
  }
  // keep the row that carries the most: a warranty, a promo set with its parts, bill lines, a tidy name, the oldest
  const ranked = [...rows].sort((a, b) => (Boolean(b.warranty_id) - Boolean(a.warranty_id))
    || (b.is_set - a.is_set) || (b.components - a.components) || (b.bill_lines - a.bill_lines)
    || (tidyName(b.product_name) - tidyName(a.product_name)) || (a.id - b.id));
  const keeper = ranked[0];
  const why = [];
  if (keeper.warranty_id) why.push('มีประกัน');
  if (keeper.is_set) why.push('เป็นชุดโปร');
  if (keeper.bill_lines) why.push(`อยู่ในบิล ${keeper.bill_lines} บรรทัด`);
  if (why.length === 0) why.push('ชื่อเรียบร้อย / สร้างก่อน');
  return rows.map((r) => (r.id === keeper.id
    ? { ...r, action: 'keep', reason: why.join(', ') }
    : { ...r, action: 'deactivate', reason: `ซ้ำกับ #${keeper.id}` }));
}

// Reads the shop's active items and proposes, per duplicate group, one row to keep. Read only.
async function buildPlan(db, branchShopIds = BRANCH_SHOP_IDS) {
  const out = [];
  for (const [branch, shopId] of Object.entries(branchShopIds)) {
    const [rows] = await db.query(
      `SELECT s.id, s.product_name, s.category, s.warranty_id, s.is_set,
              (SELECT COUNT(*) FROM service_item_components c WHERE c.service_item_id = s.id) AS components,
              (SELECT COUNT(*) FROM receipt_items ri JOIN receipts r ON r.id = ri.receipt_id AND r.shop_id = s.shop_id
               WHERE ri.service_item_id = s.id) AS bill_lines
       FROM service_items s
       WHERE s.shop_id = ? AND s.is_active = 1
       ORDER BY s.id`,
      [shopId]
    );
    const groups = new Map();
    rows.forEach((r) => {
      const item = {
        id: Number(r.id), product_name: r.product_name, category: r.category, warranty_id: r.warranty_id ? Number(r.warranty_id) : null,
        is_set: Number(r.is_set) ? 1 : 0, components: Number(r.components), bill_lines: Number(r.bill_lines),
      };
      const key = groupKey(r.product_name);
      if (!key) return;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(item);
    });
    let n = 0;
    groups.forEach((list) => {
      if (list.length < 2) return;
      n += 1;
      decideGroup(list).forEach((r) => out.push({ branch, group: n, ...r }));
    });
  }
  return out;
}

function planToCsv(plan) {
  return toCsv([COLUMNS, ...plan.map((r) => [
    r.branch, r.group, r.id, r.product_name, r.category, r.warranty_id || '', r.is_set, r.bill_lines, r.action, r.reason,
  ])]);
}

function parsePlan(text) {
  const [header, ...body] = parseCsvRecords(text);
  if (!header || COLUMNS.some((c, i) => header[i]?.trim() !== c)) throw new Error(`CSV header must be: ${COLUMNS.join(',')}`);
  return body.map((r, index) => {
    if (r.length !== COLUMNS.length) throw new Error(`CSV line ${index + 2}: expected ${COLUMNS.length} columns, got ${r.length}`);
    const row = Object.fromEntries(COLUMNS.map((c, i) => [c, r[i]]));
    return {
      line: index + 2,
      branch: row.branch.trim(),
      group: row.group.trim(),
      id: Number(row.id),
      product_name: row.product_name,
      action: row.action.trim().toLowerCase(),
    };
  });
}

// rows: parsed file; mode 'dry-run' | 'apply' | 'revert'. conn must already be in a transaction when writing.
async function runPlan(conn, rows, mode = 'dry-run', branchShopIds = BRANCH_SHOP_IDS) {
  if (!['dry-run', 'apply', 'revert'].includes(mode)) throw new Error(`unknown mode ${mode}`);
  const writing = mode !== 'dry-run';
  const report = {};
  for (const branch of [...new Set(rows.map((r) => r.branch))]) {
    const result = { changed: [], skipped: [], decide: 0, kept: 0 };
    report[branch] = result;
    const shopId = branchShopIds[branch];
    const branchRows = rows.filter((r) => r.branch === branch);
    if (!shopId) {
      branchRows.forEach((r) => result.skipped.push({ ...r, reason: `ไม่รู้จักสาขา ${branch}` }));
      continue;
    }
    const [dbRows] = await conn.query(
      `SELECT id, product_name, is_active FROM service_items WHERE shop_id = ?${writing ? ' FOR UPDATE' : ''}`,
      [shopId]
    );
    const byId = new Map(dbRows.map((r) => [Number(r.id), r]));

    const groups = new Map();
    branchRows.forEach((r) => {
      if (!groups.has(r.group)) groups.set(r.group, []);
      groups.get(r.group).push(r);
    });
    for (const list of groups.values()) {
      const bad = list.find((r) => !ACTIONS.includes(r.action));
      if (bad) {
        list.forEach((r) => result.skipped.push({ ...r, reason: `action "${bad.action}" ไม่รู้จัก (ใช้ keep / deactivate / decide)` }));
        continue;
      }
      result.decide += list.filter((r) => r.action === 'decide').length;
      const keepers = list.filter((r) => r.action === 'keep');
      result.kept += keepers.length;
      const targets = list.filter((r) => r.action === 'deactivate');
      if (targets.length === 0) continue;
      // never switch off a whole group: the kept row must exist, match and stay on
      const keeperOk = keepers.length > 0 && keepers.every((k) => {
        const current = byId.get(k.id);
        return current && Number(current.is_active) === 1 && matchKey(current.product_name) === matchKey(k.product_name);
      });
      if (!keeperOk) {
        targets.forEach((r) => result.skipped.push({ ...r, reason: 'กลุ่มนี้ไม่มีแถว keep ที่ยังเปิดใช้และชื่อตรง' }));
        continue;
      }
      for (const row of targets) {
        const current = byId.get(row.id);
        const [from, to] = mode === 'revert' ? [0, 1] : [1, 0];
        if (!current) {
          result.skipped.push({ ...row, reason: 'ไม่พบ id นี้ในสาขานี้' });
        } else if (matchKey(current.product_name) !== matchKey(row.product_name)) {
          result.skipped.push({ ...row, reason: `ชื่อใน DB ไม่ตรง: "${current.product_name}"` });
        } else if (Number(current.is_active) !== from) {
          result.skipped.push({ ...row, reason: to === 0 ? 'ปิดใช้อยู่แล้ว' : 'เปิดใช้อยู่แล้ว' });
        } else {
          if (writing) {
            const [res] = await conn.execute(
              'UPDATE service_items SET is_active = ? WHERE id = ? AND shop_id = ? AND is_active = ?',
              [to, row.id, shopId, from]
            );
            if (res.affectedRows !== 1) throw new Error(`update of id ${row.id} (shop ${shopId}) touched ${res.affectedRows} rows`);
          }
          result.changed.push(row);
        }
      }
    }
  }
  return report;
}

function formatReport(report, mode) {
  const title = { 'dry-run': 'DRY RUN (ยังไม่เขียนอะไร)', apply: 'APPLY — ปิดใช้รายการซ้ำ', revert: 'REVERT — เปิดใช้คืน' }[mode];
  const out = [`=== ${title} ===`];
  for (const [branch, r] of Object.entries(report)) {
    out.push('', `--- สาขา ${branch} ---`);
    out.push(`${mode === 'revert' ? 'เปิดคืน' : 'ปิดใช้'}: ${r.changed.length}   เก็บไว้: ${r.kept}   รอตัดสินใจ (ไม่แตะ): ${r.decide}   ข้าม: ${r.skipped.length}`);
    r.changed.forEach((c) => out.push(`  ✓ #${c.id} "${c.product_name}"`));
    if (r.skipped.length) {
      out.push('รายการที่ข้าม:');
      r.skipped.forEach((s) => out.push(`  - #${s.id} "${s.product_name}" (บรรทัด ${s.line}): ${s.reason}`));
    }
  }
  return out.join('\n');
}

// Reads the reviewed file, runs one transaction (writing modes) and returns { report, text }. db: a mysql2 pool.
async function applyFile(db, csvPath, mode = 'dry-run', branchShopIds = BRANCH_SHOP_IDS) {
  const rows = parsePlan(fs.readFileSync(csvPath, 'utf8'));
  const conn = await db.getConnection();
  try {
    if (mode === 'dry-run') {
      const report = await runPlan(conn, rows, mode, branchShopIds);
      return { report, text: formatReport(report, mode) };
    }
    await conn.beginTransaction();
    try {
      const report = await runPlan(conn, rows, mode, branchShopIds);
      const detail = Object.fromEntries(Object.entries(report).map(([b, r]) => [b, r.changed.map((c) => c.id)]));
      await conn.query(
        "INSERT INTO dev_audit_log (username, action, detail) VALUES ('script', ?, ?)",
        [`service_item_duplicates_${mode}`, JSON.stringify({ file: path.basename(csvPath), ids: detail })]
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
  const pool = require('../src/db/pool');
  try {
    if (args[0] === 'plan') {
      if (!args[1]) throw new Error('usage: node scripts/service_item_duplicates.js plan <out.csv>');
      const plan = await buildPlan(pool);
      fs.writeFileSync(args[1], planToCsv(plan));
      const count = (a) => plan.filter((r) => r.action === a).length;
      console.log(`เขียน ${args[1]}: ${new Set(plan.map((r) => `${r.branch}|${r.group}`)).size} กลุ่ม — keep ${count('keep')}, deactivate ${count('deactivate')}, decide ${count('decide')}`);
      return;
    }
    const csvPath = args.find((a) => !a.startsWith('--'));
    if (!csvPath) throw new Error('usage: node scripts/service_item_duplicates.js plan <out.csv> | <csv> [--apply | --revert]');
    const mode = args.includes('--apply') ? 'apply' : args.includes('--revert') ? 'revert' : 'dry-run';
    if (args.includes('--apply') && args.includes('--revert')) throw new Error('choose --apply or --revert, not both');
    const { text } = await applyFile(pool, csvPath, mode);
    console.log(text);
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error('FAILED:', err.code || '', err.message);
    process.exitCode = 1;
  });
}

module.exports = { decideGroup, buildPlan, planToCsv, parsePlan, runPlan, applyFile, BRANCH_SHOP_IDS };
