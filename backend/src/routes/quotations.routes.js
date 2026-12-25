const express = require('express');
const pool = require('../db/pool');
const { authenticate, requireRole, requireManager } = require('../middleware/auth');
const { trashDelete } = require('../utils/trash');
const { formatPhone } = require('../utils/parseLineQueueMessage');
const { computeReceiptAmount } = require('./lineWebhook.routes');
const { emitQuotationEvent, emitReceiptEvent, emitJobEvent } = require('../realtime');
const { syncJobOnQuotationStatusChange } = require('../utils/jobQuotationSync');
const { QUOTATION_RELEASED_STATUSES } = require('../utils/jobStatusFlow');
const { applyReceiptSplits, allowedMethodsForReceipt } = require('../utils/paymentMethods');
const { ownsAll } = require('../utils/tenant');
const { recordQuotationPrices } = require('../utils/modelPrices');
const { undoApproval } = require('../utils/undoApproval');
const { BOOKING_CHANNELS } = require('../db/appointmentSchema');
const { syncAppointmentLog } = require('../utils/appointmentLog');
const { logAudit } = require('../utils/audit');
const { lockDocumentNumbers } = require('../utils/documentNumberLock');
const { retryRoute } = require('../utils/deadlockRetry');

// 'HH:MM' → 'HH:MM', empty/missing → null, anything else → false (caller answers 400)
function parseAppointmentTime(value) {
  if (value === undefined || value === null || value === '') return null;
  const m = typeof value === 'string' ? value.match(/^([01]?\d|2[0-3]):([0-5]\d)$/) : null;
  return m ? `${m[1].padStart(2, '0')}:${m[2]}` : false;
}

// An approved quotation turned into an appointment, "no date" or declined afterwards takes its approval back first
// (see utils/undoApproval.js): its unpaid receipt goes to the trash, a paid one refuses the change (409).
// Runs inside the caller's transaction; returns the undone receipt or null.
async function undoApprovalFor(conn, req, quotationId) {
  return undoApproval(conn, { shopId: req.shopId, quotationId, user: req.user });
}

function emitUndone(req, undone) {
  if (undone) emitReceiptEvent('receipt:deleted', { shopId: req.shopId, receiptId: undone.receiptId, actorId: req.user.id });
}

// ทำให้ตรงรูปแบบเดียวกับที่ customers.routes.js ใช้ กันเบอร์ที่พิมพ์ไม่มีขีดตรงนี้
// ไปหลุดจากการค้นหาของบอทไลน์ (lineWebhook.routes.js เทียบแบบ phone = ? ตรง ๆ)
function normalizePhone(phone) {
  if (!phone) return phone;
  const digitsOnly = phone.replace(/\D/g, '');
  return digitsOnly ? formatPhone(digitsOnly) : phone;
}

const router = express.Router();
router.use(authenticate);
// ใบเสนอราคาเป็นเอกสารการเงิน — จำกัดเฉพาะ office เหมือน receipts.routes.js
// (หน้าเว็บ /quotations เองก็ล็อกไว้แค่ office อยู่แล้ว ช่างไม่มีหน้าจอที่เรียก
// endpoint พวกนี้เลย กันไม่ให้ยิง API ตรง ๆ ข้ามการล็อกฝั่ง UI ไปแก้ไข/ลบ/อนุมัติได้)
router.use(requireRole('office'));

// A quotation moved to another branch is history only: no edit / schedule / approve / decline on it here
// (the work goes on with the new quotation in the other branch). Printing it again is still allowed.
router.use('/:id', async (req, res, next) => {
  if (!['PUT', 'PATCH'].includes(req.method) || !/^\d+$/.test(req.params.id) || req.path === '/mark-printed') return next();
  try {
    const [[row]] = await pool.query('SELECT status FROM quotations WHERE id = ? AND shop_id = ?', [req.params.id, req.shopId]);
    if (row && row.status === 'transferred') {
      return res.status(409).json({ error: 'ใบนี้โอนไปสาขาอื่นแล้ว แก้ไขที่ใบใหม่ของสาขานั้นแทน' });
    }
    return next();
  } catch (err) {
    return next(err);
  }
});

// Generate quotation number (IV260630001)
// The transaction must start with lockDocumentNumbers(conn, shopId, 'quotation') (utils/documentNumberLock.js): that row is what
// keeps two requests from reading the same MAX, so there is no FOR UPDATE here (it deadlocked). Without a conn of its own
// (the pool: route /next-no) it is only a preview.
async function generateQuotationNo(conn, shopId) {
  const today = new Date();
  const dateStr = String(today.getDate()).padStart(2, '0')
                + String(today.getMonth() + 1).padStart(2, '0')
                + String(today.getFullYear()).slice(-2);

  const [rows] = await conn.execute(
    'SELECT MAX(CAST(SUBSTRING(quotation_no, -3) AS UNSIGNED)) as maxNo FROM quotations WHERE shop_id = ? AND quotation_no LIKE ?',
    [shopId, `IV${dateStr}%`]
  );

  const nextNumber = (rows[0]?.maxNo || 0) + 1;
  return `IV${dateStr}${String(nextNumber).padStart(3, '0')}`;
}

function formatReceiptDate(date) {
  const d = new Date(date);
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const yy = String(d.getFullYear() + 543).slice(-2);
  return `${yy}${mm}${dd}`;
}

// Mirrors receipts.routes.js's generateReceiptNo() — the quotation-approval
// flow inserts directly into receipts and needs the same numbering scheme.
// The transaction must start with lockDocumentNumbers(conn, shopId, 'receipt') (utils/documentNumberLock.js), for this
// number and for generateCarSequenceNo below: no FOR UPDATE here, as in generateQuotationNo.
async function generateReceiptNo(conn, shopId) {
  const dateStr = formatReceiptDate(new Date());
  const [rows] = await conn.execute(
    'SELECT MAX(CAST(SUBSTRING(receipt_no, -3) AS UNSIGNED)) AS maxNo FROM receipts WHERE shop_id = ? AND receipt_no LIKE ?',
    [shopId, `RC${dateStr}%`]
  );
  const nextNumber = (rows[0]?.maxNo || 0) + 1;
  return `RC${dateStr}${String(nextNumber).padStart(3, '0')}`;
}

// เลขคันสะสมทั้งชีวิตร้าน — นับรวมทุกบิลไม่ว่าจะสร้างจากช่องทางไหน (อนุมัติใบเสนอ
// ราคา, บอทไลน์, สร้างบิลมือ) ดูที่มาของเลขเริ่มต้น 1396 ใน db/init.js's backfill
// migration (ไม่ได้กรองด้วยวันที่เหมือน generateReceiptNo เพราะเลขนี้นับรวมข้ามวัน)
async function generateCarSequenceNo(conn, shopId) {
  const [rows] = await conn.execute('SELECT MAX(car_sequence_no) AS maxNo FROM receipts WHERE shop_id = ?', [shopId]);
  const nextNumber = (rows[0]?.maxNo || 0) + 1;
  // 1396 คือเลขเริ่มของร้านแรก (แชมป์พาวเวอร์ — ตามประวัติที่มีมาก่อนระบบ) ร้านอื่นนับจาก 1
  return shopId === 1 && nextNumber < 1396 ? 1396 : nextNumber;
}

async function generateCustomerCode(conn, shopId) {
  // FOR UPDATE ล็อกแถวที่อ่านไว้จนกว่า transaction จะ commit กัน 2 คำขอพร้อมกันได้รหัสซ้ำกัน
  const [rows] = await conn.execute(
    "SELECT MAX(CAST(SUBSTRING(customer_code, 5) AS UNSIGNED)) AS maxCode FROM customers WHERE shop_id = ? AND customer_code LIKE 'CMM-%' FOR UPDATE",
    [shopId]
  );
  const nextNumber = (rows[0]?.maxCode || 0) + 1;
  return `CMM-${String(nextNumber).padStart(4, '0')}`;
}

router.get('/next-no', async (req, res) => {
  try {
    const quotation_no = await generateQuotationNo(pool, req.shopId);
    res.json({ success: true, quotation_no });
  } catch (err) {
    console.error('Error generating quotation no:', err);
    res.status(500).json({ error: 'ไม่สามารถสร้างเลขที่ใบเสนอราคาได้' });
  }
});

function buildValidItems(items) {
  return Array.isArray(items)
    ? items.filter((item) => {
        const name = item.product_name?.toString().trim();
        const quantity = Number(item.quantity || 0);
        // A blank unit_price is valid — a set-expanded component row is
        // often left unpriced since it's covered by the set's combined
        // price, and should still be saved (as ฿0), not dropped.
        return Boolean(name) && quantity > 0;
      })
    : [];
}

// รายการที่มีชื่อจริง (ไม่ใช่แถวว่างเปล่าที่ตั้งใจไม่กรอก) แต่จำนวนกรอกมาไม่ใช่
// ตัวเลขบวก (เช่น พิมพ์ตัวอักษรผิดพลาดในช่องจำนวน กลายเป็น NaN) — buildValidItems
// ด้านบนกรองรายการแบบนี้ทิ้งเงียบ ๆ ทำให้เคยเกิดใบเสนอราคาว่างเปล่า/ยอด 0 โดยไม่มี
// error เตือนเลย ต้องเช็คแยกก่อน insert เพื่อตอบ 400 ให้แก้ไขแทนที่จะปล่อยผ่าน
function findInvalidItems(items) {
  if (!Array.isArray(items)) return [];
  return items.filter((item) => {
    const name = item.product_name?.toString().trim();
    if (!name) return false;
    const quantity = Number(item.quantity || 0);
    return !(quantity > 0);
  });
}

// POST - Create new quotation
router.post('/', retryRoute('POST /quotations', async (req, res, canRetry) => {
  const { customer_id, newCustomer, vehicle_id, newVehicle, quotation_date, mileage, remark, queue_no, symptom, items, deposit_amount, deposit_date } = req.body;

  const toNumber = (value) => {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  };

  // มัดจำ: ไม่บังคับกรอก — ว่าง/ไม่ส่งมา = NULL, มีค่าก็แปลงเป็นตัวเลข (loose
  // validation พอ ร้านเล็กไม่ต้อง over-engineer) วันที่คงรูปแบบ YYYY-MM-DD ตามที่
  // ฟอร์มส่งมาตรง ๆ (เหมือน quotation_date ด้านบนที่ไม่แปลงอะไรเพิ่ม)
  const depositAmount = deposit_amount !== undefined && deposit_amount !== '' && deposit_amount !== null
    ? Number(deposit_amount)
    : null;
  const depositDate = deposit_date || null;

  let selectedCustomerId = customer_id ? toNumber(customer_id) : null;
  let selectedVehicleId = vehicle_id ? toNumber(vehicle_id) : null;

  if ((!selectedCustomerId && (!newCustomer || !newCustomer.customer_name)) || !quotation_date) {
    return res.status(400).json({ error: 'กรุณากรอกข้อมูลลูกค้าและวันที่ให้ครบถ้วน' });
  }

  // รายการสินค้าไม่บังคับตอนสร้าง — กรอกแค่ข้อมูลลูกค้า/รถแล้วบันทึกได้เลย
  // ให้หน้างานมาเพิ่มรายการทีหลังตอนเสนอราคาจริง
  const invalidItems = findInvalidItems(items);
  if (invalidItems.length > 0) {
    return res.status(400).json({ error: `จำนวนของรายการ "${invalidItems[0].product_name}" ไม่ถูกต้อง กรุณาตรวจสอบ` });
  }
  const validItems = buildValidItems(items);

  let conn;
  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();
    // before any other row: one transaction at a time numbers documents (utils/documentNumberLock.js)
    await lockDocumentNumbers(conn, req.shopId, 'quotation');

    // รายการที่อ้าง product_id ต้องเป็นสินค้าของร้านนี้เท่านั้น
    if (!(await ownsAll(conn, 'products', validItems.map((i) => i.product_id), req.shopId))) {
      await conn.rollback();
      return res.status(400).json({ error: 'พบสินค้าที่ไม่อยู่ในร้านนี้' });
    }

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
          'INSERT INTO customers (shop_id, customer_code, customer_name, phone) VALUES (?, ?, ?, ?)',
          [req.shopId, customerCode, customer_name, normalizedNewPhone]
        );
        selectedCustomerId = customerResult.insertId;
      }
    } else {
      const [customerRows] = await conn.execute('SELECT id FROM customers WHERE id = ? AND shop_id = ?', [selectedCustomerId, req.shopId]);
      if (customerRows.length === 0) {
        await conn.rollback();
        return res.status(400).json({ error: 'ไม่พบลูกค้าที่เลือก' });
      }
    }

    if (!selectedVehicleId && newVehicle && newVehicle.brand && newVehicle.model) {
      const [vehicleResult] = await conn.execute(
        `INSERT INTO vehicles (shop_id, customer_id, brand, model, color, license_plate, mileage)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [req.shopId, selectedCustomerId, newVehicle.brand, newVehicle.model, newVehicle.color || null, newVehicle.license_plate || null, Number(mileage) || 0]
      );
      selectedVehicleId = vehicleResult.insertId;
    } else if (selectedVehicleId) {
      const [vehicleRows] = await conn.execute(
        'SELECT id FROM vehicles WHERE id = ? AND customer_id = ? AND shop_id = ?',
        [selectedVehicleId, selectedCustomerId, req.shopId]
      );
      if (vehicleRows.length === 0) {
        await conn.rollback();
        return res.status(400).json({ error: 'ไม่พบรถที่เลือกสำหรับลูกค้านี้' });
      }
    }

    const quotation_no = await generateQuotationNo(conn, req.shopId);
    const total_amount = validItems.reduce((sum, item) => sum + Number(item.quantity || 1) * Number(item.unit_price || 0), 0);

    const [quotationResult] = await conn.execute(
      `INSERT INTO quotations (shop_id, quotation_no, quotation_date, customer_id, vehicle_id, mileage, remark, product_summary, total_amount, queue_no, symptom, deposit_amount, deposit_date)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        req.shopId,
        quotation_no,
        quotation_date,
        selectedCustomerId,
        selectedVehicleId,
        Number(mileage) || 0,
        remark || null,
        validItems.map((i) => i.product_name).join(', '),
        total_amount,
        queue_no || null,
        symptom || null,
        depositAmount,
        depositDate
      ]
    );

    const quotation_id = quotationResult.insertId;

    for (const item of validItems) {
      await conn.execute(
        `INSERT INTO quotation_items (quotation_id, product_id, product_name, quantity, unit_price, warranty_name, warranty_year, warranty_month, warranty_km)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          quotation_id,
          item.product_id || null,
          item.product_name,
          parseInt(item.quantity || 1),
          parseFloat(item.unit_price || 0),
          item.warranty_name || null,
          Number(item.warranty_year || 0),
          Number(item.warranty_month || 0),
          Number(item.warranty_km || 0)
        ]
      );
    }

    await conn.commit();
    // give the connection back before the advisory price recording, which takes its own from the pool: holding
    // this one while waiting for another hung the server when 10 saves came at once (all 10 connections waiting)
    conn.release();
    conn = null;

    // prices staff typed + the car's generation, for the standard price list (advisory: never blocks saving)
    await recordQuotationPrices({ shopId: req.shopId, quotationId: quotation_id, vehicleId: selectedVehicleId, vehicleModelId: req.body.vehicle_model_id, items: validItems });

    emitQuotationEvent('quotation:created', { shopId: req.shopId, quotationId: quotation_id, status: 'pending', actorId: req.user.id });

    res.status(201).json({
      success: true,
      message: 'สร้างใบเสนอราคาสำเร็จ',
      quotation_id,
      quotation_no
    });
  } catch (err) {
    if (conn) {
      try { await conn.rollback(); } catch (rollbackErr) { console.error('Rollback error:', rollbackErr); }
    }
    if (canRetry(err)) throw err;
    console.error('Error creating quotation:', err);
    res.status(500).json({ error: 'เกิดข้อผิดพลาดในการสร้างใบเสนอราคา' });
  } finally {
    if (conn) conn.release();
  }
}));

// GET - Get all quotations with customer + vehicle info
router.get('/', async (req, res) => {
  try {
    // หน้า QuotationListPage ดึงมาทั้งชุดแล้วค้นหา/จัดกลุ่มฝั่ง client เอง (ไม่มี
    // search param ส่งมาที่ endpoint นี้เลย) ใส่ LIMIT ตรงตัวเลข 200 แบบ
    // receipts.routes.js จึงจะทำให้ค้นหาใบเก่ากว่านั้นหายไปเงียบ ๆ — ใส่เพดานสูง
    // (5000) ไว้กันเติบโตแบบไม่จำกัดแทน ในสเกลร้านนี้ (คิวไม่กี่สิบ/วัน) ยังไม่มีทาง
    // แตะเพดานนี้ในทางปฏิบัติ ถ้าจำนวนใบเสนอราคาโตเกินนี้จริง ต้องทำ pagination
    // จริงจัง (search/limit/offset) ฝั่ง frontend ควบคู่กันแทน ไม่ใช่ตัด LIMIT ต่ำ ๆ ที่นี่
    // q.* เดิมดึง customer_signature/staff_signature (LONGTEXT รูป base64 ลายเซ็น)
    // มาด้วยทุกแถว ทั้งที่หน้ารายการ (QuotationListPage.jsx) ใช้แค่เช็คว่า "เซ็นแล้ว
    // หรือยัง" (truthy check) ไม่เคยโชว์รูปจริงในหน้านี้เลย (ต้องเปิดใบเดียวถึงจะโชว์
    // รูปจริง) — โหลดมาทั้งก้อนทุกครั้งที่เปิดหน้านี้ทำให้ response ใหญ่เป็น MB+ ตอนมี
    // ใบเสนอราคาเยอะขึ้น (เจอจริง ~1.1MB ต่อครั้ง) ทำเว็บช้าโดยไม่จำเป็น เปลี่ยนเป็น
    // ส่งแค่ boolean (มี/ไม่มี) แทน ยังใช้กับ `q.customer_signature ? ... : ...` ที่
    // frontend เดิมได้ตรงๆ ไม่ต้องแก้ฝั่งนั้น (mysql2 คืน 0/1 เป็น falsy/truthy พอดี)
    // ไม่ส่ง staff_signature เลยเพราะหน้านี้ไม่ได้ใช้แม้แต่ boolean — เลี่ยง SELECT *
    // ตามกติกาโปรเจกต์ (backend/CLAUDE.md) ไปในตัว
    const [rows] = await pool.execute(
      `SELECT q.id, q.quotation_no, q.quotation_date, q.customer_id, q.car_brand, q.car_model,
              q.car_color, q.license_plate, q.product_summary, q.total_amount, q.created_at,
              q.updated_at, q.vehicle_id, q.mileage, q.remark, q.status, q.scheduled_date,
              TIME_FORMAT(q.scheduled_time, '%H:%i') AS scheduled_time, q.booking_channel,
              q.converted_receipt_id, q.queue_no, q.symptom, q.printed_at, q.requested_queue_no,
              q.closed_at, q.deposit_amount, q.deposit_date, q.staff_name, q.decline_reason,
              q.decline_note, (q.customer_signature IS NOT NULL) AS customer_signature,
              q.transferred_at, ts.name AS transferred_to_shop_name, tq.quotation_no AS transferred_to_quotation_no,
              fs.name AS transferred_from_shop_name, fq.quotation_no AS transferred_from_quotation_no,
              c.customer_name, c.customer_code, c.phone,
              v.brand, v.model, v.color, v.license_plate, v.province,
              -- เฉพาะงานที่ "ยังเปิดอยู่" เท่านั้น — ใบที่ลูกค้ามัดจำแล้วขับรถกลับไป
              -- (งานเดิมจบเป็น carout) หรือกด "นัดวันมาทำ" ไว้ (งานเดิมเป็น scheduled)
              -- ต้องกด "สร้างคิว" ใหม่ได้อีกตอนกลับมาทำจริง
              -- ไม่ใช่โดนล็อกให้ไปหน้างานเก่าที่ปิดไปแล้ว
              (SELECT j.id FROM jobs j
                WHERE j.quotation_id = q.id AND j.status NOT IN (${QUOTATION_RELEASED_STATUSES.map((s) => `'${s}'`).join(',')})
                ORDER BY j.id DESC LIMIT 1) AS linked_job_id
       FROM quotations q
       LEFT JOIN customers c ON q.customer_id = c.id
       LEFT JOIN vehicles v ON q.vehicle_id = v.id
       -- branch transfer: the other branch's name and quotation number (a sibling branch of the same group)
       LEFT JOIN shops ts ON ts.id = q.transferred_to_shop_id
       LEFT JOIN quotations tq ON tq.id = q.transferred_to_quotation_id AND tq.shop_id = q.transferred_to_shop_id
       LEFT JOIN shops fs ON fs.id = q.transferred_from_shop_id
       LEFT JOIN quotations fq ON fq.id = q.transferred_from_quotation_id AND fq.shop_id = q.transferred_from_shop_id
       WHERE q.shop_id = ?
       ORDER BY q.created_at DESC
       LIMIT 5000`,
      [req.shopId]
    );

    const data = rows;

    res.json({
      success: true,
      data
    });
  } catch (err) {
    console.error('Error fetching quotations:', err);
    res.status(500).json({ error: 'เกิดข้อผิดพลาดในการดึงข้อมูล' });
  }
});

// GET /calendar/summary?from=YYYY-MM-DD&to=YYYY-MM-DD — per day: cars booked (appointment_log rows still standing for
// that day: not moved / cancelled / deleted — a car that came keeps its row) and cars that really came in (queue jobs
// opened that day). Range capped at 62 days (one month view).
router.get('/calendar/summary', async (req, res) => {
  const { from, to } = req.query;
  const isDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`));
  if (!isDate(from) || !isDate(to) || from > to) {
    return res.status(400).json({ error: 'ช่วงวันที่ไม่ถูกต้อง' });
  }
  if ((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000 > 62) {
    return res.status(400).json({ error: 'ช่วงวันที่ยาวเกินไป' });
  }
  try {
    const [arrived] = await pool.execute(
      `SELECT DATE_FORMAT(job_date, '%Y-%m-%d') AS day, COUNT(*) AS n
         FROM jobs
        WHERE shop_id = ? AND job_date BETWEEN ? AND ?
        GROUP BY job_date`,
      [req.shopId, from, to]
    );
    const [booked] = await pool.execute(
      `SELECT DATE_FORMAT(appointment_date, '%Y-%m-%d') AS day, COUNT(DISTINCT quotation_id) AS n
         FROM appointment_log
        WHERE shop_id = ? AND appointment_date BETWEEN ? AND ? AND end_reason IS NULL
        GROUP BY appointment_date`,
      [req.shopId, from, to]
    );
    const days = {};
    for (const r of booked) days[r.day] = { date: r.day, booked: Number(r.n), arrived: 0 };
    for (const r of arrived) days[r.day] = { ...(days[r.day] || { date: r.day, booked: 0 }), arrived: Number(r.n) };
    res.json({ success: true, data: Object.values(days).sort((a, b) => a.date.localeCompare(b.date)) });
  } catch (err) {
    console.error('Error fetching calendar summary:', err);
    res.status(500).json({ error: 'เกิดข้อผิดพลาดในการดึงข้อมูล' });
  }
});

// ---------------------------------------------------------------------------------------------------------------
// Branch transfer (หน้านัดหมาย → "โอนสาขา"): a car booked at one branch goes to another branch of the same owner.
// The target branch gets a new quotation (its own number, customer and car rows found by phone / plate or created),
// with the items, appointment and deposit copied. The old quotation is kept as history with status 'transferred'.
const TRANSFERABLE_STATUSES = ['scheduled', 'parts_ready', 'no_date'];

// the other active branches of the caller's branch group
async function siblingBranches(conn, shopId) {
  const [rows] = await conn.query(
    `SELECT s.id, s.name FROM shops s
      WHERE s.status = 'active' AND s.id <> ? AND s.group_id = (SELECT group_id FROM shops WHERE id = ?)
      ORDER BY s.id`,
    [shopId, shopId]
  );
  return rows;
}

router.get('/transfer-branches', async (req, res) => {
  try {
    res.json({ success: true, data: await siblingBranches(pool, req.shopId) });
  } catch (err) {
    console.error('Error loading transfer branches:', err);
    res.status(500).json({ error: 'โหลดรายชื่อสาขาไม่สำเร็จ' });
  }
});

router.post('/:id/transfer', async (req, res) => {
  const id = Number(req.params.id);
  const targetShopId = Number((req.body || {}).shop_id);
  if (!Number.isInteger(id) || id <= 0 || !Number.isInteger(targetShopId) || targetShopId <= 0) {
    return res.status(400).json({ error: 'ข้อมูลไม่ถูกต้อง' });
  }

  let conn;
  try {
    conn = await pool.getConnection();
    // the branch is checked before the transaction: the number lock below must be its first statement
    const target = (await siblingBranches(conn, req.shopId)).find((s) => s.id === targetShopId);
    if (!target) return res.status(404).json({ error: 'ไม่พบสาขานี้' });

    await conn.beginTransaction();
    // a new quotation number of the target branch: one transaction at a time (utils/documentNumberLock.js)
    await lockDocumentNumbers(conn, targetShopId, 'quotation');

    const [[q]] = await conn.query(
      `SELECT id, quotation_no, DATE_FORMAT(quotation_date, '%Y-%m-%d') AS quotation_date, customer_id, vehicle_id,
              car_brand, car_model, car_color, license_plate, mileage, remark, product_summary, total_amount, status,
              DATE_FORMAT(scheduled_date, '%Y-%m-%d') AS scheduled_date, scheduled_time, booking_channel, symptom,
              deposit_amount, DATE_FORMAT(deposit_date, '%Y-%m-%d') AS deposit_date, closed_at, converted_receipt_id
         FROM quotations WHERE id = ? AND shop_id = ? FOR UPDATE`,
      [id, req.shopId]
    );
    if (!q) {
      await conn.rollback();
      return res.status(404).json({ error: 'ไม่พบใบเสนอราคา' });
    }
    if (q.closed_at || q.converted_receipt_id || !TRANSFERABLE_STATUSES.includes(q.status)) {
      await conn.rollback();
      return res.status(400).json({ error: 'โอนได้เฉพาะนัดที่ยังรออยู่ (ยังไม่อนุมัติ ยังไม่ปิดบิล)' });
    }
    const [[openJob]] = await conn.query(
      `SELECT id FROM jobs WHERE shop_id = ? AND quotation_id = ?
          AND status NOT IN (${QUOTATION_RELEASED_STATUSES.map(() => '?').join(',')}) LIMIT 1`,
      [req.shopId, id, ...QUOTATION_RELEASED_STATUSES]
    );
    if (openJob) {
      await conn.rollback();
      return res.status(400).json({ error: 'รถคันนี้เข้าคิวแล้ว โอนสาขาไม่ได้' });
    }

    // customer in the target branch: same phone = same customer, otherwise a new one
    const [[customer]] = await conn.query(
      'SELECT customer_name, phone, line_id, found_via, found_via_note FROM customers WHERE id = ? AND shop_id = ?',
      [q.customer_id, req.shopId]
    );
    let targetCustomerId = null;
    if (customer) {
      const phone = normalizePhone(customer.phone);
      const [[samePhone]] = phone
        ? await conn.query('SELECT id FROM customers WHERE shop_id = ? AND phone = ? ORDER BY id LIMIT 1', [targetShopId, phone])
        : [[]];
      if (samePhone) {
        targetCustomerId = samePhone.id;
      } else {
        const code = await generateCustomerCode(conn, targetShopId);
        const [ins] = await conn.query(
          `INSERT INTO customers (shop_id, customer_code, customer_name, phone, line_id, found_via, found_via_note)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [targetShopId, code, customer.customer_name, phone || null, customer.line_id, customer.found_via, customer.found_via_note]
        );
        targetCustomerId = ins.insertId;
      }
    }

    // car in the target branch: the customer's car with the same plate, otherwise a new one
    let targetVehicleId = null;
    const [[vehicle]] = q.vehicle_id
      ? await conn.query(
        `SELECT brand, model, color, license_plate, province, year, mileage, vehicle_model_id, engine_size, transmission
           FROM vehicles WHERE id = ? AND shop_id = ?`,
        [q.vehicle_id, req.shopId]
      )
      : [[]];
    if (vehicle && targetCustomerId) {
      const [[samePlate]] = vehicle.license_plate
        ? await conn.query(
          'SELECT id FROM vehicles WHERE shop_id = ? AND customer_id = ? AND license_plate = ? ORDER BY id LIMIT 1',
          [targetShopId, targetCustomerId, vehicle.license_plate]
        )
        : [[]];
      if (samePlate) {
        targetVehicleId = samePlate.id;
      } else {
        const [ins] = await conn.query(
          `INSERT INTO vehicles (shop_id, customer_id, brand, model, color, license_plate, province, year, mileage,
                                 vehicle_model_id, engine_size, transmission)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [targetShopId, targetCustomerId, vehicle.brand, vehicle.model, vehicle.color, vehicle.license_plate, vehicle.province,
            vehicle.year, vehicle.mileage || 0, vehicle.vehicle_model_id, vehicle.engine_size, vehicle.transmission]
        );
        targetVehicleId = ins.insertId;
      }
    }

    const newNo = await generateQuotationNo(conn, targetShopId);
    const [newQ] = await conn.query(
      `INSERT INTO quotations (shop_id, quotation_no, quotation_date, customer_id, vehicle_id, car_brand, car_model, car_color,
                               license_plate, mileage, remark, product_summary, total_amount, status, scheduled_date,
                               scheduled_time, booking_channel, symptom, deposit_amount, deposit_date,
                               transferred_from_shop_id, transferred_from_quotation_id, transferred_at, transferred_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), ?)`,
      [targetShopId, newNo, q.quotation_date, targetCustomerId, targetVehicleId, q.car_brand, q.car_model, q.car_color,
        q.license_plate, q.mileage || 0, q.remark, q.product_summary, q.total_amount, q.status, q.scheduled_date,
        q.scheduled_time, q.booking_channel, q.symptom, q.deposit_amount, q.deposit_date,
        req.shopId, id, req.user.id]
    );
    const newId = newQ.insertId;

    // items: product rows belong to each branch, so the copy keeps the name and price without the product link
    const [items] = await conn.query(
      `SELECT i.product_name, i.quantity, i.unit_price, i.warranty_name, i.warranty_year, i.warranty_month, i.warranty_km
         FROM quotation_items i JOIN quotations q ON q.id = i.quotation_id
        WHERE i.quotation_id = ? AND q.shop_id = ? ORDER BY i.id`,
      [id, req.shopId]
    );
    for (const it of items) {
      await conn.query(
        `INSERT INTO quotation_items (quotation_id, product_name, quantity, unit_price, warranty_name, warranty_year,
                                      warranty_month, warranty_km)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [newId, it.product_name, it.quantity, it.unit_price, it.warranty_name, it.warranty_year, it.warranty_month, it.warranty_km]
      );
    }

    await conn.query(
      `UPDATE quotations SET status = 'transferred', transferred_to_shop_id = ?, transferred_to_quotation_id = ?,
              transferred_at = NOW(), transferred_by = ?
        WHERE id = ? AND shop_id = ?`,
      [targetShopId, newId, req.user.id, id, req.shopId]
    );

    await syncAppointmentLog(conn, { shopId: req.shopId, quotationId: id, userId: req.user.id, reason: 'transferred' });
    await syncAppointmentLog(conn, { shopId: targetShopId, quotationId: newId, userId: req.user.id });

    await conn.commit();

    await logAudit(req, 'quotation_transfer', {
      shopId: req.shopId,
      detail: { from_quotation_id: id, to_shop_id: targetShopId, to_quotation_id: newId },
    });
    emitQuotationEvent('quotation:updated', { shopId: req.shopId, quotationId: id, status: 'transferred', actorId: req.user.id });
    emitQuotationEvent('quotation:created', { shopId: targetShopId, quotationId: newId, status: q.status, actorId: req.user.id });

    res.json({
      success: true,
      message: `โอนไป ${target.name} แล้ว เลขที่ใหม่ ${newNo}`,
      quotation_id: newId,
      quotation_no: newNo,
      shop_name: target.name,
    });
  } catch (err) {
    if (conn) {
      try { await conn.rollback(); } catch (rollbackErr) { console.error('Rollback error:', rollbackErr); }
    }
    console.error('Error transferring quotation:', err);
    res.status(500).json({ error: 'โอนสาขาไม่สำเร็จ' });
  } finally {
    if (conn) conn.release();
  }
});

// GET - Get quotation by ID with items
router.get('/:id', async (req, res) => {
  const { id } = req.params;

  try {
    const [quotations] = await pool.execute(
      `SELECT q.*, c.customer_name, c.customer_code, c.phone,
              v.brand, v.model, v.color, v.license_plate, v.mileage AS vehicle_mileage
       FROM quotations q
       LEFT JOIN customers c ON q.customer_id = c.id
       LEFT JOIN vehicles v ON q.vehicle_id = v.id
       WHERE q.id = ? AND q.shop_id = ?`,
      [id, req.shopId]
    );

    if (quotations.length === 0) {
      return res.status(404).json({ error: 'ไม่พบใบเสนอราคา' });
    }

    const [items] = await pool.execute(
      'SELECT * FROM quotation_items WHERE quotation_id = ? ORDER BY id ASC',
      [id]
    );

    res.json({
      success: true,
      data: {
        ...quotations[0],
        items
      }
    });
  } catch (err) {
    console.error('Error fetching quotation:', err);
    res.status(500).json({ error: 'เกิดข้อผิดพลาดในการดึงข้อมูล' });
  }
});

// PATCH - Mark quotation as printed (mirrors receipts' /:id/mark-printed)
router.patch('/:id/mark-printed', async (req, res) => {
  try {
    const { id } = req.params;
    const [result] = await pool.execute(
      'UPDATE quotations SET printed_at = NOW() WHERE id = ? AND shop_id = ?',
      [id, req.shopId]
    );
    if (result.affectedRows === 0) {
      return res.status(404).json({ error: 'ไม่พบใบเสนอราคานี้' });
    }
    const [[row]] = await pool.execute('SELECT printed_at FROM quotations WHERE id = ? AND shop_id = ?', [id, req.shopId]);
    emitQuotationEvent('quotation:updated', { shopId: req.shopId, quotationId: Number(id), status: null, actorId: req.user.id });
    res.json({ success: true, printed_at: row.printed_at });
  } catch (err) {
    console.error('Error marking quotation as printed:', err);
    res.status(500).json({ error: 'บันทึกสถานะการพิมพ์ไม่สำเร็จ' });
  }
});

// PUT - Update quotation
router.put('/:id', async (req, res) => {
  const { id } = req.params;
  const { customer_id, newCustomer, vehicle_id, newVehicle, quotation_date, mileage, remark, queue_no, symptom, items, deposit_amount, deposit_date } = req.body;

  const toNumber = (value) => {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  };

  let selectedCustomerId = customer_id ? toNumber(customer_id) : null;
  let selectedVehicleId = vehicle_id ? toNumber(vehicle_id) : null;

  if ((!selectedCustomerId && (!newCustomer || !newCustomer.customer_name)) || !quotation_date) {
    return res.status(400).json({ error: 'กรุณากรอกข้อมูลลูกค้าและวันที่ให้ครบถ้วน' });
  }

  const invalidItems = findInvalidItems(items);
  if (invalidItems.length > 0) {
    return res.status(400).json({ error: `จำนวนของรายการ "${invalidItems[0].product_name}" ไม่ถูกต้อง กรุณาตรวจสอบ` });
  }
  const validItems = buildValidItems(items);

  let conn;
  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();

    const [existingRows] = await conn.execute('SELECT id, status, converted_receipt_id, deposit_amount, deposit_date FROM quotations WHERE id = ? AND shop_id = ?', [id, req.shopId]);
    if (existingRows.length === 0) {
      await conn.rollback();
      return res.status(404).json({ error: 'ไม่พบใบเสนอราคา' });
    }
    const existingQuotation = existingRows[0];

    if (!(await ownsAll(conn, 'products', validItems.map((i) => i.product_id), req.shopId))) {
      await conn.rollback();
      return res.status(400).json({ error: 'พบสินค้าที่ไม่อยู่ในร้านนี้' });
    }

    // มัดจำ: ไม่ส่ง field มาเลย (เช่นฟอร์มเก่าที่ยังไม่มีช่องมัดจำ) = คงค่าเดิมไว้
    // ไม่ทับด้วย null ทิ้ง — ส่งมาชัดเจน (แม้จะเป็นค่าว่าง/null) = ตั้งใจล้าง/แก้ไขจริง
    const depositAmount = deposit_amount === undefined
      ? existingQuotation.deposit_amount
      : (deposit_amount === '' || deposit_amount === null ? null : Number(deposit_amount));
    const depositDate = deposit_date === undefined ? existingQuotation.deposit_date : (deposit_date || null);

    // ใส่มัดจำเข้ามาใหม่ (ที่เดิมไม่มี) ผ่านฟอร์มแก้ไขธรรมดานี้ ตอนใบยังเป็น pending
    // เฉยๆ (ยังไม่ตัดสินใจอะไรเลย) — ต้องดันสถานะไปเป็น "ยังไม่ระบุวันนัดหมาย" ด้วย
    // ไม่งั้นใบจะไม่โผล่หน้า "ลูกค้าที่นัดหมาย" เลยทั้งที่มีมัดจำจริง (เจอปัญหานี้มาแล้ว
    // กับใบที่มัดจำผ่านไลน์ตรงๆ) ไม่แตะสถานะอื่นที่ตัดสินใจไปแล้ว (approved/scheduled/
    // no_date/declined) กันทับสถานะที่ถูกต้องอยู่แล้วโดยไม่ตั้งใจ
    const gainedDeposit = !(Number(existingQuotation.deposit_amount) > 0) && Number(depositAmount) > 0;
    const nextStatus = gainedDeposit && existingQuotation.status === 'pending' ? 'no_date' : existingQuotation.status;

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
          'INSERT INTO customers (shop_id, customer_code, customer_name, phone) VALUES (?, ?, ?, ?)',
          [req.shopId, customerCode, customer_name, normalizedNewPhone]
        );
        selectedCustomerId = customerResult.insertId;
      }
    } else {
      const [customerRows] = await conn.execute('SELECT id FROM customers WHERE id = ? AND shop_id = ?', [selectedCustomerId, req.shopId]);
      if (customerRows.length === 0) {
        await conn.rollback();
        return res.status(400).json({ error: 'ไม่พบลูกค้าที่เลือก' });
      }
    }

    if (!selectedVehicleId && newVehicle && newVehicle.brand && newVehicle.model) {
      const [vehicleResult] = await conn.execute(
        `INSERT INTO vehicles (shop_id, customer_id, brand, model, color, license_plate, mileage)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [req.shopId, selectedCustomerId, newVehicle.brand, newVehicle.model, newVehicle.color || null, newVehicle.license_plate || null, Number(mileage) || 0]
      );
      selectedVehicleId = vehicleResult.insertId;
    } else if (selectedVehicleId) {
      const [vehicleRows] = await conn.execute(
        'SELECT id FROM vehicles WHERE id = ? AND customer_id = ? AND shop_id = ?',
        [selectedVehicleId, selectedCustomerId, req.shopId]
      );
      if (vehicleRows.length === 0) {
        await conn.rollback();
        return res.status(400).json({ error: 'ไม่พบรถที่เลือกสำหรับลูกค้านี้' });
      }
    }

    const total_amount = validItems.reduce((sum, item) => sum + Number(item.quantity || 1) * Number(item.unit_price || 0), 0);

    await conn.execute(
      `UPDATE quotations
       SET customer_id = ?, vehicle_id = ?, quotation_date = ?, mileage = ?, remark = ?, product_summary = ?, total_amount = ?, queue_no = ?, symptom = ?, deposit_amount = ?, deposit_date = ?, status = ?
       WHERE id = ? AND shop_id = ?`,
      [
        selectedCustomerId,
        selectedVehicleId,
        quotation_date,
        Number(mileage) || 0,
        remark || null,
        validItems.map((i) => i.product_name).join(', '),
        total_amount,
        queue_no || null,
        symptom || null,
        depositAmount,
        depositDate,
        nextStatus,
        id,
        req.shopId
      ]
    );

    await conn.execute('DELETE FROM quotation_items WHERE quotation_id = ?', [id]);

    for (const item of validItems) {
      await conn.execute(
        `INSERT INTO quotation_items (quotation_id, product_id, product_name, quantity, unit_price, warranty_name, warranty_year, warranty_month, warranty_km)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          item.product_id || null,
          item.product_name,
          parseInt(item.quantity || 1),
          parseFloat(item.unit_price || 0),
          item.warranty_name || null,
          Number(item.warranty_year || 0),
          Number(item.warranty_month || 0),
          Number(item.warranty_km || 0)
        ]
      );
    }

    // ใบเสนอราคานี้อนุมัติไปแล้วและมีใบเสร็จที่แปลงไว้แล้ว — แก้ไขที่นี่ให้ไหลไป
    // อัปเดตใบเสร็จนั้นด้วยเลย กันไม่ให้ต้องแก้ 2 ที่/พิมพ์ 2 รอบ (ใบเสร็จเก็บแค่
    // ข้อมูลที่มาจากใบเสนอราคาโดยตรง — payment_method/technician_name/
    // printed_at/receipt_date เป็นของใบเสร็จเองไม่แตะ)
    let syncedReceipt = false;
    if (existingQuotation.status === 'approved' && existingQuotation.converted_receipt_id) {
      const receiptId = existingQuotation.converted_receipt_id;
      // deposit_amount/deposit_date: snapshot ค่ามัดจำที่แก้ไขมาในคำขอนี้ลงใบเสร็จ
      // ด้วยเหมือน remark/mileage ด้านบน — ถ้าออฟฟิศแก้มัดจำของใบที่อนุมัติไปแล้ว
      // ต้องสะท้อนไปที่ใบเสร็จทันที ไม่ใช่ค้างค่าเดิมก่อนแก้ไว้
      await conn.execute(
        `UPDATE receipts SET customer_id = ?, vehicle_id = ?, mileage = ?, remark = ?, total_amount = ?, deposit_amount = ?, deposit_date = ? WHERE id = ? AND shop_id = ?`,
        [selectedCustomerId, selectedVehicleId, Number(mileage) || 0, remark || null, total_amount, depositAmount, depositDate, receiptId, req.shopId]
      );
      await conn.execute('DELETE FROM receipt_items WHERE receipt_id = ?', [receiptId]);
      for (const item of validItems) {
        const qty = parseInt(item.quantity || 1);
        const price = parseFloat(item.unit_price || 0);
        await conn.execute(
          `INSERT INTO receipt_items (receipt_id, service_item_id, product_name_snapshot, qty, price, amount, warranty_name, warranty_year, warranty_month, warranty_km)
           VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [receiptId, item.product_name, qty, price, qty * price, item.warranty_name || null, Number(item.warranty_year || 0), Number(item.warranty_month || 0), Number(item.warranty_km || 0)]
        );
      }
      syncedReceipt = true;
    }

    await conn.commit();
    // give the connection back before the advisory price recording, which takes its own from the pool: holding
    // this one while waiting for another hung the server when 10 saves came at once (all 10 connections waiting)
    conn.release();
    conn = null;

    await recordQuotationPrices({ shopId: req.shopId, quotationId: Number(id), vehicleId: selectedVehicleId, vehicleModelId: req.body.vehicle_model_id, items: validItems });

    emitQuotationEvent('quotation:updated', { shopId: req.shopId, quotationId: Number(id), status: existingQuotation.status, actorId: req.user.id });
    if (syncedReceipt) {
      emitReceiptEvent('receipt:updated', { shopId: req.shopId, receiptId: existingQuotation.converted_receipt_id, actorId: req.user.id });
    }

    res.json({
      success: true,
      message: syncedReceipt ? 'อัปเดตใบเสนอราคาและใบเสร็จที่อนุมัติแล้วสำเร็จ' : 'อัปเดตใบเสนอราคาสำเร็จ',
      synced_receipt: syncedReceipt
    });
  } catch (err) {
    if (conn) {
      try { await conn.rollback(); } catch (rollbackErr) { console.error('Rollback error:', rollbackErr); }
    }
    console.error('Error updating quotation:', err);
    res.status(500).json({ error: 'เกิดข้อผิดพลาดในการอัปเดตใบเสนอราคา' });
  } finally {
    if (conn) conn.release();
  }
});

// PATCH - Approve a quotation: silently create a receipt from its
// customer/vehicle/items, per the user's explicit choice to not
// auto-navigate to the new receipt.
router.patch('/:id/approve', retryRoute('PATCH /quotations/:id/approve', async (req, res, canRetry) => {
  const { id } = req.params;

  let conn;
  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();
    // before any other row: one transaction at a time numbers documents (utils/documentNumberLock.js)
    await lockDocumentNumbers(conn, req.shopId, 'receipt');
    // (the status check below therefore sees an approval that finished a moment ago: two clicks give one receipt)

    const [quotationRows] = await conn.execute('SELECT * FROM quotations WHERE id = ? AND shop_id = ?', [id, req.shopId]);
    if (quotationRows.length === 0) {
      await conn.rollback();
      return res.status(404).json({ error: 'ไม่พบใบเสนอราคา' });
    }
    const quotation = quotationRows[0];

    if (quotation.status === 'approved' && quotation.converted_receipt_id) {
      await conn.rollback();
      return res.status(400).json({ error: 'ใบเสนอราคานี้อนุมัติและสร้างใบเสร็จไปแล้ว' });
    }

    if (!quotation.vehicle_id) {
      await conn.rollback();
      return res.status(400).json({ error: 'ใบเสนอราคานี้ยังไม่มีข้อมูลรถ ไม่สามารถสร้างใบเสร็จได้' });
    }

    const [items] = await conn.execute('SELECT * FROM quotation_items WHERE quotation_id = ?', [id]);
    if (items.length === 0) {
      await conn.rollback();
      return res.status(400).json({ error: 'ใบเสนอราคานี้ไม่มีรายการสินค้า' });
    }

    const receipt_no = await generateReceiptNo(conn, req.shopId);
    const car_sequence_no = await generateCarSequenceNo(conn, req.shopId);
    const total_amount = items.reduce((sum, item) => sum + Number(item.quantity) * Number(item.unit_price), 0);

    // deposit_amount/deposit_date: snapshot จากใบเสนอราคาลงใบเสร็จเหมือน remark/
    // mileage ด้านบน (ตั้งมาจากบอทไลน์ก่อนกดอนุมัติได้ — ดู createQuotationFromQueue)
    const [receiptResult] = await conn.execute(
      `INSERT INTO receipts (shop_id, receipt_no, receipt_date, customer_id, vehicle_id, mileage, remark, total_amount, customer_signature, deposit_amount, deposit_date, car_sequence_no)
       VALUES (?, ?, CURDATE(), ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [req.shopId, receipt_no, quotation.customer_id, quotation.vehicle_id, quotation.mileage || 0, quotation.remark || null, total_amount, quotation.customer_signature || null, quotation.deposit_amount, quotation.deposit_date, car_sequence_no]
    );
    const receiptId = receiptResult.insertId;

    for (const item of items) {
      const qty = Number(item.quantity);
      const price = Number(item.unit_price);
      await conn.execute(
        `INSERT INTO receipt_items (receipt_id, service_item_id, product_name_snapshot, qty, price, amount, warranty_name, warranty_year, warranty_month, warranty_km)
         VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [receiptId, item.product_name, qty, price, qty * price, item.warranty_name || null, item.warranty_year || 0, item.warranty_month || 0, item.warranty_km || 0]
      );
    }

    await conn.execute(
      "UPDATE quotations SET status = 'approved', converted_receipt_id = ? WHERE id = ? AND shop_id = ?",
      [receiptId, id, req.shopId]
    );

    // ถ้าใบนี้ผูกกับงานในหน้าคิว (jobs.quotation_id) ที่ยังค้างสถานะเก่าอยู่ —
    // ต้องดันสถานะงานให้ตามด้วย ไม่งั้นจะไม่ขึ้นหน้ารายการงานวันนี้อีกเลย (บั๊กจริงที่
    // เจอ: ลูกค้ามัดจำแล้วรถ "เอาลง" (carout — หลุดจากจอบอร์ดตามดีไซน์เดิม เผื่อกลับมา
    // ทำวันหลัง) แต่ลูกค้ากลับมาทำงานต่อวันเดียวกันเลย พนักงานกดอนุมัติผ่านหน้า
    // ใบเสนอราคา/นัดหมายแทนปุ่มอนุมัติที่หน้างาน (ซึ่งจะ sync สถานะงานให้เองอยู่แล้ว)
    // งานเลยค้างเป็น carout ทั้งที่จริงอนุมัติ+ออกใบเสร็จไปแล้ว) — ดูรายละเอียดเงื่อนไข
    // ที่ syncJobOnQuotationStatusChange ด้านล่างไฟล์
    const linkedJob = await syncJobOnQuotationStatusChange(conn, req.shopId, id, 'approved', req.user.id);

    await conn.commit();

    emitQuotationEvent('quotation:updated', { shopId: req.shopId, quotationId: Number(id), status: 'approved', actorId: req.user.id });
    emitReceiptEvent('receipt:created', { shopId: req.shopId, receiptId, actorId: req.user.id });
    if (linkedJob) {
      emitJobEvent('job:status-changed', { shopId: req.shopId, jobId: linkedJob.jobId, jobDate: linkedJob.jobDate, status: linkedJob.status, actorId: req.user.id });
    }

    res.json({
      success: true,
      message: 'อนุมัติใบเสนอราคาและสร้างใบเสร็จสำเร็จ',
      receipt_id: receiptId,
      receipt_no
    });
  } catch (err) {
    if (conn) {
      try { await conn.rollback(); } catch (rollbackErr) { console.error('Rollback error:', rollbackErr); }
    }
    if (canRetry(err)) throw err;
    console.error('Error approving quotation:', err);
    res.status(500).json({ error: 'อนุมัติใบเสนอราคาไม่สำเร็จ' });
  } finally {
    if (conn) conn.release();
  }
}));

// PATCH - รับชำระเงิน/ปิดบิลจากหน้าเว็บโดยตรง — เดิมมีแค่ 2 ทางที่ตั้งค่า closed_at
// ได้ (ทั้งคู่มาจากไลน์: วลี "ชำระเงินเรียบร้อย" หรือข้อความปิดบิลสั้น) ทำให้ออฟฟิศที่
// ปิดงานผ่านเว็บอย่างเดียวไม่มีทางตั้งสถานะ "ชำระแล้ว" ได้เลย ต้องย้อนไปพิมพ์ในไลน์
// เสมอ — endpoint นี้ทำหน้าที่เดียวกับปิดบิลผ่านไลน์ แต่เรียกจากเว็บตรง ๆ
router.patch('/:id/close', async (req, res) => {
  const { id } = req.params;
  const { payment_method, paid_amount, payment_splits } = req.body || {};

  let conn;
  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();

    const [[quotation]] = await conn.query(
      'SELECT id, status, converted_receipt_id, closed_at, deposit_amount, total_amount FROM quotations WHERE id = ? AND shop_id = ?',
      [id, req.shopId]
    );
    if (!quotation) {
      await conn.rollback();
      return res.status(404).json({ error: 'ไม่พบใบเสนอราคา' });
    }
    if (quotation.status !== 'approved' || !quotation.converted_receipt_id) {
      await conn.rollback();
      return res.status(400).json({ error: 'ใบเสนอราคานี้ยังไม่อนุมัติ/ยังไม่มีใบเสร็จ กรุณาอนุมัติก่อนปิดบิล' });
    }
    if (quotation.closed_at) {
      await conn.rollback();
      return res.status(400).json({ error: 'ใบเสนอราคานี้ปิดบิลไปแล้ว' });
    }

    // สูตรเดียวกับตอนปิดบิลผ่านไลน์ — ไม่ได้พิมพ์ยอดที่ได้รับจริงมา (paid_amount ว่าง)
    // ก็ fallback เป็นยอดรวมทั้งบิลเดิม (มัดจำ+ยอดรวมทั้งบิล ถ้ามีมัดจำอยู่แล้ว)
    const paidAmountNum = paid_amount !== undefined && paid_amount !== '' && paid_amount !== null
      ? Number(paid_amount)
      : null;
    const receiptAmount = computeReceiptAmount(quotation.deposit_amount, paidAmountNum, Number(quotation.total_amount));
    const methods = await allowedMethodsForReceipt(conn, req.shopId, quotation.converted_receipt_id);

    await conn.execute(
      'UPDATE receipts SET payment_method = ?, total_amount = ? WHERE id = ? AND shop_id = ?',
      [payment_method || null, receiptAmount, quotation.converted_receipt_id, req.shopId]
    );
    // จ่ายหลายช่องทาง: [{ method, amount }] ≥ 2 ช่อง — ยอดรวมต้องเท่ายอดที่รับจริง ไม่งั้น 400
    if (Array.isArray(payment_splits)) {
      const splits = payment_splits.map((s) => ({
        method: String(s?.method ?? ''),
        amount: s?.amount === '' || s?.amount == null ? null : Number(s.amount),
      }));
      await applyReceiptSplits(conn, quotation.converted_receipt_id, splits, receiptAmount, { methods });
    } else {
      await applyReceiptSplits(conn, quotation.converted_receipt_id, [], receiptAmount);
    }
    await conn.execute('UPDATE quotations SET closed_at = NOW() WHERE id = ? AND shop_id = ?', [id, req.shopId]);

    await conn.commit();

    emitQuotationEvent('quotation:updated', { shopId: req.shopId, quotationId: Number(id), status: 'approved', actorId: req.user.id });
    emitReceiptEvent('receipt:updated', { shopId: req.shopId, receiptId: quotation.converted_receipt_id, actorId: req.user.id });

    res.json({ success: true, message: 'ปิดบิลสำเร็จ', total_amount: receiptAmount });
  } catch (err) {
    if (conn) {
      try { await conn.rollback(); } catch (rollbackErr) { console.error('Rollback error:', rollbackErr); }
    }
    if (err.status === 400) return res.status(400).json({ error: err.message });
    console.error('Error closing quotation:', err);
    res.status(500).json({ error: 'ปิดบิลไม่สำเร็จ' });
  } finally {
    if (conn) conn.release();
  }
});

// PATCH - ยกเลิกสถานะ "ปิดบิล" — เผื่อกดปิดบิลผิด เช่น ลูกค้าแค่มัดจำไว้ยังจ่ายไม่
// ครบ แต่กดปิดบิล (ชำระแล้ว) พลาดไป ไม่แตะยอดในใบเสร็จ (receipts.total_amount) เลย
// เพราะยอดที่ตั้งไว้ตอนปิดบิลอาจถูกต้องอยู่แล้ว มีแค่สถานะ "จ่ายครบหรือยัง" ที่ผิด —
// ถ้ายอดในใบเสร็จผิดด้วย ออฟฟิศแก้เองแยกต่างหากที่หน้าใบเสร็จได้
router.patch('/:id/reopen', requireManager, async (req, res) => {
  const { id } = req.params;
  let conn;
  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();

    const [[quotation]] = await conn.query(
      'SELECT id, status, closed_at, converted_receipt_id FROM quotations WHERE id = ? AND shop_id = ? FOR UPDATE',
      [id, req.shopId]
    );
    if (!quotation) {
      await conn.rollback();
      return res.status(404).json({ error: 'ไม่พบใบเสนอราคา' });
    }
    if (!quotation.closed_at) {
      await conn.rollback();
      return res.status(400).json({ error: 'ใบเสนอราคานี้ยังไม่ได้ปิดบิล' });
    }

    await conn.execute('UPDATE quotations SET closed_at = NULL WHERE id = ? AND shop_id = ?', [id, req.shopId]);

    await conn.commit();

    emitQuotationEvent('quotation:updated', { shopId: req.shopId, quotationId: Number(id), status: quotation.status, actorId: req.user.id });
    if (quotation.converted_receipt_id) {
      emitReceiptEvent('receipt:updated', { shopId: req.shopId, receiptId: quotation.converted_receipt_id, actorId: req.user.id });
    }

    res.json({ success: true, message: 'ยกเลิกสถานะชำระแล้วสำเร็จ' });
  } catch (err) {
    if (conn) {
      try { await conn.rollback(); } catch (rollbackErr) { console.error('Rollback error:', rollbackErr); }
    }
    console.error('Error reopening quotation:', err);
    res.status(500).json({ error: 'ยกเลิกสถานะชำระแล้วไม่สำเร็จ' });
  } finally {
    if (conn) conn.release();
  }
});

// PATCH - Mark a quotation as "customer will come back later" with a date
// deposit_amount/deposit_date เป็น optional — เดิม endpoint นี้ตั้งได้แค่วันนัด
// อย่างเดียว พนักงานต้องไปกดแก้ไขใบเสนอราคาแยกอีกทีเพื่อใส่มัดจำ (ถ้าลืมทำ มัดจำ
// จะไม่ถูกบันทึกแม้จะมีวันนัดแล้วก็ตาม) ให้ใส่มัดจำพร้อมวันนัดในขั้นตอนเดียวกันได้เลย
// จากหน้าใบเสนอราคา/หน้านัดหมาย (ScheduleDateDialog.jsx) — ไม่ส่งมาก็แก้ไขแค่วันนัด
// เหมือนเดิมทุกอย่าง (COALESCE เก็บมัดจำเดิมไว้ ไม่ล้างทิ้งถ้าไม่ได้ส่งมาใหม่)
router.patch('/:id/schedule', async (req, res) => {
  const { id } = req.params;
  const body = req.body || {};
  const { scheduled_date, deposit_amount, deposit_date } = body;

  if (!scheduled_date) {
    return res.status(400).json({ error: 'กรุณาระบุวันที่' });
  }
  // Time: a caller without a time field (job page, extra bill) moves the date only, so the old time is cleared
  // instead of staying on a different day. Channel: kept as it was unless the caller sends it.
  const time = parseAppointmentTime(body.scheduled_time);
  if (time === false) return res.status(400).json({ error: 'เวลานัดไม่ถูกต้อง' });
  const channelSent = Object.prototype.hasOwnProperty.call(body, 'booking_channel');
  const channel = channelSent ? (body.booking_channel || null) : null;
  if (channel && !BOOKING_CHANNELS.includes(channel)) {
    return res.status(400).json({ error: 'ช่องทางนัดหมายไม่ถูกต้อง' });
  }

  const depositAmount = deposit_amount !== undefined && deposit_amount !== '' && deposit_amount !== null
    ? Number(deposit_amount)
    : undefined;

  let conn;
  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();
    const undone = await undoApprovalFor(conn, req, Number(id));
    const [result] = await conn.execute(
      `UPDATE quotations SET status = 'scheduled', scheduled_date = ?, scheduled_time = ?,
              booking_channel = ${channelSent ? '?' : 'booking_channel'},
              deposit_amount = COALESCE(?, deposit_amount), deposit_date = COALESCE(?, deposit_date)
       WHERE id = ? AND shop_id = ?`,
      [scheduled_date, time, ...(channelSent ? [channel] : []), depositAmount ?? null, deposit_date || null, id, req.shopId]
    );
    if (result.affectedRows === 0) {
      await conn.rollback();
      return res.status(404).json({ error: 'ไม่พบใบเสนอราคา' });
    }
    await syncAppointmentLog(conn, { shopId: req.shopId, quotationId: Number(id), userId: req.user.id });
    await conn.commit();
    emitQuotationEvent('quotation:updated', { shopId: req.shopId, quotationId: Number(id), status: 'scheduled', actorId: req.user.id });
    emitUndone(req, undone);
    res.json({ success: true, message: 'บันทึกวันนัดหมายสำเร็จ', undone_receipt_no: undone ? undone.receiptNo : null });
  } catch (err) {
    if (conn) await conn.rollback();
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
    console.error('Error scheduling quotation:', err);
    res.status(500).json({ error: 'บันทึกวันนัดหมายไม่สำเร็จ' });
  } finally {
    if (conn) conn.release();
  }
});

// อะไหล่มาถึงร้านแล้ว ออฟฟิศโทรแจ้งลูกค้าแล้ว แต่ยังไม่ได้วันที่แน่นอนที่ลูกค้าจะ
// เข้ามาทำ (กดจากกลุ่ม "ยังไม่ระบุวันนัดหมาย" ในหน้านัดหมาย) — ต่างจาก /schedule
// ที่ต้องมีวันที่แน่นอนแล้วเท่านั้น ถ้าลูกค้ายืนยันวันมาระหว่างคุยโทรศัพท์ ให้ข้าม
// ไปกด /schedule ตรงๆ แทนได้เลย ไม่จำเป็นต้องผ่านสถานะนี้ก่อนเสมอไป
router.patch('/:id/mark-called', async (req, res) => {
  const { id } = req.params;
  try {
    const [result] = await pool.execute(
      "UPDATE quotations SET status = 'parts_ready' WHERE id = ? AND shop_id = ?",
      [id, req.shopId]
    );
    if (result.affectedRows === 0) {
      return res.status(404).json({ error: 'ไม่พบใบเสนอราคา' });
    }
    emitQuotationEvent('quotation:updated', { shopId: req.shopId, quotationId: Number(id), status: 'parts_ready', actorId: req.user.id });
    res.json({ success: true, message: 'บันทึกสถานะโทรแจ้งลูกค้าแล้วสำเร็จ' });
  } catch (err) {
    console.error('Error marking quotation as parts-ready:', err);
    res.status(500).json({ error: 'บันทึกไม่สำเร็จ' });
  }
});

// สำนักงานกดยืนยันชัดเจนว่าลูกค้าไม่ระบุวันนัดหมาย (ต่างจาก pending เฉยๆ ที่แปลว่า
// ยังไม่ได้ดำเนินการอะไรเลยกับใบเสนอราคานี้) — รับมัดจำ optional เหมือน /schedule
// ด้านบน (COALESCE เก็บของเดิมไว้ถ้าไม่ได้ส่งมาใหม่)
router.patch('/:id/no-date', async (req, res) => {
  const { id } = req.params;
  const { deposit_amount, deposit_date } = req.body || {};
  const depositAmount = deposit_amount !== undefined && deposit_amount !== '' && deposit_amount !== null
    ? Number(deposit_amount)
    : undefined;

  let conn;
  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();
    const undone = await undoApprovalFor(conn, req, Number(id));
    const [result] = await conn.execute(
      `UPDATE quotations SET status = 'no_date', scheduled_date = NULL, scheduled_time = NULL,
              deposit_amount = COALESCE(?, deposit_amount), deposit_date = COALESCE(?, deposit_date)
       WHERE id = ? AND shop_id = ?`,
      [depositAmount ?? null, deposit_date || null, id, req.shopId]
    );
    if (result.affectedRows === 0) {
      await conn.rollback();
      return res.status(404).json({ error: 'ไม่พบใบเสนอราคา' });
    }
    await syncAppointmentLog(conn, { shopId: req.shopId, quotationId: Number(id), userId: req.user.id, reason: 'no_date' });
    await conn.commit();
    emitQuotationEvent('quotation:updated', { shopId: req.shopId, quotationId: Number(id), status: 'no_date', actorId: req.user.id });
    emitUndone(req, undone);
    res.json({ success: true, message: 'บันทึกสถานะไม่ระบุวันนัดหมายสำเร็จ', undone_receipt_no: undone ? undone.receiptNo : null });
  } catch (err) {
    if (conn) await conn.rollback();
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
    console.error('Error marking quotation as no-date:', err);
    res.status(500).json({ error: 'บันทึกไม่สำเร็จ' });
  } finally {
    if (conn) conn.release();
  }
});

// ลูกค้าขอใบเสนอราคาแล้วไม่ได้ทำจริง — สำนักงานกดปุ่ม "ลูกค้าไม่ได้ทำ" บนหน้า
// รายการใบเสนอราคา แยกใบนี้ออกจากรายการหลัก/หน้านัดหมาย ไปอยู่ในหน้า "ลูกค้าที่
// ไม่ได้ทำ" แทน (mirror รูปแบบเดียวกับ /no-date ด้านบน) ต้องระบุเหตุผลด้วยเสมอ (ดู
// DeclineReasonModal.jsx) — reason='other' ต้องมี note มาด้วย ไม่งั้นข้อมูลสรุปจะมีแต่
// "อื่นๆ" ที่ไม่รู้ว่าคืออะไรจริง ๆ — เหตุผลที่เลือกได้มาจากตาราง decline_reasons ที่
// เจ้าของร้านแก้ไขได้จากหน้าตั้งค่าแล้ว (ดู settings.routes.js) ไม่ใช่ค่าคงที่ในโค้ด
// อีกต่อไป reason ที่ส่งมาจะเป็น id ของแถวนั้น (string) หรือ 'other' เท่านั้น
router.patch('/:id/decline', async (req, res) => {
  const { id } = req.params;
  const { reason, note } = req.body || {};

  const [validReasonRows] = await pool.query('SELECT id FROM decline_reasons WHERE shop_id = ?', [req.shopId]);
  const validReasonIds = validReasonRows.map((r) => String(r.id));
  if (reason !== 'other' && !validReasonIds.includes(String(reason))) {
    return res.status(400).json({ error: 'กรุณาเลือกเหตุผลที่ลูกค้าไม่ได้ทำ' });
  }
  if (reason === 'other' && !note?.trim()) {
    return res.status(400).json({ error: 'กรุณาระบุรายละเอียดเหตุผล' });
  }

  let conn;
  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();

    const undone = await undoApprovalFor(conn, req, Number(id));
    const [result] = await conn.execute(
      "UPDATE quotations SET status = 'declined', scheduled_date = NULL, scheduled_time = NULL, decline_reason = ?, decline_note = ? WHERE id = ? AND shop_id = ?",
      [reason, reason === 'other' ? note.trim() : null, id, req.shopId]
    );
    if (result.affectedRows === 0) {
      await conn.rollback();
      return res.status(404).json({ error: 'ไม่พบใบเสนอราคา' });
    }

    // ถ้าใบนี้ผูกกับงานในหน้าคิวที่ยังไม่ถูกตัดสินใจไปทางไหน — ดันเป็น "ไม่อนุมัติ" ให้
    // ตามด้วย ไม่งั้นงานจะค้างสถานะเดิมบนบอร์ดทั้งที่ลูกค้ายกเลิกไปแล้วจริง (บั๊กเดียวกับ
    // ที่เจอตอนอนุมัติ — ดู syncJobOnQuotationStatusChange)
    const linkedJob = await syncJobOnQuotationStatusChange(conn, req.shopId, id, 'rejected', req.user.id);
    await syncAppointmentLog(conn, { shopId: req.shopId, quotationId: Number(id), userId: req.user.id, reason: 'declined' });

    await conn.commit();

    emitQuotationEvent('quotation:updated', { shopId: req.shopId, quotationId: Number(id), status: 'declined', actorId: req.user.id });
    emitUndone(req, undone);
    if (linkedJob) {
      emitJobEvent('job:status-changed', { shopId: req.shopId, jobId: linkedJob.jobId, jobDate: linkedJob.jobDate, status: linkedJob.status, actorId: req.user.id });
    }
    res.json({ success: true, message: 'บันทึกสถานะลูกค้าไม่ได้ทำสำเร็จ', undone_receipt_no: undone ? undone.receiptNo : null });
  } catch (err) {
    if (conn) await conn.rollback();
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
    console.error('Error marking quotation as declined:', err);
    res.status(500).json({ error: 'บันทึกไม่สำเร็จ' });
  } finally {
    if (conn) conn.release();
  }
});

// พลาดกดปุ่ม "ลูกค้าไม่ได้ทำ" ผิด — ดึงกลับเข้าคิว/รายการหลักตามเดิม กลับสถานะเป็น
// 'pending' และล้างเหตุผลที่บันทึกไว้ ถ้าใบนี้มีงานที่ผูกอยู่ซึ่งถูกเซ็ตเป็น
// 'rejected' คู่กันไป (มาจาก /jobs/:id/quotation/decline ตอน decline จาก quote_draft
// บนหน้าคิว) ให้ดึงงานนั้นกลับขึ้นบอร์ดคิวด้วย โดยย้อนไปสถานะล่าสุดก่อนหน้า
// 'rejected' ใน job_status_history (เช่น 'quoted') แทนที่จะเดาเอาเองว่าควรเป็น
// สถานะไหน — ถ้าไม่เจอประวัติก่อนหน้าเลยค่อย fallback เป็น 'quoted'
router.patch('/:id/undo-decline', async (req, res) => {
  const { id } = req.params;
  let conn;
  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();

    const [[quotation]] = await conn.query('SELECT id, status FROM quotations WHERE id = ? AND shop_id = ? FOR UPDATE', [id, req.shopId]);
    if (!quotation) {
      await conn.rollback();
      return res.status(404).json({ error: 'ไม่พบใบเสนอราคา' });
    }
    if (quotation.status !== 'declined') {
      await conn.rollback();
      return res.status(400).json({ error: 'ใบนี้ไม่ได้อยู่ในสถานะลูกค้าไม่ได้ทำ' });
    }

    await conn.execute(
      "UPDATE quotations SET status = 'pending', decline_reason = NULL, decline_note = NULL WHERE id = ? AND shop_id = ?",
      [id, req.shopId]
    );

    const [[linkedJob]] = await conn.query(
      "SELECT id, job_date, status FROM jobs WHERE shop_id = ? AND quotation_id = ? AND status = 'rejected' LIMIT 1",
      [req.shopId, id]
    );

    if (linkedJob) {
      const [[prevHistory]] = await conn.query(
        "SELECT status FROM job_status_history WHERE job_id = ? AND status != 'rejected' ORDER BY id DESC LIMIT 1",
        [linkedJob.id]
      );
      const restoredStatus = prevHistory?.status || 'quoted';
      await conn.execute(
        'UPDATE jobs SET status = ?, closed_at = NULL WHERE id = ? AND shop_id = ?',
        [restoredStatus, linkedJob.id, req.shopId]
      );
      await conn.execute(
        'INSERT INTO job_status_history (job_id, status, changed_by) VALUES (?,?,?)',
        [linkedJob.id, restoredStatus, req.user.id]
      );
    }

    await conn.commit();

    emitQuotationEvent('quotation:updated', { shopId: req.shopId, quotationId: Number(id), status: 'pending', actorId: req.user.id });
    if (linkedJob) {
      emitJobEvent('job:status-changed', { shopId: req.shopId, jobId: linkedJob.id, jobDate: linkedJob.job_date, status: null, actorId: req.user.id });
    }

    res.json({ success: true, message: 'ดึงกลับเข้าคิวสำเร็จ' });
  } catch (err) {
    if (conn) await conn.rollback();
    console.error('Error undoing decline:', err);
    res.status(500).json({ error: 'ดึงกลับไม่สำเร็จ' });
  } finally {
    if (conn) conn.release();
  }
});

// PATCH - Save the customer's signature (captured on a tablet/phone at the counter)
router.patch('/:id/signature', async (req, res) => {
  const { id } = req.params;
  const { signature } = req.body || {};

  if (!signature || !signature.startsWith('data:image/')) {
    return res.status(400).json({ error: 'ข้อมูลลายเซ็นไม่ถูกต้อง' });
  }

  try {
    const [result] = await pool.execute(
      'UPDATE quotations SET customer_signature = ? WHERE id = ? AND shop_id = ?',
      [signature, id, req.shopId]
    );
    if (result.affectedRows === 0) {
      return res.status(404).json({ error: 'ไม่พบใบเสนอราคา' });
    }
    emitQuotationEvent('quotation:updated', { shopId: req.shopId, quotationId: Number(id), status: null, actorId: req.user.id });
    res.json({ success: true });
  } catch (err) {
    console.error('Error saving quotation signature:', err);
    res.status(500).json({ error: 'บันทึกลายเซ็นไม่สำเร็จ' });
  }
});

// PATCH - Save the staff (seller)'s signature — mirrors /:id/signature above,
// which is the customer's. Both are captured live on the shop's
// tablet/phone at the counter before confirming the quotation.
router.patch('/:id/staff-signature', async (req, res) => {
  const { id } = req.params;
  const { signature, staff_name } = req.body || {};

  if (!signature || !signature.startsWith('data:image/')) {
    return res.status(400).json({ error: 'ข้อมูลลายเซ็นไม่ถูกต้อง' });
  }

  try {
    const [result] = await pool.execute(
      'UPDATE quotations SET staff_signature = ?, staff_name = ? WHERE id = ? AND shop_id = ?',
      [signature, staff_name?.trim() || null, id, req.shopId]
    );
    if (result.affectedRows === 0) {
      return res.status(404).json({ error: 'ไม่พบใบเสนอราคา' });
    }
    emitQuotationEvent('quotation:updated', { shopId: req.shopId, quotationId: Number(id), status: null, actorId: req.user.id });
    res.json({ success: true });
  } catch (err) {
    console.error('Error saving staff signature:', err);
    res.status(500).json({ error: 'บันทึกลายเซ็นไม่สำเร็จ' });
  }
});

// DELETE - Delete quotation
router.delete('/:id', requireManager, async (req, res) => {
  const { id } = req.params;

  try {
    // ใบที่อนุมัติแล้ว+มีใบเสร็จผูกอยู่ ห้ามลบตรง ๆ — repair_notices.quotation_id
    // เป็น ON DELETE SET NULL (จะหลุดการเชื่อมโยงย้อนกลับไปหาใบเสนอราคาเงียบ ๆ) และ
    // ใบเสร็จเองก็ไม่มีอะไรอ้างอิงกลับมาบอกว่าเคยมาจากใบเสนอราคาใบนี้อีกต่อไป ถ้าจะ
    // ลบจริงต้องลบใบเสร็จ/ยกเลิกอนุมัติก่อน (จัดการผ่านหน้าใบเสร็จแทน)
    const [[quotation]] = await pool.query(
      'SELECT status, converted_receipt_id FROM quotations WHERE id = ? AND shop_id = ?',
      [id, req.shopId]
    );
    if (!quotation) {
      return res.status(404).json({ error: 'ไม่พบใบเสนอราคา' });
    }
    if (quotation.status === 'approved' && quotation.converted_receipt_id) {
      return res.status(409).json({ error: 'ใบเสนอราคานี้อนุมัติและมีใบเสร็จผูกอยู่แล้ว กรุณาจัดการที่ใบเสร็จแทน' });
    }

    const result = await trashDelete(pool, { table: 'quotations', id, shopId: req.shopId, user: req.user });

    if (!result.deleted) {
      return res.status(404).json({ error: 'ไม่พบใบเสนอราคา' });
    }
    // The quotation is gone (to the trash): its open appointment ends as 'deleted', the history row stays
    await syncAppointmentLog(pool, { shopId: req.shopId, quotationId: Number(id), userId: req.user.id, reason: 'deleted' });

    emitQuotationEvent('quotation:deleted', { shopId: req.shopId, quotationId: Number(id), status: null, actorId: req.user.id });

    res.json({
      success: true,
      message: 'ลบใบเสนอราคาสำเร็จ'
    });
  } catch (err) {
    console.error('Error deleting quotation:', err);
    res.status(500).json({ error: 'เกิดข้อผิดพลาดในการลบใบเสนอราคา' });
  }
});

module.exports = router;
module.exports.generateQuotationNo = generateQuotationNo; // ให้ jobs.routes.js ใช้เลขที่ชุดเดียวกันตอนโปรโมท quote_draft เป็นใบเสนอราคาจริง
module.exports.generateReceiptNo = generateReceiptNo; // ให้ jobs.routes.js สร้างใบเสร็จตอนอนุมัติ ด้วยตรรกะออกเลขเดียวกับ /:id/approve
module.exports.generateCarSequenceNo = generateCarSequenceNo; // เหตุผลเดียวกับ generateReceiptNo ด้านบน
module.exports.generateCustomerCode = generateCustomerCode; // Facebook inbox (fbInbox.routes.js) creates the customer of a confirmed booking
module.exports.buildValidItems = buildValidItems; // ให้ jobs.routes.js กรองรายการจาก quote_draft ด้วยกติกาเดียวกัน
module.exports.findInvalidItems = findInvalidItems; // ให้ jobs.routes.js ตรวจสอบ quote_draft.items ก่อนโปรโมท
