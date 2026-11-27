const express = require('express');
const pool = require('../db/pool');
const { relatedDocs, findWarrantyNumber, numberLabel } = require('../utils/warrantyNumbers');
const { branchCodeOf } = require('../utils/branchCode');
const { authenticate, requireRole, requireManager } = require('../middleware/auth');
const { trashDelete } = require('../utils/trash');
const { formatPhone } = require('../utils/parseLineQueueMessage');
const { applyReceiptSplits, allowedMethodsForReceipt } = require('../utils/paymentMethods');
const { emitReceiptEvent, emitQuotationEvent } = require('../realtime');
const { ownsAll } = require('../utils/tenant');

// ทำให้ตรงรูปแบบเดียวกับที่ customers.routes.js ใช้ กันเบอร์ที่พิมพ์ไม่มีขีดตรงนี้
// ไปหลุดจากการค้นหาของบอทไลน์ (lineWebhook.routes.js เทียบแบบ phone = ? ตรง ๆ)
function normalizePhone(phone) {
  if (!phone) return phone;
  const digitsOnly = phone.replace(/\D/g, '');
  return digitsOnly ? formatPhone(digitsOnly) : phone;
}

// รายการที่มีชื่อ/service_item_id จริง แต่จำนวนกรอกมาไม่ใช่ตัวเลขบวก (เช่น พิมพ์
// ตัวอักษรผิดในช่องจำนวน กลายเป็น NaN) — การกรอง validItems ด้านล่างจะดรอปรายการ
// แบบนี้ทิ้งเงียบ ๆ ถ้ายังมีรายการอื่นที่ถูกต้องเหลืออยู่ (ไม่ครบ 0 รายการ เลยไม่โดน
// เช็ค "กรุณาเพิ่มรายการ" ด้านล่าง) ต้องเช็คแยกก่อนเพื่อตอบ 400 ให้แก้ไขแทน
function findInvalidItems(items) {
  if (!Array.isArray(items)) return [];
  return items.filter((item) => {
    const productName = item.product_name_snapshot?.toString().trim();
    const hasService = Boolean(item.service_item_id);
    if (!productName && !hasService) return false;
    const qty = Number(item.qty || 0);
    return !(qty > 0);
  });
}

const router = express.Router();
router.use(authenticate);
router.use(requireRole('office'));

function formatDate(date) {
  const d = new Date(date);
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const yy = String(d.getFullYear() + 543).slice(-2);
  return `${yy}${mm}${dd}`;
}

// conn: รับ connection ของ transaction ที่กำลังสร้าง/แก้ไขบิลอยู่ (ถ้ามี) — ใช้
// FOR UPDATE ล็อกแถวที่อ่านไว้จนกว่า transaction นั้นจะ commit กัน 2 คำขอพร้อมกัน
// อ่าน MAX เดิมแล้วได้เลขบิลซ้ำกัน ไม่มี conn ส่งมา (route /next-no ที่แค่พรีวิว
// เลขไว้ดู ไม่ได้ insert จริง) ใช้ pool เฉย ๆ ไม่ต้องล็อกอะไร
async function generateReceiptNo(conn, shopId) {
  const today = new Date();
  const dateStr = formatDate(today);
  const [rows] = await conn.execute(
    'SELECT MAX(CAST(SUBSTRING(receipt_no, -3) AS UNSIGNED)) AS maxNo FROM receipts WHERE shop_id = ? AND receipt_no LIKE ? FOR UPDATE',
    [shopId, `RC${dateStr}%`]
  );
  const nextNumber = (rows[0]?.maxNo || 0) + 1;
  return `RC${dateStr}${String(nextNumber).padStart(3, '0')}`;
}

// เลขคันสะสมทั้งชีวิตร้าน — มิเรอร์กับ quotations.routes.js's generateCarSequenceNo()
// (ดูคอมเมนต์ที่นั่นสำหรับที่มาของเลขเริ่มต้น 1396 และ backfill migration ใน db/init.js)
async function generateCarSequenceNo(conn, shopId) {
  const [rows] = await conn.execute('SELECT MAX(car_sequence_no) AS maxNo FROM receipts WHERE shop_id = ? FOR UPDATE', [shopId]);
  const nextNumber = (rows[0]?.maxNo || 0) + 1;
  return shopId === 1 && nextNumber < 1396 ? 1396 : nextNumber;
}

// เหตุผลเดียวกับ generateReceiptNo ด้านบน
async function generateCustomerCode(conn, shopId) {
  const [rows] = await conn.execute(
    "SELECT MAX(CAST(SUBSTRING(customer_code, 5) AS UNSIGNED)) AS maxCode FROM customers WHERE shop_id = ? AND customer_code LIKE 'CMM-%' FOR UPDATE",
    [shopId]
  );
  const nextNumber = (rows[0]?.maxCode || 0) + 1;
  return `CMM-${String(nextNumber).padStart(4, '0')}`;
}

router.get('/next-no', async (req, res) => {
  try {
    const receipt_no = await generateReceiptNo(pool, req.shopId);
    res.json({ success: true, receipt_no });
  } catch (err) {
    console.error('Error generating receipt no:', err);
    res.status(500).json({ error: 'ไม่สามารถสร้างเลขที่บิลได้' });
  }
});

router.get('/customers', async (req, res) => {
  try {
    const { search } = req.query;
    let query = 'SELECT id, customer_code, customer_name, phone FROM customers WHERE shop_id = ? ORDER BY created_at DESC LIMIT 50';
    const params = [req.shopId];
    if (search) {
      query = 'SELECT id, customer_code, customer_name, phone FROM customers WHERE shop_id = ? AND (customer_name LIKE ? OR phone LIKE ? OR customer_code LIKE ?) ORDER BY created_at DESC LIMIT 50';
      const term = `%${search}%`;
      params.push(term, term, term);
    }
    const [rows] = await pool.execute(query, params);
    res.json({ success: true, data: rows });
  } catch (err) {
    console.error('Error searching customers:', err);
    res.status(500).json({ error: 'โหลดลูกค้าไม่สำเร็จ' });
  }
});

// The customer a "new customer" phone already belongs to. Saving a quotation or receipt with a new customer whose
// phone is already on file reuses that customer (see the POST/PUT handlers), so the form asks this first and tells
// the user whose bill it will become, instead of silently dropping the name they typed.
router.get('/customers/by-phone', async (req, res) => {
  try {
    const digits = String(req.query.phone ?? '').replace(/\D/g, '');
    if (digits.length < 9 || digits.length > 10) {
      return res.status(400).json({ error: 'เบอร์โทรไม่ถูกต้อง' });
    }
    const [rows] = await pool.execute(
      'SELECT id, customer_code, customer_name, phone FROM customers WHERE shop_id = ? AND phone = ? LIMIT 1',
      [req.shopId, normalizePhone(digits)]
    );
    res.json({ success: true, data: rows[0] || null });
  } catch (err) {
    console.error('Error finding customer by phone:', err);
    res.status(500).json({ error: 'ค้นหาลูกค้าจากเบอร์โทรไม่สำเร็จ' });
  }
});

router.get('/customers/:customerId/vehicles', async (req, res) => {
  try {
    const { customerId } = req.params;
    const [rows] = await pool.execute(
      'SELECT id, brand, model, color, license_plate, mileage, vehicle_model_id FROM vehicles WHERE customer_id = ? AND shop_id = ? ORDER BY created_at DESC',
      [customerId, req.shopId]
    );
    res.json({ success: true, data: rows });
  } catch (err) {
    console.error('Error loading vehicles:', err);
    res.status(500).json({ error: 'โหลดข้อมูลรถไม่สำเร็จ' });
  }
});

router.get('/service-items', async (req, res) => {
  try {
    const { search } = req.query;
    let query = `SELECT s.id, s.category, s.product_name, w.warranty_name, w.warranty_year, w.warranty_month, w.warranty_km
                 FROM service_items s
                 LEFT JOIN warranties w ON s.warranty_id = w.id
                 WHERE s.shop_id = ? AND s.is_active = 1`;
    const params = [req.shopId];
    if (search) {
      query += ' AND (s.product_name LIKE ? OR s.category LIKE ?)';
      const term = `%${search}%`;
      params.push(term, term);
    }
    query += ' ORDER BY s.category ASC, s.product_name ASC LIMIT 100';
    const [rows] = await pool.execute(query, params);
    res.json({ success: true, data: rows });
  } catch (err) {
    console.error('Error loading service items:', err);
    res.status(500).json({ error: 'โหลดรายการสินค้า/บริการไม่สำเร็จ' });
  }
});

// q: ค้นหาเลขที่บิล/ลูกค้า/รถ ตามเดิม บวกชื่ออะไหล่ในบิล (join receipt_items) —
// date: กรองเฉพาะบิลของวันนั้น (receipt_date ตรงเป๊ะ) ทั้งสองพารามิเตอร์เป็น
// query string เดิมจากหน้าเว็บ (ดู ReceiptListPage.jsx) ไม่ใส่มาก็ได้ตามปกติ
// LIMIT 200 เดิมใช้เฉพาะตอนไม่มีตัวกรองเลย (มุมมองเริ่มต้น) — พอมีการค้นหาจริง
// ไม่ควรมีเพดานเลย เพราะบิลเก่าที่เกิน 200 แถวล่าสุดต้องหาเจอด้วยเหมือนกัน (บั๊กเดิม
// ที่ทำให้ค้นหาไม่เจอบิลเก่าเงียบๆ โดยไม่มี error อะไรเลย)
router.get('/', async (req, res) => {
  try {
    const { q, date } = req.query;
    const where = ['r.shop_id = ?'];
    const params = [req.shopId];

    if (date) {
      where.push('r.receipt_date = ?');
      params.push(date);
    }
    if (q && q.trim()) {
      const like = `%${q.trim()}%`;
      where.push(`(
        r.receipt_no LIKE ? OR
        c.customer_name LIKE ? OR
        c.customer_code LIKE ? OR
        v.brand LIKE ? OR
        v.model LIKE ? OR
        v.license_plate LIKE ? OR
        EXISTS (
          SELECT 1 FROM receipt_items ri
          WHERE ri.receipt_id = r.id AND ri.product_name_snapshot LIKE ?
        )
      )`);
      params.push(like, like, like, like, like, like, like);
    }

    const hasFilter = where.length > 1; // มีตัวกรองจริงนอกจาก shop_id
    const [rows] = await pool.execute(
      // ใบเสร็จที่เกิดจากปุ่ม "อนุมัติ" บนใบเสนอราคาจะถูกสร้างทันทีเพื่อพิมพ์เอกสาร
      // ให้ลูกค้า แต่ไม่ได้แปลว่าจ่ายเงินแล้ว — ต้องเช็ค quotations.closed_at (ตั้งค่า
      // เฉพาะตอนบอทไลน์ยืนยันจ่ายเงินจริง) เพื่อรู้สถานะที่แท้จริง ใบที่ไม่มี
      // ใบเสนอราคาต้นทาง (สร้างตรงจากปุ่ม "สร้างบิลใหม่" หน้าเว็บ) ถือว่าจ่ายแล้วเสมอ
      // เพราะเป็นการออกบิลหน้าเคาน์เตอร์ตอนรับเงิน
      // The receipt of a claim case is issued on the job page without a payment method and paid when bot 3 closes the
      // case (claims.paid_at): until then, with no method on it, it is waiting for payment like a bill.
      `SELECT r.id, r.receipt_no, r.receipt_date, r.total_amount, r.remark, r.printed_at,
              c.customer_name, c.customer_code,
              v.brand, v.model, v.color, v.license_plate,
              ((q.id IS NULL OR q.closed_at IS NOT NULL)
                AND (cl.id IS NULL OR cl.paid_at IS NOT NULL OR r.payment_method IS NOT NULL)) AS is_paid
       FROM receipts r
       JOIN customers c ON r.customer_id = c.id
       LEFT JOIN vehicles v ON r.vehicle_id = v.id
       LEFT JOIN quotations q ON q.converted_receipt_id = r.id
       LEFT JOIN claims cl ON cl.charge_receipt_id = r.id AND cl.shop_id = r.shop_id
       ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY r.receipt_date DESC, r.created_at DESC
       ${hasFilter ? '' : 'LIMIT 200'}`,
      params
    );
    res.json({ success: true, data: rows });
  } catch (err) {
    console.error('Error loading receipts:', err);
    res.status(500).json({ error: 'โหลดบิลไม่สำเร็จ' });
  }
});

router.patch('/:id/mark-printed', async (req, res) => {
  try {
    const { id } = req.params;
    const [result] = await pool.execute(
      'UPDATE receipts SET printed_at = NOW() WHERE id = ? AND shop_id = ?',
      [id, req.shopId]
    );
    if (result.affectedRows === 0) {
      return res.status(404).json({ error: 'ไม่พบบิลนี้' });
    }
    const [[row]] = await pool.execute('SELECT printed_at FROM receipts WHERE id = ? AND shop_id = ?', [id, req.shopId]);
    emitReceiptEvent('receipt:updated', { shopId: req.shopId, receiptId: Number(id), actorId: req.user.id });
    res.json({ success: true, printed_at: row.printed_at });
  } catch (err) {
    console.error('Error marking receipt as printed:', err);
    res.status(500).json({ error: 'บันทึกสถานะการพิมพ์ไม่สำเร็จ' });
  }
});

router.get('/by-date', async (req, res) => {
  try {
    const { date } = req.query;
    if (!date) {
      return res.status(400).json({ error: 'กรุณาระบุวันที่' });
    }
    // receipt_date เป็นคอลัมน์ DATE อยู่แล้ว (ไม่ใช่ DATETIME) เทียบตรง ๆ ได้เลย ไม่ต้อง
    // ครอบด้วย DATE() — การครอบฟังก์ชันบนคอลัมน์ทำให้ index บน receipt_date ใช้ไม่ได้
    const [rows] = await pool.execute(
      `SELECT r.id, r.receipt_no, r.receipt_date, r.total_amount, r.payment_method, r.technician_name, r.remark, r.car_sequence_no,
              c.customer_name, c.customer_code,
              v.brand, v.model, v.license_plate,
              (SELECT GROUP_CONCAT(ri.product_name_snapshot SEPARATOR ', ')
                 FROM receipt_items ri WHERE ri.receipt_id = r.id) AS item_summary,
              -- the claim case this is the customer's receipt of (the daily summary shows those rows in yellow)
              (SELECT cl.claim_no FROM claims cl
                 WHERE cl.charge_receipt_id = r.id AND cl.shop_id = r.shop_id LIMIT 1) AS claim_no
       FROM receipts r
       JOIN customers c ON r.customer_id = c.id
       LEFT JOIN vehicles v ON r.vehicle_id = v.id
       WHERE r.shop_id = ? AND r.receipt_date = ?
       ORDER BY r.created_at DESC`,
      [req.shopId, date]
    );
    // แนบรายการแบ่งช่องทางชำระของบิลที่จ่ายหลายช่องทาง (บิลช่องทางเดียวได้ payments = [])
    if (rows.length > 0) {
      const ids = rows.map((r) => Number(r.id));
      const [splitRows] = await pool.query(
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
    res.json({ success: true, data: rows });
  } catch (err) {
    console.error('Error loading receipts by date:', err);
    res.status(500).json({ error: 'โหลดรายการบิลของวันนี้ไม่สำเร็จ' });
  }
});

router.patch('/:id/meta', async (req, res) => {
  let conn;
  try {
    const { id } = req.params;
    const { payment_method, technician_name, remark, total_amount, payment_splits } = req.body || {};

    // total_amount is optional here — the daily summary page lets office
    // manually override it (e.g. a late discount), but most callers
    // (payment method / technician / remark edits) don't send it at all,
    // and must not accidentally reset it to 0.
    const setTotal = total_amount !== undefined && total_amount !== null && total_amount !== '';
    const sql = setTotal
      ? 'UPDATE receipts SET payment_method = ?, technician_name = ?, remark = ?, total_amount = ? WHERE id = ? AND shop_id = ?'
      : 'UPDATE receipts SET payment_method = ?, technician_name = ?, remark = ? WHERE id = ? AND shop_id = ?';
    const params = setTotal
      ? [payment_method || null, technician_name || null, remark || null, Number(total_amount), id, req.shopId]
      : [payment_method || null, technician_name || null, remark || null, id, req.shopId];

    conn = await pool.getConnection();
    await conn.beginTransaction();
    // read before the update below overwrites the bill's own method
    const methods = Array.isArray(payment_splits) ? await allowedMethodsForReceipt(conn, req.shopId, id) : null;
    const [result] = await conn.execute(sql, params);
    if (result.affectedRows === 0) {
      await conn.rollback();
      return res.status(404).json({ error: 'ไม่พบบิลนี้' });
    }
    const [[row]] = await conn.execute('SELECT total_amount FROM receipts WHERE id = ? AND shop_id = ?', [id, req.shopId]);
    if (Array.isArray(payment_splits)) {
      // แบ่งหลายช่องทาง (≥ 2) หรือส่ง [] / 1 ช่อง = กลับเป็นช่องทางเดียว (payment_method ข้างบน)
      const splits = payment_splits.map((s) => ({
        method: String(s?.method ?? ''),
        amount: s?.amount === '' || s?.amount == null ? null : Number(s.amount),
      }));
      await applyReceiptSplits(conn, id, splits, Number(row.total_amount), { methods });
    } else if (setTotal) {
      // แก้ยอดบิลโดยไม่ได้ส่งการแบ่งช่องทางมา — บิลที่แบ่งไว้หลายช่องทางจะยอดไม่ตรงกัน ต้องแก้การแบ่งด้วย
      const [[split]] = await conn.execute('SELECT COUNT(*) AS n, SUM(amount) AS total FROM receipt_payments WHERE receipt_id = ?', [id]);
      if (split.n > 0 && Math.abs(Number(split.total) - Number(row.total_amount)) > 0.01) {
        await conn.rollback();
        return res.status(400).json({ error: 'บิลนี้แบ่งจ่ายหลายช่องทาง กรุณาแก้การแบ่งช่องทางให้ตรงกับยอดใหม่ด้วย' });
      }
    }
    await conn.commit();
    emitReceiptEvent('receipt:updated', { shopId: req.shopId, receiptId: Number(id), actorId: req.user.id });
    res.json({ success: true });
  } catch (err) {
    if (conn) await conn.rollback().catch(() => {});
    if (err.status === 400) return res.status(400).json({ error: err.message });
    console.error('Error updating receipt meta:', err);
    res.status(500).json({ error: 'บันทึกข้อมูลไม่สำเร็จ' });
  } finally {
    if (conn) conn.release();
  }
});

router.patch('/:id/date', requireManager, async (req, res) => {
  try {
    const { id } = req.params;
    const { receipt_date } = req.body || {};
    if (!receipt_date) {
      return res.status(400).json({ error: 'กรุณาระบุวันที่' });
    }
    const [result] = await pool.execute(
      'UPDATE receipts SET receipt_date = ? WHERE id = ? AND shop_id = ?',
      [receipt_date, id, req.shopId]
    );
    if (result.affectedRows === 0) {
      return res.status(404).json({ error: 'ไม่พบบิลนี้' });
    }
    emitReceiptEvent('receipt:updated', { shopId: req.shopId, receiptId: Number(id), actorId: req.user.id });
    res.json({ success: true });
  } catch (err) {
    console.error('Error moving receipt date:', err);
    res.status(500).json({ error: 'ย้ายวันที่ไม่สำเร็จ' });
  }
});

router.get('/top-products', requireManager, async (req, res) => {
  try {
    // LIMIT/INTERVAL as bound placeholders (`?`) trip up some MySQL/MariaDB
    // versions (works on XAMPP's bundled MySQL, 500s on plain `apt install
    // mysql-server`) — safe to inline here since both are coerced through
    // Number(...) above, never raw user input reaching the SQL string.
    const days = Number(req.query.days) > 0 ? Math.floor(Number(req.query.days)) : 30;
    const limit = Number(req.query.limit) > 0 ? Math.floor(Number(req.query.limit)) : 5;
    const [rows] = await pool.execute(
      `SELECT ri.product_name_snapshot AS product_name,
              SUM(ri.qty) AS total_qty,
              COUNT(DISTINCT ri.receipt_id) AS bill_count
       FROM receipt_items ri
       JOIN receipts r ON r.id = ri.receipt_id
       WHERE r.shop_id = ? AND r.receipt_date >= DATE_SUB(CURDATE(), INTERVAL ${days} DAY)
         AND ri.product_name_snapshot IS NOT NULL AND ri.product_name_snapshot != ''
         AND ri.product_name_snapshot NOT LIKE '%ค่าแรง%'
       GROUP BY ri.product_name_snapshot
       ORDER BY total_qty DESC
       LIMIT ${limit}`,
      [req.shopId]
    );
    res.json({ success: true, data: rows, days });
  } catch (err) {
    console.error('Error loading top products:', err);
    res.status(500).json({ error: 'โหลดสินค้าขายดีไม่สำเร็จ' });
  }
});

router.get('/top-vehicle-models', requireManager, async (req, res) => {
  try {
    const limit = Number(req.query.limit) > 0 ? Math.floor(Number(req.query.limit)) : 10;
    const [rows] = await pool.execute(
      `SELECT v.brand, v.model,
              COUNT(*) AS visit_count,
              COUNT(DISTINCT r.customer_id) AS customer_count
       FROM receipts r
       JOIN vehicles v ON v.id = r.vehicle_id
       WHERE r.shop_id = ?
       GROUP BY v.brand, v.model
       ORDER BY visit_count DESC
       LIMIT ${limit}`,
      [req.shopId]
    );
    res.json({ success: true, data: rows });
  } catch (err) {
    console.error('Error loading top vehicle models:', err);
    res.status(500).json({ error: 'โหลดอันดับรถที่เข้ามาทำบ่อยไม่สำเร็จ' });
  }
});

router.get('/top-customers', requireManager, async (req, res) => {
  try {
    const limit = Number(req.query.limit) > 0 ? Math.floor(Number(req.query.limit)) : 10;
    const [rows] = await pool.execute(
      `SELECT c.id AS customer_id, c.customer_name, c.customer_code,
              COUNT(*) AS bill_count,
              SUM(r.total_amount) AS total_spent
       FROM receipts r
       JOIN customers c ON c.id = r.customer_id
       WHERE r.shop_id = ?
       GROUP BY c.id, c.customer_name, c.customer_code
       ORDER BY total_spent DESC
       LIMIT ${limit}`,
      [req.shopId]
    );
    res.json({ success: true, data: rows });
  } catch (err) {
    console.error('Error loading top customers:', err);
    res.status(500).json({ error: 'โหลดอันดับลูกค้าไม่สำเร็จ' });
  }
});

// รวมยอดแยกตามช่องทางชำระ → { [period]: { [method]: { bill_count, total } } }
// period = สตริงวัน/เดือนจาก SQL; บิลที่ยังไม่ระบุช่องทางนับเป็น "ไม่ระบุ"
async function loadMethodBreakdown(periodExpr, shopId) {
  // บิลที่แบ่งหลายช่องทาง (receipt_payments) นับยอดตามที่แบ่งไว้ ส่วนบิลช่องทางเดียวใช้ยอดบิลตรง ๆ
  // แยกเป็น 2 query แล้วรวมใน JS (ไม่ใช้ UNION เพราะคอลัมน์ method ของสองตารางอาจ collation
  // ไม่ตรงกันในฐานข้อมูลเก่า → Illegal mix of collations)
  const [singleRows] = await pool.execute(
    `SELECT ${periodExpr} AS period,
            COALESCE(NULLIF(TRIM(r.payment_method), ''), 'ไม่ระบุ') AS method,
            COUNT(*) AS bill_count,
            SUM(r.total_amount) AS total
     FROM receipts r
     WHERE r.shop_id = ? AND NOT EXISTS (SELECT 1 FROM receipt_payments p WHERE p.receipt_id = r.id)
     GROUP BY period, method`,
    [shopId]
  );
  const [splitRows] = await pool.execute(
    `SELECT ${periodExpr} AS period, p.method AS method, COUNT(*) AS bill_count, SUM(p.amount) AS total
     FROM receipt_payments p
     JOIN receipts r ON r.id = p.receipt_id
     WHERE r.shop_id = ?
     GROUP BY period, p.method`,
    [shopId]
  );
  const rows = [...singleRows, ...splitRows];
  const out = {};
  for (const r of rows) {
    if (!out[r.period]) out[r.period] = {};
    const cur = out[r.period][r.method] || { bill_count: 0, total: 0 };
    out[r.period][r.method] = { bill_count: cur.bill_count + Number(r.bill_count), total: cur.total + Number(r.total || 0) };
  }
  return out;
}

router.get('/daily-summary', requireManager, async (req, res) => {
  try {
    // ไม่ใส่ LIMIT อีกต่อไป — หน้าสรุปยอดฝั่งเว็บเก็บเดือนเก่าไว้เป็น "แฟ้ม" ย้อนหลัง
    // ได้ไม่จำกัด (พับเก็บ ไม่ได้ลบทิ้ง) เดิม LIMIT 365 ตัดข้อมูลของปีก่อนหน้าออกไป
    const [rows] = await pool.execute(
      `SELECT DATE(receipt_date) AS date,
              COUNT(*) AS bill_count,
              COUNT(DISTINCT customer_id) AS customer_count,
              SUM(total_amount) AS total_revenue
       FROM receipts
       WHERE shop_id = ?
       GROUP BY DATE(receipt_date)
       ORDER BY date DESC`,
      [req.shopId]
    );
    const breakdown = await loadMethodBreakdown("DATE_FORMAT(r.receipt_date, '%Y-%m-%d')", req.shopId);
    const data = rows.map((r) => {
      const key = r.date instanceof Date
        ? `${r.date.getFullYear()}-${String(r.date.getMonth() + 1).padStart(2, '0')}-${String(r.date.getDate()).padStart(2, '0')}`
        : String(r.date).slice(0, 10);
      return { ...r, by_method: breakdown[key] || {} };
    });
    res.json({ success: true, data });
  } catch (err) {
    console.error('Error loading daily summary:', err);
    res.status(500).json({ error: 'โหลดสรุปยอดรายวันไม่สำเร็จ' });
  }
});

// สรุปยอดรายเดือน — ใช้แสดงหัวข้อ "แฟ้ม" ของแต่ละเดือนในหน้าสรุปยอด (จำนวนบิล/
// ลูกค้า/ยอดขายรวมของทั้งเดือน) ต้องคำนวณ customer_count ที่นี่แยกจาก daily-summary
// เพราะเอาผลรวมของแต่ละวันมาบวกกันไม่ได้ (ลูกค้าคนเดียวมาหลายวันในเดือนเดียวกันจะถูก
// นับซ้ำ) — COUNT(DISTINCT customer_id) ต้อง group ระดับเดือนตรง ๆ เท่านั้น
router.get('/monthly-summary', requireManager, async (req, res) => {
  try {
    const [rows] = await pool.execute(
      `SELECT DATE_FORMAT(receipt_date, '%Y-%m-01') AS month,
              COUNT(*) AS bill_count,
              COUNT(DISTINCT customer_id) AS customer_count,
              SUM(total_amount) AS total_revenue
       FROM receipts
       WHERE shop_id = ?
       GROUP BY DATE_FORMAT(receipt_date, '%Y-%m-01')
       ORDER BY month DESC`,
      [req.shopId]
    );
    const breakdown = await loadMethodBreakdown("DATE_FORMAT(r.receipt_date, '%Y-%m-01')", req.shopId);
    const data = rows.map((r) => ({ ...r, by_method: breakdown[String(r.month).slice(0, 10)] || {} }));
    res.json({ success: true, data });
  } catch (err) {
    console.error('Error loading monthly summary:', err);
    res.status(500).json({ error: 'โหลดสรุปยอดรายเดือนไม่สำเร็จ' });
  }
});

router.get('/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const [[receipt]] = await pool.execute(
      `SELECT r.*, c.customer_name, c.customer_code, c.phone,
              v.brand, v.model, v.color, v.license_plate, v.mileage AS vehicle_mileage
       FROM receipts r
       JOIN customers c ON r.customer_id = c.id
       LEFT JOIN vehicles v ON r.vehicle_id = v.id
       WHERE r.id = ? AND r.shop_id = ?`,
      [id, req.shopId]
    );

    if (!receipt) {
      return res.status(404).json({ error: 'ไม่พบบิลนี้' });
    }

    const [items] = await pool.execute(
      `SELECT ri.*, s.product_name AS service_item_name
       FROM receipt_items ri
       LEFT JOIN service_items s ON s.id = ri.service_item_id AND s.shop_id = ?
       WHERE ri.receipt_id = ?
       ORDER BY ri.id ASC`,
      [req.shopId, id]
    );

    // the rack warranty number printed on the receipt, whether it was taken on the job or on this receipt
    const docs = await relatedDocs(pool, req.shopId, { receiptId: receipt.id });
    const number = docs ? await findWarrantyNumber(pool, req.shopId, docs) : null;
    const warranty_label = number ? numberLabel(await branchCodeOf(req.shopId), number.warranty_no) : null;

    res.json({ success: true, data: { ...receipt, items, warranty_label } });
  } catch (err) {
    console.error('Error loading receipt details:', err);
    res.status(500).json({ error: 'โหลดรายละเอียดบิลไม่สำเร็จ' });
  }
});

// The items of a receipt form, checked and cleaned (shared with the replacement bill, receiptReissues.routes.js).
// Returns { items } or { errors: [[field, message]] }. A price may be negative (a discount line), zero or blank (a
// set-expanded component already covered by the set's combined price): only a missing name/service or a quantity that
// is not a positive number is refused. A blank price becomes 0.
function normalizeReceiptItems(items) {
  if (!Array.isArray(items) || items.length === 0) return { errors: [['general', 'กรุณากรอกข้อมูลบิลให้ครบถ้วน']] };
  const invalidItems = findInvalidItems(items);
  if (invalidItems.length > 0) {
    return { errors: [['items', `จำนวนของรายการ "${invalidItems[0].product_name_snapshot || '-'}" ไม่ถูกต้อง กรุณาตรวจสอบ`]] };
  }
  const validItems = items.filter((item) => {
    const hasName = Boolean(item.product_name_snapshot?.toString().trim());
    return (hasName || Boolean(item.service_item_id)) && Number(item.qty || 0) > 0;
  });
  if (validItems.length === 0) return { errors: [['items', 'กรุณาเพิ่มรายการสินค้า/บริการอย่างน้อยหนึ่งรายการ']] };
  const normalized = validItems.map((item) => ({
    service_item_id: item.service_item_id || null,
    product_name_snapshot: item.product_name_snapshot ? item.product_name_snapshot.toString().trim() : null,
    qty: Number(item.qty || 0),
    price: Number(item.price || 0),
    warranty_name: item.warranty_name || null,
    warranty_year: Number(item.warranty_year || 0),
    warranty_month: Number(item.warranty_month || 0),
    warranty_km: Number(item.warranty_km || 0),
  }));
  if (normalized.some((item) => !item.product_name_snapshot || item.qty <= 0)) {
    return { errors: [['items', 'กรุณากรอกข้อมูลรายการสินค้า/บริการให้ครบถ้วน']] };
  }
  return { items: normalized };
}

const formatValidation = (errs) => ({ success: false, errors: errs.map(([field, msg]) => ({ field, message: msg })) });

// The customer and the car of a receipt form, inside the caller's transaction: the ones picked (checked to be this
// shop's, the car this customer's), or new ones created from newCustomer / newVehicle (a new customer whose phone is
// already known is the existing one). Also checks the items' catalog entries belong to this shop.
// Returns { customerId, vehicleId } or { status, body } to answer with (the caller rolls back).
async function resolveReceiptParties(conn, shopId, { customer_id, newCustomer, vehicle_id, newVehicle, mileage, items }) {
  const toNumber = (value) => {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  };
  let customerId = customer_id ? toNumber(customer_id) : null;
  let vehicleId = vehicle_id ? toNumber(vehicle_id) : null;

  if (!(await ownsAll(conn, 'service_items', items.map((i) => i.service_item_id), shopId))) {
    return { status: 400, body: formatValidation([['items', 'พบรายการสินค้า/บริการที่ไม่อยู่ในร้านนี้']]) };
  }

  if (!customerId) {
    const { customer_name, phone } = newCustomer;
    const normalizedNewPhone = normalizePhone(phone);
    // เช็คเบอร์ซ้ำก่อนสร้างลูกค้าใหม่ (เหมือนที่บอทไลน์ทำ) — กันสร้างลูกค้าซ้ำซ้อน
    // ถ้าเบอร์นี้เคยมีอยู่แล้วในระบบ (เช่น เคยสร้างผ่านไลน์มาก่อน) ใช้คนเดิมแทน
    const [existingByPhone] = normalizedNewPhone
      ? await conn.execute('SELECT id FROM customers WHERE shop_id = ? AND phone = ? LIMIT 1', [shopId, normalizedNewPhone])
      : [[]];
    if (existingByPhone.length > 0) {
      customerId = existingByPhone[0].id;
    } else {
      const customerCode = await generateCustomerCode(conn, shopId);
      const [customerResult] = await conn.execute(
        'INSERT INTO customers (shop_id, customer_code, customer_name, phone) VALUES (?, ?, ?, ?)',
        [shopId, customerCode, customer_name, normalizedNewPhone]
      );
      customerId = customerResult.insertId;
    }
  } else {
    const [customerRows] = await conn.execute('SELECT id FROM customers WHERE id = ? AND shop_id = ?', [customerId, shopId]);
    if (customerRows.length === 0) return { status: 400, body: formatValidation([['customer_id', 'ไม่พบลูกค้าที่เลือก']]) };
  }

  if (!vehicleId) {
    if (!newVehicle || !newVehicle.brand || !newVehicle.model) {
      return { status: 400, body: { error: 'กรุณาเลือกหรือกรอกข้อมูลรถ' } };
    }
    const [vehicleResult] = await conn.execute(
      `INSERT INTO vehicles (shop_id, customer_id, brand, model, color, license_plate, mileage)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [shopId, customerId, newVehicle.brand, newVehicle.model, newVehicle.color || null, newVehicle.license_plate || null, Number(mileage) || 0]
    );
    vehicleId = vehicleResult.insertId;
  } else {
    const [vehicleRows] = await conn.execute(
      'SELECT id FROM vehicles WHERE id = ? AND customer_id = ? AND shop_id = ?',
      [vehicleId, customerId, shopId]
    );
    if (vehicleRows.length === 0) return { status: 400, body: formatValidation([['vehicle_id', 'ไม่พบรถที่เลือกสำหรับลูกค้านี้']]) };
  }
  return { customerId, vehicleId };
}

router.post('/', async (req, res) => {
  const { customer_id, newCustomer, vehicle_id, receipt_date, mileage, remark, payment_method, technician_name, items, newVehicle } = req.body;

  if ((!customer_id && (!newCustomer || !newCustomer.customer_name)) || !receipt_date) {
    return res.status(400).json(formatValidation([['general', 'กรุณากรอกข้อมูลบิลให้ครบถ้วน']]));
  }
  const checked = normalizeReceiptItems(items);
  if (checked.errors) return res.status(400).json(formatValidation(checked.errors));
  const normalizedItems = checked.items;

  let conn;
  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();

    const parties = await resolveReceiptParties(conn, req.shopId, { customer_id, newCustomer, vehicle_id, newVehicle, mileage, items: normalizedItems });
    if (parties.status) {
      await conn.rollback();
      return res.status(parties.status).json(parties.body);
    }
    const selectedCustomerId = parties.customerId;
    const selectedVehicleId = parties.vehicleId;

    const receipt_no = await generateReceiptNo(conn, req.shopId);
    const car_sequence_no = await generateCarSequenceNo(conn, req.shopId);
    const total_amount = normalizedItems.reduce((sum, item) => sum + item.qty * item.price, 0);

    const [receiptResult] = await conn.execute(
      `INSERT INTO receipts (shop_id, receipt_no, receipt_date, customer_id, vehicle_id, mileage, remark, payment_method, technician_name, total_amount, car_sequence_no)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [req.shopId, receipt_no, receipt_date, selectedCustomerId, selectedVehicleId, Number(mileage) || 0, remark || null, payment_method || null, technician_name || null, total_amount, car_sequence_no]
    );

    const receiptId = receiptResult.insertId;
    for (const item of normalizedItems) {
      await conn.execute(
        `INSERT INTO receipt_items
         (receipt_id, service_item_id, product_name_snapshot, qty, price, amount, warranty_name, warranty_year, warranty_month, warranty_km)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          receiptId,
          item.service_item_id,
          item.product_name_snapshot,
          item.qty,
          item.price,
          item.qty * item.price,
          item.warranty_name,
          item.warranty_year,
          item.warranty_month,
          item.warranty_km
        ]
      );
    }

    await conn.commit();
    emitReceiptEvent('receipt:created', { shopId: req.shopId, receiptId, actorId: req.user.id });
    res.status(201).json({ success: true, receipt_id: receiptId, receipt_no });
  } catch (err) {
    if (conn) {
      try { await conn.rollback(); } catch (rollbackErr) { console.error('Rollback error:', rollbackErr); }
    }
    console.error('Error creating receipt:', err);
    res.status(500).json({ success: false, error: 'สร้างบิลไม่สำเร็จ' });
  } finally {
    if (conn) conn.release();
  }
});

router.put('/:id', requireManager, async (req, res) => {
  const receiptId = Number(req.params.id);
  const { customer_id, newCustomer, vehicle_id, receipt_date, mileage, remark, payment_method, technician_name, items, newVehicle, deposit_amount, deposit_date } = req.body;
  const toNumber = (value) => {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  };

  let selectedCustomerId = customer_id ? toNumber(customer_id) : null;
  let selectedVehicleId = vehicle_id ? toNumber(vehicle_id) : null;

  if (!receiptId) {
    return res.status(400).json(formatValidation([['general', 'รหัสใบเสร็จไม่ถูกต้อง']]));
  }

  if ((!selectedCustomerId && (!newCustomer || !newCustomer.customer_name)) || !receipt_date || !items || !Array.isArray(items) || items.length === 0) {
    return res.status(400).json(formatValidation([['general', 'กรุณากรอกข้อมูลบิลให้ครบถ้วน']]));
  }

  const invalidItems = findInvalidItems(items);
  if (invalidItems.length > 0) {
    return res.status(400).json(formatValidation([['items', `จำนวนของรายการ "${invalidItems[0].product_name_snapshot || '-'}" ไม่ถูกต้อง กรุณาตรวจสอบ`]]));
  }

  const validItems = Array.isArray(items)
    ? items.filter((item) => {
        const productName = item.product_name_snapshot?.toString().trim();
        const hasService = Boolean(item.service_item_id);
        const qty = Number(item.qty || 0);
        // price can be negative (a discount line), zero, or blank (a
        // set-expanded component already covered by the set's combined
        // price) — only a missing name/service or a non-positive qty is
        // invalid. A blank price is coerced to 0 below, not dropped.
        return (productName || hasService) && qty > 0;
      })
    : [];

  if (validItems.length === 0) {
    return res.status(400).json(formatValidation([['items', 'กรุณาเพิ่มรายการสินค้า/บริการอย่างน้อยหนึ่งรายการ']]));
  }

  const normalizedItems = validItems.map((item) => ({
    service_item_id: item.service_item_id || null,
    product_name_snapshot: item.product_name_snapshot ? item.product_name_snapshot.toString().trim() : null,
    qty: Number(item.qty || 0),
    price: Number(item.price || 0),
    warranty_name: item.warranty_name || null,
    warranty_year: Number(item.warranty_year || 0),
    warranty_month: Number(item.warranty_month || 0),
    warranty_km: Number(item.warranty_km || 0),
  }));

  if (normalizedItems.some((item) => !item.product_name_snapshot || item.qty <= 0)) {
    return res.status(400).json(formatValidation([['items', 'กรุณากรอกข้อมูลรายการสินค้า/บริการให้ครบถ้วน']]));
  }

  let conn;
  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();

    const [receiptRows] = await conn.execute('SELECT id, deposit_amount, deposit_date FROM receipts WHERE id = ? AND shop_id = ?', [receiptId, req.shopId]);
    if (receiptRows.length === 0) {
      await conn.rollback();
      return res.status(404).json({ error: 'ไม่พบบิลนี้' });
    }
    if (!(await ownsAll(conn, 'service_items', normalizedItems.map((i) => i.service_item_id), req.shopId))) {
      await conn.rollback();
      return res.status(400).json(formatValidation([['items', 'พบรายการสินค้า/บริการที่ไม่อยู่ในร้านนี้']]));
    }
    const existingReceipt = receiptRows[0];

    // มัดจำ: ไม่ส่ง field มาเลย (ฟอร์มเก่า/ไม่ได้แตะช่องนี้) = คงค่าเดิมไว้ ไม่ทับด้วย
    // null ทิ้ง — ส่งมาชัดเจน (แม้จะเป็นค่าว่าง/null) = ตั้งใจล้าง/แก้ไขจริง (เหมือน
    // จุดเดียวกันใน quotations.routes.js PUT /:id)
    const depositAmount = deposit_amount === undefined
      ? existingReceipt.deposit_amount
      : (deposit_amount === '' || deposit_amount === null ? null : Number(deposit_amount));
    const depositDate = deposit_date === undefined ? existingReceipt.deposit_date : (deposit_date || null);

    if (!selectedCustomerId) {
      const { customer_name, phone } = newCustomer;
      const normalizedNewPhone = normalizePhone(phone);
      // เช็คเบอร์ซ้ำก่อนสร้างลูกค้าใหม่ (เหมือนที่บอทไลน์ทำ) — กันสร้างลูกค้าซ้ำซ้อน
      // ถ้าเบอร์นี้เคยมีอยู่แล้วในระบบ (เช่น เคยสร้างผ่านไลน์มาก่อน) ใช้คนเดิมแทน
      const [existingByPhone] = normalizedNewPhone
        ? await conn.execute('SELECT id FROM customers WHERE shop_id = ? AND phone = ? LIMIT 1', [req.shopId, normalizedNewPhone])
        : [[]];
      if (existingByPhone.length > 0) {
        selectedCustomerId = existingByPhone[0].id;
      } else {
        const customerCode = await generateCustomerCode(conn, req.shopId);
        const [customerResult] = await conn.execute(
          `INSERT INTO customers (shop_id, customer_code, customer_name, phone) VALUES (?, ?, ?, ?)`,
          [req.shopId, customerCode, customer_name, normalizedNewPhone]
        );
        selectedCustomerId = customerResult.insertId;
      }
    } else {
      const [customerRows] = await conn.execute('SELECT id FROM customers WHERE id = ? AND shop_id = ?', [selectedCustomerId, req.shopId]);
      if (customerRows.length === 0) {
        await conn.rollback();
        return res.status(400).json(formatValidation([['customer_id', 'ไม่พบลูกค้าที่เลือก']]));
      }
    }

    if (!selectedVehicleId) {
      if (!newVehicle || !newVehicle.brand || !newVehicle.model) {
        await conn.rollback();
        return res.status(400).json({ error: 'กรุณาเลือกหรือกรอกข้อมูลรถ' });
      }
      const [vehicleResult] = await conn.execute(
        `INSERT INTO vehicles (shop_id, customer_id, brand, model, color, license_plate, mileage)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [req.shopId, selectedCustomerId, newVehicle.brand, newVehicle.model, newVehicle.color || null, newVehicle.license_plate || null, Number(mileage) || 0]
      );
      selectedVehicleId = vehicleResult.insertId;
    } else {
      const [vehicleRows] = await conn.execute(
        'SELECT id FROM vehicles WHERE id = ? AND customer_id = ? AND shop_id = ?',
        [selectedVehicleId, selectedCustomerId, req.shopId]
      );
      if (vehicleRows.length === 0) {
        await conn.rollback();
        return res.status(400).json(formatValidation([['vehicle_id', 'ไม่พบรถที่เลือกสำหรับลูกค้านี้']]));
      }
    }

    const total_amount = normalizedItems.reduce((sum, item) => sum + item.qty * item.price, 0);

    await conn.execute(
      `UPDATE receipts SET receipt_date = ?, customer_id = ?, vehicle_id = ?, mileage = ?, remark = ?, payment_method = ?, technician_name = ?, total_amount = ?, deposit_amount = ?, deposit_date = ? WHERE id = ? AND shop_id = ?`,
      [receipt_date, selectedCustomerId, selectedVehicleId, Number(mileage) || 0, remark || null, payment_method || null, technician_name || null, total_amount, depositAmount, depositDate, receiptId, req.shopId]
    );

    await conn.execute('DELETE FROM receipt_items WHERE receipt_id = ?', [receiptId]);
    for (const item of normalizedItems) {
      await conn.execute(
        `INSERT INTO receipt_items
         (receipt_id, service_item_id, product_name_snapshot, qty, price, amount, warranty_name, warranty_year, warranty_month, warranty_km)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          receiptId,
          item.service_item_id,
          item.product_name_snapshot,
          item.qty,
          item.price,
          item.qty * item.price,
          item.warranty_name,
          item.warranty_year,
          item.warranty_month,
          item.warranty_km,
        ]
      );
    }

    await conn.commit();
    emitReceiptEvent('receipt:updated', { shopId: req.shopId, receiptId, actorId: req.user.id });
    res.json({ success: true });
  } catch (err) {
    if (conn) {
      try { await conn.rollback(); } catch (rollbackErr) { console.error('Rollback error:', rollbackErr); }
    }
    console.error('Error updating receipt:', err);
    res.status(500).json({ error: 'แก้ไขบิลไม่สำเร็จ' });
  } finally {
    if (conn) conn.release();
  }
});

router.delete('/:id', requireManager, async (req, res) => {
  let conn;
  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();

    // เก็บ id ของใบเสนอราคาที่ผูกกับใบเสร็จนี้ไว้ก่อน UPDATE ด้านล่างจะล้าง
    // converted_receipt_id ทิ้ง — ใช้ยิง event แจ้งฝั่งใบเสนอราคาหลัง commit
    const [[linked]] = await conn.query(
      'SELECT id, status FROM quotations WHERE converted_receipt_id = ? AND shop_id = ? LIMIT 1',
      [req.params.id, req.shopId]
    );

    // ถ้าใบเสร็จนี้ถูกแปลงมาจากใบเสนอราคา ต้องคืนสถานะใบเสนอราคากลับเป็น pending
    // ก่อนลบใบเสร็จ ไม่งั้น FK จะแค่ set converted_receipt_id เป็น NULL แต่ status
    // ยังเป็น 'approved' ค้างอยู่ ทำให้ดูเหมือนอนุมัติแล้วแต่ไม่มีใบเสร็จจริง
    await conn.execute(
      "UPDATE quotations SET status = 'pending', converted_receipt_id = NULL WHERE converted_receipt_id = ? AND shop_id = ?",
      [req.params.id, req.shopId]
    );

    // the quotation's old state is kept with the copy, so restoring the receipt re-links it
    const result = await trashDelete(conn, {
      table: 'receipts',
      id: req.params.id,
      shopId: req.shopId,
      user: req.user,
      extraEffects: linked
        ? [{ table: 'quotations', id: linked.id, set: { status: linked.status, converted_receipt_id: Number(req.params.id) }, expect: { status: 'pending', converted_receipt_id: null } }]
        : [],
    });
    if (!result.deleted) {
      await conn.rollback();
      return res.status(404).json({ error: 'ไม่พบใบเสร็จ' });
    }

    await conn.commit();

    emitReceiptEvent('receipt:deleted', { shopId: req.shopId, receiptId: Number(req.params.id), actorId: req.user.id });
    if (linked) {
      emitQuotationEvent('quotation:updated', { shopId: req.shopId, quotationId: linked.id, status: 'pending', actorId: req.user.id });
    }

    res.json({ success: true, message: 'ลบใบเสร็จสำเร็จ' });
  } catch (err) {
    if (conn) {
      try { await conn.rollback(); } catch (rollbackErr) { console.error('Rollback error:', rollbackErr); }
    }
    console.error('Error deleting receipt:', err);
    res.status(500).json({ error: 'ลบใบเสร็จไม่สำเร็จ' });
  } finally {
    if (conn) conn.release();
  }
});

module.exports = router;
module.exports.loadMethodBreakdown = loadMethodBreakdown; // owner overview sums it over several shops
// the replacement bill (receiptReissues.routes.js) checks its items and finds its customer and car the same way
module.exports.normalizeReceiptItems = normalizeReceiptItems;
module.exports.resolveReceiptParties = resolveReceiptParties;
module.exports.formatValidation = formatValidation;
