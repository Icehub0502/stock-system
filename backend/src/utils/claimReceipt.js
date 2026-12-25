// The customer receipt of a claim case, issued from the job page or the claims page (routes/claims.routes.js) or, when
// it was not issued yet, by the LINE bot 3 closing the case's bill (closeClaimByQueue in routes/lineWebhook.routes.js).
// It is an ordinary receipt dated today, so it reaches the daily sales like every other bill (the daily list marks it
// as a claim). It lists every part of the case with its warranty: the parts charged at their price, the free ones at 0.
const { NO_CHARGE_METHOD } = require('./paymentMethods');

const ITEM_COLUMNS = 'id, product_name, quantity, unit_price, full_price, warranty_name, warranty_year, warranty_month, warranty_km';

// The receipt line of a part says why its price is what it is: a free part "(เคลม ไม่คิดเงิน)", a part charged only a
// difference "(ราคาเต็ม 6,000 เก็บส่วนต่าง)" (its full price is above what is charged); the price column is what is charged.
const money = (n) => Number(n).toLocaleString('en-US', { maximumFractionDigits: 2 });
function receiptItemName(it) {
  const price = Number(it.unit_price);
  const full = Number(it.full_price);
  const fullNote = full > price ? `ราคาเต็ม ${money(full)} ` : '';
  let note = '';
  if (price <= 0) note = `${fullNote}เคลม ไม่คิดเงิน`;
  else if (fullNote) note = `${fullNote}เก็บส่วนต่าง`;
  if (!note) return it.product_name;
  const suffix = ` (${note})`;
  return `${String(it.product_name).slice(0, 255 - suffix.length)}${suffix}`;
}

// The case's receipt if it was issued and not deleted since, else null (a deleted receipt leaves the case free to issue
// a new one)
async function loadChargeReceipt(conn, chargeReceiptId, shopId) {
  if (!chargeReceiptId) return null;
  const [[receipt]] = await conn.execute(
    'SELECT id, receipt_no, total_amount, payment_method FROM receipts WHERE id = ? AND shop_id = ?',
    [chargeReceiptId, shopId]
  );
  return receipt || null;
}

// Issues the receipt inside the caller's transaction (the caller commits and sends the realtime event).
// paymentMethod: what the customer paid by, or null when it is not known yet (the bot fills it in when the bill is
// closed). A case with nothing to charge is recorded as NO_CHARGE_METHOD whatever is given, never left empty, because an
// empty method reads as not paid on the daily summary.
// Returns { receiptId, receiptNo, total, paymentMethod } or { status, error } (the caller rolls back and answers).
// It takes a car sequence number like every receipt: at start-up db/init.js treats a receipt without one as an old bill
// and numbers it, which fails on a duplicate and stops the server from starting.
// The caller's transaction must start with lockDocumentNumbers(conn, shopId, 'receipt') (utils/documentNumberLock.js).
async function issueClaimReceipt(conn, shopId, claimId, { paymentMethod = null } = {}) {
  // required here, not at the top: quotations.routes.js requires lineWebhook.routes.js, which requires this file
  const { generateReceiptNo, generateCarSequenceNo } = require('../routes/quotations.routes');

  const [[kase]] = await conn.execute(
    'SELECT id, claim_no, customer_id, vehicle_id, charge_receipt_id FROM claims WHERE id = ? AND shop_id = ? FOR UPDATE',
    [claimId, shopId]
  );
  if (!kase) return { status: 404, error: 'ไม่พบเคส' };
  if (await loadChargeReceipt(conn, kase.charge_receipt_id, shopId)) return { status: 409, error: 'เคสนี้ออกใบเสร็จไปแล้ว' };

  const [items] = await conn.execute(`SELECT ${ITEM_COLUMNS} FROM claim_items WHERE claim_id = ? ORDER BY id`, [kase.id]);
  if (items.length === 0) return { status: 400, error: 'เคสนี้ยังไม่มีรายการอะไหล่ ใส่รายการในเคสก่อนออกใบเสร็จ' };

  const total = items.reduce((sum, it) => sum + Number(it.quantity) * Number(it.unit_price), 0);
  const method = total > 0 ? paymentMethod || null : NO_CHARGE_METHOD;
  const [[job]] = await conn.execute(
    'SELECT mileage_in, technician FROM jobs WHERE claim_id = ? AND shop_id = ? ORDER BY id DESC LIMIT 1',
    [kase.id, shopId]
  );
  const remark = total > 0 ? `ค่าอะไหล่เคลม ${kase.claim_no}` : `เคลม ${kase.claim_no} ไม่คิดเงิน`;
  const receiptNo = await generateReceiptNo(conn, shopId);
  const carSequenceNo = await generateCarSequenceNo(conn, shopId);
  const [receipt] = await conn.execute(
    `INSERT INTO receipts (shop_id, receipt_no, receipt_date, customer_id, vehicle_id, mileage, remark, payment_method, technician_name, total_amount, car_sequence_no)
     VALUES (?, ?, CURDATE(), ?, ?, ?, ?, ?, ?, ?, ?)`,
    [shopId, receiptNo, kase.customer_id, kase.vehicle_id, job?.mileage_in || 0, remark, method, job?.technician || null, total, carSequenceNo]
  );
  for (const it of items) {
    await conn.execute(
      `INSERT INTO receipt_items (receipt_id, service_item_id, product_name_snapshot, qty, price, amount, warranty_name, warranty_year, warranty_month, warranty_km)
       VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [receipt.insertId, receiptItemName(it), it.quantity, it.unit_price, Number(it.quantity) * Number(it.unit_price),
        it.warranty_name || null, it.warranty_year || 0, it.warranty_month || 0, it.warranty_km || 0]
    );
  }
  await conn.execute('UPDATE claims SET charge_receipt_id = ? WHERE id = ? AND shop_id = ?', [receipt.insertId, kase.id, shopId]);
  return { receiptId: receipt.insertId, receiptNo, total, paymentMethod: method };
}

module.exports = { ITEM_COLUMNS, issueClaimReceipt, loadChargeReceipt, receiptItemName };
