// Facebook page inbox — Beta, dev accounts only (every route). See utils/fbInbox.js for how messages and appointment
// drafts get here. An appointment is only ever created by a person pressing confirm (POST /drafts/:id/confirm).
const express = require('express');
const pool = require('../db/pool');
const { authenticate, requireDev } = require('../middleware/auth');
const { emitQuotationEvent } = require('../realtime');
const { syncAppointmentLog } = require('../utils/appointmentLog');
const { lockDocumentNumbers } = require('../utils/documentNumberLock');
const { retryRoute } = require('../utils/deadlockRetry');
const { generateQuotationNo, generateCustomerCode } = require('./quotations.routes');
const { sendText, GraphError } = require('../utils/fbGraph');
const {
  isEnabled, setEnabled, refreshDraft, replyWindow, utcString, parseJson, emitInbox,
} = require('../utils/fbInbox');
const { bkkDate, addDays, normalizePlate, normalizeProvince, parsePhone, PLATE_FULL_RE } = require('../utils/fbBookingExtract');

const router = express.Router();
router.use(authenticate, requireDev);

const REPLY_MAX = 2000;
const CONFIRM_MAX_DAYS = 365;

function positiveId(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function fail(res, err, message = 'เกิดข้อผิดพลาด กรุณาลองใหม่') {
  console.error(`[fb-inbox] ${err.code || err.name}`);
  return res.status(500).json({ error: message });
}

router.get('/settings', async (req, res) => {
  try {
    res.json({ enabled: await isEnabled(req.shopId) });
  } catch (err) {
    fail(res, err);
  }
});

router.put('/settings', async (req, res) => {
  if (typeof req.body?.enabled !== 'boolean') return res.status(400).json({ error: 'ค่าเปิด/ปิดไม่ถูกต้อง' });
  try {
    await setEnabled(req.shopId, req.body.enabled);
    res.json({ enabled: req.body.enabled });
  } catch (err) {
    fail(res, err);
  }
});

router.get('/conversations', async (req, res) => {
  try {
    const [rows] = await pool.query(
      `SELECT c.id, c.display_name, c.last_message_at, c.last_message_text, c.last_customer_message_at, c.unread_count,
              c.customer_id,
              EXISTS(SELECT 1 FROM fb_booking_drafts d
                     WHERE d.shop_id = c.shop_id AND d.conversation_id = c.id AND d.status = 'pending') AS has_pending_draft,
              EXISTS(SELECT 1 FROM fb_booking_drafts d
                     WHERE d.shop_id = c.shop_id AND d.conversation_id = c.id AND d.status = 'confirmed') AS has_booking
       FROM fb_conversations c
       WHERE c.shop_id = ?
       ORDER BY c.last_message_at DESC, c.id DESC
       LIMIT 200`,
      [req.shopId]
    );
    res.json({
      data: rows.map((r) => ({
        id: r.id,
        display_name: r.display_name,
        last_message_at: r.last_message_at,
        last_message_text: r.last_message_text,
        unread_count: r.unread_count,
        is_existing_customer: Boolean(r.customer_id),
        has_pending_draft: Boolean(r.has_pending_draft),
        has_booking: Boolean(r.has_booking),
        reply_window: replyWindow(r.last_customer_message_at),
      })),
    });
  } catch (err) {
    fail(res, err);
  }
});

async function loadConversation(shopId, id) {
  const [rows] = await pool.query(
    `SELECT id, psid, display_name, last_customer_message_at, unread_count, customer_id, vehicle_id
     FROM fb_conversations WHERE id = ? AND shop_id = ?`,
    [id, shopId]
  );
  return rows[0] || null;
}

function draftView(d) {
  if (!d) return null;
  return {
    id: d.id,
    customer_name: d.customer_name,
    phone: d.phone,
    vehicle_brand: d.vehicle_brand,
    vehicle_model: d.vehicle_model,
    plate: d.plate,
    plate_province: d.plate_province,
    appointment_date: d.appointment_date,
    appointment_time: d.appointment_time,
    missing_fields: parseJson(d.missing_fields, []),
    updated_at: d.updated_at,
  };
}

// The car already in this shop with that plate (newest first), with its owner
async function findVehicleByPlate(conn, shopId, plate, lock = false) {
  if (!plate) return null;
  const [rows] = await conn.query(
    `SELECT v.id, v.customer_id, v.brand, v.model, v.license_plate, v.province, c.customer_name, c.phone
     FROM vehicles v JOIN customers c ON c.id = v.customer_id AND c.shop_id = v.shop_id
     WHERE v.shop_id = ? AND v.license_plate = ?
     ORDER BY v.id DESC LIMIT 1${lock ? ' FOR UPDATE' : ''}`,
    [shopId, plate]
  );
  return rows[0] || null;
}

router.get('/conversations/:id', async (req, res) => {
  const id = positiveId(req.params.id);
  if (!id) return res.status(400).json({ error: 'รหัสแชทไม่ถูกต้อง' });
  try {
    const conv = await loadConversation(req.shopId, id);
    if (!conv) return res.status(404).json({ error: 'ไม่พบแชทนี้' });
    const [messages] = await pool.query(
      `SELECT m.id, m.direction, m.text, m.attachments, m.sent_at, m.sent_by_user_id, u.full_name AS sent_by_name
       FROM fb_messages m
       LEFT JOIN users u ON u.id = m.sent_by_user_id
       WHERE m.shop_id = ? AND m.conversation_id = ?
       ORDER BY m.sent_at DESC, m.id DESC
       LIMIT 300`,
      [req.shopId, id]
    );
    const [drafts] = await pool.query(
      `SELECT id, customer_name, phone, vehicle_brand, vehicle_model, plate, plate_province, appointment_date, appointment_time,
              missing_fields, updated_at
       FROM fb_booking_drafts
       WHERE shop_id = ? AND conversation_id = ? AND status = 'pending'
       ORDER BY id DESC LIMIT 1`,
      [req.shopId, id]
    );
    const draft = draftView(drafts[0]);
    // the last appointment already made from this chat, so nobody books it twice
    const [booked] = await pool.query(
      `SELECT d.id, d.appointment_date, d.appointment_time, d.confirmed_at, q.id AS quotation_id, q.quotation_no, q.scheduled_date,
              q.status AS quotation_status, u.full_name AS confirmed_by_name
       FROM fb_booking_drafts d
       LEFT JOIN quotations q ON q.id = d.quotation_id AND q.shop_id = d.shop_id
       LEFT JOIN users u ON u.id = d.confirmed_by
       WHERE d.shop_id = ? AND d.conversation_id = ? AND d.status = 'confirmed'
       ORDER BY d.confirmed_at DESC, d.id DESC LIMIT 1`,
      [req.shopId, id]
    );
    const b = booked[0];
    const vehicle = draft ? await findVehicleByPlate(pool, req.shopId, draft.plate) : null;
    res.json({
      conversation: {
        id: conv.id,
        display_name: conv.display_name,
        unread_count: conv.unread_count,
        reply_window: replyWindow(conv.last_customer_message_at),
      },
      messages: messages.reverse().map((m) => ({
        id: m.id,
        direction: m.direction,
        text: m.text,
        attachments: parseJson(m.attachments, null),
        sent_at: m.sent_at,
        sent_by_name: m.sent_by_name || null,
      })),
      draft,
      last_booking: b ? {
        quotation_id: b.quotation_id,
        quotation_no: b.quotation_no || null,
        appointment_date: b.scheduled_date || b.appointment_date,
        appointment_time: b.appointment_time,
        quotation_status: b.quotation_status || null,
        confirmed_at: b.confirmed_at,
        confirmed_by_name: b.confirmed_by_name || null,
      } : null,
      matched_vehicle: vehicle && {
        id: vehicle.id,
        customer_id: vehicle.customer_id,
        customer_name: vehicle.customer_name,
        brand: vehicle.brand,
        model: vehicle.model,
        license_plate: vehicle.license_plate,
        province: vehicle.province,
      },
    });
  } catch (err) {
    fail(res, err);
  }
});

router.post('/conversations/:id/read', async (req, res) => {
  const id = positiveId(req.params.id);
  if (!id) return res.status(400).json({ error: 'รหัสแชทไม่ถูกต้อง' });
  try {
    const [r] = await pool.query('UPDATE fb_conversations SET unread_count = 0 WHERE id = ? AND shop_id = ?', [id, req.shopId]);
    if (r.affectedRows === 0) return res.status(404).json({ error: 'ไม่พบแชทนี้' });
    res.json({ ok: true });
  } catch (err) {
    fail(res, err);
  }
});

// Read the chat again now (instead of waiting for the next customer message)
router.post('/conversations/:id/extract', async (req, res) => {
  const id = positiveId(req.params.id);
  if (!id) return res.status(400).json({ error: 'รหัสแชทไม่ถูกต้อง' });
  try {
    if (!(await loadConversation(req.shopId, id))) return res.status(404).json({ error: 'ไม่พบแชทนี้' });
    const draftId = await refreshDraft(req.shopId, id, { reuseDismissed: true });
    res.json({ draft_id: draftId });
  } catch (err) {
    fail(res, err);
  }
});

router.post('/conversations/:id/reply', async (req, res) => {
  const id = positiveId(req.params.id);
  if (!id) return res.status(400).json({ error: 'รหัสแชทไม่ถูกต้อง' });
  const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
  if (!text) return res.status(400).json({ error: 'กรุณาพิมพ์ข้อความ' });
  if (text.length > REPLY_MAX) return res.status(400).json({ error: `ข้อความยาวเกิน ${REPLY_MAX} ตัวอักษร` });
  try {
    const conv = await loadConversation(req.shopId, id);
    if (!conv) return res.status(404).json({ error: 'ไม่พบแชทนี้' });
    if (!replyWindow(conv.last_customer_message_at).open) {
      return res.status(400).json({
        error: 'เกิน 24 ชั่วโมงหลังข้อความล่าสุดของลูกค้าแล้ว Facebook ไม่ให้ตอบจากระบบ รอให้ลูกค้าทักมาก่อน หรือตอบจากกล่องข้อความของเพจ',
      });
    }
    let mid;
    try {
      mid = await sendText(conv.psid, text);
    } catch (err) {
      if (err instanceof GraphError) {
        console.error(`[fb-inbox] send failed: ${err.status} ${err.code}/${err.subcode}`);
        return res.status(502).json({ error: `ส่งข้อความไม่สำเร็จ: ${err.message}` });
      }
      throw err;
    }
    const sentAt = utcString();
    // The echo webhook may have saved this mid already: keep one row and record who sent it
    await pool.query(
      `INSERT INTO fb_messages (shop_id, conversation_id, mid, direction, text, sent_at, sent_by_user_id)
       VALUES (?, ?, ?, 'out', ?, ?, ?)
       ON DUPLICATE KEY UPDATE sent_by_user_id = COALESCE(sent_by_user_id, VALUES(sent_by_user_id))`,
      [req.shopId, id, mid || `local-${id}-${Date.now()}`, text, sentAt, req.user.id]
    );
    await pool.query(
      'UPDATE fb_conversations SET last_message_at = ?, last_message_text = ?, unread_count = 0 WHERE id = ? AND shop_id = ?',
      [sentAt, text.replace(/\s+/g, ' ').slice(0, 200), id, req.shopId]
    );
    emitInbox('fbinbox:message', req.shopId, { conversationId: id });
    res.json({ ok: true, mid });
  } catch (err) {
    fail(res, err);
  }
});

function cleanText(value, maxLen) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') return undefined;
  const t = value.replace(/\s+/g, ' ').trim();
  if (!t) return null;
  return t.length <= maxLen ? t : undefined;
}

// What the dev typed on the card, checked field by field. Returns { error } or { value }.
function parseConfirm(body) {
  const b = body || {};
  const customerName = cleanText(b.customer_name, 100);
  const brand = cleanText(b.vehicle_brand, 60);
  const model = cleanText(b.vehicle_model, 100);
  if (customerName === undefined) return { error: 'ชื่อลูกค้าไม่ถูกต้อง' };
  if (brand === undefined) return { error: 'ยี่ห้อรถไม่ถูกต้อง' };
  if (model === undefined) return { error: 'รุ่นรถไม่ถูกต้อง' };

  let plate = null;
  if (b.plate !== null && b.plate !== undefined && b.plate !== '') {
    if (typeof b.plate !== 'string') return { error: 'ทะเบียนรถไม่ถูกต้อง' };
    plate = normalizePlate(b.plate);
    if (!PLATE_FULL_RE.test(plate)) return { error: 'ทะเบียนรถไม่ถูกต้อง เช่น 1กข2345 หรือ กข1234' };
  }
  let phone = null;
  if (b.phone !== null && b.phone !== undefined && b.phone !== '') {
    phone = typeof b.phone === 'string' ? parsePhone(b.phone.trim()) : null;
    if (!phone) return { error: 'เบอร์โทรไม่ถูกต้อง เช่น 0812345678' };
  }
  let province = null;
  if (b.plate_province) {
    province = normalizeProvince(b.plate_province);
    if (!province) return { error: 'จังหวัดของทะเบียนไม่ถูกต้อง' };
  }

  const date = typeof b.appointment_date === 'string' ? b.appointment_date : '';
  const m = date.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const real = m && new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])).toISOString().slice(0, 10) === date;
  const today = bkkDate();
  if (!real) return { error: 'กรุณาเลือกวันนัด' };
  if (date < today) return { error: 'วันนัดต้องไม่ใช่วันที่ผ่านมาแล้ว' };
  if (date > addDays(today, CONFIRM_MAX_DAYS)) return { error: 'วันนัดไกลเกิน 1 ปี' };

  let time = null;
  if (b.appointment_time) {
    const t = typeof b.appointment_time === 'string' ? b.appointment_time.match(/^([01]?\d|2[0-3]):([0-5]\d)$/) : null;
    if (!t) return { error: 'เวลานัดไม่ถูกต้อง' };
    time = `${t[1].padStart(2, '0')}:${t[2]}`;
  }
  return { value: { customerName, phone, brand, model, plate, province, date, time } };
}

router.post('/drafts/:id/confirm', retryRoute('POST /fb-inbox/drafts/:id/confirm', async (req, res, canRetry) => {
  const id = positiveId(req.params.id);
  if (!id) return res.status(400).json({ error: 'รหัสข้อมูลนัดไม่ถูกต้อง' });
  const parsed = parseConfirm(req.body);
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  const v = parsed.value;

  let conn;
  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();
    // before any other row: one transaction at a time numbers documents (utils/documentNumberLock.js)
    await lockDocumentNumbers(conn, req.shopId, 'quotation');
    const [drafts] = await conn.query(
      'SELECT id, conversation_id, status FROM fb_booking_drafts WHERE id = ? AND shop_id = ? FOR UPDATE',
      [id, req.shopId]
    );
    const draft = drafts[0];
    if (!draft) {
      await conn.rollback();
      return res.status(404).json({ error: 'ไม่พบข้อมูลนัดนี้' });
    }
    if (draft.status !== 'pending') {
      await conn.rollback();
      return res.status(409).json({ error: draft.status === 'confirmed' ? 'ข้อมูลนัดนี้ยืนยันไปแล้ว' : 'ข้อมูลนัดนี้ถูกปัดทิ้งไปแล้ว' });
    }

    // A car this shop already knows (same plate) keeps its owner; otherwise a new customer + car
    const existing = await findVehicleByPlate(conn, req.shopId, v.plate, true);
    let customerId;
    let vehicleId;
    if (existing) {
      customerId = existing.customer_id;
      vehicleId = existing.id;
      // a known customer keeps their phone; the chat's number only fills an empty one
      if (v.phone) {
        await conn.query(
          "UPDATE customers SET phone = ? WHERE id = ? AND shop_id = ? AND (phone IS NULL OR phone = '')",
          [v.phone, customerId, req.shopId]
        );
      }
    } else {
      if (!v.customerName) { await conn.rollback(); return res.status(400).json({ error: 'กรุณากรอกชื่อลูกค้า' }); }
      if (!v.brand || !v.model) { await conn.rollback(); return res.status(400).json({ error: 'กรุณากรอกยี่ห้อและรุ่นรถ' }); }
      const code = await generateCustomerCode(conn, req.shopId);
      const [c] = await conn.query(
        "INSERT INTO customers (shop_id, customer_code, customer_name, phone, found_via) VALUES (?, ?, ?, ?, 'facebook')",
        [req.shopId, code, v.customerName, v.phone]
      );
      customerId = c.insertId;
      const [veh] = await conn.query(
        'INSERT INTO vehicles (shop_id, customer_id, brand, model, license_plate, province, mileage) VALUES (?, ?, ?, ?, ?, ?, 0)',
        [req.shopId, customerId, v.brand, v.model, v.plate, v.province]
      );
      vehicleId = veh.insertId;
    }

    const quotationNo = await generateQuotationNo(conn, req.shopId);
    const remark = `นัดจาก Facebook${v.time ? ` เวลา ${v.time} น.` : ''}`;
    const [q] = await conn.query(
      `INSERT INTO quotations (shop_id, quotation_no, quotation_date, customer_id, vehicle_id, mileage, remark, product_summary,
         total_amount, status, scheduled_date, scheduled_time, booking_channel)
       VALUES (?, ?, ?, ?, ?, 0, ?, '', 0, 'scheduled', ?, ?, 'facebook')`,
      [req.shopId, quotationNo, bkkDate(), customerId, vehicleId, remark, v.date, v.time]
    );
    await syncAppointmentLog(conn, { shopId: req.shopId, quotationId: q.insertId, userId: req.user.id });
    const now = utcString();
    await conn.query(
      `UPDATE fb_booking_drafts
         SET status = 'confirmed', quotation_id = ?, confirmed_by = ?, confirmed_at = ?, updated_at = ?,
             customer_name = ?, phone = ?, vehicle_brand = ?, vehicle_model = ?, plate = ?, plate_province = ?,
             appointment_date = ?, appointment_time = ?
       WHERE id = ? AND shop_id = ?`,
      [q.insertId, req.user.id, now, now, existing ? existing.customer_name : v.customerName, v.phone, existing ? existing.brand : v.brand,
        existing ? existing.model : v.model, v.plate, existing ? existing.province : v.province, v.date, v.time, id, req.shopId]
    );
    await conn.query(
      'UPDATE fb_conversations SET customer_id = ?, vehicle_id = ? WHERE id = ? AND shop_id = ?',
      [customerId, vehicleId, draft.conversation_id, req.shopId]
    );
    await conn.commit();

    emitQuotationEvent('quotation:created', { shopId: req.shopId, quotationId: q.insertId, status: 'scheduled', actorId: req.user.id });
    emitInbox('fbinbox:draft', req.shopId, { conversationId: draft.conversation_id, draftId: id });
    res.status(201).json({
      quotation_id: q.insertId,
      quotation_no: quotationNo,
      customer_id: customerId,
      vehicle_id: vehicleId,
      is_existing_customer: Boolean(existing),
    });
  } catch (err) {
    if (conn) await conn.rollback().catch(() => {});
    if (canRetry(err)) throw err;
    fail(res, err, 'สร้างนัดไม่สำเร็จ กรุณาลองใหม่');
  } finally {
    if (conn) conn.release();
  }
}));

router.post('/drafts/:id/dismiss', async (req, res) => {
  const id = positiveId(req.params.id);
  if (!id) return res.status(400).json({ error: 'รหัสข้อมูลนัดไม่ถูกต้อง' });
  try {
    const [rows] = await pool.query('SELECT conversation_id, status FROM fb_booking_drafts WHERE id = ? AND shop_id = ?', [id, req.shopId]);
    if (!rows[0]) return res.status(404).json({ error: 'ไม่พบข้อมูลนัดนี้' });
    const [r] = await pool.query(
      "UPDATE fb_booking_drafts SET status = 'dismissed', updated_at = ? WHERE id = ? AND shop_id = ? AND status = 'pending'",
      [utcString(), id, req.shopId]
    );
    if (r.affectedRows === 0) return res.status(409).json({ error: 'ข้อมูลนัดนี้ไม่ได้รอยืนยันแล้ว' });
    emitInbox('fbinbox:draft', req.shopId, { conversationId: rows[0].conversation_id, draftId: id });
    res.json({ ok: true });
  } catch (err) {
    fail(res, err);
  }
});

module.exports = router;
module.exports.parseConfirm = parseConfirm;
