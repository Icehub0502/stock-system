const pool = require('../db/pool');

// The bills of one day with their split payments: the daily sales summary (GET /receipts/by-date) and the daily
// report (GET /reports/daily) list the same rows, so both read them here.
async function loadReceiptsByDate(shopId, date) {
  // receipt_date is a DATE column: compare it directly so its index can be used
  const [rows] = await pool.execute(
    `SELECT r.id, r.receipt_no, r.receipt_date, r.total_amount, r.payment_method, r.technician_name, r.remark, r.car_sequence_no,
            c.customer_name, c.customer_code,
            v.brand, v.model, v.license_plate,
            (SELECT GROUP_CONCAT(ri.product_name_snapshot SEPARATOR ', ')
               FROM receipt_items ri WHERE ri.receipt_id = r.id) AS item_summary,
            -- the claim case this is the customer's receipt of (the daily summary shows those rows in yellow)
            (SELECT cl.claim_no FROM claims cl
               WHERE cl.charge_receipt_id = r.id AND cl.shop_id = r.shop_id LIMIT 1) AS claim_no,
            -- the number on the queue card (the daily summary sorts by it): the card of the bill's day, else the latest
            -- card of its bill or claim case, else the number on the bill
            COALESCE(
              (SELECT j.queue_no FROM quotations q JOIN jobs j ON j.quotation_id = q.id AND j.shop_id = q.shop_id
                 WHERE q.converted_receipt_id = r.id AND q.shop_id = r.shop_id
                 ORDER BY (j.job_date = r.receipt_date) DESC, j.id DESC LIMIT 1),
              (SELECT j.queue_no FROM claims cl JOIN jobs j ON j.claim_id = cl.id AND j.shop_id = cl.shop_id
                 WHERE cl.charge_receipt_id = r.id AND cl.shop_id = r.shop_id
                 ORDER BY (j.job_date = r.receipt_date) DESC, j.id DESC LIMIT 1),
              (SELECT q.queue_no FROM quotations q
                 WHERE q.converted_receipt_id = r.id AND q.shop_id = r.shop_id LIMIT 1)
            ) AS queue_no
     FROM receipts r
     JOIN customers c ON r.customer_id = c.id
     LEFT JOIN vehicles v ON r.vehicle_id = v.id
     WHERE r.shop_id = ? AND r.receipt_date = ?
     ORDER BY r.created_at DESC`,
    [shopId, date]
  );
  // bills paid with several methods carry their split; a single-method bill gets payments = []
  if (rows.length > 0) {
    const ids = rows.map((r) => Number(r.id));
    const [splitRows] = await pool.query(
      // tenant-ok: ids come from the shop-filtered receipts above
      'SELECT receipt_id, method, amount FROM receipt_payments WHERE receipt_id IN (?) ORDER BY id',
      [ids]
    );
    const byReceipt = new Map();
    for (const s of splitRows) {
      if (!byReceipt.has(s.receipt_id)) byReceipt.set(s.receipt_id, []);
      byReceipt.get(s.receipt_id).push({ method: s.method, amount: Number(s.amount) });
    }
    for (const r of rows) r.payments = byReceipt.get(r.id) || [];
  }
  return rows;
}

// Totals per payment method, counted like the daily summary: a split bill by its parts, a single-method bill by its
// total, no method = "ไม่ระบุ"
function methodBreakdown(receipts) {
  const out = {};
  const add = (method, amount) => {
    const cur = out[method] || { bill_count: 0, total: 0 };
    out[method] = { bill_count: cur.bill_count + 1, total: cur.total + Number(amount || 0) };
  };
  for (const r of receipts) {
    if (r.payments && r.payments.length > 0) {
      for (const p of r.payments) add(p.method, p.amount);
    } else {
      add(String(r.payment_method || '').trim() || 'ไม่ระบุ', r.total_amount);
    }
  }
  return out;
}

module.exports = { loadReceiptsByDate, methodBreakdown };
