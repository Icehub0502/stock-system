const express = require('express');
const pool = require('../db/pool');
const { authenticate, requireRole, requireManager } = require('../middleware/auth');
const { trashDelete } = require('../utils/trash');
const { ownsRow } = require('../utils/tenant');
const { emitJobEvent, emitReceiptEvent, emitStockEvent, emitStockTxEvent } = require('../realtime');
const { deductStock } = require('../utils/stockDeduct');
const { positionLabel } = require('../utils/stockPositions');
const { getShopPaymentMethods, NO_CHARGE_METHOD } = require('../utils/paymentMethods');
const { generateReceiptNo, generateCarSequenceNo } = require('./quotations.routes');

const router = express.Router();
router.use(authenticate);
router.use(requireRole('office'));

const CASE_TYPES = ['parts_claim', 'rework'];
const CASE_STATUSES = ['open', 'follow_up', 'closed', 'continued'];
// a case in one of these no longer takes a fix or a planned call
const FINISHED_STATUSES = ['closed', 'continued'];
const REPORT_RESULTS = ['ok', 'still_problem', 'no_answer'];
const OUTCOMES = ['resolved', 'partial', 'not_resolved'];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function todayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function cleanText(value) {
  const text = String(value ?? '').trim();
  return text || null;
}

function isFutureOrToday(value) {
  if (!DATE_RE.test(String(value))) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value && value >= todayStr();
}

const actorName = (req) => String(req.user.full_name || req.user.username || '').slice(0, 100) || null;

// The case fields of a create / edit request. A field that was not sent stays undefined, so an edit keeps its value.
// A follow-up can only be planned once the fix is written down (given here or already saved on the case).
function parseCaseFields(body, savedResolution = null) {
  const fields = {};
  if (body.case_type !== undefined) {
    if (!CASE_TYPES.includes(body.case_type)) return { error: 'ประเภทเคสไม่ถูกต้อง' };
    fields.case_type = body.case_type;
  }
  if (body.source_receipt_id !== undefined) {
    if (body.source_receipt_id === null || body.source_receipt_id === '') {
      fields.source_receipt_id = null;
    } else {
      const id = Number(body.source_receipt_id);
      if (!Number.isInteger(id) || id <= 0) return { error: 'ใบเสร็จต้นเหตุไม่ถูกต้อง' };
      fields.source_receipt_id = id;
    }
  }
  if (body.finding !== undefined) fields.finding = cleanText(body.finding);
  if (body.resolution !== undefined) fields.resolution = cleanText(body.resolution);
  if (body.follow_up_date) {
    if (!isFutureOrToday(body.follow_up_date)) return { error: 'วันที่ติดตามผลไม่ถูกต้อง' };
    const resolution = fields.resolution === undefined ? savedResolution : fields.resolution;
    if (!cleanText(resolution)) return { error: 'กรุณาบันทึกวิธีแก้ก่อนตั้งวันติดตามผล' };
    fields.follow_up_date = body.follow_up_date;
  }
  return fields;
}

// A whole number from 0 to max; anything else is 0
function wholeNumber(value, max) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 && n <= max ? n : 0;
}

// The warranty a part of a case carries, as the form sends it. No name means no warranty, so the numbers are dropped too.
function itemWarranty(it) {
  const name = String(it.warranty_name ?? '').trim().slice(0, 255);
  if (!name) return { name: null, year: 0, month: 0, km: 0 };
  return { name, year: wholeNumber(it.warranty_year, 100), month: wholeNumber(it.warranty_month, 1200), km: wholeNumber(it.warranty_km, 10000000) };
}

// Writes the parts of a case (a new case, or the whole list again when it is edited)
async function insertClaimItems(conn, claimId, items) {
  for (const it of Array.isArray(items) ? items : []) {
    const name = String(it?.product_name ?? '').trim().slice(0, 255);
    if (!name) continue;
    const price = Number(it.unit_price);
    const full = Number(it.full_price);
    const w = itemWarranty(it);
    await conn.execute(
      `INSERT INTO claim_items (claim_id, product_name, quantity, unit_price, full_price, warranty_name, warranty_year, warranty_month, warranty_km)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [claimId, name, wholeNumber(it.quantity, 1000000) || 1, Number.isFinite(price) && price > 0 ? price : 0,
        Number.isFinite(full) && full > 0 && full < 100000000 ? full : null, w.name, w.year, w.month, w.km]
    );
  }
}

const ITEM_COLUMNS = 'id, product_name, quantity, unit_price, full_price, warranty_name, warranty_year, warranty_month, warranty_km';

async function receiptBelongsToCar(conn, receiptId, vehicleId, shopId) {
  if (!receiptId) return true;
  const [[row]] = await conn.execute('SELECT id FROM receipts WHERE id = ? AND vehicle_id = ? AND shop_id = ?', [receiptId, vehicleId, shopId]);
  return Boolean(row);
}

// one planned call at a time: a new date moves the call that is still waiting
async function planFollowUp(conn, claimId, date) {
  const [moved] = await conn.execute(
    'UPDATE claim_follow_ups SET scheduled_date = ? WHERE claim_id = ? AND done_at IS NULL',
    [date, claimId]
  );
  if (moved.affectedRows === 0) {
    await conn.execute('INSERT INTO claim_follow_ups (claim_id, scheduled_date) VALUES (?, ?)', [claimId, date]);
  }
}

// What was tried on a case the car came back from, as the history the new case shows
function earlierRoundsText(kase, items) {
  const parts = items.map((it) => {
    const price = Number(it.unit_price);
    return `${it.product_name} x${it.quantity}${price ? ` ฿${Number(it.quantity) * price}` : ' (เคลม ไม่คิดเงิน)'}`;
  });
  const round = [
    kase.claim_no,
    kase.symptom && `อาการ: ${kase.symptom}`,
    kase.finding && `ตรวจพบ: ${kase.finding}`,
    kase.resolution && `วิธีแก้: ${kase.resolution}`,
    parts.length > 0 && `อะไหล่: ${parts.join(', ')}`,
  ].filter(Boolean).join('\n');
  return [kase.earlier_rounds, round].filter(Boolean).join('\n\n');
}

// Claim number CLM-YYMMDD-NNN: bound to the date (not a running number) because "which claim of today is this" means more
// to the shop floor than a bare counter. FOR UPDATE stops two concurrent requests from taking the same number.
async function generateClaimNo(conn, shopId) {
  const dateStr = todayStr().replace(/-/g, '').slice(2); // YYMMDD
  const prefix = `CLM-${dateStr}-`;
  const [rows] = await conn.execute(
    "SELECT MAX(CAST(SUBSTRING(claim_no, ?) AS UNSIGNED)) AS maxNo FROM claims WHERE shop_id = ? AND claim_no LIKE ? FOR UPDATE",
    [prefix.length + 1, shopId, `${prefix}%`]
  );
  const nextNumber = (rows[0]?.maxNo || 0) + 1;
  return `${prefix}${String(nextNumber).padStart(3, '0')}`;
}

// Vehicle lookup for the claim form (words match brand / model / plate / customer separately)
router.get('/vehicle-search', async (req, res) => {
  try {
    const { search } = req.query;
    if (!search || !search.trim()) return res.json({ success: true, data: [] });
    // Split into words so "Toyota Revo" matches brand="Toyota" AND
    // model="Revo" separately — a single LIKE '%Toyota Revo%' would never
    // match since those live in different columns.
    const words = search.trim().split(/\s+/).filter(Boolean);
    const perWordClause = 'v.license_plate LIKE ? OR v.brand LIKE ? OR v.model LIKE ? OR c.customer_name LIKE ? OR c.phone LIKE ? OR c.customer_code LIKE ?';
    const whereClause = words.map(() => `(${perWordClause})`).join(' AND ');
    const params = [req.shopId, ...words.flatMap((w) => Array(6).fill(`%${w}%`))];
    const [rows] = await pool.execute(
      `SELECT v.id AS vehicle_id, v.brand, v.model, v.color, v.license_plate, v.mileage,
              c.id AS customer_id, c.customer_name, c.customer_code, c.phone
       FROM vehicles v
       JOIN customers c ON v.customer_id = c.id
       WHERE v.shop_id = ? AND ${whereClause}
       ORDER BY v.created_at DESC
       LIMIT 20`,
      params
    );
    res.json({ success: true, data: rows });
  } catch (err) {
    console.error('Error searching vehicles:', err);
    res.status(500).json({ error: 'ค้นหารถไม่สำเร็จ' });
  }
});

router.get('/next-code', async (req, res) => {
  try {
    const claim_no = await generateClaimNo(pool, req.shopId);
    res.json({ success: true, claim_no });
  } catch (err) {
    console.error('Error generating claim no:', err);
    res.status(500).json({ error: 'ไม่สามารถสร้างเลขที่เคลมได้' });
  }
});

// GET /claims?search=&status=&issued=1 : every word must match the car, the customer, the case text or a part, so a past
// case can be found by model, symptom or part when the same problem comes back. issued=1 lists the claim documents.
router.get('/', async (req, res) => {
  try {
    const { search, status } = req.query;
    const issued = req.query.issued === '1';
    const params = [req.shopId];
    let whereClause = 'WHERE cl.shop_id = ?';
    if (CASE_STATUSES.includes(status)) {
      whereClause += ' AND cl.status = ?';
      params.push(status);
    }
    if (issued) whereClause += ' AND cl.doc_issued_at IS NOT NULL';
    if (search && search.trim()) {
      const words = search.trim().split(/\s+/).filter(Boolean).slice(0, 6);
      const perWordClause = `v.license_plate LIKE ? OR v.brand LIKE ? OR v.model LIKE ? OR c.customer_name LIKE ? OR c.phone LIKE ?
        OR cl.claim_no LIKE ? OR cl.symptom LIKE ? OR cl.finding LIKE ? OR cl.resolution LIKE ? OR cl.lesson LIKE ?
        OR EXISTS (SELECT 1 FROM claim_items si WHERE si.claim_id = cl.id AND si.product_name LIKE ?)`;
      whereClause += ` AND ${words.map(() => `(${perWordClause})`).join(' AND ')}`;
      words.forEach((w) => params.push(...Array(11).fill(`%${w}%`)));
    }
    const [rows] = await pool.query(
      `SELECT cl.id, cl.claim_no, cl.claim_date, cl.symptom, cl.created_at, cl.case_type, cl.status, cl.resolution, cl.outcome,
              cl.doc_issued_at, cl.doc_issued_by,
              c.customer_name, c.phone,
              v.brand, v.model, v.license_plate,
              (SELECT COUNT(*) FROM claim_items ci WHERE ci.claim_id = cl.id) AS item_count,
              (SELECT COALESCE(SUM(ci.quantity * ci.unit_price), 0) FROM claim_items ci WHERE ci.claim_id = cl.id) AS charge_total,
              (SELECT MIN(f.scheduled_date) FROM claim_follow_ups f WHERE f.claim_id = cl.id AND f.done_at IS NULL) AS next_follow_up
       FROM claims cl
       JOIN customers c ON cl.customer_id = c.id
       JOIN vehicles v ON cl.vehicle_id = v.id
       ${whereClause}
       ORDER BY ${issued ? 'cl.doc_issued_at' : 'cl.created_at'} DESC
       LIMIT 300`,
      params
    );
    res.json({ success: true, data: rows });
  } catch (err) {
    console.error('Error loading claims:', err);
    res.status(500).json({ error: 'โหลดรายการเคลมไม่สำเร็จ' });
  }
});

// GET /claims/follow-ups : the follow-up page. Cases still being worked on, sorted into what staff have to do next.
router.get('/follow-ups', async (req, res) => {
  try {
    const [cases] = await pool.query(
      `SELECT cl.id, cl.claim_no, cl.claim_date, cl.case_type, cl.status, cl.symptom, cl.finding, cl.resolution,
              c.customer_name, c.phone,
              v.id AS vehicle_id, v.brand, v.model, v.color, v.license_plate, v.province
       FROM claims cl
       JOIN customers c ON cl.customer_id = c.id
       JOIN vehicles v ON cl.vehicle_id = v.id
       WHERE cl.shop_id = ? AND cl.status IN ('open', 'follow_up')
       ORDER BY cl.id DESC
       LIMIT 500`,
      [req.shopId]
    );
    const ids = cases.map((c) => c.id);
    const [items] = ids.length ? await pool.query(
      'SELECT claim_id, product_name, quantity FROM claim_items WHERE claim_id IN (?) ORDER BY id',
      [ids]
    ) : [[]];
    const [followUps] = ids.length ? await pool.query(
      `SELECT id, claim_id, scheduled_date, done_at, done_by, result, note FROM claim_follow_ups
       WHERE claim_id IN (?) ORDER BY scheduled_date, id`,
      [ids]
    ) : [[]];

    const today = todayStr();
    const buckets = { due: [], upcoming: [], ready: [], open: [] };
    cases.forEach((c) => {
      const own = followUps.filter((f) => f.claim_id === c.id);
      const pending = own.find((f) => !f.done_at) || null;
      const row = {
        ...c,
        items: items.filter((i) => i.claim_id === c.id),
        reports: own.filter((f) => f.done_at),
        pending,
      };
      if (c.status === 'open') buckets.open.push(row);
      else if (!pending) buckets.ready.push(row);
      else if (pending.scheduled_date <= today) buckets.due.push(row);
      else buckets.upcoming.push(row);
    });
    const byDate = (a, b) => a.pending.scheduled_date.localeCompare(b.pending.scheduled_date);
    buckets.due.sort(byDate);
    buckets.upcoming.sort(byDate);
    res.json({ success: true, data: { today, ...buckets } });
  } catch (err) {
    console.error('Error loading follow-ups:', err);
    res.status(500).json({ error: 'โหลดรายการติดตามผลไม่สำเร็จ' });
  }
});

// GET /claims/similar?vehicle_id= : past cases of the same model that have a written fix, shown while filling in a new case
router.get('/similar', async (req, res) => {
  const vehicleId = Number(req.query.vehicle_id);
  const exclude = Number(req.query.exclude) || 0;
  if (!Number.isInteger(vehicleId) || vehicleId <= 0) return res.status(400).json({ error: 'รหัสรถไม่ถูกต้อง' });
  try {
    const [[car]] = await pool.query('SELECT brand, model, vehicle_model_id FROM vehicles WHERE id = ? AND shop_id = ?', [vehicleId, req.shopId]);
    if (!car) return res.status(404).json({ error: 'ไม่พบรถ' });
    // one model is saved as typed ("Yaris G2") or as picked from the list ("Yaris G2 (ปี 2013-ปัจจุบัน)"): both are the same model
    const baseModel = String(car.model || '').replace(/\s*\(ปี[^)]*\)\s*$/, '').trim();
    const likeBase = baseModel.replace(/[\\%_]/g, '\\$&');
    const [rows] = await pool.query(
      `SELECT cl.id, cl.claim_no, cl.claim_date, cl.case_type, cl.symptom, cl.finding, cl.resolution, cl.outcome, cl.lesson
       FROM claims cl
       JOIN vehicles v ON cl.vehicle_id = v.id
       WHERE cl.shop_id = ? AND cl.id <> ?
         AND cl.resolution IS NOT NULL AND cl.resolution <> ''
         AND (v.vehicle_model_id = ? OR (v.brand = ? AND (v.model = ? OR v.model LIKE ?)))
       ORDER BY cl.claim_date DESC, cl.id DESC
       LIMIT 5`,
      [req.shopId, exclude, car.vehicle_model_id, car.brand, baseModel, `${likeBase} (ปี %`]
    );
    res.json({ success: true, data: rows });
  } catch (err) {
    console.error('Error loading similar cases:', err);
    res.status(500).json({ error: 'โหลดเคสตัวอย่างไม่สำเร็จ' });
  }
});

// GET /claims/open-cases?vehicle_id= : cases of this car still being worked on. A car that came back again continues its case.
router.get('/open-cases', async (req, res) => {
  const vehicleId = Number(req.query.vehicle_id);
  if (!Number.isInteger(vehicleId) || vehicleId <= 0) return res.status(400).json({ error: 'รหัสรถไม่ถูกต้อง' });
  try {
    const [rows] = await pool.execute(
      `SELECT id, claim_no, claim_date, case_type, status, symptom, resolution
       FROM claims
       WHERE shop_id = ? AND vehicle_id = ? AND status IN ('open', 'follow_up')
       ORDER BY id DESC
       LIMIT 10`,
      [req.shopId, vehicleId]
    );
    res.json({ success: true, data: rows });
  } catch (err) {
    console.error('Error loading open cases:', err);
    res.status(500).json({ error: 'โหลดเคสของรถคันนี้ไม่สำเร็จ' });
  }
});

// POST /claims/from-job/:jobId { claim_id? } : "ลูกค้าเก่าแก้งาน" on a queue card at the inspecting step. The job takes
// a new case and goes straight to repairing, because a come-back has nothing to quote or approve. With claim_id (a case
// of the same car still being worked on) the new case carries on from it: the earlier case keeps its parts, charge and
// document as they were and stops being worked on, and its call still planned is dropped from the follow-up page.
// Pressing it twice returns the case the job already has.
router.post('/from-job/:jobId', async (req, res) => {
  const reuseId = req.body?.claim_id ? Number(req.body.claim_id) : null;
  if (reuseId !== null && (!Number.isInteger(reuseId) || reuseId <= 0)) return res.status(400).json({ error: 'เคสไม่ถูกต้อง' });

  let conn;
  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();
    const [[job]] = await conn.execute(
      'SELECT id, job_date, status, customer_id, vehicle_id, quotation_id, claim_id, symptom FROM jobs WHERE id = ? AND shop_id = ? FOR UPDATE',
      [req.params.jobId, req.shopId]
    );
    if (!job) {
      await conn.rollback();
      return res.status(404).json({ error: 'ไม่พบงานนี้' });
    }
    if (job.claim_id) {
      const [[linked]] = await conn.execute('SELECT id, claim_no FROM claims WHERE id = ? AND shop_id = ?', [job.claim_id, req.shopId]);
      if (linked) {
        await conn.rollback();
        return res.json({ success: true, id: linked.id, claim_no: linked.claim_no });
      }
    }
    if (!job.customer_id || !job.vehicle_id) {
      await conn.rollback();
      return res.status(400).json({ error: 'งานนี้ยังไม่มีข้อมูลลูกค้าหรือรถ' });
    }
    if (job.quotation_id) {
      await conn.rollback();
      return res.status(409).json({ error: 'งานนี้มีใบเสนอราคาแล้ว จึงเปลี่ยนเป็นงานแก้ไม่ได้' });
    }
    if (job.status !== 'inspecting') {
      await conn.rollback();
      return res.status(409).json({ error: 'เลือกแก้งานได้ที่ขั้นตรวจเช็คเท่านั้น' });
    }

    let earlier = null;
    let earlierItems = [];
    if (reuseId) {
      [[earlier]] = await conn.execute(
        `SELECT id, claim_no, case_type, source_receipt_id, symptom, finding, resolution, earlier_rounds FROM claims
         WHERE id = ? AND shop_id = ? AND vehicle_id = ? AND status IN ('open', 'follow_up') FOR UPDATE`,
        [reuseId, req.shopId, job.vehicle_id]
      );
      if (!earlier) {
        await conn.rollback();
        return res.status(404).json({ error: 'ไม่พบเคสที่ยังเปิดอยู่ของรถคันนี้' });
      }
      [earlierItems] = await conn.execute('SELECT product_name, quantity, unit_price FROM claim_items WHERE claim_id = ? ORDER BY id', [earlier.id]);
    }

    const claimNo = await generateClaimNo(conn, req.shopId);
    const [created] = await conn.execute(
      `INSERT INTO claims (shop_id, claim_no, customer_id, vehicle_id, claim_date, symptom, created_by, case_type, status,
                           source_receipt_id, earlier_rounds, continued_from_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)`,
      [
        req.shopId,
        claimNo,
        job.customer_id,
        job.vehicle_id,
        job.job_date,
        cleanText(job.symptom) || earlier?.symptom || null,
        req.user.id,
        earlier?.case_type || 'rework',
        earlier?.source_receipt_id ?? null,
        earlier ? earlierRoundsText(earlier, earlierItems) : null,
        earlier?.id ?? null,
      ]
    );
    const claimId = created.insertId;
    if (earlier) {
      await conn.execute("UPDATE claims SET status = 'continued' WHERE id = ? AND shop_id = ?", [earlier.id, req.shopId]);
    }

    await conn.execute("UPDATE jobs SET claim_id = ?, status = 'repairing' WHERE id = ? AND shop_id = ?", [claimId, job.id, req.shopId]);
    await conn.execute('INSERT INTO job_status_history (job_id, status, changed_by) VALUES (?, ?, ?)', [job.id, 'repairing', req.user.id]);
    await conn.commit();
    emitJobEvent('job:status-changed', { shopId: req.shopId, jobId: job.id, jobDate: job.job_date, status: 'repairing', actorId: req.user.id });
    res.status(201).json({ success: true, id: claimId, claim_no: claimNo });
  } catch (err) {
    if (conn) {
      try { await conn.rollback(); } catch (rollbackErr) { console.error('Rollback error:', rollbackErr); }
    }
    console.error('Error starting a come-back job:', err);
    res.status(500).json({ error: 'เปลี่ยนเป็นงานแก้ไม่สำเร็จ' });
  } finally {
    if (conn) conn.release();
  }
});

// POST /claims/from-job/:jobId/cancel : "แก้งาน" was pressed by mistake. The job returns to inspecting so "ลงรายการ" can
// be chosen. A case with nothing written on it goes to the trash, and the case it carried on from is worked on again;
// a case that holds work stays in the case list.
router.post('/from-job/:jobId/cancel', async (req, res) => {
  let conn;
  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();
    const [[job]] = await conn.execute(
      'SELECT id, job_date, status, claim_id FROM jobs WHERE id = ? AND shop_id = ? FOR UPDATE',
      [req.params.jobId, req.shopId]
    );
    if (!job) {
      await conn.rollback();
      return res.status(404).json({ error: 'ไม่พบงานนี้' });
    }
    if (!job.claim_id) {
      await conn.rollback();
      return res.status(409).json({ error: 'งานนี้ไม่ได้เป็นงานแก้' });
    }
    if (!['received', 'inspecting', 'repairing'].includes(job.status)) {
      await conn.rollback();
      return res.status(409).json({ error: 'ซ่อมเสร็จแล้ว จึงเปลี่ยนเป็นลงรายการไม่ได้' });
    }
    const [[kase]] = await conn.execute(
      'SELECT id, finding, resolution, doc_issued_at, continued_from_id FROM claims WHERE id = ? AND shop_id = ? FOR UPDATE',
      [job.claim_id, req.shopId]
    );
    if (kase?.doc_issued_at) {
      await conn.rollback();
      return res.status(409).json({ error: 'เคสนี้ออกใบเคลมแล้ว จึงเปลี่ยนเป็นลงรายการไม่ได้' });
    }

    await conn.execute(
      "UPDATE jobs SET claim_id = NULL, status = 'inspecting' WHERE id = ? AND shop_id = ?",
      [job.id, req.shopId]
    );
    await conn.execute('INSERT INTO job_status_history (job_id, status, changed_by) VALUES (?, ?, ?)', [job.id, 'inspecting', req.user.id]);
    if (kase && !cleanText(kase.finding) && !cleanText(kase.resolution)) {
      const [[counts]] = await conn.execute(
        `SELECT (SELECT COUNT(*) FROM claim_items WHERE claim_id = ?) AS items,
                (SELECT COUNT(*) FROM claim_follow_ups WHERE claim_id = ?) AS calls,
                (SELECT COUNT(*) FROM jobs WHERE claim_id = ? AND shop_id = ?) AS jobs`,
        [kase.id, kase.id, kase.id, req.shopId]
      );
      if (!Number(counts.items) && !Number(counts.calls) && !Number(counts.jobs)) {
        await trashDelete(conn, { table: 'claims', id: kase.id, shopId: req.shopId, user: req.user });
        if (kase.continued_from_id) {
          // back to where it stood: waiting for its call if one is still planned, otherwise being fixed
          await conn.execute(
            `UPDATE claims SET status = IF(EXISTS (SELECT 1 FROM claim_follow_ups f WHERE f.claim_id = claims.id AND f.done_at IS NULL), 'follow_up', 'open')
             WHERE id = ? AND shop_id = ? AND status = 'continued'`,
            [kase.continued_from_id, req.shopId]
          );
        }
      }
    }
    await conn.commit();
    emitJobEvent('job:status-changed', { shopId: req.shopId, jobId: job.id, jobDate: job.job_date, status: 'inspecting', actorId: req.user.id });
    res.json({ success: true });
  } catch (err) {
    if (conn) {
      try { await conn.rollback(); } catch (rollbackErr) { console.error('Rollback error:', rollbackErr); }
    }
    console.error('Error cancelling a come-back job:', err);
    res.status(500).json({ error: 'เปลี่ยนเป็นลงรายการไม่สำเร็จ' });
  } finally {
    if (conn) conn.release();
  }
});

router.get('/:id', async (req, res) => {
  try {
    // mileage and technician come from the latest job of the case, the reception staff from whoever opened it
    const [[claim]] = await pool.execute(
      `SELECT cl.*, c.customer_name, c.phone,
              v.brand, v.model, v.color, v.license_plate, v.province, v.mileage,
              r.receipt_no AS source_receipt_no,
              cr.receipt_no AS charge_receipt_no,
              j.job_no, j.queue_no, j.mileage_in, j.technician,
              u.full_name AS created_by_name
       FROM claims cl
       JOIN customers c ON cl.customer_id = c.id
       JOIN vehicles v ON cl.vehicle_id = v.id
       LEFT JOIN receipts r ON r.id = cl.source_receipt_id AND r.shop_id = cl.shop_id
       -- the customer's receipt of the case, if it was issued and not deleted since
       LEFT JOIN receipts cr ON cr.id = cl.charge_receipt_id AND cr.shop_id = cl.shop_id
       LEFT JOIN jobs j ON j.id = (SELECT MAX(j2.id) FROM jobs j2 WHERE j2.claim_id = cl.id AND j2.shop_id = cl.shop_id)
       LEFT JOIN users u ON u.id = cl.created_by AND u.shop_id = cl.shop_id
       WHERE cl.id = ? AND cl.shop_id = ?`,
      [req.params.id, req.shopId]
    );
    if (!claim) return res.status(404).json({ error: 'ไม่พบเคลม' });
    const [items] = await pool.execute(
      `SELECT ${ITEM_COLUMNS} FROM claim_items WHERE claim_id = ? ORDER BY id ASC`,
      [req.params.id]
    );
    const [followUps] = await pool.execute(
      'SELECT id, scheduled_date, done_at, done_by, result, note FROM claim_follow_ups WHERE claim_id = ? ORDER BY scheduled_date, id',
      [req.params.id]
    );
    res.json({ success: true, data: { ...claim, items, follow_ups: followUps } });
  } catch (err) {
    console.error('Error loading claim:', err);
    res.status(500).json({ error: 'โหลดเคลมไม่สำเร็จ' });
  }
});

router.post('/', async (req, res) => {
  const { customer_id, vehicle_id, claim_date, symptom, remark, items = [] } = req.body || {};
  if (!customer_id || !vehicle_id) {
    return res.status(400).json({ error: 'กรุณาเลือกลูกค้าและรถก่อน' });
  }
  const fields = parseCaseFields(req.body);
  if (fields.error) return res.status(400).json({ error: fields.error });

  let conn;
  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();
    if (!(await ownsRow(conn, 'customers', customer_id, req.shopId)) || !(await ownsRow(conn, 'vehicles', vehicle_id, req.shopId))) {
      await conn.rollback();
      return res.status(404).json({ error: 'ไม่พบลูกค้าหรือรถที่เลือก' });
    }
    if (!(await receiptBelongsToCar(conn, fields.source_receipt_id, vehicle_id, req.shopId))) {
      await conn.rollback();
      return res.status(400).json({ error: 'ใบเสร็จต้นเหตุไม่ใช่ของรถคันนี้' });
    }
    const claim_no = await generateClaimNo(conn, req.shopId);
    const [result] = await conn.execute(
      `INSERT INTO claims (shop_id, claim_no, customer_id, vehicle_id, claim_date, symptom, remark, created_by,
                           case_type, status, source_receipt_id, finding, resolution)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        req.shopId,
        claim_no,
        customer_id,
        vehicle_id,
        claim_date || todayStr(),
        symptom || null,
        remark || null,
        req.user.id,
        fields.case_type || 'parts_claim',
        fields.follow_up_date ? 'follow_up' : 'open',
        fields.source_receipt_id ?? null,
        fields.finding ?? null,
        fields.resolution ?? null,
      ]
    );
    const claimId = result.insertId;
    await insertClaimItems(conn, claimId, items);
    if (fields.follow_up_date) {
      await conn.execute('INSERT INTO claim_follow_ups (claim_id, scheduled_date) VALUES (?, ?)', [claimId, fields.follow_up_date]);
    }
    await conn.commit();
    res.status(201).json({ success: true, id: claimId, claim_no });
  } catch (err) {
    if (conn) {
      try { await conn.rollback(); } catch (rollbackErr) { console.error('Rollback error:', rollbackErr); }
    }
    console.error('Error creating claim:', err);
    res.status(500).json({ error: 'สร้างเคลมไม่สำเร็จ' });
  } finally {
    if (conn) conn.release();
  }
});

router.put('/:id', async (req, res) => {
  const { customer_id, vehicle_id, claim_date, symptom, remark, items = [] } = req.body || {};
  if (!customer_id || !vehicle_id) {
    return res.status(400).json({ error: 'กรุณาเลือกลูกค้าและรถก่อน' });
  }

  let conn;
  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();
    if (!(await ownsRow(conn, 'customers', customer_id, req.shopId)) || !(await ownsRow(conn, 'vehicles', vehicle_id, req.shopId))) {
      await conn.rollback();
      return res.status(404).json({ error: 'ไม่พบลูกค้าหรือรถที่เลือก' });
    }
    const [[current]] = await conn.execute(
      'SELECT status, case_type, source_receipt_id, finding, resolution FROM claims WHERE id = ? AND shop_id = ? FOR UPDATE',
      [req.params.id, req.shopId]
    );
    if (!current) {
      await conn.rollback();
      return res.status(404).json({ error: 'ไม่พบเคลม' });
    }
    const fields = parseCaseFields(req.body, current.resolution);
    if (fields.error) {
      await conn.rollback();
      return res.status(400).json({ error: fields.error });
    }
    if (!(await receiptBelongsToCar(conn, fields.source_receipt_id, vehicle_id, req.shopId))) {
      await conn.rollback();
      return res.status(400).json({ error: 'ใบเสร็จต้นเหตุไม่ใช่ของรถคันนี้' });
    }
    if (fields.follow_up_date && FINISHED_STATUSES.includes(current.status)) {
      await conn.rollback();
      return res.status(409).json({ error: 'เคสนี้จบแล้วจึงตั้งวันติดตามผลไม่ได้' });
    }
    await conn.execute(
      `UPDATE claims SET customer_id = ?, vehicle_id = ?, claim_date = ?, symptom = ?, remark = ?,
         case_type = ?, status = ?, source_receipt_id = ?, finding = ?, resolution = ?
       WHERE id = ? AND shop_id = ?`,
      [
        customer_id,
        vehicle_id,
        claim_date || todayStr(),
        symptom || null,
        remark || null,
        fields.case_type ?? current.case_type,
        fields.follow_up_date ? 'follow_up' : current.status,
        fields.source_receipt_id === undefined ? current.source_receipt_id : fields.source_receipt_id,
        fields.finding === undefined ? current.finding : fields.finding,
        fields.resolution === undefined ? current.resolution : fields.resolution,
        req.params.id,
        req.shopId,
      ]
    );
    // แทนที่รายการอะไหล่ทั้งหมด — ง่ายกว่า diff ทีละแถว เหมือนที่ใบเสนอราคาแก้ไข
    // รายการก็ใช้วิธีนี้ (ดู quotations.routes.js PUT /:id)
    await conn.execute('DELETE FROM claim_items WHERE claim_id = ?', [req.params.id]);
    await insertClaimItems(conn, req.params.id, items);
    if (fields.follow_up_date) await planFollowUp(conn, req.params.id, fields.follow_up_date);
    await conn.commit();
    res.json({ success: true });
  } catch (err) {
    if (conn) {
      try { await conn.rollback(); } catch (rollbackErr) { console.error('Rollback error:', rollbackErr); }
    }
    console.error('Error updating claim:', err);
    res.status(500).json({ error: 'แก้ไขเคลมไม่สำเร็จ' });
  } finally {
    if (conn) conn.release();
  }
});

// POST /claims/:id/resolution { finding, resolution, follow_up_date? } : how the car was fixed, asked when the repair
// ends. Only these fields change, so the parts on the case stay as they are.
router.post('/:id/resolution', async (req, res) => {
  const resolution = cleanText(req.body?.resolution);
  if (!resolution) return res.status(400).json({ error: 'กรุณากรอกวิธีแก้ไขว่าทำอะไรบ้าง' });
  const fields = parseCaseFields({ resolution, follow_up_date: req.body?.follow_up_date });
  if (fields.error) return res.status(400).json({ error: fields.error });

  let conn;
  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();
    const [[kase]] = await conn.execute('SELECT id, status FROM claims WHERE id = ? AND shop_id = ? FOR UPDATE', [req.params.id, req.shopId]);
    if (!kase) {
      await conn.rollback();
      return res.status(404).json({ error: 'ไม่พบเคส' });
    }
    if (kase.status === 'closed') {
      await conn.rollback();
      return res.status(409).json({ error: 'เคสนี้ปิดแล้ว ให้ผู้จัดการเปิดเคสใหม่ก่อน' });
    }
    // an older job can still be in the shop when a newer case has taken over: it can record its fix, the calls go with
    // the newer case
    const planCall = fields.follow_up_date && kase.status !== 'continued';
    await conn.execute(
      'UPDATE claims SET finding = ?, resolution = ?, status = ? WHERE id = ? AND shop_id = ?',
      [cleanText(req.body?.finding), resolution, planCall ? 'follow_up' : kase.status, kase.id, req.shopId]
    );
    if (planCall) await planFollowUp(conn, kase.id, fields.follow_up_date);
    await conn.commit();
    res.json({ success: true });
  } catch (err) {
    if (conn) {
      try { await conn.rollback(); } catch (rollbackErr) { console.error('Rollback error:', rollbackErr); }
    }
    console.error('Error saving the fix:', err);
    res.status(500).json({ error: 'บันทึกวิธีแก้ไขไม่สำเร็จ' });
  } finally {
    if (conn) conn.release();
  }
});

// POST /claims/:id/issue-document : the case becomes a claim document (listed on the ใบเคลม page). It needs the two things
// the paper must state. Printing again keeps the first issue time and name.
router.post('/:id/issue-document', async (req, res) => {
  try {
    const [[kase]] = await pool.execute('SELECT id, symptom, resolution FROM claims WHERE id = ? AND shop_id = ?', [req.params.id, req.shopId]);
    if (!kase) return res.status(404).json({ error: 'ไม่พบเคส' });
    if (!cleanText(kase.symptom)) return res.status(400).json({ error: 'กรุณากรอกรายละเอียดของปัญหาก่อนออกใบเคลม' });
    if (!cleanText(kase.resolution)) return res.status(400).json({ error: 'กรุณากรอกวิธีแก้ไขก่อนออกใบเคลม' });
    await pool.execute(
      'UPDATE claims SET doc_issued_at = COALESCE(doc_issued_at, NOW()), doc_issued_by = COALESCE(doc_issued_by, ?) WHERE id = ? AND shop_id = ?',
      [actorName(req), kase.id, req.shopId]
    );
    res.json({ success: true });
  } catch (err) {
    console.error('Error issuing the claim document:', err);
    res.status(500).json({ error: 'ออกใบเคลมไม่สำเร็จ' });
  }
});

// ── parts and money of a case ──────────────────────────────────────────

async function loadChargeReceipt(conn, chargeReceiptId, shopId) {
  if (!chargeReceiptId) return null;
  const [[receipt]] = await conn.execute(
    'SELECT id, receipt_no, total_amount, payment_method FROM receipts WHERE id = ? AND shop_id = ?',
    [chargeReceiptId, shopId]
  );
  return receipt || null; // a receipt deleted later leaves the case free to issue a new one
}

// GET /claims/:id/parts : the parts on the case, what it took out of stock, and the receipt for what the customer pays
router.get('/:id/parts', async (req, res) => {
  try {
    const [[kase]] = await pool.execute(
      'SELECT id, claim_no, charge_receipt_id FROM claims WHERE id = ? AND shop_id = ?',
      [req.params.id, req.shopId]
    );
    if (!kase) return res.status(404).json({ error: 'ไม่พบเคส' });
    const [items] = await pool.execute(
      `SELECT ${ITEM_COLUMNS} FROM claim_items WHERE claim_id = ? ORDER BY id`,
      [kase.id]
    );
    const [moves] = await pool.execute(
      `SELECT m.id, m.item_id, m.position, (m.qty_before - m.qty_after) AS qty, m.created_at,
              COALESCE(p.oem_code, i.oem_code) AS code, i.description
       FROM stock_item_movements m
       JOIN stock_items i ON i.id = m.item_id
       LEFT JOIN stock_item_positions p ON p.item_id = m.item_id AND p.position = m.position
       WHERE m.claim_id = ? AND i.shop_id = ? AND m.reason = 'deduct' AND m.voided_at IS NULL
       ORDER BY m.id`,
      [kase.id, req.shopId]
    );
    res.json({
      success: true,
      data: {
        claim_no: kase.claim_no,
        items,
        charge_total: items.reduce((sum, it) => sum + Number(it.quantity) * Number(it.unit_price), 0),
        moves: moves.map((m) => ({ ...m, position_label: positionLabel(m.position) })),
        receipt: await loadChargeReceipt(pool, kase.charge_receipt_id, req.shopId),
      },
    });
  } catch (err) {
    console.error('Error loading claim parts:', err);
    res.status(500).json({ error: 'โหลดข้อมูลอะไหล่ของเคสไม่สำเร็จ' });
  }
});

// POST /claims/:id/parts/deduct : takes a part used on this case out of stock. Giving it back is the normal cancel on
// the stock movement (DELETE /stock-deductions/movements/:id), with its time limit and manager rule.
router.post('/:id/parts/deduct', async (req, res) => {
  const itemId = Number(req.body?.item_id);
  const qty = Number(req.body?.qty);
  const position = req.body?.position ?? null;
  if (!Number.isInteger(itemId) || itemId <= 0 || !Number.isInteger(qty) || qty <= 0 || qty > 1000000
      || (position !== null && typeof position !== 'string')) {
    return res.status(400).json({ error: 'จำนวนต้องเป็นเลขจำนวนเต็มตั้งแต่ 1 ขึ้นไป' });
  }
  let conn;
  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();
    const [[kase]] = await conn.execute(
      `SELECT cl.id, cl.claim_no, v.brand, v.model
       FROM claims cl LEFT JOIN vehicles v ON v.id = cl.vehicle_id AND v.shop_id = cl.shop_id
       WHERE cl.id = ? AND cl.shop_id = ? FOR UPDATE`,
      [req.params.id, req.shopId]
    );
    if (!kase) {
      await conn.rollback();
      return res.status(404).json({ error: 'ไม่พบเคส' });
    }
    const taken = await deductStock(conn, {
      itemId,
      lines: [{ position, qty }],
      note: `เคลม ${kase.claim_no}`,
      vehicleModel: [kase.brand, kase.model].filter(Boolean).join(' ').slice(0, 150) || null,
      claimId: kase.id,
      userId: req.user.id,
      shopId: req.shopId,
    });
    if (taken.error) {
      await conn.rollback();
      return res.status(taken.status).json({ error: taken.error });
    }
    await conn.commit();
    emitStockEvent('stock:item-updated', { shopId: req.shopId, entityType: 'stock_item', entityId: itemId, actorId: req.user.id });
    emitStockTxEvent('stock:tx-created', { shopId: req.shopId, txType: 'OUT', entityType: 'stock_item', entityId: itemId, actorId: req.user.id });
    res.status(201).json({ success: true, movement_ids: taken.movementIds });
  } catch (err) {
    if (conn) await conn.rollback().catch(() => {});
    console.error('Error deducting claim part:', err);
    res.status(500).json({ error: 'ตัดสต๊อกไม่สำเร็จ' });
  } finally {
    if (conn) conn.release();
  }
});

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

// POST /claims/:id/charge-receipt : the customer's receipt for this case, an ordinary receipt dated today, so it reaches
// the daily sales, the owner's figures and the payment summary like every other bill (the daily list marks it as a
// claim). It lists every part of the case with its warranty: the parts charged at their price, the free ones at 0.
// A case with nothing to charge still gets one, for 0, recorded as NO_CHARGE_METHOD instead of a payment method.
// It takes a car sequence number like every receipt: at start-up db/init.js treats a receipt without one as an old bill
// and numbers it, which fails on a duplicate and stops the server from starting.
router.post('/:id/charge-receipt', async (req, res) => {
  const requestedMethod = req.body?.payment_method;
  let conn;
  try {
    const methods = await getShopPaymentMethods(pool, req.shopId);
    conn = await pool.getConnection();
    await conn.beginTransaction();
    const [[kase]] = await conn.execute(
      'SELECT id, claim_no, customer_id, vehicle_id, charge_receipt_id FROM claims WHERE id = ? AND shop_id = ? FOR UPDATE',
      [req.params.id, req.shopId]
    );
    if (!kase) {
      await conn.rollback();
      return res.status(404).json({ error: 'ไม่พบเคส' });
    }
    if (await loadChargeReceipt(conn, kase.charge_receipt_id, req.shopId)) {
      await conn.rollback();
      return res.status(409).json({ error: 'เคสนี้ออกใบเสร็จไปแล้ว' });
    }
    const [items] = await conn.execute(
      `SELECT ${ITEM_COLUMNS} FROM claim_items WHERE claim_id = ? ORDER BY id`,
      [kase.id]
    );
    if (items.length === 0) {
      await conn.rollback();
      return res.status(400).json({ error: 'เคสนี้ยังไม่มีรายการอะไหล่ ใส่รายการในเคสก่อนออกใบเสร็จ' });
    }
    const total = items.reduce((sum, it) => sum + Number(it.quantity) * Number(it.unit_price), 0);
    let paymentMethod = NO_CHARGE_METHOD;
    if (total > 0) {
      if (!methods.includes(requestedMethod)) {
        await conn.rollback();
        return res.status(400).json({ error: 'กรุณาเลือกช่องทางชำระ' });
      }
      paymentMethod = requestedMethod;
    }
    const [[job]] = await conn.execute(
      'SELECT mileage_in, technician FROM jobs WHERE claim_id = ? AND shop_id = ? ORDER BY id DESC LIMIT 1',
      [kase.id, req.shopId]
    );
    const remark = total > 0 ? `ค่าอะไหล่เคลม ${kase.claim_no}` : `เคลม ${kase.claim_no} ไม่คิดเงิน`;
    const receiptNo = await generateReceiptNo(conn, req.shopId);
    const carSequenceNo = await generateCarSequenceNo(conn, req.shopId);
    const [receipt] = await conn.execute(
      `INSERT INTO receipts (shop_id, receipt_no, receipt_date, customer_id, vehicle_id, mileage, remark, payment_method, technician_name, total_amount, car_sequence_no)
       VALUES (?, ?, CURDATE(), ?, ?, ?, ?, ?, ?, ?, ?)`,
      [req.shopId, receiptNo, kase.customer_id, kase.vehicle_id, job?.mileage_in || 0, remark, paymentMethod, job?.technician || null, total, carSequenceNo]
    );
    for (const it of items) {
      const amount = Number(it.quantity) * Number(it.unit_price);
      await conn.execute(
        `INSERT INTO receipt_items (receipt_id, service_item_id, product_name_snapshot, qty, price, amount, warranty_name, warranty_year, warranty_month, warranty_km)
         VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [receipt.insertId, receiptItemName(it), it.quantity, it.unit_price, amount,
          it.warranty_name || null, it.warranty_year || 0, it.warranty_month || 0, it.warranty_km || 0]
      );
    }
    await conn.execute('UPDATE claims SET charge_receipt_id = ? WHERE id = ? AND shop_id = ?', [receipt.insertId, kase.id, req.shopId]);
    await conn.commit();
    emitReceiptEvent('receipt:created', { shopId: req.shopId, receiptId: receipt.insertId, actorId: req.user.id });
    res.status(201).json({ success: true, receipt_id: receipt.insertId, receipt_no: receiptNo, total_amount: total });
  } catch (err) {
    if (conn) await conn.rollback().catch(() => {});
    console.error('Error issuing the claim charge receipt:', err);
    res.status(500).json({ error: 'ออกใบเสร็จไม่สำเร็จ' });
  } finally {
    if (conn) conn.release();
  }
});

// POST /claims/:id/follow-ups/:followUpId/report : what the customer said on the call
//   ok            the car is fine; a further call is optional
//   still_problem the problem is back: the case returns to "being fixed", nothing more is planned until it is fixed again
//   no_answer     could not reach the customer: the next try must be given
router.post('/:id/follow-ups/:followUpId/report', async (req, res) => {
  const { result, note, next_date } = req.body || {};
  const cleanNote = cleanText(note);
  if (!REPORT_RESULTS.includes(result)) return res.status(400).json({ error: 'กรุณาเลือกผลการติดตาม' });
  if (result !== 'no_answer' && !cleanNote) return res.status(400).json({ error: 'กรุณาเขียนรายงานว่าลูกค้าแจ้งว่าอย่างไร' });
  if (result === 'no_answer' && !next_date) return res.status(400).json({ error: 'กรุณาเลือกวันที่จะโทรอีกครั้ง' });
  if (result === 'still_problem' && next_date) return res.status(400).json({ error: 'ยังมีปัญหาอยู่ ให้แก้ไขก่อนแล้วค่อยตั้งวันติดตามใหม่' });
  if (next_date && !isFutureOrToday(next_date)) return res.status(400).json({ error: 'วันที่ติดตามครั้งถัดไปไม่ถูกต้อง' });

  let conn;
  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();
    const [[claim]] = await conn.execute(
      'SELECT id FROM claims WHERE id = ? AND shop_id = ? FOR UPDATE',
      [req.params.id, req.shopId]
    );
    if (!claim) {
      await conn.rollback();
      return res.status(404).json({ error: 'ไม่พบเคส' });
    }
    const [[followUp]] = await conn.execute(
      'SELECT id, done_at FROM claim_follow_ups WHERE id = ? AND claim_id = ? FOR UPDATE',
      [req.params.followUpId, claim.id]
    );
    if (!followUp) {
      await conn.rollback();
      return res.status(404).json({ error: 'ไม่พบรายการติดตามผล' });
    }
    if (followUp.done_at) {
      await conn.rollback();
      return res.status(409).json({ error: 'รายการนี้บันทึกผลไปแล้ว' });
    }
    await conn.execute(
      'UPDATE claim_follow_ups SET done_at = NOW(), done_by = ?, result = ?, note = ? WHERE id = ?',
      [actorName(req), result, cleanNote, followUp.id]
    );
    if (next_date) {
      await conn.execute('INSERT INTO claim_follow_ups (claim_id, scheduled_date) VALUES (?, ?)', [claim.id, next_date]);
    }
    if (result === 'still_problem') {
      await conn.execute("UPDATE claims SET status = 'open' WHERE id = ? AND shop_id = ?", [claim.id, req.shopId]);
    }
    await conn.commit();
    res.json({ success: true });
  } catch (err) {
    if (conn) {
      try { await conn.rollback(); } catch (rollbackErr) { console.error('Rollback error:', rollbackErr); }
    }
    console.error('Error saving follow-up report:', err);
    res.status(500).json({ error: 'บันทึกผลการติดตามไม่สำเร็จ' });
  } finally {
    if (conn) conn.release();
  }
});

// POST /claims/:id/close (manager and above): needs the fix written down, at least one call reported and nothing still planned
router.post('/:id/close', requireManager, async (req, res) => {
  const { outcome, lesson } = req.body || {};
  if (!OUTCOMES.includes(outcome)) return res.status(400).json({ error: 'กรุณาเลือกผลสรุปของเคส' });
  let conn;
  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();
    const [[claim]] = await conn.execute(
      'SELECT id, status, resolution FROM claims WHERE id = ? AND shop_id = ? FOR UPDATE',
      [req.params.id, req.shopId]
    );
    if (!claim) {
      await conn.rollback();
      return res.status(404).json({ error: 'ไม่พบเคส' });
    }
    if (claim.status !== 'follow_up' || !cleanText(claim.resolution)) {
      await conn.rollback();
      return res.status(409).json({ error: 'ปิดเคสได้เมื่อบันทึกวิธีแก้และตั้งการติดตามผลแล้วเท่านั้น' });
    }
    const [[counts]] = await conn.execute(
      'SELECT SUM(done_at IS NULL) AS waiting, SUM(done_at IS NOT NULL) AS reported FROM claim_follow_ups WHERE claim_id = ?',
      [claim.id]
    );
    if (Number(counts.waiting) > 0 || !Number(counts.reported)) {
      await conn.rollback();
      return res.status(409).json({ error: 'ต้องโทรติดตามและเขียนรายงานให้ครบก่อนปิดเคส' });
    }
    await conn.execute(
      "UPDATE claims SET status = 'closed', outcome = ?, lesson = ?, closed_at = NOW(), closed_by = ? WHERE id = ? AND shop_id = ?",
      [outcome, cleanText(lesson), actorName(req), claim.id, req.shopId]
    );
    await conn.commit();
    res.json({ success: true });
  } catch (err) {
    if (conn) {
      try { await conn.rollback(); } catch (rollbackErr) { console.error('Rollback error:', rollbackErr); }
    }
    console.error('Error closing case:', err);
    res.status(500).json({ error: 'ปิดเคสไม่สำเร็จ' });
  } finally {
    if (conn) conn.release();
  }
});

// POST /claims/:id/reopen (manager and above): the problem came back. The earlier fix and reports stay on the case.
router.post('/:id/reopen', requireManager, async (req, res) => {
  try {
    const [result] = await pool.execute(
      "UPDATE claims SET status = 'open', outcome = NULL, closed_at = NULL, closed_by = NULL WHERE id = ? AND shop_id = ? AND status = 'closed'",
      [req.params.id, req.shopId]
    );
    if (result.affectedRows === 0) return res.status(409).json({ error: 'เปิดเคสใหม่ได้เฉพาะเคสที่ปิดแล้ว' });
    res.json({ success: true });
  } catch (err) {
    console.error('Error reopening case:', err);
    res.status(500).json({ error: 'เปิดเคสใหม่ไม่สำเร็จ' });
  }
});

router.delete('/:id', requireManager, async (req, res) => {
  try {
    const result = await trashDelete(pool, { table: 'claims', id: req.params.id, shopId: req.shopId, user: req.user });
    if (!result.deleted) return res.status(404).json({ error: 'ไม่พบเคลม' });
    res.json({ success: true });
  } catch (err) {
    console.error('Error deleting claim:', err);
    res.status(500).json({ error: 'ลบเคลมไม่สำเร็จ' });
  }
});

module.exports = router;
