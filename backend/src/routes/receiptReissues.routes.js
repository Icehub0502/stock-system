// Replacement bills: a new bill for work done in the old system whose bill was lost. It shows the real prices, is
// printed as "ออกแทนบิลเดิม · ชำระเงินแล้ว", and is kept in its own tables so it never counts as a sale
// (see db/receiptReissueSchema.js). Office staff issue and print it; a manager deletes it (to the trash).
const express = require('express');
const pool = require('../db/pool');
const { authenticate, requireRole, requireManager } = require('../middleware/auth');
const { trashDelete } = require('../utils/trash');
const { todayInThailand } = require('../utils/warrantyStatus');
const { normalizeReceiptItems, resolveReceiptParties, formatValidation } = require('./receipts.routes');

const router = express.Router();
router.use(authenticate);
router.use(requireRole('office'));

const MAX_REF_LENGTH = 255;

// RE + Thai-year date (YYMMDD) + a number of the day, the same shape as RC receipts but its own series.
// conn: the transaction issuing the bill (FOR UPDATE keeps two at once from taking one number), or the pool to preview.
async function generateReissueNo(conn, shopId) {
  const [y, m, d] = todayInThailand().split('-');
  const prefix = `RE${String(Number(y) + 543).slice(-2)}${m}${d}`;
  const [rows] = await conn.execute(
    'SELECT MAX(CAST(SUBSTRING(reissue_no, -3) AS UNSIGNED)) AS maxNo FROM receipt_reissues WHERE shop_id = ? AND reissue_no LIKE ? FOR UPDATE',
    [shopId, `${prefix}%`]
  );
  return `${prefix}${String((rows[0]?.maxNo || 0) + 1).padStart(3, '0')}`;
}

const parseId = (value) => {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
};

router.get('/next-no', async (req, res) => {
  try {
    res.json({ success: true, reissue_no: await generateReissueNo(pool, req.shopId) });
  } catch (err) {
    console.error('Error generating reissue no:', err);
    res.status(500).json({ error: 'ไม่สามารถสร้างเลขที่บิลได้' });
  }
});

// GET /receipt-reissues?q= : newest first; q matches the number, the customer, the car, the old bill or an item
router.get('/', async (req, res) => {
  try {
    const params = [req.shopId];
    const q = String(req.query.q ?? '').trim();
    let search = '';
    if (q) {
      const like = `%${q}%`;
      search = `AND (rr.reissue_no LIKE ? OR rr.original_ref LIKE ? OR c.customer_name LIKE ? OR c.customer_code LIKE ?
                     OR v.license_plate LIKE ? OR v.brand LIKE ? OR v.model LIKE ?
                     OR EXISTS (SELECT 1 FROM receipt_reissue_items ri WHERE ri.reissue_id = rr.id AND ri.product_name_snapshot LIKE ?))`;
      params.push(like, like, like, like, like, like, like, like);
    }
    const [rows] = await pool.execute(
      `SELECT rr.id, rr.reissue_no, rr.issue_date, rr.total_amount, rr.original_ref, rr.printed_at, rr.created_by_name,
              c.customer_name, c.customer_code, v.brand, v.model, v.license_plate
       FROM receipt_reissues rr
       JOIN customers c ON c.id = rr.customer_id
       JOIN vehicles v ON v.id = rr.vehicle_id
       WHERE rr.shop_id = ? ${search}
       ORDER BY rr.issue_date DESC, rr.id DESC
       LIMIT 500`,
      params
    );
    res.json({ success: true, data: rows });
  } catch (err) {
    console.error('Error loading reissued bills:', err);
    res.status(500).json({ error: 'โหลดบิลออกแทนไม่สำเร็จ' });
  }
});

router.get('/:id', async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(404).json({ error: 'ไม่พบบิลนี้' });
  try {
    const [[bill]] = await pool.execute(
      `SELECT rr.id, rr.reissue_no, rr.issue_date, rr.customer_id, rr.vehicle_id, rr.mileage, rr.original_ref, rr.remark,
              rr.total_amount, rr.printed_at, rr.created_by_name, rr.created_at,
              c.customer_name, c.customer_code, c.phone,
              v.brand, v.model, v.color, v.license_plate, v.mileage AS vehicle_mileage
       FROM receipt_reissues rr
       JOIN customers c ON c.id = rr.customer_id
       JOIN vehicles v ON v.id = rr.vehicle_id
       WHERE rr.id = ? AND rr.shop_id = ?`,
      [id, req.shopId]
    );
    if (!bill) return res.status(404).json({ error: 'ไม่พบบิลนี้' });
    const [items] = await pool.execute(
      `SELECT id, service_item_id, product_name_snapshot, qty, price, amount, warranty_name, warranty_year, warranty_month, warranty_km
       FROM receipt_reissue_items WHERE reissue_id = ? ORDER BY id`,
      [id]
    );
    res.json({ success: true, data: { ...bill, items } });
  } catch (err) {
    console.error('Error loading reissued bill:', err);
    res.status(500).json({ error: 'โหลดรายละเอียดบิลไม่สำเร็จ' });
  }
});

// POST /receipt-reissues : the same body as a receipt (customer / car picked or new, items with warranty, mileage,
// remark) plus original_ref, the old bill it replaces. Dated today (Thai time); no payment method: it was paid before.
router.post('/', async (req, res) => {
  const { customer_id, newCustomer, vehicle_id, newVehicle, mileage, items } = req.body || {};
  const originalRef = String(req.body?.original_ref ?? '').trim().replace(/\s+/g, ' ');
  const remark = String(req.body?.remark ?? '').trim();

  if (!customer_id && (!newCustomer || !String(newCustomer.customer_name ?? '').trim())) {
    return res.status(400).json(formatValidation([['general', 'กรุณาเลือกหรือกรอกลูกค้า']]));
  }
  if (!originalRef) {
    return res.status(400).json(formatValidation([['original_ref', 'กรุณาระบุว่าออกแทนบิลไหน (เช่น ระบบเก่า ทำเมื่อเดือนไหน)']]));
  }
  if (originalRef.length > MAX_REF_LENGTH) {
    return res.status(400).json(formatValidation([['original_ref', `อ้างอิงบิลเดิมยาวได้ไม่เกิน ${MAX_REF_LENGTH} ตัวอักษร`]]));
  }
  const checked = normalizeReceiptItems(items);
  if (checked.errors) return res.status(400).json(formatValidation(checked.errors));

  let conn;
  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();
    const parties = await resolveReceiptParties(conn, req.shopId, {
      customer_id, newCustomer, vehicle_id, newVehicle, mileage, items: checked.items,
    });
    if (parties.status) {
      await conn.rollback();
      return res.status(parties.status).json(parties.body);
    }

    const reissueNo = await generateReissueNo(conn, req.shopId);
    const total = checked.items.reduce((sum, item) => sum + item.qty * item.price, 0);
    const [created] = await conn.execute(
      `INSERT INTO receipt_reissues (shop_id, reissue_no, issue_date, customer_id, vehicle_id, mileage, original_ref, remark,
                                     total_amount, created_by, created_by_name)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [req.shopId, reissueNo, todayInThailand(), parties.customerId, parties.vehicleId, Number(mileage) || 0, originalRef,
        remark || null, total, req.user.id, String(req.user.full_name || req.user.username || '').slice(0, 100) || null]
    );
    for (const item of checked.items) {
      await conn.execute(
        `INSERT INTO receipt_reissue_items
           (reissue_id, service_item_id, product_name_snapshot, qty, price, amount, warranty_name, warranty_year, warranty_month, warranty_km)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [created.insertId, item.service_item_id, item.product_name_snapshot, item.qty, item.price, item.qty * item.price,
          item.warranty_name, item.warranty_year, item.warranty_month, item.warranty_km]
      );
    }
    await conn.commit();
    res.status(201).json({ success: true, reissue_id: created.insertId, reissue_no: reissueNo, total_amount: total });
  } catch (err) {
    if (conn) await conn.rollback().catch(() => {});
    console.error('Error issuing a replacement bill:', err);
    res.status(500).json({ error: 'ออกบิลแทนไม่สำเร็จ' });
  } finally {
    if (conn) conn.release();
  }
});

router.patch('/:id/mark-printed', async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(404).json({ error: 'ไม่พบบิลนี้' });
  try {
    const [result] = await pool.execute('UPDATE receipt_reissues SET printed_at = NOW() WHERE id = ? AND shop_id = ?', [id, req.shopId]);
    if (result.affectedRows === 0) return res.status(404).json({ error: 'ไม่พบบิลนี้' });
    res.json({ success: true });
  } catch (err) {
    console.error('Error marking a replacement bill printed:', err);
    res.status(500).json({ error: 'บันทึกการพิมพ์ไม่สำเร็จ' });
  }
});

// a bill issued by mistake goes to the trash (restorable by the platform administrator), with its lines
router.delete('/:id', requireManager, async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(404).json({ error: 'ไม่พบบิลนี้' });
  try {
    const result = await trashDelete(pool, { table: 'receipt_reissues', id, shopId: req.shopId, user: req.user });
    if (!result.deleted) return res.status(404).json({ error: 'ไม่พบบิลนี้' });
    res.json({ success: true });
  } catch (err) {
    console.error('Error deleting a replacement bill:', err);
    res.status(err.statusCode || 500).json({ error: err.statusCode ? err.message : 'ลบบิลไม่สำเร็จ' });
  }
});

module.exports = router;
