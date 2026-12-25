const express = require('express');
const QRCode = require('qrcode');
const pool = require('../db/pool');
const { authenticate, requireManager, DEFAULT_SHOP_ID } = require('../middleware/auth');
const { repairTimeFrom } = require('../utils/repairTime');
const { trashDelete } = require('../utils/trash');
const {
  isValidJobStatus,
  CLOSED_STATUSES,
  QUOTATION_RELEASED_STATUSES,
  MAIN_PATH,
} = require('../utils/jobStatusFlow');
const { closeWaitingJobs } = require('../utils/jobQuotationSync');
const { ALIGN_BAY, isValidBay } = require('../utils/workBays');
const { generateJobNo } = require('../utils/generateJobNo');
const { lockJobDay, isDeadlock, deadlockBackoff } = require('../utils/jobDayLock');
const { lockDocumentNumbers } = require('../utils/documentNumberLock');
const { retryRoute } = require('../utils/deadlockRetry');
const { foundViaProblem } = require('../utils/foundVia');
const { emitJobEvent, emitQuotationEvent, emitReceiptEvent } = require('../realtime');
const { saveDataUrlToFile, deleteUploadedFile } = require('../utils/photoStorage');
const { storeUpload, addIntakePhotos, purgeOldUploadsNowAndThen } = require('../utils/jobPhotoUploads');
const { ownsRow } = require('../utils/tenant');
const { recordQuotationPrices } = require('../utils/modelPrices');
const { undoApproval } = require('../utils/undoApproval');
const { unpaidPartsOfJob } = require('../utils/jobParts');
const { syncAppointmentLog } = require('../utils/appointmentLog');
const { parseSignoff, writeSignoff } = require('./jobValuables.routes');
// ใช้ตรรกะออกเลขที่/กรองรายการชุดเดียวกับ quotations.routes.js — กันไม่ให้เลขที่
// เอกสาร/กติกากรองรายการแยกกันเป็น 2 ชุดที่อาจเพี้ยนไม่ตรงกันในอนาคต (ดู
// promoteDraftToQuotation ด้านล่าง ที่ใช้ตอน "โปรโมท" quote_draft เป็นใบเสนอราคาจริง)
const {
  generateQuotationNo, generateReceiptNo, generateCarSequenceNo,
  buildValidItems, findInvalidItems,
} = require('./quotations.routes');

const router = express.Router();
router.use(authenticate);

const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;

// mysql2 ไม่ auto-parse คอลัมน์ JSON ให้ (คืนเป็น string ดิบเสมอ ต่างจากที่บาง
// driver ทำให้) — ต้อง parse เองทุกจุดที่อ่าน jobs.quote_draft ไม่งั้นโค้ดที่ทำ
// `job.quote_draft || {}` แล้ว spread ต่อจะพังเงียบ ๆ (string ถูก spread เป็น
// index ตัวอักษรแทนที่จะเป็น key จริง)
function parseDraft(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(raw) || {};
  } catch {
    return {};
  }
}

function todayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// รถ 1 คันอยู่ได้ช่องเดียว และงานที่จบแล้ว (ส่งรถ/เอารถลง) ไม่ถือว่ากินช่อง แม้ค่า bay
// จะยังค้างอยู่ในแถว — ผังช่องยกจะได้ไม่โกหกว่ามีรถจอดอยู่ทั้งที่ออกไปแล้ว
async function bayOccupant(conn, shopId, bay, excludeJobId = null) {
  const params = [shopId, bay, ...CLOSED_STATUSES];
  let sql = `SELECT id, job_no, bay FROM jobs
             WHERE shop_id = ? AND bay = ? AND status NOT IN (${CLOSED_STATUSES.map(() => '?').join(',')})`;
  if (excludeJobId) { sql += ' AND id <> ?'; params.push(excludeJobId); }
  const [rows] = await conn.execute(`${sql} LIMIT 1`, params);
  return rows[0] || null;
}

// ── รายการงาน (ค่าเริ่มต้น = วันนี้) ──
router.get('/', async (req, res) => {
  const jobDate = DATE_ONLY_RE.test(req.query.date || '') ? req.query.date : todayStr();
  try {
    const [rows] = await pool.execute(`
      SELECT j.id, j.job_no, j.queue_no, j.job_date, j.status, j.bay, j.technician,
             j.est_minutes, j.mileage_in, j.symptom, j.note, j.received_at, j.closed_at,
             j.customer_id, j.vehicle_id, j.quotation_id, j.repair_notice_printed_at,
             c.customer_name, c.phone,
             v.license_plate, v.province, v.brand, v.model, v.color, v.engine_size, v.transmission,
             q.quotation_no, q.status AS quotation_status, q.total_amount,
             q.deposit_amount, q.deposit_date,
             cl.id AS case_id, cl.claim_no AS case_no, cl.case_type,
             (SELECT SUM(ci.quantity * ci.unit_price) FROM claim_items ci WHERE ci.claim_id = cl.id) AS case_charge,
             (SELECT COALESCE(p.photo_thumb_data, p.photo_data) FROM job_photos p WHERE p.job_id = j.id AND p.photo_type = 'intake' AND p.purged_at IS NULL ORDER BY p.sort_order LIMIT 1) AS photo_thumb,
             (vs.staff_signed_at IS NOT NULL AND vs.customer_signed_at IS NOT NULL) AS valuables_signed,
             (vs.staff_signed_at IS NOT NULL) AS valuables_staff_signed
      FROM jobs j
      LEFT JOIN customers c ON c.id = j.customer_id
      LEFT JOIN vehicles v ON v.id = j.vehicle_id
      LEFT JOIN quotations q ON q.id = j.quotation_id
      LEFT JOIN claims cl ON cl.id = j.claim_id AND cl.shop_id = j.shop_id
      LEFT JOIN job_valuables_signoffs vs ON vs.job_id = j.id AND vs.shop_id = j.shop_id
      WHERE j.shop_id = ? AND j.job_date = ?
      ORDER BY CAST(j.queue_no AS UNSIGNED), j.id
    `, [req.shopId, jobDate]);

    const [history] = await pool.execute(`
      SELECT h.job_id, h.status, h.changed_at, NOW() AS db_now
      FROM job_status_history h
      JOIN jobs j ON j.id = h.job_id
      WHERE j.shop_id = ? AND j.job_date = ?
      ORDER BY h.changed_at, h.id
    `, [req.shopId, jobDate]);
    const historyByJob = new Map();
    for (const row of history) {
      if (!historyByJob.has(row.job_id)) historyByJob.set(row.job_id, []);
      historyByJob.get(row.job_id).push(row);
    }
    const data = rows.map((job) => {
      const jobHistory = historyByJob.get(job.id) || [];
      return { ...job, ...repairTimeFrom(jobHistory, jobHistory[0]?.db_now) };
    });
    res.json({ success: true, date: jobDate, data });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'โหลดรายการงานไม่สำเร็จ' });
  }
});

// ── รถที่ยังไม่ได้ส่งรถ — เจ้าของร้านสั่งแก้ให้อ้างอิงเฉพาะ "บิลที่อนุมัติแล้ว" เท่านั้น
// (จะได้เป็นรถที่จบขั้นตัดสินใจ/ตีราคาแล้วจริง ๆ ไม่ปนกับรถที่เพิ่งรับเข้ามา/กำลังตรวจเช็ค/
// รอเสนอราคาที่ยังไม่รู้ผลเลย) นับตั้งแต่ 'approved' ไปจนถึงก่อน 'delivered' บน
// MAIN_PATH เดียวกับที่ใช้เดินสถานะทั่วทั้งระบบ กันพิมพ์ผิด/ลืมอัปเดตถ้าเรียงลำดับ
// สถานะเปลี่ยนในอนาคต — ข้ามวัน ไม่ใช่แค่วันนี้ (ต่างจาก GET / ด้านบน) เพราะรถที่ค้าง
// ซ่อมอยู่หลายวันต้องยังโผล่ในหน้านี้แม้จะรับเข้ามาวันก่อนหน้าแล้วก็ตาม
const PENDING_DELIVERY_STATUSES = MAIN_PATH.slice(MAIN_PATH.indexOf('approved'), MAIN_PATH.indexOf('delivered'));
router.get('/pending-delivery', async (req, res) => {
  try {
    const [rows] = await pool.execute(`
      SELECT j.id, j.job_no, j.queue_no, j.job_date, j.status, j.received_at, j.note,
             j.expected_pickup_date, j.customer_id, j.vehicle_id, j.quotation_id,
             c.customer_name, c.phone,
             v.license_plate, v.province, v.brand, v.model, v.color,
             q.quotation_no, q.status AS quotation_status, q.product_summary,
             -- a come-back has no bill: what is left to collect is the parts charged on its case
             COALESCE(q.total_amount, (SELECT SUM(ci.quantity * ci.unit_price) FROM claim_items ci WHERE ci.claim_id = j.claim_id)) AS total_amount,
             q.deposit_amount, q.deposit_date
      FROM jobs j
      LEFT JOIN customers c ON c.id = j.customer_id
      LEFT JOIN vehicles v ON v.id = j.vehicle_id
      LEFT JOIN quotations q ON q.id = j.quotation_id
      WHERE j.shop_id = ? AND j.status IN (${PENDING_DELIVERY_STATUSES.map(() => '?').join(',')})
      ORDER BY j.job_date ASC, j.received_at ASC
    `, [req.shopId, ...PENDING_DELIVERY_STATUSES]);
    res.json({ success: true, data: rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'โหลดรายการรถที่ยังไม่ได้ส่งไม่สำเร็จ' });
  }
});

// ── เลขคิวถัดไป (ให้หน้ารับรถเติมให้อัตโนมัติ) ──
router.get('/next-queue-no', async (req, res) => {
  const jobDate = DATE_ONLY_RE.test(req.query.date || '') ? req.query.date : todayStr();
  try {
    const [rows] = await pool.execute(
      'SELECT MAX(CAST(queue_no AS UNSIGNED)) AS maxQ FROM jobs WHERE shop_id = ? AND job_date = ?',
      [req.shopId, jobDate]
    );
    res.json({ success: true, queue_no: String((rows[0]?.maxQ || 0) + 1) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'โหลดเลขคิวไม่สำเร็จ' });
  }
});

// ── ผังช่องยก: ใครอยู่ช่องไหนตอนนี้ ──
router.get('/bays', async (req, res) => {
  try {
    const [rows] = await pool.execute(`
      SELECT j.id, j.job_no, j.queue_no, j.bay, j.status, j.technician,
             v.license_plate, v.province, v.brand, v.model
      FROM jobs j
      LEFT JOIN vehicles v ON v.id = j.vehicle_id
      WHERE j.shop_id = ? AND j.bay IS NOT NULL AND j.status NOT IN (${CLOSED_STATUSES.map(() => '?').join(',')})
    `, [req.shopId, ...CLOSED_STATUSES]);
    res.json({ success: true, data: rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'โหลดผังช่องยกไม่สำเร็จ' });
  }
});

// ── รายละเอียดงาน + ประวัติสถานะ ──
router.get('/:id', async (req, res) => {
  try {
    const [rows] = await pool.execute(`
      SELECT j.*, c.customer_name, c.phone, c.customer_code,
             v.license_plate, v.province, v.brand, v.model, v.color, v.year, v.vehicle_model_id, v.engine_size, v.transmission,
             q.quotation_no, q.status AS quotation_status, q.total_amount,
             q.deposit_amount, q.deposit_date,
             (q.customer_signature IS NOT NULL) AS customer_signature,
             cl.id AS case_id, cl.claim_no AS case_no, cl.case_type
      FROM jobs j
      LEFT JOIN customers c ON c.id = j.customer_id
      LEFT JOIN vehicles v ON v.id = j.vehicle_id
      LEFT JOIN quotations q ON q.id = j.quotation_id
      LEFT JOIN claims cl ON cl.id = j.claim_id AND cl.shop_id = j.shop_id
      WHERE j.id = ? AND j.shop_id = ?
    `, [req.params.id, req.shopId]);
    if (!rows.length) return res.status(404).json({ error: 'ไม่พบงานนี้' });

    const [history] = await pool.execute(`
      SELECT h.status, h.changed_at, u.full_name, u.username
      FROM job_status_history h
      LEFT JOIN users u ON u.id = h.changed_by AND u.shop_id = ?
      WHERE h.job_id = ?
      ORDER BY h.changed_at, h.id
    `, [req.shopId, req.params.id]);

    const [photoRows] = await pool.execute(
      'SELECT id, photo_data, sort_order, photo_type, purged_at FROM job_photos WHERE job_id = ? ORDER BY photo_type, sort_order',
      [req.params.id]
    );
    // photos past the keep period (utils/photoRetention.js) are only counted: their files are gone
    const photos = photoRows.filter((p) => !p.purged_at).map(({ purged_at, ...p }) => p);
    const purgedOf = (part) => photoRows.filter((p) => p.purged_at && (p.photo_type === 'part') === part).length;
    const photos_purged = { intake: purgedOf(false), part: purgedOf(true) };

    res.json({ success: true, data: { ...rows[0], quote_draft: parseDraft(rows[0].quote_draft), history, photos, photos_purged } });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'โหลดข้อมูลงานไม่สำเร็จ' });
  }
});

// ── QR ติดตามสถานะรถ (ให้พนักงานพิมพ์แปะห้องรับรอง) ──
// เดิมสร้าง QR แยกต่อคัน (เติมทะเบียนอัตโนมัติ) ต้องพิมพ์ใหม่ทุกครั้งที่มีรถเข้า —
// เจ้าของร้านขอเปลี่ยนเป็น QR เดียวคงที่ ลิงก์แค่หน้า /track เฉย ๆ (ลูกค้าพิมพ์
// ทะเบียน+เบอร์โทร 4 ตัวท้ายเองที่หน้านั้น) พิมพ์ครั้งเดียวแปะทิ้งไว้ถาวรได้เลย —
// ไม่ผูกกับงาน/id ไหนอีกต่อไป ย้ายปุ่มมาไว้ที่หน้ารายการงานวันนี้แทนหน้ารายละเอียดงาน
router.get('/qr/track', async (req, res) => {
  try {
    // /track without a code means the main shop (stickers already printed for it keep working)
    const [[shop]] = await pool.query('SELECT code FROM shops WHERE id = ?', [req.shopId]);
    const shopQuery = req.shopId !== DEFAULT_SHOP_ID && shop ? `?shop=${encodeURIComponent(shop.code)}` : '';
    const trackingUrl = `${req.protocol}://${req.get('host')}/track${shopQuery}`;
    const qrDataUrl = await QRCode.toDataURL(trackingUrl, { margin: 1, width: 300 });
    res.json({ success: true, tracking_url: trackingUrl, qr_data_url: qrDataUrl });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'สร้าง QR ไม่สำเร็จ' });
  }
});

// ── บิลอื่นๆ ของงานนี้ — เจ้าของร้านขอให้แยกบิลได้เรื่อยๆ ในคิวเดียว (เช่นลูกค้าทำ
// รายการ 1-3 วันนี้ อีกบิลแยกไว้มัดจำ/นัดวันหลัง หรือแค่ขอใบเสนอราคาไว้เฉยๆ) แทนที่
// จะเพิ่มคอลัมน์ผูกใหม่ ใช้ลูกค้า+รถ+วันเดียวกับงานนี้ค้นหาใบเสนอราคาอื่นที่ตรงกัน
// เอาเลย (ใบเสนอราคาทุกใบมี customer_id/vehicle_id/quotation_date อยู่แล้ว) —
// jobs.quotation_id (ถ้ามี) คือ "บิลหลัก" ที่ผูกกับสถานะคิว ส่วนที่เหลือเป็นบิลแยก
// อิสระ ไม่กระทบสถานะคิว สร้างผ่าน POST /quotations ตรงๆ (ดู ExtraBillModal.jsx)
router.get('/:id/quotations', async (req, res) => {
  try {
    const [[job]] = await pool.query(
      'SELECT customer_id, vehicle_id, job_date, quotation_id FROM jobs WHERE id = ? AND shop_id = ?',
      [req.params.id, req.shopId]
    );
    if (!job) return res.status(404).json({ error: 'ไม่พบงานนี้' });
    if (!job.customer_id || !job.vehicle_id) return res.json({ success: true, data: [] });

    const [rows] = await pool.execute(
      `SELECT id, quotation_no, status, total_amount, deposit_amount, deposit_date,
              scheduled_date, closed_at, converted_receipt_id
       FROM quotations
       WHERE shop_id = ? AND customer_id = ? AND vehicle_id = ? AND (quotation_date = ? OR id = ?)
       ORDER BY created_at ASC`,
      [req.shopId, job.customer_id, job.vehicle_id, job.job_date, job.quotation_id || 0]
    );
    const data = rows.map((r) => ({ ...r, is_primary: r.id === job.quotation_id }));
    res.json({ success: true, data });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'โหลดรายการบิลไม่สำเร็จ' });
  }
});

// ── รับรถเข้าคิว ──
// รับ vehicle_id/customer_id ที่มีอยู่แล้วเป็นหลัก (หน้ารับรถค้นทะเบียนเจอก่อน) — ถ้า
// เป็นรถใหม่ หน้าเว็บสร้างลูกค้า/รถผ่าน endpoint เดิม (/customers, /vehicles) ก่อน
// แล้วค่อยส่ง id มาที่นี่ ไม่สร้างซ้ำในนี้เพื่อไม่ให้ตรรกะสร้างลูกค้ากระจายหลายที่
// A deadlock rolls the whole transaction back, so the request is simply run again from the start (up to
// ADD_JOB_ATTEMPTS times). lockJobDay() makes it rare; this covers what is left (e.g. another writer of the
// same quotation row).
const ADD_JOB_ATTEMPTS = 3;
router.post('/', (req, res) => addJobToQueue(req, res, 1));

async function addJobToQueue(req, res, attempt) {
  const {
    vehicle_id = null, customer_id = null, queue_no = null,
    job_date = null, mileage_in = null, symptom = '', note = '',
    technician = null, bay = null, est_minutes = null, photos = [],
    quotation_id: explicitQuotationId = null,
    found_via = null, found_via_note = null, valuables = null,
  } = req.body || {};
  let quotation_id = explicitQuotationId;

  if (!vehicle_id) return res.status(400).json({ error: 'กรุณาเลือกรถ' });
  // valuables sign-off made in the add-queue form (staff + customer signatures): saved with the job, or no job at all
  let valuablesSignoff = null;
  if (valuables != null) {
    const parsed = parseSignoff(valuables, req.user);
    if (parsed.error) return res.status(400).json({ error: parsed.error });
    valuablesSignoff = parsed.value;
  }
  const jobDate = DATE_ONLY_RE.test(job_date || '') ? job_date : todayStr();
  if (bay && !isValidBay(bay)) return res.status(400).json({ error: 'ช่องยกไม่ถูกต้อง' });

  let conn;
  const savedPhotoFiles = []; // written to disk before commit: removed again if the transaction fails
  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();
    // first lock of the transaction, before any other row is touched (see utils/jobDayLock.js)
    await lockJobDay(conn, req.shopId, jobDate);

    // รถ/ลูกค้า/ใบเสนอราคาที่ส่งมาต้องเป็นของร้านนี้เท่านั้น
    if (!(await ownsRow(conn, 'vehicles', vehicle_id, req.shopId))
      || (customer_id && !(await ownsRow(conn, 'customers', customer_id, req.shopId)))
      || (quotation_id && !(await ownsRow(conn, 'quotations', quotation_id, req.shopId)))) {
      await conn.rollback();
      return res.status(404).json({ error: 'ไม่พบรถ/ลูกค้า/ใบเสนอราคาที่เลือก' });
    }

    // How the customer found the shop is required: kept on the customer the first time it is told, and a customer
    // that already has one is never asked again by the API (the form still shows the field)
    const [[carOwner]] = await conn.query(
      `SELECT c.id, c.found_via FROM vehicles v JOIN customers c ON c.id = v.customer_id
       WHERE v.id = ? AND v.shop_id = ? AND c.shop_id = ?`,
      [vehicle_id, req.shopId, req.shopId]
    );
    const channelOwnerId = customer_id || carOwner?.id || null;
    const [[channelCustomer]] = channelOwnerId
      ? await conn.query('SELECT id, found_via FROM customers WHERE id = ? AND shop_id = ?', [channelOwnerId, req.shopId])
      : [[null]];
    if (channelCustomer && !channelCustomer.found_via) {
      const problem = foundViaProblem(found_via, found_via_note);
      if (problem) {
        await conn.rollback();
        return res.status(400).json({ error: problem });
      }
      await conn.execute(
        'UPDATE customers SET found_via = ?, found_via_note = ? WHERE id = ? AND shop_id = ?',
        [found_via, found_via === 'other' ? String(found_via_note).trim() : null, channelCustomer.id, req.shopId]
      );
    }

    if (bay) {
      const occupant = await bayOccupant(conn, req.shopId, bay);
      if (occupant) {
        await conn.rollback();
        return res.status(400).json({ error: `ช่อง ${bay} มีรถอยู่แล้ว (${occupant.job_no})` });
      }
    }

    // ลูกค้าอาจทักไลน์เข้ามาก่อน (บอทไลน์สร้างใบเสนอราคาที่ยังไม่มีรายการให้อัตโนมัติ
    // — ดู lineWebhook.routes.js) แล้วค่อยขับรถมาที่ร้านจริง — ถ้าไม่เช็คตรงนี้ งานที่
    // รับเข้าคิวจะไม่รู้จักใบเสนอราคานั้นเลย พอกดอนุมัติทีหลัง (promoteDraftToQuotation
    // ด้านล่าง) จะสร้างใบใหม่ซ้อนขึ้นมาอีกใบ ทั้งที่ลูกค้าถือเลขที่ใบเดิมไปแล้ว (เคยเกิด
    // จริง — ใบเสนอราคาที่บอทไลน์สร้างไว้ค้างเป็น pending ว่างเปล่าไม่มีใครอ้างอิงถึง)
    // ผูกอัตโนมัติเฉพาะตอนไม่มีการระบุ quotation_id มาตรง ๆ เท่านั้น (ไม่ทับการเลือก
    // ที่ตั้งใจมาจาก "สร้างคิว" ใน AppointmentsPage.jsx)
    if (!quotation_id && customer_id && vehicle_id) {
      // จำกัดแค่ใบที่สร้างวันเดียวกับที่รับรถเข้าคิว (quotation_date = jobDate) กันไป
      // รื้อใบเสนอราคาเก่าที่ค้าง pending มานานเป็นเดือนของลูกค้าประจำที่ไม่เกี่ยวกับ
      // การมาครั้งนี้เลยขึ้นมาผูกผิด ๆ
      const [[pendingQuote]] = await conn.query(
        `SELECT id FROM quotations
         WHERE shop_id = ? AND customer_id = ? AND vehicle_id = ? AND status = 'pending' AND quotation_date = ?
           AND id NOT IN (SELECT quotation_id FROM jobs WHERE quotation_id IS NOT NULL AND shop_id = ?)
         ORDER BY created_at DESC LIMIT 1`,
        [req.shopId, customer_id, vehicle_id, jobDate, req.shopId]
      );
      if (pendingQuote) quotation_id = pendingQuote.id;
    }

    // สร้างงานจากใบเสนอราคาเดิม (เช่นลูกค้ามัดจำไว้แล้ว วันนัดถึงแล้วมาทำจริง หรือ
    // ผูกอัตโนมัติจากขั้นตอนด้านบน) — ผูก quotation_id ตั้งแต่ตอนสร้างเลย แทนที่จะต้อง
    // เรียก PATCH /:id/quotation แยกอีกที เช็คว่ายังไม่เคยมีงานอื่นผูกใบนี้ไปแล้วก่อน
    // เสมอ กันกดซ้ำสองแท็บแล้วได้งานซ้อนกันสองใบจากใบเดียว
    if (quotation_id) {
      const [[quote]] = await conn.query('SELECT id, status, quotation_date FROM quotations WHERE id = ? AND shop_id = ? FOR UPDATE', [quotation_id, req.shopId]);
      if (!quote) {
        await conn.rollback();
        return res.status(400).json({ error: 'ไม่พบใบเสนอราคาที่จะผูก' });
      }
      if (quote.status === 'transferred') {
        await conn.rollback();
        return res.status(400).json({ error: 'ใบนี้โอนไปสาขาอื่นแล้ว สร้างคิวที่สาขานั้นแทน' });
      }
      // บล็อกเฉพาะกรณีที่ยังมีงาน "เปิดอยู่" ผูกใบนี้ค้างอยู่ — ใบที่ลูกค้ามัดจำแล้ว
      // ขับรถกลับไปก่อน (งานเดิมจบเป็น carout) หรือกด "นัดวันมาทำ" ไว้ (งานเดิมเป็น scheduled)
      // ต้องรับรถกลับเข้าคิวใหม่ได้เมื่อถึงวันนัด
      const [[existingLink]] = await conn.query(
        `SELECT id FROM jobs
         WHERE shop_id = ? AND quotation_id = ? AND status NOT IN (${QUOTATION_RELEASED_STATUSES.map(() => '?').join(',')})
         LIMIT 1`,
        [req.shopId, quotation_id, ...QUOTATION_RELEASED_STATUSES]
      );
      if (existingLink) {
        await conn.rollback();
        return res.status(400).json({ error: 'ใบเสนอราคานี้มีงานที่กำลังดำเนินการอยู่แล้ว' });
      }
      await closeWaitingJobs(conn, req.shopId, quotation_id, req.user.id);
      // ลูกค้ามารับงานจริงวันนี้แล้ว — ย้าย quotation_date มาเป็นวันที่รับรถเข้าคิว
      // เหมือนกับ matchedScheduled ใน lineWebhook.routes.js (เหตุผลเดียวกัน: ไม่งั้นใบ
      // จะค้างวันที่เดิม ทำให้จุดอื่นที่ค้นด้วยเลขคิว+วันที่วันนี้ เช่นบอทกลุ่ม "รายการ"
      // ที่ใช้ลงรายการอะไหล่ต่อ หาใบนี้ไม่เจอ กลายเป็นเปิดใบใหม่ซ้อน/รายการที่มัดจำไว้
      // หายไปตามที่เจ้าของร้านแจ้ง) พร้อมเคลียร์สถานะ "รอทำ" (scheduled/no_date) ออก
      // ถ้ามี เพราะลูกค้ามาถึงแล้วจริง ไม่ใช่แค่รอนัดอีกต่อไป
      // "ลูกค้าไม่ได้ทำ" (declined) ก็เหมือนกัน — ใบเก็บไว้ไม่หาย พอรถกลับมาทำจริงต้องกลับเป็น
      // "รอดำเนินการ" และล้างเหตุผลที่ไม่ทำ (เหมือน PATCH /quotations/:id/undecline)
      const clearWaitingStatus = ['scheduled', 'no_date', 'parts_ready', 'declined'].includes(quote.status);
      const clearDecline = quote.status === 'declined' ? ', decline_reason = NULL, decline_note = NULL' : '';
      await conn.execute(
        `UPDATE quotations SET quotation_date = ?${clearWaitingStatus ? ", status = 'pending', scheduled_date = NULL" : ''}${clearDecline} WHERE id = ? AND shop_id = ?`,
        [jobDate, quotation_id, req.shopId]
      );
    }

    const jobNo = await generateJobNo(conn, jobDate, req.shopId);

    // เลขคิวที่ client ส่งมา (เดาไว้ตอนเปิดฟอร์ม จาก GET /next-queue-no แบบไม่ล็อก)
    // อาจเก่าไปแล้วตอนกด submit จริง — ถ้าพนักงาน 2 คนเปิดฟอร์มพร้อมกันจะได้เลข
    // แนะนำเดียวกัน แล้วทั้งคู่ส่งเลขเดียวกันมาโดยไม่รู้ตัว เดิมโค้ดเชื่อเลขที่ client
    // ส่งมาตรง ๆ เลย (ข้าม nextQueueNo/FOR UPDATE ไปทั้งหมดถ้ามีเลขส่งมา) ทำให้ได้
    // คิวซ้ำกันจริงตามที่เจ้าของร้านแจ้ง — ตอนนี้ล็อกแถวคิววันนี้ไว้ก่อนเสมอ (ไม่ว่า
    // client จะส่งเลขมาหรือไม่) แล้วเช็คว่าเลขที่ขอมาชนกับงานอื่นที่มีอยู่แล้วไหม ถ้าชน
    // เลื่อนไปเลขถัดไปที่ว่างให้อัตโนมัติ (mirror ตรรกะเดียวกับที่ lineWebhook.routes.js
    // ใช้กันคิวจากไลน์ชนกัน)
    // Deadlock-free since lockJobDay() at the top: only one numbering transaction per shop per day gets here at a
    // time, and idx_jobs_shop_date_queue keeps this FOR UPDATE on this shop's rows (the old idx_jobs_date_queue
    // had no shop_id, so it also locked the other branch's cars of the day — db/jobDayLockSchema.js).
    const [todayQueueRows] = await conn.execute(
      `SELECT queue_no FROM jobs WHERE shop_id = ? AND job_date = ? AND queue_no REGEXP '^[0-9]+$' FOR UPDATE`,
      [req.shopId, jobDate]
    );
    const requestedQueueNo = String(queue_no || '').trim();
    let queueNo;
    if (requestedQueueNo && /^\d+$/.test(requestedQueueNo) && todayQueueRows.some((r) => r.queue_no === requestedQueueNo)) {
      const maxQ = todayQueueRows.reduce((max, r) => Math.max(max, Number(r.queue_no)), 0);
      queueNo = String(maxQ + 1);
    } else if (requestedQueueNo) {
      queueNo = requestedQueueNo;
    } else {
      const maxQ = todayQueueRows.reduce((max, r) => Math.max(max, Number(r.queue_no)), 0);
      queueNo = String(maxQ + 1);
    }

    const [result] = await conn.execute(
      `INSERT INTO jobs
         (shop_id, job_no, queue_no, job_date, customer_id, vehicle_id, mileage_in, symptom,
          note, status, bay, technician, est_minutes, created_by, quotation_id)
       VALUES (?,?,?,?,?,?,?,?,?, 'received', ?,?,?,?,?)`,
      [req.shopId, jobNo, queueNo, jobDate, customer_id, vehicle_id, mileage_in || null,
       symptom || null, note || null, bay, technician, est_minutes || null, req.user.id, quotation_id || null]
    );

    await conn.execute(
      'INSERT INTO job_status_history (job_id, status, changed_by) VALUES (?,?,?)',
      [result.insertId, 'received', req.user.id]
    );

    // รูปรถ (ถ้ามี) — เรียงตามลำดับที่ส่งมา รูปแรกคือรูปปกที่จะโชว์บนการ์ดรายการงานวันนี้ (ดู photo_thumb ใน GET /)
    // Usually only the ids of photos sent beforehand (POST /photos); the ones still on their way follow with POST /:id/photos
    let missingPhotos = [];
    if (Array.isArray(photos) && photos.length > 0) {
      ({ missing: missingPhotos } = await addIntakePhotos(conn, {
        shopId: req.shopId, jobId: result.insertId, photos, savedFiles: savedPhotoFiles,
      }));
    }

    if (valuablesSignoff) {
      await writeSignoff(conn, { shopId: req.shopId, jobId: result.insertId, userId: req.user.id, value: valuablesSignoff });
    }

    await conn.commit();
    emitJobEvent('job:created', { shopId: req.shopId, jobId: result.insertId, jobDate, status: 'received', actorId: req.user.id });
    res.status(201).json({ success: true, id: result.insertId, job_no: jobNo, queue_no: queueNo, missing_photos: missingPhotos });
  } catch (err) {
    if (conn) await conn.rollback().catch(() => {});
    savedPhotoFiles.forEach((file) => deleteUploadedFile(file));
    if (isDeadlock(err) && attempt < ADD_JOB_ATTEMPTS) {
      console.warn(`POST /jobs deadlock (attempt ${attempt}/${ADD_JOB_ATTEMPTS}), retrying`);
      if (conn) conn.release();
      conn = null;
      await deadlockBackoff(attempt);
      return addJobToQueue(req, res, attempt + 1);
    }
    console.error(err);
    res.status(500).json({ error: 'รับรถเข้าคิวไม่สำเร็จ' });
  } finally {
    if (conn) conn.release();
  }
  return undefined;
}

// ── แก้ไขงาน (ช่าง / ช่องยก / เวลา / อาการ) ──
router.patch('/:id', async (req, res) => {
  const { technician, bay, est_minutes, symptom, note, queue_no, mileage_in, expected_pickup_date } = req.body || {};
  if (bay !== undefined && bay !== null && bay !== '' && !isValidBay(bay)) {
    return res.status(400).json({ error: 'ช่องยกไม่ถูกต้อง' });
  }
  if (expected_pickup_date !== undefined && expected_pickup_date !== null && expected_pickup_date !== '' && !DATE_ONLY_RE.test(expected_pickup_date)) {
    return res.status(400).json({ error: 'วันที่กำหนดรับรถไม่ถูกต้อง' });
  }

  let conn;
  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();

    const [rows] = await conn.execute('SELECT * FROM jobs WHERE id = ? AND shop_id = ? FOR UPDATE', [req.params.id, req.shopId]);
    const job = rows[0];
    if (!job) {
      await conn.rollback();
      return res.status(404).json({ error: 'ไม่พบงานนี้' });
    }

    const nextBay = bay === undefined ? job.bay : (bay || null);
    if (nextBay && nextBay !== job.bay) {
      const occupant = await bayOccupant(conn, req.shopId, nextBay, job.id);
      if (occupant) {
        await conn.rollback();
        return res.status(400).json({ error: `ช่อง ${nextBay} มีรถอยู่แล้ว (${occupant.job_no})` });
      }
    }

    await conn.execute(
      `UPDATE jobs SET technician = ?, bay = ?, est_minutes = ?, symptom = ?,
                       note = ?, queue_no = ?, mileage_in = ?, expected_pickup_date = ?
       WHERE id = ? AND shop_id = ?`,
      [
        technician === undefined ? job.technician : (technician || null),
        nextBay,
        est_minutes === undefined ? job.est_minutes : (est_minutes || null),
        symptom === undefined ? job.symptom : (symptom || null),
        note === undefined ? job.note : (note || null),
        queue_no === undefined ? job.queue_no : (String(queue_no).trim() || null),
        mileage_in === undefined ? job.mileage_in : (mileage_in || null),
        expected_pickup_date === undefined ? job.expected_pickup_date : (expected_pickup_date || null),
        job.id,
        req.shopId,
      ]
    );

    await conn.commit();
    emitJobEvent('job:updated', { shopId: req.shopId, jobId: job.id, jobDate: job.job_date, status: job.status, actorId: req.user.id });
    res.json({ success: true });
  } catch (err) {
    if (conn) await conn.rollback();
    console.error(err);
    res.status(500).json({ error: 'แก้ไขงานไม่สำเร็จ' });
  } finally {
    if (conn) conn.release();
  }
});

// ── บันทึกว่าพิมพ์ใบแจ้งซ่อม (worksheet) แล้ว ──
// มิเรอร์ PATCH /quotations/:id/mark-printed — ใบแจ้งซ่อมแบบใหม่ไม่มีแถวของตัวเองใน
// DB (ดูคอมเมนต์ที่ jobs.repair_notice_printed_at ใน db/init.js) จึงบันทึกไว้ที่
// job ตรงๆ แทน ให้หน้ารายการงานวันนี้โชว์เป็นป้ายได้
router.patch('/:id/mark-worksheet-printed', async (req, res) => {
  try {
    const [result] = await pool.execute(
      'UPDATE jobs SET repair_notice_printed_at = NOW() WHERE id = ? AND shop_id = ?',
      [req.params.id, req.shopId]
    );
    if (result.affectedRows === 0) return res.status(404).json({ error: 'ไม่พบงานนี้' });
    const [[row]] = await pool.execute('SELECT repair_notice_printed_at FROM jobs WHERE id = ? AND shop_id = ?', [req.params.id, req.shopId]);
    res.json({ success: true, repair_notice_printed_at: row.repair_notice_printed_at });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'บันทึกสถานะพิมพ์ไม่สำเร็จ' });
  }
});

// ── เปลี่ยนสถานะงาน ──
// ทำ 3 อย่างในทรานแซกชันเดียว: อัปเดตสถานะ, บันทึกประวัติ, จัดการช่องยก — จุด
// ตัดสินใจ 3 ทางแยก (อนุมัติ/นัดวันมาทำ/ไม่อนุมัติ) ไม่ได้ดันสถานะใบเสนอราคา
// ตรงนี้อีกต่อไป (เดิมทำ UPDATE quotations ตรง ๆ ซึ่งข้าม side effect สำคัญไป
// เช่น "อนุมัติ" ต้องสร้างใบเสร็จด้วย ไม่ใช่แค่เปลี่ยน status) — หน้าเว็บ
// (JobDetailPage.jsx) เรียก endpoint เฉพาะของใบเสนอราคาเอง (/approve, /schedule,
// /decline ใน quotations.routes.js) แยกต่างหาก แล้วค่อยเรียก endpoint นี้เพื่อ
// อัปเดตสถานะงานให้ตรงกันทีหลัง
router.patch('/:id/status', async (req, res) => {
  const { status } = req.body || {};
  if (!isValidJobStatus(status)) return res.status(400).json({ error: 'สถานะไม่ถูกต้อง' });

  let conn;
  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();

    const [rows] = await conn.execute('SELECT * FROM jobs WHERE id = ? AND shop_id = ? FOR UPDATE', [req.params.id, req.shopId]);
    const job = rows[0];
    if (!job) {
      await conn.rollback();
      return res.status(404).json({ error: 'ไม่พบงานนี้' });
    }

    // A come-back job has nothing to quote or approve, and the repair cannot end until the fix is written down
    if (job.claim_id) {
      const [[kase]] = await conn.execute('SELECT resolution FROM claims WHERE id = ? AND shop_id = ?', [job.claim_id, req.shopId]);
      if (kase && ['quoted', 'approved'].includes(status)) {
        await conn.rollback();
        return res.status(409).json({ error: 'งานนี้เป็นงานแก้ ไม่ต้องเสนอราคาหรืออนุมัติ' });
      }
      if (kase && ['aligning', 'ready', 'delivered'].includes(status) && !String(kase.resolution || '').trim()) {
        await conn.rollback();
        return res.status(409).json({ error: 'กรุณาระบุวิธีแก้ไขก่อนเปลี่ยนสถานะ' });
      }
    }

    // Stepping back from อนุมัติ (or a later step) to before approval undoes the approval: the unpaid receipt it
    // issued goes to the trash and the quotation is pending again, so the price no longer counts as a sale.
    // Only backwards: a job still at an earlier step whose quotation was approved on the quotation page keeps it.
    let undone = null;
    const approvedAt = MAIN_PATH.indexOf('approved');
    const fromIdx = MAIN_PATH.indexOf(job.status);
    const toIdx = MAIN_PATH.indexOf(status);
    if (job.quotation_id && fromIdx >= approvedAt && toIdx !== -1 && toIdx < approvedAt) {
      try {
        undone = await undoApproval(conn, { shopId: req.shopId, quotationId: job.quotation_id, user: req.user });
      } catch (err) {
        await conn.rollback();
        if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
        throw err;
      }
    }

    // A car leaves with the parts of its bill: at a branch that tracks the parts of each car (อะไหล่ของรถ switched on),
    // when some are still to pay out, delivering warns first (parts_ack: true once staff saw it, a reason if they give
    // one) and the delivery keeps the list, so it shows on the daily report. A branch with it switched off is not asked.
    let historyNote = null;
    if (status === 'delivered' && job.status !== 'delivered' && !job.claim_id) {
      const unpaid = await unpaidPartsOfJob(conn, req.shopId, {
        id: job.id,
        customer_id: job.customer_id,
        vehicle_id: job.vehicle_id,
        job_date: String(job.job_date).slice(0, 10),
        quotation_id: job.quotation_id,
        claim_id: job.claim_id,
      });
      const reason = String(req.body?.parts_reason ?? '').trim().slice(0, 200);
      if (unpaid.length > 0 && req.body?.parts_ack !== true && reason.length < 3) {
        await conn.rollback();
        return res.status(409).json({
          code: 'PARTS_NOT_PAID_OUT',
          parts: unpaid,
          error: `อะไหล่ในบิลยังไม่ได้ตัดสต๊อก: ${unpaid.join(', ')}`,
        });
      }
      if (unpaid.length > 0) historyNote = `ส่งรถโดยอะไหล่ยังไม่ตัดสต๊อก (${unpaid.join(', ')})${reason ? `: ${reason}` : ''}`.slice(0, 255);
    }

    // เข้าสถานะ "รอตั้งศูนย์" แล้วจองช่องตั้งศูนย์ให้อัตโนมัติถ้าว่าง — ถ้าไม่ว่างก็
    // คาช่องเดิมไว้รอคิว ไม่ไล่คันที่อยู่ก่อนออก (ตามกติกา nextAlignBay ของ ChamppowerD)
    let nextBay = job.bay;
    if (status === 'aligning' && job.bay !== ALIGN_BAY) {
      const occupant = await bayOccupant(conn, req.shopId, ALIGN_BAY, job.id);
      if (!occupant) nextBay = ALIGN_BAY;
    }
    // งานจบแล้วต้องคายช่องยกออก ไม่งั้นผังจะโชว์ว่ามีรถจอดค้างทั้งที่ออกไปแล้ว
    const isClosed = CLOSED_STATUSES.includes(status);
    if (isClosed) nextBay = null;

    await conn.execute(
      'UPDATE jobs SET status = ?, bay = ?, closed_at = ? WHERE id = ? AND shop_id = ?',
      [status, nextBay, isClosed ? new Date() : null, job.id, req.shopId]
    );
    await conn.execute(
      'INSERT INTO job_status_history (job_id, status, changed_by, note) VALUES (?,?,?,?)',
      [job.id, status, req.user.id, historyNote]
    );

    await conn.commit();
    emitJobEvent('job:status-changed', { shopId: req.shopId, jobId: job.id, jobDate: job.job_date, status, actorId: req.user.id });
    if (undone) {
      emitQuotationEvent('quotation:updated', { shopId: req.shopId, quotationId: job.quotation_id, status: 'pending', actorId: req.user.id });
      emitReceiptEvent('receipt:deleted', { shopId: req.shopId, receiptId: undone.receiptId, actorId: req.user.id });
    }
    res.json({ success: true, status, bay: nextBay, undone_receipt_no: undone ? undone.receiptNo : null });
  } catch (err) {
    if (conn) await conn.rollback();
    console.error(err);
    res.status(500).json({ error: 'เปลี่ยนสถานะไม่สำเร็จ' });
  } finally {
    if (conn) conn.release();
  }
});

// ── ผูกใบเสนอราคาที่มีอยู่แล้วเข้ากับงานนี้ ──
// (หน้าเว็บสร้างใบเสนอราคาผ่าน endpoint เดิมที่ /quotations แล้วส่ง id กลับมาผูกที่นี่
// — ไม่สร้างใบในนี้ เพื่อไม่ให้ตรรกะออกเลขที่/ใบแจ้งซ่อม/บอทไลน์ กระจายเป็นสองทาง)
router.patch('/:id/quotation', async (req, res) => {
  const { quotation_id } = req.body || {};
  if (!quotation_id) return res.status(400).json({ error: 'ไม่พบเลขที่ใบเสนอราคา' });

  try {
    const [quotes] = await pool.execute('SELECT id FROM quotations WHERE id = ? AND shop_id = ?', [quotation_id, req.shopId]);
    if (!quotes.length) return res.status(404).json({ error: 'ไม่พบใบเสนอราคานี้' });

    const [result] = await pool.execute(
      'UPDATE jobs SET quotation_id = ? WHERE id = ? AND shop_id = ?',
      [quotation_id, req.params.id, req.shopId]
    );
    if (!result.affectedRows) return res.status(404).json({ error: 'ไม่พบงานนี้' });

    const [jobRows] = await pool.execute('SELECT job_date, status FROM jobs WHERE id = ? AND shop_id = ?', [req.params.id, req.shopId]);
    const jobRow = jobRows[0] || {};
    emitJobEvent('job:quotation-linked', { shopId: req.shopId, jobId: req.params.id, jobDate: jobRow.job_date, status: jobRow.status, actorId: req.user.id });

    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'ผูกใบเสนอราคาไม่สำเร็จ' });
  }
});

// ── ลบงาน (ทั้งคิว) ──
// job_photos/job_status_history ลบตามอัตโนมัติ (ON DELETE CASCADE) ไม่ต้องลบเองที่นี่
// บล็อกเฉพาะกรณีมีใบเสนอราคาที่อนุมัติแล้ว+ผูกใบเสร็จอยู่ (ข้อมูลการเงิน) — เหมือน
// กฎเดียวกับ DELETE /quotations/:id ถ้ามีใบเสนอราคาที่ยัง pending/scheduled/declined
// อยู่ (ยังไม่มีใบเสร็จ) ปล่อยให้ลบได้ตามปกติ ใบเสนอราคานั้นจะกลายเป็นรายการลอย
// จัดการต่อได้ที่หน้าใบเสนอราคาโดยตรง ไม่ต้องพึ่งงานนี้อีกต่อไป
router.delete('/:id', requireManager, async (req, res) => {
  let conn;
  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();

    // ล็อกแถว jobs ก่อน (FOR UPDATE) กันแข่งกับ /quotation/approve ที่กำลังผูก
    // ใบเสร็จให้งานนี้พอดี — ถ้าไม่ล็อก อาจเช็คผ่านตอนยังไม่มีใบเสร็จ แล้วมาลบ
    // ทับหลังใบเสร็จเพิ่งถูกสร้างจริง (เช็คแล้วค่อยลบไม่ atomic)
    const [[job]] = await conn.query(
      `SELECT j.id, j.job_date, j.quotation_id, q.status AS quotation_status, q.converted_receipt_id
       FROM jobs j
       LEFT JOIN quotations q ON q.id = j.quotation_id
       WHERE j.id = ? AND j.shop_id = ? FOR UPDATE`,
      [req.params.id, req.shopId]
    );
    if (!job) { await conn.rollback(); return res.status(404).json({ error: 'ไม่พบงานนี้' }); }
    if (job.quotation_status === 'approved' && job.converted_receipt_id) {
      await conn.rollback();
      return res.status(409).json({ error: 'งานนี้มีใบเสนอราคาที่อนุมัติและมีใบเสร็จผูกอยู่แล้ว กรุณาจัดการที่ใบเสร็จก่อน' });
    }

    // ดึง path ไฟล์รูปของงานนี้ไว้ก่อนลบ — job_photos ลบตามอัตโนมัติด้วย ON DELETE
    // CASCADE (แค่แถวใน DB) แต่ไฟล์จริงบนดิสก์ไม่มีใครลบให้ ต้องเก็บ path ไว้ลบเอง
    // หลัง commit สำเร็จ
    const [photoRows] = await conn.query(
      'SELECT photo_data, photo_thumb_data FROM job_photos WHERE job_id = ?',
      [req.params.id]
    );

    // the photo files are NOT removed now: they stay on disk while the trash copy exists, so the job
    // can be restored with its photos (the trash clean-up removes them later)
    const photoFiles = photoRows.flatMap((row) => [row.photo_data, row.photo_thumb_data]).filter(Boolean);
    const result = await trashDelete(conn, { table: 'jobs', id: req.params.id, shopId: req.shopId, user: req.user, photoFiles });
    if (!result.deleted) { await conn.rollback(); return res.status(404).json({ error: 'ไม่พบงานนี้' }); }

    await conn.commit();
    emitJobEvent('job:deleted', { shopId: req.shopId, jobId: Number(req.params.id), jobDate: job.job_date, actorId: req.user.id });
    res.json({ success: true, message: 'ลบงานสำเร็จ' });
  } catch (err) {
    if (conn) await conn.rollback();
    console.error(err);
    res.status(500).json({ error: 'ลบงานไม่สำเร็จ' });
  } finally {
    if (conn) conn.release();
  }
});

// One car photo, sent as raw bytes as soon as it is picked in the add-queue form or on the job page. It belongs to no job
// yet: the returned id goes into POST / or POST /:id/photos.
const readPhotoBody = express.raw({ type: ['image/jpeg', 'image/png', 'image/webp'], limit: '10mb' });
function photoBody(req, res, next) {
  readPhotoBody(req, res, (err) => {
    if (!err) return next();
    if (err.type === 'entity.too.large') return res.status(413).json({ error: 'ไฟล์รูปใหญ่เกิน 10 MB' });
    return res.status(400).json({ error: 'รูปส่งมาไม่ครบ ลองส่งใหม่อีกครั้ง' }); // the phone lost its connection half-way
  });
}

router.post('/photos', photoBody, async (req, res) => {
  if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
    return res.status(400).json({ error: 'ไม่พบไฟล์รูป' });
  }
  try {
    const stored = await storeUpload({ shopId: req.shopId, userId: req.user.id, buffer: req.body });
    if (stored.error) return res.status(400).json({ error: stored.error });
    purgeOldUploadsNowAndThen();
    return res.status(201).json({ success: true, upload_id: stored.id });
  } catch (err) {
    console.error('Error saving car photo:', err);
    return res.status(500).json({ error: 'ส่งรูปไม่สำเร็จ' });
  }
});

// ── รูปรถตอนรับเข้า (photo_type='intake') — เดิมตั้งได้ครั้งเดียวตอนสร้างงานที่
// หน้า "เพิ่มคิว" เท่านั้น ไม่มีทางเพิ่ม/ลบทีหลังเลย พังกับงานที่สร้างจากไลน์ (ยังไม่
// มีรูปตอนสร้าง ตั้งใจให้มาแนบทีหลังตอนรถถึงร้านจริง — ดู lineWebhook.routes.js) และ
// เคสทั่วไปที่ถ่ายรูปตอนรับรถไม่ครบ/ไม่ชัดต้องมาเพิ่มทีหลัง ไม่จำกัดสถานะงาน (ต่างจาก
// รูปอะไหล่ด้านล่างที่ต้องอนุมัติก่อน) เพราะรูปรับเข้าควรเพิ่มได้ตลอดอายุงาน ──
router.post('/:id/photos', async (req, res) => {
  const { photos } = req.body || {};
  if (!Array.isArray(photos) || photos.length === 0) {
    return res.status(400).json({ error: 'กรุณาแนบรูปอย่างน้อย 1 รูป' });
  }
  const savedFiles = []; // written to disk before commit: removed again if the transaction fails
  let conn;
  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();

    const [[job]] = await conn.query('SELECT id, job_date, status FROM jobs WHERE id = ? AND shop_id = ? FOR UPDATE', [req.params.id, req.shopId]);
    if (!job) { await conn.rollback(); return res.status(404).json({ error: 'ไม่พบงานนี้' }); }

    const { ids, missing } = await addIntakePhotos(conn, { shopId: req.shopId, jobId: job.id, photos, savedFiles });

    await conn.commit();
    emitJobEvent('job:updated', { shopId: req.shopId, jobId: job.id, jobDate: job.job_date, status: job.status, actorId: req.user.id });
    res.status(201).json({ success: true, ids, missing });
  } catch (err) {
    if (conn) await conn.rollback().catch(() => {});
    savedFiles.forEach(deleteUploadedFile);
    console.error(err);
    res.status(500).json({ error: 'เพิ่มรูปรถไม่สำเร็จ' });
  } finally {
    if (conn) conn.release();
  }
});

router.delete('/:id/photos/:photoId', async (req, res) => {
  let conn;
  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();

    const [[job]] = await conn.query('SELECT id, job_date, status FROM jobs WHERE id = ? AND shop_id = ? FOR UPDATE', [req.params.id, req.shopId]);
    if (!job) { await conn.rollback(); return res.status(404).json({ error: 'ไม่พบงานนี้' }); }

    const [[photoRow]] = await conn.query(
      "SELECT photo_data, photo_thumb_data FROM job_photos WHERE id = ? AND job_id = ? AND photo_type = 'intake'",
      [req.params.photoId, job.id]
    );
    const [result] = await conn.execute(
      "DELETE FROM job_photos WHERE id = ? AND job_id = ? AND photo_type = 'intake'",
      [req.params.photoId, job.id]
    );
    if (!result.affectedRows) { await conn.rollback(); return res.status(404).json({ error: 'ไม่พบรูปนี้' }); }

    await conn.commit();
    // ลบไฟล์จริงบนดิสก์หลัง commit สำเร็จ — best-effort เท่านั้น (ดู deleteUploadedFile)
    deleteUploadedFile(photoRow?.photo_data);
    deleteUploadedFile(photoRow?.photo_thumb_data);
    emitJobEvent('job:updated', { shopId: req.shopId, jobId: job.id, jobDate: job.job_date, status: job.status, actorId: req.user.id });
    res.json({ success: true });
  } catch (err) {
    if (conn) await conn.rollback();
    console.error(err);
    res.status(500).json({ error: 'ลบรูปรถไม่สำเร็จ' });
  } finally {
    if (conn) conn.release();
  }
});

router.patch('/:id/photos/:photoId/move', async (req, res) => {
  const direction = Number(req.body?.direction);
  if (direction !== -1 && direction !== 1) {
    return res.status(400).json({ error: 'ทิศทางไม่ถูกต้อง' });
  }
  let conn;
  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();

    const [[job]] = await conn.query('SELECT id, job_date, status FROM jobs WHERE id = ? AND shop_id = ? FOR UPDATE', [req.params.id, req.shopId]);
    if (!job) { await conn.rollback(); return res.status(404).json({ error: 'ไม่พบงานนี้' }); }

    const [rows] = await conn.query(
      "SELECT id, sort_order FROM job_photos WHERE job_id = ? AND photo_type = 'intake' AND purged_at IS NULL ORDER BY sort_order",
      [job.id]
    );
    const idx = rows.findIndex((r) => r.id === Number(req.params.photoId));
    const targetIdx = idx + direction;
    if (idx === -1 || targetIdx < 0 || targetIdx >= rows.length) {
      await conn.rollback();
      return res.status(400).json({ error: 'ไม่สามารถย้ายรูปนี้ได้' });
    }

    const current = rows[idx];
    const target = rows[targetIdx];
    await conn.execute('UPDATE job_photos SET sort_order = ? WHERE id = ?', [target.sort_order, current.id]);
    await conn.execute('UPDATE job_photos SET sort_order = ? WHERE id = ?', [current.sort_order, target.id]);

    await conn.commit();
    emitJobEvent('job:updated', { shopId: req.shopId, jobId: job.id, jobDate: job.job_date, status: job.status, actorId: req.user.id });
    res.json({ success: true });
  } catch (err) {
    if (conn) await conn.rollback();
    console.error(err);
    res.status(500).json({ error: 'จัดลำดับรูปไม่สำเร็จ' });
  } finally {
    if (conn) conn.release();
  }
});

// รูปอะไหล่ของใหม่ (photo_type='part') เพิ่ม/ดูได้เฉพาะงานที่ผ่านจุดอนุมัติไปแล้ว
// เท่านั้น (อนุมัติ/กำลังซ่อม/รอตั้งศูนย์/พร้อมส่ง/ส่งแล้ว) — ก่อนหน้านั้นยังไม่รู้ว่า
// จะได้ทำจริงไหม (อาจเป็นแค่ร่าง/รอลูกค้าตัดสินใจ) ถ่ายรูปอะไหล่ไปก็ไม่มีประโยชน์
const PART_PHOTO_ALLOWED_STATUSES = MAIN_PATH.slice(MAIN_PATH.indexOf('approved'));

function assertPartPhotosAllowed(job, res) {
  if (!PART_PHOTO_ALLOWED_STATUSES.includes(job.status)) {
    res.status(400).json({ error: 'เพิ่มรูปอะไหล่ได้หลังอนุมัติใบเสนอราคาแล้วเท่านั้น' });
    return false;
  }
  return true;
}

// ── รูปอะไหล่ของใหม่ก่อนใส่ — เพิ่ม/ลบ/จัดลำดับได้ตลอด ต่างจากรูปรถตอนรับเข้าคิว
// (intake) ที่ตั้งครั้งเดียวตอนสร้างงาน ให้ลูกค้าดูภายหลังว่าเปลี่ยนอะไหล่ของจริง
// ตรงตามที่เสนอราคาไว้ (ดู PART_PHOTO_ALLOWED_STATUSES ด้านบน) ──
router.post('/:id/part-photos', async (req, res) => {
  const { photos } = req.body || {};
  if (!Array.isArray(photos) || photos.length === 0) {
    return res.status(400).json({ error: 'กรุณาแนบรูปอย่างน้อย 1 รูป' });
  }
  let conn;
  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();

    // ล็อกแถวงานไว้ระหว่างคำนวณ sort_order ถัดไป+อินเสิร์ต กันสองคำขออัปโหลด
    // พร้อมกันคำนวณ MAX(sort_order) ตัวเดียวกันแล้วได้เลขซ้ำกัน และห่อทุกอินเสิร์ต
    // ในทรานแซกชันเดียวกันกันเหลือรูปค้างครึ่งๆ กลางๆ ถ้าพังกลางทาง
    const [[job]] = await conn.query('SELECT id, job_date, status FROM jobs WHERE id = ? AND shop_id = ? FOR UPDATE', [req.params.id, req.shopId]);
    if (!job) { await conn.rollback(); return res.status(404).json({ error: 'ไม่พบงานนี้' }); }
    if (!assertPartPhotosAllowed(job, res)) { await conn.rollback(); return; }

    const [[maxRow]] = await conn.query(
      "SELECT MAX(sort_order) AS maxOrder FROM job_photos WHERE job_id = ? AND photo_type = 'part'",
      [job.id]
    );
    let nextOrder = (maxRow?.maxOrder ?? -1) + 1;

    const insertedIds = [];
    for (const dataUrl of photos) {
      if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) continue;
      const photoUrl = saveDataUrlToFile(dataUrl, 'job-photos');
      const [result] = await conn.execute(
        "INSERT INTO job_photos (job_id, photo_data, sort_order, photo_type) VALUES (?,?,?,'part')",
        [job.id, photoUrl, nextOrder]
      );
      insertedIds.push(result.insertId);
      nextOrder += 1;
    }

    await conn.commit();
    emitJobEvent('job:updated', { shopId: req.shopId, jobId: job.id, jobDate: job.job_date, status: job.status, actorId: req.user.id });
    res.status(201).json({ success: true, ids: insertedIds });
  } catch (err) {
    if (conn) await conn.rollback();
    console.error(err);
    res.status(500).json({ error: 'เพิ่มรูปอะไหล่ไม่สำเร็จ' });
  } finally {
    if (conn) conn.release();
  }
});

router.delete('/:id/part-photos/:photoId', async (req, res) => {
  let conn;
  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();

    const [[job]] = await conn.query('SELECT id, job_date, status FROM jobs WHERE id = ? AND shop_id = ? FOR UPDATE', [req.params.id, req.shopId]);
    if (!job) { await conn.rollback(); return res.status(404).json({ error: 'ไม่พบงานนี้' }); }
    if (!assertPartPhotosAllowed(job, res)) { await conn.rollback(); return; }

    const [[photoRow]] = await conn.query(
      "SELECT photo_data FROM job_photos WHERE id = ? AND job_id = ? AND photo_type = 'part'",
      [req.params.photoId, job.id]
    );
    const [result] = await conn.execute(
      "DELETE FROM job_photos WHERE id = ? AND job_id = ? AND photo_type = 'part'",
      [req.params.photoId, job.id]
    );
    if (!result.affectedRows) { await conn.rollback(); return res.status(404).json({ error: 'ไม่พบรูปนี้' }); }

    await conn.commit();
    deleteUploadedFile(photoRow?.photo_data);
    emitJobEvent('job:updated', { shopId: req.shopId, jobId: job.id, jobDate: job.job_date, status: job.status, actorId: req.user.id });
    res.json({ success: true });
  } catch (err) {
    if (conn) await conn.rollback();
    console.error(err);
    res.status(500).json({ error: 'ลบรูปอะไหล่ไม่สำเร็จ' });
  } finally {
    if (conn) conn.release();
  }
});

// สลับลำดับกับรูปอะไหล่ข้างเคียง (direction: -1 ถอยขึ้น / 1 เลื่อนลง) — เหมือน
// movePhoto ฝั่ง AddJobModal.jsx แต่ต้องยิง API ทีละคู่ เพราะรูปเหล่านี้ถูกบันทึก
// ทีละรูปแล้ว (ไม่ใช่ก้อนเดียวตอนสร้างงานที่ยังจัดเรียงในหน่วยความจำได้ก่อนบันทึก)
router.patch('/:id/part-photos/:photoId/move', async (req, res) => {
  const direction = Number(req.body?.direction);
  if (direction !== -1 && direction !== 1) {
    return res.status(400).json({ error: 'ทิศทางไม่ถูกต้อง' });
  }
  let conn;
  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();

    const [[job]] = await conn.query('SELECT id, job_date, status FROM jobs WHERE id = ? AND shop_id = ? FOR UPDATE', [req.params.id, req.shopId]);
    if (!job) { await conn.rollback(); return res.status(404).json({ error: 'ไม่พบงานนี้' }); }
    if (!assertPartPhotosAllowed(job, res)) { await conn.rollback(); return; }

    const [rows] = await conn.query(
      "SELECT id, sort_order FROM job_photos WHERE job_id = ? AND photo_type = 'part' AND purged_at IS NULL ORDER BY sort_order",
      [job.id]
    );
    const idx = rows.findIndex((r) => r.id === Number(req.params.photoId));
    const targetIdx = idx + direction;
    if (idx === -1 || targetIdx < 0 || targetIdx >= rows.length) {
      await conn.rollback();
      return res.status(400).json({ error: 'ไม่สามารถย้ายรูปนี้ได้' });
    }

    const current = rows[idx];
    const target = rows[targetIdx];
    await conn.execute('UPDATE job_photos SET sort_order = ? WHERE id = ?', [target.sort_order, current.id]);
    await conn.execute('UPDATE job_photos SET sort_order = ? WHERE id = ?', [current.sort_order, target.id]);

    await conn.commit();
    emitJobEvent('job:updated', { shopId: req.shopId, jobId: job.id, jobDate: job.job_date, status: job.status, actorId: req.user.id });
    res.json({ success: true });
  } catch (err) {
    if (conn) await conn.rollback();
    console.error(err);
    res.status(500).json({ error: 'จัดลำดับรูปไม่สำเร็จ' });
  } finally {
    if (conn) conn.release();
  }
});

// ── บันทึกร่างรายการ/ราคา/มัดจำก่อนตัดสินใจ ──
// ยังไม่สร้างแถวใน quotations เลย — เก็บไว้ใน jobs.quote_draft (JSON) เท่านั้น
// จนกว่าจะกด อนุมัติ/นัดวันมาทำ/ไม่ทำ อย่างใดอย่างหนึ่ง (ดู POST /:id/quotation/*
// ด้านล่าง) กันไม่ให้ทุกครั้งที่พนักงานติ๊กเลือกอะไหล่สร้างใบเสนอราคาจริงทันที
router.patch('/:id/quote-draft', async (req, res) => {
  const { items, remark, deposit_amount, deposit_date } = req.body || {};

  const invalidItems = findInvalidItems(items);
  if (invalidItems.length > 0) {
    return res.status(400).json({ error: `จำนวนของรายการ "${invalidItems[0].product_name}" ไม่ถูกต้อง กรุณาตรวจสอบ` });
  }
  const validItems = buildValidItems(items);
  if (validItems.length === 0) {
    return res.status(400).json({ error: 'กรุณาเลือกรายการอย่างน้อย 1 รายการ' });
  }

  let conn;
  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();

    // ล็อกแถวไว้ระหว่างอ่าน-แก้-เขียน quote_draft กันพนักงานบันทึกรายการชนกับ
    // ลูกค้า/พนักงานเซ็นชื่อพร้อมกัน (endpoint ลายเซ็นด้านล่างก็ล็อกแบบเดียวกัน) —
    // ไม่งั้นใครเขียนทีหลังจะทับข้อมูลของอีกฝั่งหายไปเงียบ ๆ
    const [[job]] = await conn.query('SELECT id, job_date, quote_draft FROM jobs WHERE id = ? AND shop_id = ? FOR UPDATE', [req.params.id, req.shopId]);
    if (!job) { await conn.rollback(); return res.status(404).json({ error: 'ไม่พบงานนี้' }); }

    const prevDraft = parseDraft(job.quote_draft);
    const nextDraft = {
      ...prevDraft,
      items: validItems.map((i) => ({
        product_name: i.product_name,
        quantity: parseInt(i.quantity || 1),
        unit_price: parseFloat(i.unit_price || 0),
        // what the standard-price list needs when the draft becomes a quotation (see recordPromotedPrices)
        price_key_name: i.price_key_name ? String(i.price_key_name).trim().slice(0, 255) : undefined,
        skip_price_memory: i.skip_price_memory ? true : undefined,
        set_member: i.set_member ? true : undefined,
      })),
      remark: remark === undefined ? (prevDraft.remark || null) : (remark || null),
      deposit_amount: deposit_amount === undefined
        ? (prevDraft.deposit_amount ?? null)
        : (deposit_amount === '' || deposit_amount === null ? null : Number(deposit_amount)),
      deposit_date: deposit_date === undefined ? (prevDraft.deposit_date || null) : (deposit_date || null),
    };

    await conn.execute('UPDATE jobs SET quote_draft = ? WHERE id = ? AND shop_id = ?', [JSON.stringify(nextDraft), job.id, req.shopId]);
    await conn.commit();
    emitJobEvent('job:updated', { shopId: req.shopId, jobId: job.id, jobDate: job.job_date, status: null, actorId: req.user.id });
    res.json({ success: true, quote_draft: nextDraft });
  } catch (err) {
    if (conn) await conn.rollback();
    console.error(err);
    res.status(500).json({ error: 'บันทึกข้อมูลไม่สำเร็จ' });
  } finally {
    if (conn) conn.release();
  }
});

// ── ลายเซ็นลูกค้า/ผู้เสนอราคา บนร่าง (ก่อนมีใบเสนอราคาจริง) ──
// mirror /quotations/:id/signature และ /quotations/:id/staff-signature แต่เขียนลง
// jobs.quote_draft แทน — ลูกค้าเซ็นดูราคาได้แม้ยังไม่ตัดสินใจ ไม่ต้องรอสร้างใบจริงก่อน
router.patch('/:id/quote-draft/signature', async (req, res) => {
  const { signature } = req.body || {};
  if (!signature || !signature.startsWith('data:image/')) {
    return res.status(400).json({ error: 'ข้อมูลลายเซ็นไม่ถูกต้อง' });
  }
  let conn;
  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();

    const [[job]] = await conn.query('SELECT id, job_date, quote_draft FROM jobs WHERE id = ? AND shop_id = ? FOR UPDATE', [req.params.id, req.shopId]);
    if (!job) { await conn.rollback(); return res.status(404).json({ error: 'ไม่พบงานนี้' }); }
    const nextDraft = { ...parseDraft(job.quote_draft), customer_signature: signature };
    await conn.execute('UPDATE jobs SET quote_draft = ? WHERE id = ? AND shop_id = ?', [JSON.stringify(nextDraft), job.id, req.shopId]);
    await conn.commit();
    emitJobEvent('job:updated', { shopId: req.shopId, jobId: job.id, jobDate: job.job_date, status: null, actorId: req.user.id });
    res.json({ success: true });
  } catch (err) {
    if (conn) await conn.rollback();
    console.error(err);
    res.status(500).json({ error: 'บันทึกลายเซ็นไม่สำเร็จ' });
  } finally {
    if (conn) conn.release();
  }
});

router.patch('/:id/quote-draft/staff-signature', async (req, res) => {
  const { signature, staff_name } = req.body || {};
  if (!signature || !signature.startsWith('data:image/')) {
    return res.status(400).json({ error: 'ข้อมูลลายเซ็นไม่ถูกต้อง' });
  }
  let conn;
  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();

    const [[job]] = await conn.query('SELECT id, job_date, quote_draft FROM jobs WHERE id = ? AND shop_id = ? FOR UPDATE', [req.params.id, req.shopId]);
    if (!job) { await conn.rollback(); return res.status(404).json({ error: 'ไม่พบงานนี้' }); }
    const nextDraft = { ...parseDraft(job.quote_draft), staff_signature: signature, staff_name: staff_name?.trim() || null };
    await conn.execute('UPDATE jobs SET quote_draft = ? WHERE id = ? AND shop_id = ?', [JSON.stringify(nextDraft), job.id, req.shopId]);
    await conn.commit();
    emitJobEvent('job:updated', { shopId: req.shopId, jobId: job.id, jobDate: job.job_date, status: null, actorId: req.user.id });
    res.json({ success: true });
  } catch (err) {
    if (conn) await conn.rollback();
    console.error(err);
    res.status(500).json({ error: 'บันทึกลายเซ็นไม่สำเร็จ' });
  } finally {
    if (conn) conn.release();
  }
});

// สร้างใบเสนอราคาจริงจาก quote_draft ของงาน (ใช้ร่วมกันทั้ง 3 เส้นทางตัดสินใจ
// ด้านล่าง: approve/schedule/decline) — mirror ตรรกะ POST /quotations เดิมเท่าที่
// จำเป็น (ไม่รองรับ newCustomer/newVehicle เพราะงานมีลูกค้า/รถอยู่แล้วเสมอตอนถึง
// จุดนี้) ต้องเรียกภายใน transaction ของผู้เรียกเท่านั้น (รับ conn เข้ามา ไม่เปิดเอง)
// allowEmptyItems: เฉพาะเส้นทาง "ไม่ทำ" เท่านั้นที่ส่ง true เข้ามา — เซลจำนวนไม่น้อย
// คุยราคากับลูกค้าปากเปล่า (โทร/หน้าร้าน) ไม่ได้พิมพ์รายการเข้าระบบเลย พอลูกค้าปฏิเสธ
// ไปแล้วก็ไม่มีทางย้อนกลับไปรู้ว่าจะพิมพ์รายการอะไรลงไป (รถกลับไปแล้ว) แต่ยังต้อง
// บันทึกไว้ว่า "ลูกค้าไม่ทำ" เพื่อนับสถิติ/เหตุผลได้ถูกต้อง — อนุมัติ/นัดวันมาทำยังคง
// บังคับต้องมีรายการเหมือนเดิม เพราะสร้างใบเสร็จ/ใบเสนอราคาจริงที่ต้องมีรายการอยู่แล้ว
// Remember the prices staff typed on the draft once it has become a quotation (advisory: never blocks the decision).
// The car's generation was stored on the vehicle when the staff picked it.
async function recordPromotedPrices(shopId, job, quotationId) {
  const draft = parseDraft(job.quote_draft);
  await recordQuotationPrices({
    shopId, quotationId, vehicleId: job.vehicle_id, vehicleModelId: null, items: buildValidItems(draft.items || []),
  });
}

// The caller's transaction must start with lockDocumentNumbers(conn, shopId, 'quotation') (utils/documentNumberLock.js).
async function promoteDraftToQuotation(conn, shopId, job, { status, scheduledDate, declineReason, declineNote, depositAmount, depositDate, allowEmptyItems = false } = {}) {
  const draft = parseDraft(job.quote_draft);
  const validItems = buildValidItems(draft.items || []);
  if (validItems.length === 0 && !allowEmptyItems) {
    const err = new Error('ยังไม่มีรายการสินค้า/บริการที่บันทึกไว้ กรุณากด "บันทึกข้อมูล" ก่อน');
    err.statusCode = 400;
    throw err;
  }

  const quotation_no = await generateQuotationNo(conn, shopId);
  const total_amount = validItems.reduce((sum, item) => sum + Number(item.quantity || 1) * Number(item.unit_price || 0), 0);

  const [quotationResult] = await conn.execute(
    `INSERT INTO quotations
       (shop_id, quotation_no, quotation_date, customer_id, vehicle_id, mileage, remark, product_summary,
        total_amount, queue_no, symptom, deposit_amount, deposit_date, customer_signature,
        staff_signature, staff_name, status, scheduled_date, decline_reason, decline_note)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [
      shopId, quotation_no, todayStr(), job.customer_id, job.vehicle_id, job.mileage_in || 0,
      draft.remark || null, validItems.map((i) => i.product_name).join(', '), total_amount,
      job.queue_no || null, job.symptom || null,
      depositAmount !== undefined ? depositAmount : (draft.deposit_amount ?? null),
      depositDate !== undefined ? depositDate : (draft.deposit_date || null),
      draft.customer_signature || null, draft.staff_signature || null, draft.staff_name || null,
      status, scheduledDate || null, declineReason || null, declineNote || null,
    ]
  );
  const quotation_id = quotationResult.insertId;

  for (const item of validItems) {
    await conn.execute(
      `INSERT INTO quotation_items (quotation_id, product_id, product_name, quantity, unit_price, warranty_name, warranty_year, warranty_month, warranty_km)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [quotation_id, null, item.product_name, parseInt(item.quantity || 1), parseFloat(item.unit_price || 0), null, 0, 0, 0]
    );
  }

  return { quotation_id, quotation_no, total_amount };
}

// เช็คร่วมกันทั้ง 3 endpoint ด้านล่าง — งานต้องยังไม่มีใบเสนอราคาผูกอยู่ (ถ้ามีแล้ว
// เช่นมาจากไลน์บอทที่สร้างใบเสนอราคาให้ตั้งแต่ต้น ให้ใช้หน้า/endpoint ของใบเสนอราคา
// ปกติแทน — ดู handleApprove/handleSchedule/handleDeclineConfirm ใน
// frontend/src/pages/JobDetailPage.jsx ที่แยกเส้นทางตาม job.quotation_id) และต้องมี
// รถผูกอยู่แล้ว (ใบเสนอราคาต้องมีรถเสมอ)
function assertPromotable(job, res) {
  if (job.quotation_id) {
    res.status(400).json({ error: 'งานนี้มีใบเสนอราคาอยู่แล้ว กรุณาใช้หน้าจัดการใบเสนอราคาปกติ' });
    return false;
  }
  if (!job.vehicle_id) {
    res.status(400).json({ error: 'งานนี้ยังไม่มีข้อมูลรถ ไม่สามารถสร้างใบเสนอราคาได้' });
    return false;
  }
  return true;
}

// ── อนุมัติ: โปรโมท quote_draft เป็นใบเสนอราคาจริง + สร้างใบเสร็จ ในทีเดียว ──
router.post('/:id/quotation/approve', retryRoute('POST /jobs/:id/quotation/approve', async (req, res, canRetry) => {
  let conn;
  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();
    // before any other row: one transaction at a time numbers documents (utils/documentNumberLock.js)
    await lockDocumentNumbers(conn, req.shopId, 'quotation', 'receipt');

    const [[job]] = await conn.query('SELECT * FROM jobs WHERE id = ? AND shop_id = ? FOR UPDATE', [req.params.id, req.shopId]);
    if (!job) { await conn.rollback(); return res.status(404).json({ error: 'ไม่พบงานนี้' }); }
    if (!assertPromotable(job, res)) { await conn.rollback(); return; }

    let promoted;
    try {
      promoted = await promoteDraftToQuotation(conn, req.shopId, job, { status: 'approved' });
    } catch (err) {
      if (canRetry(err)) throw err;
      await conn.rollback();
      return res.status(err.statusCode || 500).json({ error: err.message });
    }
    const { quotation_id, total_amount } = promoted;
    const draft = parseDraft(job.quote_draft);

    const receipt_no = await generateReceiptNo(conn, req.shopId);
    const car_sequence_no = await generateCarSequenceNo(conn, req.shopId);
    const [receiptResult] = await conn.execute(
      `INSERT INTO receipts (shop_id, receipt_no, receipt_date, customer_id, vehicle_id, mileage, remark, total_amount, customer_signature, deposit_amount, deposit_date, car_sequence_no)
       VALUES (?, ?, CURDATE(), ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [req.shopId, receipt_no, job.customer_id, job.vehicle_id, job.mileage_in || 0, draft.remark || null, total_amount, draft.customer_signature || null, draft.deposit_amount ?? null, draft.deposit_date || null, car_sequence_no]
    );
    const receiptId = receiptResult.insertId;

    const validItems = buildValidItems(draft.items || []);
    for (const item of validItems) {
      const qty = parseInt(item.quantity || 1);
      const price = parseFloat(item.unit_price || 0);
      await conn.execute(
        `INSERT INTO receipt_items (receipt_id, service_item_id, product_name_snapshot, qty, price, amount, warranty_name, warranty_year, warranty_month, warranty_km)
         VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [receiptId, item.product_name, qty, price, qty * price, null, 0, 0, 0]
      );
    }

    await conn.execute("UPDATE quotations SET status = 'approved', converted_receipt_id = ? WHERE id = ? AND shop_id = ?", [receiptId, quotation_id, req.shopId]);
    await conn.execute('UPDATE jobs SET quotation_id = ?, status = ?, quote_draft = NULL WHERE id = ? AND shop_id = ?', [quotation_id, 'approved', job.id, req.shopId]);
    await conn.execute('INSERT INTO job_status_history (job_id, status, changed_by) VALUES (?,?,?)', [job.id, 'approved', req.user.id]);

    await conn.commit();
    // give the connection back before the advisory price recording, which takes its own from the pool: holding
    // this one while waiting for another hung the server when 10 saves came at once (all 10 connections waiting)
    conn.release();
    conn = null;

    await recordPromotedPrices(req.shopId, job, quotation_id);
    emitQuotationEvent('quotation:updated', { shopId: req.shopId, quotationId: quotation_id, status: 'approved', actorId: req.user.id });
    emitReceiptEvent('receipt:created', { shopId: req.shopId, receiptId, actorId: req.user.id });
    emitJobEvent('job:status-changed', { shopId: req.shopId, jobId: job.id, jobDate: job.job_date, status: 'approved', actorId: req.user.id });

    res.json({ success: true, quotation_id, receipt_id: receiptId });
  } catch (err) {
    if (conn) await conn.rollback();
    if (canRetry(err)) throw err;
    console.error(err);
    res.status(500).json({ error: 'อนุมัติไม่สำเร็จ' });
  } finally {
    if (conn) conn.release();
  }
}));

// ── นัดวันมาทำ: โปรโมท quote_draft เป็นใบเสนอราคาจริง สถานะ scheduled ──
router.post('/:id/quotation/schedule', retryRoute('POST /jobs/:id/quotation/schedule', async (req, res, canRetry) => {
  const { scheduled_date } = req.body || {};
  if (!scheduled_date) return res.status(400).json({ error: 'กรุณาระบุวันที่' });

  let conn;
  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();
    // before any other row: one transaction at a time numbers documents (utils/documentNumberLock.js)
    await lockDocumentNumbers(conn, req.shopId, 'quotation');

    const [[job]] = await conn.query('SELECT * FROM jobs WHERE id = ? AND shop_id = ? FOR UPDATE', [req.params.id, req.shopId]);
    if (!job) { await conn.rollback(); return res.status(404).json({ error: 'ไม่พบงานนี้' }); }
    if (!assertPromotable(job, res)) { await conn.rollback(); return; }

    let promoted;
    try {
      promoted = await promoteDraftToQuotation(conn, req.shopId, job, { status: 'scheduled', scheduledDate: scheduled_date });
    } catch (err) {
      if (canRetry(err)) throw err;
      await conn.rollback();
      return res.status(err.statusCode || 500).json({ error: err.message });
    }

    await conn.execute('UPDATE jobs SET quotation_id = ?, status = ?, quote_draft = NULL WHERE id = ? AND shop_id = ?', [promoted.quotation_id, 'scheduled', job.id, req.shopId]);
    await conn.execute('INSERT INTO job_status_history (job_id, status, changed_by) VALUES (?,?,?)', [job.id, 'scheduled', req.user.id]);
    await syncAppointmentLog(conn, { shopId: req.shopId, quotationId: promoted.quotation_id, userId: req.user.id });

    await conn.commit();
    // give the connection back before the advisory price recording, which takes its own from the pool: holding
    // this one while waiting for another hung the server when 10 saves came at once (all 10 connections waiting)
    conn.release();
    conn = null;

    await recordPromotedPrices(req.shopId, job, promoted.quotation_id);
    emitQuotationEvent('quotation:updated', { shopId: req.shopId, quotationId: promoted.quotation_id, status: 'scheduled', actorId: req.user.id });
    emitJobEvent('job:status-changed', { shopId: req.shopId, jobId: job.id, jobDate: job.job_date, status: 'scheduled', actorId: req.user.id });

    res.json({ success: true, quotation_id: promoted.quotation_id });
  } catch (err) {
    if (conn) await conn.rollback();
    if (canRetry(err)) throw err;
    console.error(err);
    res.status(500).json({ error: 'บันทึกวันนัดหมายไม่สำเร็จ' });
  } finally {
    if (conn) conn.release();
  }
}));

// ── มัดจำ: โปรโมท quote_draft เป็นใบเสนอราคาจริง สถานะ no_date + บันทึกยอดมัดจำ ──
// ลูกค้าวางมัดจำแล้วขับรถกลับบ้านไปก่อน (รออะไหล่เข้า) ยังไม่รู้วันที่จะกลับมาทำจริง —
// จึงเป็น 'no_date' ไม่ใช่ 'scheduled' (ถ้ารู้วันแน่นอนแล้วให้กด "นัดวันมาทำ" แทน)
// ฝั่งงานตั้งเป็น 'carout' (เอารถลง) รถออกจากอู่ไปแล้ว หลุดจากคิววันนี้/จอบอร์ด —
// พอถึงวันนัดค่อยกด "สร้างคิว" จากหน้ามัดจำเพื่อรับรถกลับเข้าคิวใหม่
router.post('/:id/quotation/deposit', retryRoute('POST /jobs/:id/quotation/deposit', async (req, res, canRetry) => {
  const { deposit_amount, deposit_date } = req.body || {};
  const amount = Number(deposit_amount);
  if (!(amount > 0)) return res.status(400).json({ error: 'กรุณากรอกยอดมัดจำให้ถูกต้อง' });

  let conn;
  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();
    // before any other row: one transaction at a time numbers documents (utils/documentNumberLock.js)
    await lockDocumentNumbers(conn, req.shopId, 'quotation');

    const [[job]] = await conn.query('SELECT * FROM jobs WHERE id = ? AND shop_id = ? FOR UPDATE', [req.params.id, req.shopId]);
    if (!job) { await conn.rollback(); return res.status(404).json({ error: 'ไม่พบงานนี้' }); }
    if (!assertPromotable(job, res)) { await conn.rollback(); return; }

    let promoted;
    try {
      promoted = await promoteDraftToQuotation(conn, req.shopId, job, {
        status: 'no_date',
        depositAmount: amount,
        depositDate: deposit_date || todayStr(),
      });
    } catch (err) {
      if (canRetry(err)) throw err;
      await conn.rollback();
      return res.status(err.statusCode || 500).json({ error: err.message });
    }

    await conn.execute('UPDATE jobs SET quotation_id = ?, status = ?, bay = NULL, closed_at = NOW(), quote_draft = NULL WHERE id = ? AND shop_id = ?', [promoted.quotation_id, 'carout', job.id, req.shopId]);
    await conn.execute('INSERT INTO job_status_history (job_id, status, changed_by) VALUES (?,?,?)', [job.id, 'carout', req.user.id]);

    await conn.commit();
    // give the connection back before the advisory price recording, which takes its own from the pool: holding
    // this one while waiting for another hung the server when 10 saves came at once (all 10 connections waiting)
    conn.release();
    conn = null;

    await recordPromotedPrices(req.shopId, job, promoted.quotation_id);
    emitQuotationEvent('quotation:updated', { shopId: req.shopId, quotationId: promoted.quotation_id, status: 'no_date', actorId: req.user.id });
    emitJobEvent('job:status-changed', { shopId: req.shopId, jobId: job.id, jobDate: job.job_date, status: 'carout', actorId: req.user.id });

    res.json({ success: true, quotation_id: promoted.quotation_id });
  } catch (err) {
    if (conn) await conn.rollback();
    if (canRetry(err)) throw err;
    console.error(err);
    res.status(500).json({ error: 'บันทึกมัดจำไม่สำเร็จ' });
  } finally {
    if (conn) conn.release();
  }
}));

// ── ไม่ทำ: โปรโมท quote_draft เป็นใบเสนอราคาจริง สถานะ declined ──
// เหตุผลตรวจกับตาราง decline_reasons (ตั้งค่าได้จากหน้าตั้งค่า) เหมือน
// PATCH /quotations/:id/decline ใน quotations.routes.js ทุกประการ — เดิมไฟล์นี้เช็ค
// กับ array ภาษาอังกฤษตายตัวคนละชุดกัน (ตกค้างจากก่อนย้ายเหตุผลไปตั้งค่าได้แบบ dynamic)
// ทำให้ปุ่ม "ไม่ทำ"/"ลูกค้าไม่ทำ" ที่ทุกหน้าใช้ DeclineReasonModal ร่วมกัน (ส่ง id ตัวเลข
// จากตาราง) พังทันทีถ้างานยังเป็นแค่ร่าง (ยังไม่โปรโมทเป็นใบเสนอราคาจริง) — บั๊กจริงที่
// เจอตอนเพิ่มปุ่มนี้ที่หน้าบอร์ด
router.post('/:id/quotation/decline', retryRoute('POST /jobs/:id/quotation/decline', async (req, res, canRetry) => {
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
    // before any other row: one transaction at a time numbers documents (utils/documentNumberLock.js)
    await lockDocumentNumbers(conn, req.shopId, 'quotation');

    const [[job]] = await conn.query('SELECT * FROM jobs WHERE id = ? AND shop_id = ? FOR UPDATE', [req.params.id, req.shopId]);
    if (!job) { await conn.rollback(); return res.status(404).json({ error: 'ไม่พบงานนี้' }); }
    if (!assertPromotable(job, res)) { await conn.rollback(); return; }

    let promoted;
    try {
      promoted = await promoteDraftToQuotation(conn, req.shopId, job, {
        status: 'declined',
        declineReason: reason,
        declineNote: reason === 'other' ? note.trim() : null,
        allowEmptyItems: true,
      });
    } catch (err) {
      if (canRetry(err)) throw err;
      await conn.rollback();
      return res.status(err.statusCode || 500).json({ error: err.message });
    }

    await conn.execute('UPDATE jobs SET quotation_id = ?, status = ?, quote_draft = NULL WHERE id = ? AND shop_id = ?', [promoted.quotation_id, 'rejected', job.id, req.shopId]);
    await conn.execute('INSERT INTO job_status_history (job_id, status, changed_by) VALUES (?,?,?)', [job.id, 'rejected', req.user.id]);

    await conn.commit();
    // give the connection back before the advisory price recording, which takes its own from the pool: holding
    // this one while waiting for another hung the server when 10 saves came at once (all 10 connections waiting)
    conn.release();
    conn = null;

    await recordPromotedPrices(req.shopId, job, promoted.quotation_id);
    emitQuotationEvent('quotation:updated', { shopId: req.shopId, quotationId: promoted.quotation_id, status: 'declined', actorId: req.user.id });
    emitJobEvent('job:status-changed', { shopId: req.shopId, jobId: job.id, jobDate: job.job_date, status: 'rejected', actorId: req.user.id });

    res.json({ success: true, quotation_id: promoted.quotation_id });
  } catch (err) {
    if (conn) await conn.rollback();
    if (canRetry(err)) throw err;
    console.error(err);
    res.status(500).json({ error: 'บันทึกไม่สำเร็จ' });
  } finally {
    if (conn) conn.release();
  }
}));

module.exports = router;
