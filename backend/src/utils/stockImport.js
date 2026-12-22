// Excel export / import of the สต๊อกรวม page.
//
// Export: one row per item, or one row per position for an item split into ซ้าย/ขวา etc. The file keeps a copy of the
// exported values (a hidden sheet), so the import can tell what was changed in Excel:
//   cell = exported value                    → not touched, whatever the system holds now
//   cell changed, system still as exported   → updated
//   cell changed, system changed meanwhile   → left alone and reported (a part was paid out after the export)
// A row without an item number is a new item. Rows missing from the file change nothing: an import never removes items.
//
// buildPlan() only reads and is used for the preview; importing runs it again on locked rows and goes on only when the
// result is the one the person saw.
const crypto = require('crypto');
const { positionsFor, positionLabel } = require('./stockPositions');
const { parseQty, parseFitments, replaceFitments, parseNewStockItem, insertStockItem, primaryCode } = require('./stockItemCreate');
const { resolveItemSupplier, MAX_SUPPLIER_NAME } = require('./supplierLookup');

const MAX_ROWS = 10000;
const LIMITS = { code: 100, description: 500, location: 30, ref_code: 100, supplier: MAX_SUPPLIER_NAME };

const DIMENSIONS = [
  { flag: 'has_axles', labels: ['หน้า', 'หลัง'] },
  { flag: 'has_levels', labels: ['บน', 'ล่าง'] },
  { flag: 'has_sides', labels: ['ซ้าย', 'ขวา'] },
];
// every position label ("หน้าซ้าย") → { position: 'front_left', flags }
const POSITION_BY_LABEL = new Map();
for (let mask = 1; mask < 8; mask += 1) {
  const flags = { has_axles: Boolean(mask & 1), has_levels: Boolean(mask & 2), has_sides: Boolean(mask & 4) };
  positionsFor(flags.has_sides, flags.has_axles, flags.has_levels)
    .forEach((position) => POSITION_BY_LABEL.set(positionLabel(position), { position, flags }));
}

// ---------- fitments as one cell: "TOYOTA | VIGO | 2005-2015; HONDA | CITY" ----------

function fitmentsToText(fitments) {
  return fitments.map((f) => {
    let years = '';
    if (f.year_from && f.year_to) years = f.year_from === f.year_to ? `${f.year_from}` : `${f.year_from}-${f.year_to}`;
    else if (f.year_from) years = `${f.year_from}+`;
    else if (f.year_to) years = `-${f.year_to}`;
    return [f.brand, f.model, years].filter(Boolean).join(' | ');
  }).join('; ');
}

function textToFitments(value) {
  const rows = [];
  for (const part of value.split(/[;\n]/).map((p) => p.trim()).filter(Boolean)) {
    const [brand, model, years = '', ...rest] = part.split('|').map((p) => p.trim());
    const m = /^(?:(\d{4})(?:\s*(-|\+)\s*(\d{4})?)?|-\s*(\d{4}))?$/.exec(years);
    if (rest.length > 0 || !brand || !model || !m || (m[2] === '+' && m[3])) {
      return { error: `รุ่นรถ "${part}" อ่านไม่ได้ — พิมพ์แบบ TOYOTA | VIGO | 2005-2015 คั่นแต่ละรุ่นด้วย ;` };
    }
    rows.push({
      brand,
      model,
      year_from: m[1] || null,
      year_to: m[4] || m[3] || (m[1] && !m[2] ? m[1] : null), // one year alone = that year only
    });
  }
  return parseFitments(rows);
}

// ---------- what the system holds ----------

// All items of the shop, hidden ones included (their codes are still taken in the category)
async function loadItems(db, shopId, { lock = false } = {}) {
  const [items] = await db.query(
    `SELECT id, category_id, oem_code, description, has_sides, has_axles, has_levels, stock_qty, min_stock, location,
            ref_code, supplier_id, is_active, merged_into_id
     FROM stock_items WHERE shop_id = ? ORDER BY id${lock ? ' FOR UPDATE' : ''}`,
    [shopId]
  );
  // read apart from the items, so locking the items does not lock the suppliers
  const [suppliers] = await db.query('SELECT id, name FROM suppliers WHERE shop_id = ?', [shopId]);
  const supplierName = new Map(suppliers.map((s) => [s.id, s.name]));
  const [positions] = await db.query(
    `SELECT p.item_id, p.position, p.qty, p.oem_code FROM stock_item_positions p
     JOIN stock_items i ON i.id = p.item_id WHERE i.shop_id = ? AND i.is_active = 1${lock ? ' FOR UPDATE' : ''}`,
    [shopId]
  );
  const [fitments] = await db.query(
    `SELECT f.item_id, f.brand, f.model, f.year_from, f.year_to FROM stock_item_fitments f
     JOIN stock_items i ON i.id = f.item_id WHERE i.shop_id = ? AND i.is_active = 1
     ORDER BY f.brand, f.model, f.year_from, f.id`,
    [shopId]
  );
  const [categories] = await db.query(
    'SELECT id, name FROM stock_categories WHERE shop_id = ? AND is_active = 1 ORDER BY sort_order, id',
    [shopId]
  );
  const positionRows = new Map();
  positions.forEach((p) => positionRows.set(`${p.item_id}|${p.position}`, p));
  const fitmentRows = new Map();
  fitments.forEach((f) => fitmentRows.set(f.item_id, [...(fitmentRows.get(f.item_id) || []), f]));
  return {
    categories,
    items: items.map((i) => ({
      ...i,
      supplier_name: supplierName.get(i.supplier_id) || '',
      positions: positionsFor(i.has_sides, i.has_axles, i.has_levels).map((position) => {
        const row = positionRows.get(`${i.id}|${position}`);
        return { position, qty: row ? row.qty : 0, oem_code: row?.oem_code || '' };
      }),
      fitments: fitmentRows.get(i.id) || [],
    })),
  };
}

// The rows of one item as they stand in the Excel file (all values are text)
function itemToRows(item, categoryName) {
  const shared = {
    id: String(item.id),
    category: categoryName,
    description: item.description,
    min_stock: String(item.min_stock),
    location: item.location || '',
    ref_code: item.ref_code || '',
    supplier: item.supplier_name || '',
    fitments: fitmentsToText(item.fitments),
  };
  const parts = item.positions.length > 0 ? item.positions : [{ position: '', qty: item.stock_qty, oem_code: item.oem_code }];
  return parts.map((p) => ({
    ...shared, position: p.position ? positionLabel(p.position) : '', code: p.oem_code, qty: String(p.qty),
  }));
}

async function exportRows(db, shopId) {
  const { items, categories } = await loadItems(db, shopId);
  const order = new Map(categories.map((c, index) => [c.id, index]));
  const names = new Map(categories.map((c) => [c.id, c.name]));
  const rows = items
    .filter((i) => i.is_active && names.has(i.category_id))
    .sort((a, b) => order.get(a.category_id) - order.get(b.category_id) || a.oem_code.localeCompare(b.oem_code))
    .flatMap((i) => itemToRows(i, names.get(i.category_id)));
  return { rows, categories: categories.map((c) => c.name) };
}

// ---------- reading the file ----------

const FIELDS = ['id', 'category', 'position', 'code', 'description', 'qty', 'min_stock', 'location', 'ref_code', 'supplier', 'fitments'];
const clean = (value) => String(value ?? '').replace(/\r\n?/g, '\n').trim();

// body rows → [{ row (line in Excel), ...FIELDS as trimmed text }] or null when it is not a list of objects
function parseRows(raw) {
  if (!Array.isArray(raw) || raw.length > MAX_ROWS) return null;
  const rows = [];
  for (const r of raw) {
    if (!r || typeof r !== 'object') return null;
    const row = { row: Number(r.row) || 0 };
    FIELDS.forEach((field) => { row[field] = clean(r[field]); });
    // "1,200" typed as text
    row.qty = row.qty.replace(/,/g, '');
    row.min_stock = row.min_stock.replace(/,/g, '');
    rows.push(row);
  }
  return rows;
}

const FIELD_LABEL = {
  category: 'หมวด', description: 'รายละเอียด', min_stock: 'แจ้งเตือนเมื่อเหลือ', location: 'ที่เก็บ', fitments: 'ใช้กับรถ', code: 'รหัสอะไหล่', qty: 'จำนวน',
  ref_code: 'รหัสอ้างอิง', supplier: 'ผู้ขาย',
};
const ITEM_FIELDS = ['category', 'description', 'min_stock', 'location', 'ref_code', 'supplier', 'fitments'];
const NUMBER_FIELDS = new Set(['qty', 'min_stock']);
const same = (field, a, b) => (NUMBER_FIELDS.has(field) && a !== '' && b !== '' ? Number(a) === Number(b) : a === b);
const tooLong = (field, value) => (LIMITS[field] && value.length > LIMITS[field]
  ? `${FIELD_LABEL[field]}ยาวเกิน ${LIMITS[field]} ตัวอักษร` : null);

// rows: the file; base: the values at export time (hidden sheet); current: loadItems()
// → { errors, warnings, updates, creates, changes, hash }. Nothing may be saved while there are errors.
function buildPlan({ rows, base, current }) {
  const errors = [];
  const warnings = [];
  const changes = []; // what the person sees: one line per changed cell
  const updates = []; // { itemId, fields: {...}, codes: {position: code}, qty: [{position, from, to}] }
  const creates = []; // { row, item } for insertStockItem
  const fail = (row, message) => errors.push({ row, message });

  const categoryByName = new Map(current.categories.map((c) => [c.name.trim().toLowerCase(), c]));
  const categoryName = new Map(current.categories.map((c) => [c.id, c.name]));
  const items = new Map(current.items.filter((i) => i.is_active).map((i) => [String(i.id), i]));
  const baseRows = new Map(base.map((r) => [`${r.id}|${r.position}`, r]));
  const findCategory = (row, name) => {
    const category = categoryByName.get(name.toLowerCase());
    if (!category) fail(row, name ? `ไม่มีหมวด "${name}" — เลือกชื่อหมวดที่มีอยู่ หรือเพิ่มหมวดในระบบก่อน` : 'ยังไม่ได้ใส่หมวด');
    return category;
  };

  // ---- rows of items already in the system ----
  const byItem = new Map();
  const seen = new Map();
  for (const r of rows.filter((x) => x.id)) {
    const item = items.get(r.id);
    const key = `${r.id}|${r.position}`;
    if (!item) { fail(r.row, `ไม่พบเลขรายการ ${r.id} ในสต๊อก (อาจถูกลบไปแล้ว) — ถ้าเป็นรายการใหม่ ให้ลบเลขรายการออก`); continue; }
    if (seen.has(key)) { fail(r.row, `เลขรายการ ${r.id} ซ้ำกับแถว ${seen.get(key)} — ถ้าเป็นรายการใหม่ ให้ลบเลขรายการออก`); continue; }
    seen.set(key, r.row);
    const known = item.positions.length > 0 ? item.positions.map((p) => positionLabel(p.position)) : [''];
    if (!known.includes(r.position)) { fail(r.row, `ตำแหน่งของรายการเดิมแก้ไม่ได้ (รายการนี้คือ ${known.join(', ') || 'ไม่แยกตำแหน่ง'})`); continue; }
    if (!baseRows.has(key)) { fail(r.row, 'ไม่พบข้อมูลต้นฉบับของแถวนี้ — ใช้ไฟล์จากปุ่ม Export Excel โดยตรง'); continue; }
    byItem.set(r.id, [...(byItem.get(r.id) || []), r]);
  }

  // final code of every item per category, to catch codes used twice
  const finalCodes = new Map(current.items.map((i) => [i.id, { categoryId: i.category_id, code: i.oem_code, row: 0 }]));

  for (const [id, itemRows] of byItem) {
    const item = items.get(id);
    // cleaned like the file's rows, so a stray space stored in the system is not taken for a change
    const now = new Map(parseRows(itemToRows(item, categoryName.get(item.category_id) || '')).map((r) => [r.position, r]));
    const update = { itemId: item.id, fields: {}, codes: {}, qty: [] };
    const label = `${item.oem_code}${item.description ? ` ${item.description}` : ''}`;
    const report = (r, field, from, to) => changes.push({
      row: r.row, item_id: item.id, item: label, field, label: FIELD_LABEL[field], position: r.position, from, to,
    });
    // null = keep what the system has
    const wanted = (r, field) => {
      const exported = baseRows.get(`${id}|${r.position}`)[field];
      const system = now.get(r.position)[field];
      if (same(field, r[field], exported) || same(field, r[field], system)) return null;
      if (!same(field, exported, system)) {
        warnings.push({
          row: r.row,
          message: `${label}${r.position ? ` (${r.position})` : ''}: ${FIELD_LABEL[field]}ในระบบเปลี่ยนจาก "${exported}" เป็น "${system}" หลัง Export — ไม่แก้ช่องนี้ให้`,
        });
        return null;
      }
      return r[field];
    };

    for (const field of ITEM_FIELDS) {
      // the same value stands on every row of a split item: changing it on one row is enough
      const edited = itemRows.map((r) => ({ r, value: wanted(r, field) })).filter((x) => x.value !== null);
      if (edited.length === 0) continue;
      const { r, value } = edited[0];
      if (edited.some((x) => !same(field, x.value, value))) {
        fail(edited[1].r.row, `${FIELD_LABEL[field]}ของเลขรายการ ${id} ใส่ไม่ตรงกันในแต่ละแถว`);
        continue;
      }
      if (tooLong(field, value)) { fail(r.row, tooLong(field, value)); continue; }
      if (field === 'category') {
        const category = findCategory(r.row, value);
        if (!category || category.id === item.category_id) continue;
        update.fields.category_id = category.id;
      } else if (field === 'min_stock') {
        if (parseQty(value) === null) { fail(r.row, 'แจ้งเตือนเมื่อเหลือ ต้องเป็นเลขจำนวนเต็มตั้งแต่ 0 ขึ้นไป'); continue; }
        update.fields.min_stock = Number(value);
      } else if (field === 'fitments') {
        const parsed = textToFitments(value);
        if (parsed.error) { fail(r.row, parsed.error); continue; }
        update.fields.fitments = parsed.fitments;
      } else {
        update.fields[field] = value;
      }
      report(r, field, now.get(r.position)[field], value);
    }

    for (const r of itemRows) {
      const position = r.position ? POSITION_BY_LABEL.get(r.position).position : null;
      const code = wanted(r, 'code');
      if (code !== null) {
        if (tooLong('code', code)) fail(r.row, tooLong('code', code));
        else { update.codes[position || ''] = code; report(r, 'code', now.get(r.position).code, code); }
      }
      const qty = wanted(r, 'qty');
      if (qty !== null) {
        if (parseQty(qty) === null) fail(r.row, 'จำนวนต้องเป็นเลขจำนวนเต็มตั้งแต่ 0 ขึ้นไป');
        else {
          update.qty.push({ position, from: Number(now.get(r.position).qty), to: Number(qty) });
          report(r, 'qty', now.get(r.position).qty, qty);
        }
      }
    }

    if (Object.keys(update.codes).length > 0) {
      const codes = Object.fromEntries(item.positions.map((p) => [p.position, update.codes[p.position] ?? p.oem_code]));
      update.primaryCode = item.positions.length > 0
        ? primaryCode(item.positions.map((p) => p.position), codes, '')
        : update.codes[''];
      if (!update.primaryCode) fail(itemRows[0].row, 'ต้องมีรหัสอะไหล่อย่างน้อยหนึ่งตำแหน่ง');
    }
    if (update.primaryCode || update.fields.category_id) {
      finalCodes.set(item.id, {
        categoryId: update.fields.category_id || item.category_id, code: update.primaryCode || item.oem_code, row: itemRows[0].row,
      });
    }
    if (Object.keys(update.fields).length || Object.keys(update.codes).length || update.qty.length) updates.push(update);
  }

  // ---- new items: a row without position, or following rows with the positions of one item ----
  const groups = [];
  for (const r of rows.filter((x) => !x.id)) {
    let place = null;
    if (r.position) {
      place = POSITION_BY_LABEL.get(r.position);
      if (!place) { fail(r.row, `ไม่รู้จักตำแหน่ง "${r.position}" — ใช้ ซ้าย ขวา หน้า หลัง บน ล่าง หรือรวมกัน เช่น หน้าซ้าย`); continue; }
    }
    const last = groups[groups.length - 1];
    const continues = last && place && last.flags && DIMENSIONS.every(({ flag }) => last.flags[flag] === place.flags[flag])
      && !last.rows.some((x) => x.position === r.position)
      && (!r.category || r.category === last.rows[0].category)
      && (!r.description || r.description === last.rows[0].description);
    if (continues) last.rows.push(r);
    else groups.push({ flags: place?.flags || null, rows: [r] });
  }
  for (const group of groups) {
    const [first] = group.rows;
    const before = errors.length;
    const pickField = (field) => group.rows.find((r) => r[field])?.[field] || '';
    const category = findCategory(first.row, first.category);
    const location = pickField('location');
    const refCode = pickField('ref_code');
    const supplier = pickField('supplier');
    const description = first.description;
    group.rows.forEach((r) => {
      [tooLong('code', r.code), tooLong('description', r.description), tooLong('location', r.location),
        tooLong('ref_code', r.ref_code), tooLong('supplier', r.supplier)]
        .filter(Boolean).forEach((message) => fail(r.row, message));
      if (r.qty && parseQty(r.qty) === null) fail(r.row, 'จำนวนต้องเป็นเลขจำนวนเต็มตั้งแต่ 0 ขึ้นไป');
      if (r.min_stock && parseQty(r.min_stock) === null) fail(r.row, 'แจ้งเตือนเมื่อเหลือ ต้องเป็นเลขจำนวนเต็มตั้งแต่ 0 ขึ้นไป');
    });
    if (!group.rows.some((r) => r.code)) fail(first.row, 'ยังไม่ได้ใส่รหัสอะไหล่');
    const fit = textToFitments(pickField('fitments'));
    if (fit.error) fail(first.row, fit.error);
    if (errors.length > before) continue;

    const at = (r) => POSITION_BY_LABEL.get(r.position).position;
    const parsed = parseNewStockItem({
      category_id: category.id,
      description,
      min_stock: pickField('min_stock') || 1,
      fitments: fit.fitments,
      location,
      ref_code: refCode,
      supplier_name: supplier,
      ...(group.flags ? {
        ...group.flags,
        codes: Object.fromEntries(group.rows.map((r) => [at(r), r.code])),
        stocks: Object.fromEntries(group.rows.map((r) => [at(r), r.qty || 0])),
      } : { oem_code: first.code, stock_qty: first.qty || 0 }),
    });
    if (parsed.error) { fail(first.row, parsed.error); continue; }
    creates.push({ row: first.row, item: parsed.item, category: category.name });
  }

  // ---- one code once per category, against the items as they will be after this import ----
  const owners = new Map();
  const codeKey = (categoryId, code) => `${categoryId}|${code.toLowerCase()}`;
  for (const [itemId, c] of finalCodes) {
    const key = codeKey(c.categoryId, c.code);
    if (owners.has(key)) {
      const row = c.row || owners.get(key).row;
      // two old rows that only differ in a way the database accepts are none of this import's business
      if (row) fail(row, `รหัส ${c.code} ซ้ำกับอีกรายการในหมวดเดียวกัน`);
    } else owners.set(key, { itemId, row: c.row });
  }
  const stored = new Map(current.items.map((i) => [i.id, i]));
  creates.forEach((c) => {
    const key = codeKey(c.item.categoryId, c.item.oemCode);
    const owner = owners.get(key);
    const old = owner && stored.get(owner.itemId);
    if (!owner) owners.set(key, { itemId: null, row: c.row });
    else if (!old) fail(c.row, `รหัส ${c.item.oemCode} ซ้ำกับแถว ${owner.row}`);
    else if (old.is_active || old.merged_into_id) {
      fail(c.row, `รหัส ${c.item.oemCode} มีอยู่ในหมวดนี้แล้ว${old.is_active ? ` (เลขรายการ ${old.id})` : ''}`);
    } else {
      c.restores = true; // deleted before: insertStockItem brings it back
      owners.set(key, { itemId: null, row: c.row });
    }
  });

  errors.sort((a, b) => a.row - b.row);
  warnings.sort((a, b) => a.row - b.row);
  changes.sort((a, b) => a.row - b.row);
  const hash = crypto.createHash('sha256').update(JSON.stringify({ updates, creates, warnings })).digest('hex');
  return { errors, warnings, updates, creates, changes, hash };
}

// What the preview and the history show
function describePlan(plan) {
  return {
    errors: plan.errors,
    warnings: plan.warnings,
    changes: plan.changes,
    new_items: plan.creates.map(({ row, item, category, restores }) => ({
      row,
      category,
      description: item.description,
      qty: item.stockQty,
      code: item.positions.length > 0
        ? item.positions.filter((p) => item.codes[p]).map((p) => `${positionLabel(p)} ${item.codes[p]}`).join(', ')
        : item.oemCode,
      restores: Boolean(restores),
    })),
    summary: {
      updated_items: plan.updates.length,
      created_items: plan.creates.length,
      qty_changes: plan.updates.reduce((sum, u) => sum + u.qty.length, 0),
      skipped_cells: plan.warnings.length,
    },
    plan_id: plan.hash,
  };
}

// ---------- saving (inside the caller's transaction, on rows read with lock: true) ----------

async function applyPlan(conn, { plan, shopId, userId, fileName }) {
  const shown = describePlan(plan);
  const { summary } = shown;
  const [saved] = await conn.execute(
    `INSERT INTO stock_imports (shop_id, user_id, file_name, created_items, updated_items, qty_changes, skipped_cells, changes)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [shopId, userId, fileName, summary.created_items, summary.updated_items, summary.qty_changes, summary.skipped_cells,
      JSON.stringify({ changes: shown.changes, new_items: shown.new_items, warnings: shown.warnings })]
  );
  const importId = saved.insertId;
  const note = `นำเข้า Excel #${importId}`;

  for (const u of plan.updates) {
    const set = [];
    const params = [];
    const put = (column, value) => { set.push(`${column} = ?`); params.push(value); };
    if (u.fields.category_id) put('category_id', u.fields.category_id);
    if (u.fields.description !== undefined) put('description', u.fields.description);
    if (u.fields.min_stock !== undefined) put('min_stock', u.fields.min_stock);
    if (u.fields.location !== undefined) put('location', u.fields.location || null);
    if (u.fields.ref_code !== undefined) put('ref_code', u.fields.ref_code || null);
    if (u.fields.supplier !== undefined) {
      const supplier = await resolveItemSupplier(conn, shopId, u.fields.supplier);
      if (supplier.error) throw new Error(supplier.error); // length checked in buildPlan
      put('supplier_id', supplier.id);
    }
    if (u.primaryCode) put('oem_code', u.primaryCode);
    if (set.length > 0) {
      await conn.execute(`UPDATE stock_items SET ${set.join(', ')} WHERE id = ? AND shop_id = ?`, [...params, u.itemId, shopId]);
    }
    if (u.fields.fitments) await replaceFitments(conn, u.itemId, u.fields.fitments);
    for (const [position, code] of Object.entries(u.codes)) {
      if (position) {
        await conn.execute(
          `INSERT INTO stock_item_positions (item_id, position, qty, oem_code) VALUES (?, ?, 0, ?)
           ON DUPLICATE KEY UPDATE oem_code = VALUES(oem_code)`,
          [u.itemId, position, code || null]
        );
      }
    }
    for (const { position, from, to } of u.qty) {
      if (position) {
        await conn.execute(
          `INSERT INTO stock_item_positions (item_id, position, qty) VALUES (?, ?, ?)
           ON DUPLICATE KEY UPDATE qty = VALUES(qty)`,
          [u.itemId, position, to]
        );
      } else {
        await conn.execute('UPDATE stock_items SET stock_qty = ? WHERE id = ? AND shop_id = ?', [to, u.itemId, shopId]);
      }
      await conn.execute(
        `INSERT INTO stock_item_movements (item_id, qty_before, qty_after, reason, position, note, user_id)
         VALUES (?, ?, ?, 'set', ?, ?, ?)`,
        [u.itemId, from, to, position, note, userId]
      );
    }
    if (u.qty.some((q) => q.position)) {
      await conn.execute(
        `UPDATE stock_items SET stock_qty = (SELECT COALESCE(SUM(qty), 0) FROM stock_item_positions WHERE item_id = ?)
         WHERE id = ? AND shop_id = ?`,
        [u.itemId, u.itemId, shopId]
      );
    }
  }

  for (const { item } of plan.creates) {
    // location, reference number and supplier are part of item (parseNewStockItem)
    const created = await insertStockItem(conn, { shopId, userId, item });
    if (created.error) throw new Error(created.error); // checked in buildPlan on the same locked rows
  }
  return { importId, summary };
}

module.exports = { MAX_ROWS, loadItems, exportRows, parseRows, buildPlan, describePlan, applyPlan, fitmentsToText, textToFitments };
