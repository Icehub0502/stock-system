// Supply orders (POs) for things the shop itself uses — tables: db/supplyOrderSchema.js. Shared by the web page
// (routes/supplyOrders.routes.js) and LINE bot 4 (routes/lineWebhookBot4.routes.js).
//
// Owner rules (2026-12-29):
//   - anyone may order (any role on the web, anyone in the branch's LINE group)
//   - all of a day's orders of a branch go on ONE PO, until somebody signs it; an order after the first signature
//     opens a new PO (a signed PO never changes under the people who signed it)
//   - every line has a price per unit
//   - 2 different managers (manager, owner, dev — not the accountant) sign before it may be ordered
const { lockDocumentNumbers } = require('./documentNumberLock');

const REQUIRED_APPROVALS = 2;
const MAX_NAME = 150;
const MAX_UNIT = 30;
const MAX_REQUESTER = 100;
const MAX_LINES = 50;
const MAX_QTY = 100000;
const MAX_PRICE = 10000000;

const STATUS_LABEL = {
  pending: 'รออนุมัติ',
  approved: 'อนุมัติแล้ว',
  ordered: 'สั่งแล้ว',
  received: 'ได้รับแล้ว',
  rejected: 'ไม่อนุมัติ',
};

// first line of a LINE order ("สั่งของ" / "สั่งของใช้", with or without a colon)
const ORDER_HEADER_RE = /^สั่งของ(?:ใช้)?(?:ในร้าน)?\s*:?\s*$/;
// one line: name, quantity, optional unit, price per unit — "กระดาษชำระ 2 แพ็ค 120", "ปากกา 3 ด้าม ละ 15 บาท",
// "ถุงขยะ 30x40 2 แพ็ค @45". The name may hold numbers (sizes): the line is read from its end.
const LINE_RE = /^(.+?)\s+(\d+(?:\.\d+)?)\s*([^\d\s@]+)?\s+(?:ละ|@|ราคา|x|×)?\s*(\d[\d,]*(?:\.\d+)?)\s*(?:บาท|฿|\.-)?$/i;

function cleanText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

// Reads one line ("<name> <qty> [unit] <price>") → { name, qty, unit, unit_price } or null
function parseOrderLine(raw) {
  const line = cleanText(raw).replace(/^(?:[-•*]|\d+[.)])\s*/, '');
  const m = LINE_RE.exec(line);
  if (!m) return null;
  const name = cleanText(m[1]);
  const qty = Number(m[2]);
  const unit = m[3] ? cleanText(m[3]) : null;
  const unitPrice = Number(String(m[4]).replace(/,/g, ''));
  if (!name || !Number.isFinite(qty) || qty <= 0 || !Number.isFinite(unitPrice) || unitPrice < 0) return null;
  return { name, qty, unit, unit_price: unitPrice };
}

// A LINE message: null when it is not an order at all (chat in the group); otherwise { items, badLines }
function parseOrderMessage(text) {
  const lines = String(text || '').split(/\r?\n/).map(cleanText).filter(Boolean);
  if (lines.length === 0 || !ORDER_HEADER_RE.test(lines[0])) return null;
  const items = [];
  const badLines = [];
  for (const line of lines.slice(1)) {
    const item = parseOrderLine(line);
    if (item) items.push(item);
    else badLines.push(line);
  }
  return { items, badLines };
}

// Checks lines sent by the web page. Returns { error } or { items }.
function validateItems(input) {
  if (!Array.isArray(input) || input.length === 0) return { error: 'กรุณาใส่รายการที่จะสั่งอย่างน้อย 1 รายการ' };
  if (input.length > MAX_LINES) return { error: `สั่งได้ครั้งละไม่เกิน ${MAX_LINES} รายการ` };
  const items = [];
  for (const [index, raw] of input.entries()) {
    const row = index + 1;
    const name = cleanText(raw?.name);
    const unit = cleanText(raw?.unit);
    const qty = Number(raw?.qty);
    const price = raw?.unit_price === '' || raw?.unit_price == null ? NaN : Number(raw.unit_price);
    if (!name) return { error: `แถวที่ ${row}: กรุณาใส่ชื่อของ` };
    if (name.length > MAX_NAME) return { error: `แถวที่ ${row}: ชื่อยาวเกิน ${MAX_NAME} ตัวอักษร` };
    if (unit.length > MAX_UNIT) return { error: `แถวที่ ${row}: หน่วยยาวเกิน ${MAX_UNIT} ตัวอักษร` };
    if (!Number.isFinite(qty) || qty <= 0 || qty > MAX_QTY) return { error: `แถวที่ ${row}: จำนวนต้องมากกว่า 0` };
    if (!Number.isFinite(price) || price < 0 || price > MAX_PRICE) return { error: `แถวที่ ${row}: กรุณาใส่ราคาต่อหน่วย` };
    items.push({ name, qty: Math.round(qty * 100) / 100, unit: unit || null, unit_price: Math.round(price * 100) / 100 });
  }
  return { items };
}

// The shop's day, in Thai time: the server runs on UTC, where an order at 6 in the morning would still be yesterday
const BANGKOK_DATE = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Bangkok', year: 'numeric', month: '2-digit', day: '2-digit' });
function todayStr() {
  return BANGKOK_DATE.format(new Date());
}

// PO + yymmdd (พ.ศ.) + running number of the day: PO691229001
async function generatePoNo(conn, shopId, date) {
  const [y, m, d] = date.split('-');
  const prefix = `PO${String(Number(y) + 543).slice(-2)}${m}${d}`;
  const [[row]] = await conn.query(
    'SELECT MAX(CAST(SUBSTRING(po_no, ?) AS UNSIGNED)) AS maxNo FROM supply_orders WHERE shop_id = ? AND po_no LIKE ?',
    [prefix.length + 1, shopId, `${prefix}%`]
  );
  return `${prefix}${String((row?.maxNo || 0) + 1).padStart(3, '0')}`;
}

// Adds lines to the branch's PO of today that nobody has signed yet, or opens a new one. Runs in the caller's
// transaction. Returns { orderId, poNo, created }.
async function addItemsToOpenOrder(conn, shopId, items, requester) {
  // one transaction at a time looks for / opens today's PO of this branch (utils/documentNumberLock.js)
  await lockDocumentNumbers(conn, shopId, 'supply_order');
  const date = todayStr();
  const [[open]] = await conn.query(
    `SELECT o.id, o.po_no FROM supply_orders o
     WHERE o.shop_id = ? AND o.order_date = ? AND o.status = 'pending'
       AND NOT EXISTS (SELECT 1 FROM supply_order_approvals a WHERE a.order_id = o.id)
     ORDER BY o.id DESC LIMIT 1`,
    [shopId, date]
  );
  let orderId = open?.id;
  let poNo = open?.po_no;
  const created = !open;
  if (!open) {
    poNo = await generatePoNo(conn, shopId, date);
    const [res] = await conn.query(
      'INSERT INTO supply_orders (shop_id, po_no, order_date, status) VALUES (?, ?, ?, ?)',
      [shopId, poNo, date, 'pending']
    );
    orderId = res.insertId;
  }
  const by = cleanText(requester?.name).slice(0, MAX_REQUESTER) || null;
  for (const it of items) {
    await conn.query(
      `INSERT INTO supply_order_items (shop_id, order_id, name, qty, unit, unit_price, requested_by, requested_user_id, source)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [shopId, orderId, it.name, it.qty, it.unit, it.unit_price, by, requester?.userId || null, requester?.source || 'web']
    );
  }
  return { orderId, poNo, created };
}

const lineTotal = (it) => Math.round(Number(it.qty) * Number(it.unit_price) * 100) / 100;

// One PO with its lines and signatures (signature images only when asked: they are large)
async function loadOrder(conn, shopId, orderId, { withSignatures = false } = {}) {
  const [[order]] = await conn.query(
    `SELECT id, po_no, DATE_FORMAT(order_date, '%Y-%m-%d') AS order_date, status, reject_reason, rejected_at, approved_at,
            ordered_at, received_at, note, created_at
     FROM supply_orders WHERE id = ? AND shop_id = ?`,
    [orderId, shopId]
  );
  if (!order) return null;
  const [items] = await conn.query(
    `SELECT id, name, qty, unit, unit_price, requested_by, source, created_at
     FROM supply_order_items WHERE order_id = ? AND shop_id = ? ORDER BY id`,
    [orderId, shopId]
  );
  const [approvals] = await conn.query(
    `SELECT user_id, user_name, user_role, signed_at${withSignatures ? ', signature' : ''}
     FROM supply_order_approvals WHERE order_id = ? AND shop_id = ? ORDER BY signed_at, id`,
    [orderId, shopId]
  );
  const lines = items.map((it) => ({ ...it, qty: Number(it.qty), unit_price: Number(it.unit_price), total: lineTotal(it) }));
  return {
    ...order,
    status_label: STATUS_LABEL[order.status],
    items: lines,
    total: Math.round(lines.reduce((sum, it) => sum + it.total, 0) * 100) / 100,
    approvals,
    required_approvals: REQUIRED_APPROVALS,
  };
}

function baht(n) {
  return Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
}

function qtyText(it) {
  return `${Number(it.qty).toLocaleString('en-US', { maximumFractionDigits: 2 })}${it.unit ? ` ${it.unit}` : ''}`;
}

module.exports = {
  REQUIRED_APPROVALS,
  STATUS_LABEL,
  parseOrderLine,
  parseOrderMessage,
  validateItems,
  addItemsToOpenOrder,
  loadOrder,
  lineTotal,
  baht,
  qtyText,
  todayStr,
};
