// Finding a parts supplier of a branch by its typed name, adding it when it is new. Shared by the suppliers API,
// the receive bill form and the stock items (each item may name the supplier it is usually bought from).
const { normalizeName } = require('./normalizeName');

const MAX_SUPPLIER_NAME = 150;

function cleanName(value) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
}

// the supplier of this branch with the same name in any spelling, if there is one
async function findByName(db, shopId, name) {
  const [rows] = await db.query('SELECT id, name, guide_categories, is_active FROM suppliers WHERE shop_id = ?', [shopId]);
  const key = normalizeName(name);
  return rows.find((r) => normalizeName(r.name) === key) || null;
}

// the id and stored name for a typed supplier name, created when it is new (a hidden one is shown again)
async function findOrCreateSupplier(db, shopId, rawName) {
  const name = cleanName(rawName);
  if (!name) return { error: 'กรุณาระบุชื่อร้านอะไหล่' };
  if (name.length > MAX_SUPPLIER_NAME) return { error: `ชื่อร้านยาวเกินไป (ไม่เกิน ${MAX_SUPPLIER_NAME} ตัวอักษร)` };
  const existing = await findByName(db, shopId, name);
  if (existing) {
    if (!existing.is_active) await db.query('UPDATE suppliers SET is_active = 1 WHERE id = ? AND shop_id = ?', [existing.id, shopId]);
    return { id: existing.id, name: existing.name };
  }
  const [result] = await db.query('INSERT INTO suppliers (shop_id, name) VALUES (?, ?)', [shopId, name]);
  return { id: result.insertId, name };
}

// supplier of a stock item: '' / null → none (null id), a name → its id. Returns { id } or { error }.
async function resolveItemSupplier(db, shopId, rawName) {
  if (!cleanName(rawName)) return { id: null };
  const found = await findOrCreateSupplier(db, shopId, rawName);
  return found.error ? { error: found.error } : { id: found.id };
}

module.exports = { MAX_SUPPLIER_NAME, cleanName, findByName, findOrCreateSupplier, resolveItemSupplier };
