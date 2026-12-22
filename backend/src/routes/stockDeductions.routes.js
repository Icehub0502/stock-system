const express = require('express');
const pool = require('../db/pool');
const { authenticate, roleRank, requireManager } = require('../middleware/auth');
const { emitStockEvent, emitStockTxEvent } = require('../realtime');
const { positionLabel } = require('../utils/stockPositions');
const { unitLabel } = require('../utils/stockUnit');
const { deductStock, isDeductionOff } = require('../utils/stockDeduct');
const { resolveTransactionDate } = require('../utils/resolveTransactionDate');
const { getPartsSettings, reservationConflict } = require('../utils/jobParts');

// ตัดสต๊อกของสต๊อกรวม (หน้า "ตัดสต๊อก" และโหมดจ่ายออกที่หน้าสแกน)
// ตัดได้หลายตำแหน่งของชิ้นเดียวกันในครั้งเดียว (เช่น ปีกนกซ้าย+ขวาเป็นคู่) — ทั้งหมดอยู่ใน
// ทรานแซกชันเดียว ตำแหน่งไหนสต๊อกไม่พอ = ไม่ตัดเลยสักตำแหน่ง ตัดเกินยอด/ติดลบไม่ได้
// สร้างรายการตัดเปิดให้ทุก role ที่ล็อกอิน (ช่างจ่ายของออกที่หน้าสแกนได้เหมือนระบบเดิม)
// ส่วนยกเลิกรายการที่ตัดไปแล้ว (คืนสต๊อก): ผู้จัดการขึ้นไป หรือคนที่จ่ายออกเองภายใน UNDO_MINUTES นาที (สแกนผิด)
const router = express.Router();
router.use(authenticate);

const MAX_QTY = 1000000;
const MAX_LINES = 8;
// how long the person who paid a part out may cancel it themselves (a wrong scan); after that a manager does it
const UNDO_MINUTES = 30;

function parseId(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

// วันที่ปฏิทินที่มีอยู่จริง (ไม่รับ 2026-02-31 ที่ JS/MySQL ปัดเป็นเดือนถัดไปเงียบ ๆ)
function isRealDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

function todayLocal() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// a car that came in on an earlier day and is still in the shop can take parts today
const CAR_LOOKBACK_DAYS = 14;
const ACTIVE_JOB_STATUSES = ['received', 'inspecting', 'quoted', 'approved', 'repairing', 'aligning', 'ready'];
const MAX_PLATE = 30;
// how many days back staff may date a deduction; older ones are a manager's
const BACKDATE_DAYS = 3;

function addDays(date, days) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function plateLabel(plate, province) {
  return [plate, province].map((s) => String(s || '').trim()).filter(Boolean).join(' ');
}

// Every deduction names its car (the owner's rule, 2026-11-29). body: job_id (picked from the board), or
// vehicle_plate (typed, the car is not on the board), or no_vehicle: true with a note (shop use).
// Returns { car, vehicleModel } or { status, error }.
async function resolveCar(conn, body, note, shopId) {
  const jobId = body.job_id === undefined || body.job_id === null || body.job_id === '' ? null : parseId(body.job_id);
  if (body.job_id !== undefined && body.job_id !== null && body.job_id !== '' && !jobId) {
    return { status: 400, error: 'ข้อมูลรถไม่ถูกต้อง' };
  }
  if (jobId) {
    const [[job]] = await conn.execute(
      `SELECT j.id, v.license_plate, v.province, v.brand, v.model
       FROM jobs j LEFT JOIN vehicles v ON v.id = j.vehicle_id
       WHERE j.id = ? AND j.shop_id = ?`,
      [jobId, shopId]
    );
    if (!job) return { status: 404, error: 'ไม่พบรถคันนี้ในกระดานงาน' };
    const vehicleModel = [job.brand, job.model].map((s) => String(s || '').trim()).filter(Boolean).join(' ').slice(0, 150) || null;
    return { car: { jobId: job.id, plate: plateLabel(job.license_plate, job.province).slice(0, 60) || null }, vehicleModel };
  }
  const plate = String(body.vehicle_plate ?? '').trim().replace(/\s+/g, ' ');
  if (plate) {
    if (plate.length > MAX_PLATE || !/\d/.test(plate)) return { status: 400, error: 'ทะเบียนรถไม่ถูกต้อง' };
    return { car: { plate }, vehicleModel: null };
  }
  if (body.no_vehicle === true) {
    if (!note) return { status: 400, error: 'ไม่ใช่ของรถ ต้องใส่หมายเหตุว่าเอาไปใช้อะไร' };
    return { car: { noVehicle: true }, vehicleModel: null };
  }
  return { status: 400, error: 'กรุณาเลือกรถที่ใช้อะไหล่นี้ (หรือพิมพ์ทะเบียน)' };
}

// The cars a part can be paid out to on a day: that day's job cards, and cars from the days before still in the
// shop. Open to every role that can pay parts out (the scan page of a technician uses it).
// Is paying parts out switched on for this branch? Off = the deduction page, the pay-out mode of the scan page and
// pick slips are closed (utils/stockDeduct.js). Managers switch it.
router.get('/settings', async (req, res) => {
  try {
    res.json({ success: true, data: { enabled: !(await isDeductionOff(pool, req.shopId)) } });
  } catch (err) {
    console.error('Error loading deduction settings:', err);
    res.status(500).json({ error: 'โหลดการตั้งค่าไม่สำเร็จ' });
  }
});

router.put('/settings', requireManager, async (req, res) => {
  const enabled = req.body?.enabled;
  if (typeof enabled !== 'boolean') return res.status(400).json({ error: 'ข้อมูลไม่ถูกต้อง' });
  try {
    await pool.execute(
      'INSERT INTO app_settings (shop_id, `key`, value) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE value = VALUES(value)',
      [req.shopId, 'stock_deduction_off', enabled ? '0' : '1']
    );
    res.json({ success: true, data: { enabled } });
  } catch (err) {
    console.error('Error saving deduction settings:', err);
    res.status(500).json({ error: 'บันทึกการตั้งค่าไม่สำเร็จ' });
  }
});

router.get('/cars', async (req, res) => {
  const date = isRealDate(String(req.query.date || '')) ? String(req.query.date) : todayLocal();
  try {
    const [rows] = await pool.query(
      `SELECT j.id, j.queue_no, j.job_date, j.status, c.customer_name,
              v.license_plate, v.province, v.brand, v.model, q.quotation_no
       FROM jobs j
       LEFT JOIN customers c ON c.id = j.customer_id
       LEFT JOIN vehicles v ON v.id = j.vehicle_id
       LEFT JOIN quotations q ON q.id = j.quotation_id AND q.shop_id = j.shop_id
       WHERE j.shop_id = ?
         AND (j.job_date = ? OR (j.job_date >= ? AND j.job_date < ? AND j.status IN (?)))
       ORDER BY j.job_date DESC, j.queue_no IS NULL, j.queue_no + 0, j.id`,
      [req.shopId, date, addDays(date, -CAR_LOOKBACK_DAYS), date, ACTIVE_JOB_STATUSES]
    );
    res.json({
      success: true,
      date,
      data: rows.map((r) => ({
        job_id: r.id,
        queue_no: r.queue_no,
        job_date: String(r.job_date).slice(0, 10),
        status: r.status,
        customer_name: r.customer_name,
        plate: plateLabel(r.license_plate, r.province),
        vehicle: [r.brand, r.model].filter(Boolean).join(' '),
        quotation_no: r.quotation_no,
      })),
    });
  } catch (err) {
    console.error('Error loading cars for a deduction:', err);
    res.status(500).json({ error: 'โหลดรายชื่อรถไม่สำเร็จ' });
  }
});

// What the caller paid out themselves in the last UNDO_MINUTES minutes, newest first: the scan page lists these
// after a refresh so a wrong part can still be given back
router.get('/mine/recent', async (req, res) => {
  try {
    const [rows] = await pool.execute(
      `SELECT m.id, m.position, (m.qty_before - m.qty_after) AS qty, COALESCE(p.oem_code, i.oem_code) AS code,
              i.description, i.has_sides, i.count_unit, c.name AS category_name, m.vehicle_plate, m.no_vehicle, j.queue_no
       FROM stock_item_movements m
       JOIN stock_items i ON i.id = m.item_id
       JOIN stock_categories c ON c.id = i.category_id
       LEFT JOIN stock_item_positions p ON p.item_id = m.item_id AND p.position = m.position
       LEFT JOIN jobs j ON j.id = m.job_id AND j.shop_id = i.shop_id
       WHERE i.shop_id = ? AND m.user_id = ? AND m.reason = 'deduct' AND m.voided_at IS NULL AND m.claim_id IS NULL
         AND m.created_at >= NOW() - INTERVAL ${UNDO_MINUTES} MINUTE
       ORDER BY m.id DESC LIMIT 50`,
      [req.shopId, req.user.id]
    );
    res.json({
      success: true,
      data: rows.map((r) => ({
        id: r.id,
        position: r.position,
        position_label: positionLabel(r.position),
        qty: Number(r.qty),
        unit: unitLabel(r),
        code: r.code,
        name: `${r.category_name} · ${r.description || r.code}${r.position ? ` (${positionLabel(r.position)})` : ''}`,
        // the car it went into, as the scan page shows it (utils/deductionCar.js carLabel)
        car_text: r.no_vehicle ? 'ไม่ใช่ของรถ'
          : [r.queue_no ? `คิว ${r.queue_no}` : null, r.vehicle_plate].filter(Boolean).join(' · ') || null,
      })),
    });
  } catch (err) {
    console.error('Error loading recent deductions:', err);
    res.status(500).json({ error: 'โหลดรายการที่จ่ายออกล่าสุดไม่สำเร็จ' });
  }
});

// body: { item_id, lines: [{ position, qty }], job_id | vehicle_plate | no_vehicle (one is required, see resolveCar),
//         vehicle_model?, deduction_date?, note? }
// ของธรรมดา (ไม่แยกตำแหน่ง) ส่ง lines เป็น [{ qty }] (position ว่าง)
router.post('/', async (req, res) => {
  const body = req.body || {};
  const itemId = parseId(body.item_id);
  const rawLines = Array.isArray(body.lines) ? body.lines : null;
  if (!itemId || !rawLines || rawLines.length === 0 || rawLines.length > MAX_LINES) {
    return res.status(400).json({ error: 'ข้อมูลไม่ถูกต้อง' });
  }

  const lines = [];
  const seen = new Set();
  for (const raw of rawLines) {
    const qty = Number(raw?.qty);
    const position = raw?.position ?? null;
    if (!Number.isInteger(qty) || qty <= 0 || qty > MAX_QTY || (position !== null && typeof position !== 'string')) {
      return res.status(400).json({ error: 'จำนวนต้องเป็นเลขจำนวนเต็มตั้งแต่ 1 ขึ้นไป' });
    }
    if (seen.has(position)) return res.status(400).json({ error: 'ตำแหน่งซ้ำกันในรายการ' });
    seen.add(position);
    lines.push({ position, qty });
  }

  const vehicleModel = String(body.vehicle_model ?? '').trim().slice(0, 150) || null;
  const note = String(body.note ?? '').trim().slice(0, 255) || null;

  // วันที่ของออกจริง (ตัดย้อนหลังได้ เลือกวันในอนาคตไม่ได้) — ไม่ส่ง/เป็นวันนี้ = ใช้เวลาปัจจุบัน
  let movedAt = null;
  if (body.deduction_date !== undefined && body.deduction_date !== null && body.deduction_date !== '') {
    const date = String(body.deduction_date);
    movedAt = isRealDate(date) ? resolveTransactionDate(date) : null;
    if (!movedAt) return res.status(400).json({ error: 'รูปแบบวันที่ไม่ถูกต้อง' });
    if (date > todayLocal()) return res.status(400).json({ error: 'เลือกวันที่ในอนาคตไม่ได้' });
    // a part is paid out the day it is used: staff may date it a few days back, older than that only a manager
    if (date < addDays(todayLocal(), -BACKDATE_DAYS) && roleRank(req.user.role) < roleRank('manager')) {
      return res.status(403).json({ error: `ตัดสต๊อกย้อนหลังได้ไม่เกิน ${BACKDATE_DAYS} วัน — เกินกว่านั้นให้ผู้จัดการเป็นผู้ตัด` });
    }
    if (date === todayLocal()) movedAt = null;
  }

  let conn;
  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();

    const resolved = await resolveCar(conn, body, note, req.shopId);
    if (resolved.error) {
      await conn.rollback();
      return res.status(resolved.status).json({ error: resolved.error });
    }
    // a part kept for another car (อะไหล่ของรถ) is not paid out to this one unless a manager says so
    const overriding = body.override_reservation === true && roleRank(req.user.role) >= roleRank('manager');
    if (!overriding && (await getPartsSettings(conn, req.shopId)).enabled) {
      const conflict = await reservationConflict(conn, req.shopId, { itemId, lines, jobId: resolved.car.jobId ?? null });
      if (conflict) {
        await conn.rollback();
        const where = conflict.position_label ? ` (${conflict.position_label})` : '';
        return res.status(409).json({
          code: 'RESERVED',
          error: `อะไหล่นี้${where} กันไว้ให้ ${conflict.cars.join(', ')} แล้ว เหลือให้เบิกได้ ${conflict.free} ชิ้น — ถ้าจะใช้กับคันนี้จริง ให้ผู้จัดการเป็นผู้ยืนยัน`,
          free: conflict.free,
          cars: conflict.cars,
        });
      }
    }
    const taken = await deductStock(conn, {
      itemId, lines, note, vehicleModel: vehicleModel || resolved.vehicleModel, movedAt, car: resolved.car,
      userId: req.user.id, shopId: req.shopId,
    });
    if (taken.error) {
      await conn.rollback();
      return res.status(taken.status).json({ error: taken.error });
    }
    await conn.commit();

    emitStockEvent('stock:item-updated', { shopId: req.shopId, entityType: 'stock_item', entityId: itemId, actorId: req.user.id });
    emitStockTxEvent('stock:tx-created', { shopId: req.shopId, txType: 'OUT', entityType: 'stock_item', entityId: itemId, actorId: req.user.id });
    res.status(201).json({ success: true, movement_ids: taken.movementIds, items: taken.items, stock_qty: taken.total });
  } catch (err) {
    if (conn) await conn.rollback().catch(() => {});
    console.error('Error deducting stock item:', err);
    res.status(500).json({ error: 'ตัดสต๊อกไม่สำเร็จ' });
  } finally {
    if (conn) conn.release();
  }
});

// ยกเลิกรายการตัดสต๊อก (ตัดผิด) — คืนยอดให้ตำแหน่งนั้น แถวเดิมไม่ลบ แค่ตีตรา voided_at และเพิ่มแถว
// ปรับยอดให้ประวัติของชิ้นนั้นเดินต่อเนื่อง ย้อนซ้ำไม่ได้
router.delete('/movements/:id', async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ error: 'ข้อมูลไม่ถูกต้อง' });
  let conn;
  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();
    const [[mv]] = await conn.execute(
      `SELECT m.id, m.item_id, m.position, m.qty_before, m.qty_after, m.user_id,
              m.created_at >= NOW() - INTERVAL ${UNDO_MINUTES} MINUTE AS recent
       FROM stock_item_movements m JOIN stock_items i ON i.id = m.item_id
       WHERE m.id = ? AND i.shop_id = ? AND m.reason = 'deduct' AND m.voided_at IS NULL FOR UPDATE`,
      [id, req.shopId]
    );
    if (!mv) {
      await conn.rollback();
      return res.status(404).json({ error: 'ไม่พบรายการนี้ (อาจถูกยกเลิกไปแล้ว)' });
    }
    const ownRecent = mv.user_id === req.user.id && Number(mv.recent) === 1;
    if (roleRank(req.user.role) < roleRank('manager') && !ownRecent) {
      await conn.rollback();
      return res.status(403).json({
        error: `ยกเลิกเองได้เฉพาะรายการที่คุณจ่ายออกภายใน ${UNDO_MINUTES} นาที — เกินนั้นให้ผู้จัดการยกเลิกให้`,
      });
    }
    const [[item]] = await conn.execute('SELECT id, description, stock_qty FROM stock_items WHERE id = ? AND shop_id = ? FOR UPDATE', [mv.item_id, req.shopId]);
    if (!item) {
      await conn.rollback();
      return res.status(404).json({ error: 'ไม่พบรายการในสต๊อกรวม' });
    }
    const restored = mv.qty_before - mv.qty_after;
    let current = item.stock_qty;
    if (mv.position) {
      const [[row]] = await conn.execute(
        'SELECT qty FROM stock_item_positions WHERE item_id = ? AND position = ? FOR UPDATE',
        [mv.item_id, mv.position]
      );
      if (!row) {
        await conn.rollback();
        return res.status(400).json({ error: 'ตำแหน่งนี้ไม่มีในรายการแล้ว คืนสต๊อกไม่ได้' });
      }
      current = row.qty;
    }
    const next = current + restored;
    if (next > MAX_QTY) {
      await conn.rollback();
      return res.status(400).json({ error: 'ยอดรวมสูงเกินไป คืนสต๊อกไม่ได้' });
    }
    let total = next;
    if (mv.position) {
      await conn.execute('UPDATE stock_item_positions SET qty = ? WHERE item_id = ? AND position = ?', [next, mv.item_id, mv.position]);
      const [[sum]] = await conn.execute(
        'SELECT COALESCE(SUM(qty), 0) AS total FROM stock_item_positions WHERE item_id = ?',
        [mv.item_id]
      );
      total = Number(sum.total);
    }
    await conn.execute('UPDATE stock_items SET stock_qty = ? WHERE id = ? AND shop_id = ?', [total, mv.item_id, req.shopId]);
    await conn.execute('UPDATE stock_item_movements SET voided_at = NOW() WHERE id = ?', [id]);
    await conn.execute(
      `INSERT INTO stock_item_movements (item_id, qty_before, qty_after, reason, position, note, user_id)
       VALUES (?, ?, ?, 'adjust', ?, 'ยกเลิกการตัดสต๊อก (คืนยอด)', ?)`,
      [mv.item_id, current, next, mv.position, req.user.id]
    );
    await conn.commit();
    emitStockEvent('stock:item-updated', { shopId: req.shopId, entityType: 'stock_item', entityId: mv.item_id, actorId: req.user.id });
    emitStockTxEvent('stock:tx-deleted', { shopId: req.shopId, txType: 'OUT', entityType: 'stock_item', entityId: mv.item_id, actorId: req.user.id });
    res.json({ success: true, stock_qty: total });
  } catch (err) {
    if (conn) await conn.rollback().catch(() => {});
    console.error('Error voiding stock deduction:', err);
    res.status(500).json({ error: 'ยกเลิกรายการไม่สำเร็จ' });
  } finally {
    if (conn) conn.release();
  }
});

module.exports = router;
