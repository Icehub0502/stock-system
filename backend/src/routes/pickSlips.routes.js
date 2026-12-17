// ใบเบิกอะไหล่ (pick slips), mounted at /api/pick-slips. See db/stockControlSchema.js for the tables.
//
// The office prints a slip for a car and hands it to the stockman: the parts of its bill that are on the shelf and kept
// for it (อะไหล่ของรถ, states "in stock" and "arrived"), less what an open slip of the car already lists, sorted by shelf
// (stock_items.location). The same slip is on the stockman's phone (ใบที่รอหยิบ); the QR on the paper opens it too.
// Every part scanned is paid out to the car (a deduction with the job, so the part becomes "paid out" on the car), and
// the slip becomes partial, then done. The office (or a manager) scans in the stockman's place when he is away.
//
//   GET  /                 open slips first (?job_id= one car's slips)
//   POST /                 { job_id } issue a slip                                  office and above
//   GET  /:id              the slip, its lines and its QR
//   POST /:id/pick         { item_id, position, qty } pay one line's part out          stockman, office and above
//   POST /:id/cancel       what was paid out stays paid out                           office and above
const express = require('express');
const QRCode = require('qrcode');
const pool = require('../db/pool');
const { authenticate, requireRole } = require('../middleware/auth');
const { emitStockEvent, emitStockTxEvent } = require('../realtime');
const { positionLabel } = require('../utils/stockPositions');
const { deductStock } = require('../utils/stockDeduct');
const { unitLabel } = require('../utils/stockUnit');
const { getPartsSettings, loadPartStates, slipReadyLines } = require('../utils/jobParts');

const router = express.Router();
router.use(authenticate);

const STATUS_LABEL = { open: 'รอหยิบ', partial: 'หยิบไปบางส่วน', done: 'จ่ายครบแล้ว', cancelled: 'ยกเลิก' };
const MAX_QTY = 1000;

function parseId(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function thaiToday() {
  return new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10);
}

function carText(r) {
  return [r.queue_no ? `คิว ${r.queue_no}` : null, [r.license_plate, r.province].filter(Boolean).join(' ')].filter(Boolean).join(' · ');
}

async function loadSlip(db, id, shopId, { lock = false } = {}) {
  const [[slip]] = await db.execute(
    `SELECT s.id, s.slip_no, s.job_id, s.status, s.issued_at, s.closed_at, u.full_name AS issued_by_name,
            j.queue_no, j.job_date, v.license_plate, v.province, v.brand, v.model, v.year, q.quotation_no
     FROM pick_slips s
     JOIN jobs j ON j.id = s.job_id AND j.shop_id = s.shop_id
     LEFT JOIN vehicles v ON v.id = j.vehicle_id
     LEFT JOIN quotations q ON q.id = j.quotation_id AND q.shop_id = j.shop_id
     LEFT JOIN users u ON u.id = s.issued_by
     WHERE s.id = ? AND s.shop_id = ?${lock ? ' FOR UPDATE' : ''}`,
    [id, shopId]
  );
  return slip || null;
}

// tenant-ok: the slip was loaded for the shop first; items are joined back through i.shop_id
async function loadLines(db, slipId, shopId) {
  const [rows] = await db.execute(
    `SELECT l.id, l.item_id, l.position, l.qty, l.picked_qty, i.description, i.has_sides, i.count_unit, i.oem_code, i.location,
            COALESCE(p.oem_code, i.oem_code) AS code, c.name AS category_name
     FROM pick_slip_lines l
     JOIN stock_items i ON i.id = l.item_id AND i.shop_id = ?
     JOIN stock_categories c ON c.id = i.category_id
     LEFT JOIN stock_item_positions p ON p.item_id = l.item_id AND p.position = l.position
     WHERE l.slip_id = ?
     ORDER BY i.location IS NULL, i.location, c.name, i.oem_code, l.position`,
    [shopId, slipId]
  );
  // the stockman reads one line per code and side: rows of the same part (the left and right rows of a bill's "L+R"
  // picked with one code) are added up. Paying out goes by item and position, not by line, so this is display only.
  const lines = [];
  for (const r of rows) {
    const same = lines.find((l) => l.item_id === r.item_id && l.position === r.position);
    if (same) {
      same.qty += r.qty;
      same.picked_qty += r.picked_qty;
      same.left = same.qty - same.picked_qty;
      continue;
    }
    lines.push({
      id: r.id,
      item_id: r.item_id,
      position: r.position,
      position_label: positionLabel(r.position),
      qty: r.qty,
      picked_qty: r.picked_qty,
      left: r.qty - r.picked_qty,
      code: r.code,
      // codes a scan may read for this line: the position's own code and the item's
      codes: [...new Set([r.code, r.oem_code].filter(Boolean))],
      description: r.description,
      unit: unitLabel(r),
      category_name: r.category_name,
      location: r.location,
    });
  }
  return lines;
}

function shapeSlip(s) {
  return {
    id: s.id,
    slip_no: s.slip_no,
    job_id: s.job_id,
    status: s.status,
    status_label: STATUS_LABEL[s.status],
    issued_at: s.issued_at,
    issued_by_name: s.issued_by_name,
    closed_at: s.closed_at,
    quotation_no: s.quotation_no,
    car: {
      queue_no: s.queue_no,
      job_date: s.job_date ? String(s.job_date).slice(0, 10) : null,
      plate: [s.license_plate, s.province].filter(Boolean).join(' '),
      vehicle: [s.brand, s.model, s.year ? `ปี ${s.year}` : null].filter(Boolean).join(' '),
      text: carText(s),
    },
  };
}

router.get('/', async (req, res) => {
  const jobId = req.query.job_id ? parseId(req.query.job_id) : null;
  if (req.query.job_id && !jobId) return res.status(400).json({ error: 'ข้อมูลไม่ถูกต้อง' });
  try {
    const [rows] = await pool.execute(
      `SELECT s.id, s.slip_no, s.job_id, s.status, s.issued_at, s.closed_at, u.full_name AS issued_by_name,
              j.queue_no, j.job_date, v.license_plate, v.province, v.brand, v.model, v.year, NULL AS quotation_no,
              (SELECT COALESCE(SUM(l.qty), 0) FROM pick_slip_lines l WHERE l.slip_id = s.id) AS qty,
              (SELECT COALESCE(SUM(l.picked_qty), 0) FROM pick_slip_lines l WHERE l.slip_id = s.id) AS picked
       FROM pick_slips s
       JOIN jobs j ON j.id = s.job_id AND j.shop_id = s.shop_id
       LEFT JOIN vehicles v ON v.id = j.vehicle_id
       LEFT JOIN users u ON u.id = s.issued_by
       WHERE s.shop_id = ? ${jobId ? 'AND s.job_id = ?' : "AND (s.status IN ('open', 'partial') OR s.issued_at >= NOW() - INTERVAL 3 DAY)"}
       ORDER BY FIELD(s.status, 'open', 'partial', 'done', 'cancelled'), s.id DESC
       LIMIT 100`,
      jobId ? [req.shopId, jobId] : [req.shopId]
    );
    res.json({ success: true, data: rows.map((r) => ({ ...shapeSlip(r), qty: Number(r.qty), picked: Number(r.picked) })) });
  } catch (err) {
    console.error('Error loading pick slips:', err);
    res.status(500).json({ error: 'โหลดใบหยิบไม่สำเร็จ' });
  }
});

router.post('/', requireRole('office'), async (req, res) => {
  const jobId = parseId(req.body?.job_id);
  if (!jobId) return res.status(400).json({ error: 'ข้อมูลไม่ถูกต้อง' });
  let conn;
  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();
    if (!(await getPartsSettings(conn, req.shopId)).enabled) {
      await conn.rollback();
      return res.status(403).json({ error: 'ระบบอะไหล่ของรถยังไม่เปิดใช้ที่สาขานี้' });
    }
    // one slip at a time per car: two people pressing at once do not list the same parts twice
    const [[job]] = await conn.execute('SELECT id FROM jobs WHERE id = ? AND shop_id = ? FOR UPDATE', [jobId, req.shopId]);
    if (!job) {
      await conn.rollback();
      return res.status(404).json({ error: 'ไม่พบงานนี้' });
    }
    const rows = await loadPartStates(conn, req.shopId, { jobIds: [jobId] });
    const lines = await slipReadyLines(conn, req.shopId, jobId, rows);
    if (lines.length === 0) {
      await conn.rollback();
      return res.status(400).json({ error: 'ไม่มีอะไหล่ที่พร้อมให้หยิบ (ยังไม่มีรหัส ของยังไม่มา หรืออยู่ในใบที่พิมพ์ไปแล้ว)' });
    }
    const day = thaiToday().slice(2).replace(/-/g, '');
    const prefix = `PK${day}-`;
    const [[last]] = await conn.execute(
      'SELECT slip_no FROM pick_slips WHERE shop_id = ? AND slip_no LIKE ? ORDER BY slip_no DESC LIMIT 1 FOR UPDATE',
      [req.shopId, `${prefix}%`]
    );
    const next = last ? Number(last.slip_no.slice(prefix.length)) + 1 : 1;
    const slipNo = `${prefix}${String(next).padStart(3, '0')}`;
    const [ins] = await conn.execute(
      'INSERT INTO pick_slips (shop_id, slip_no, job_id, issued_by) VALUES (?, ?, ?, ?)',
      [req.shopId, slipNo, jobId, req.user.id]
    );
    for (const { row, qty } of lines) {
      await conn.execute(
        'INSERT INTO pick_slip_lines (slip_id, job_part_id, item_id, position, qty) VALUES (?, ?, ?, ?, ?)',
        [ins.insertId, row.id, row.item_id, row.position, qty]
      );
    }
    await conn.commit();
    res.status(201).json({ success: true, id: ins.insertId, slip_no: slipNo });
  } catch (err) {
    if (conn) await conn.rollback().catch(() => {});
    console.error('Error issuing a pick slip:', err);
    res.status(500).json({ error: 'พิมพ์ใบหยิบไม่สำเร็จ' });
  } finally {
    if (conn) conn.release();
  }
});

// what the slip's car still waits for, in the stockman's words
const WAITING_LABEL = { pick_code: 'ออฟฟิศยังไม่เลือกรหัส', to_order: 'ยังไม่มีของ รอสั่ง', ordered: 'สั่งแล้ว รอของ' };

router.get('/:id', async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ error: 'ข้อมูลไม่ถูกต้อง' });
  try {
    const slip = await loadSlip(pool, id, req.shopId);
    if (!slip) return res.status(404).json({ error: 'ไม่พบใบหยิบนี้' });
    const lines = await loadLines(pool, id, req.shopId);
    // the QR is the slip's own page: the scan page opens it, and so does a phone camera
    const proto = req.get('x-forwarded-proto') || req.protocol;
    const url = `${proto}://${req.get('host')}/pick-slips/${id}`;
    const qr = await QRCode.toDataURL(url, { margin: 1, width: 220 });
    // the car's parts not on the shelf yet, printed at the foot of the slip so the stockman knows they come later
    const waiting = (await loadPartStates(pool, req.shopId, { jobIds: [slip.job_id] }))
      .filter((r) => ['pick_code', 'to_order', 'ordered'].includes(r.state))
      .map((r) => ({ name: r.line_name, code: r.code || null, qty: r.short || r.qty, unit: unitLabel({ ...r, description: r.item_description }), state_label: WAITING_LABEL[r.state] }));
    res.json({ success: true, data: { ...shapeSlip(slip), lines, qr, url, waiting } });
  } catch (err) {
    console.error('Error loading a pick slip:', err);
    res.status(500).json({ error: 'โหลดใบหยิบไม่สำเร็จ' });
  }
});

router.post('/:id/pick', requireRole('office'), async (req, res) => {
  const id = parseId(req.params.id);
  const itemId = parseId(req.body?.item_id);
  const position = req.body?.position ?? null;
  const qty = req.body?.qty === undefined ? 1 : Number(req.body.qty);
  if (!id || !itemId || (position !== null && typeof position !== 'string') || !Number.isInteger(qty) || qty < 1 || qty > MAX_QTY) {
    return res.status(400).json({ error: 'ข้อมูลไม่ถูกต้อง' });
  }
  let conn;
  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();
    const slip = await loadSlip(conn, id, req.shopId, { lock: true });
    if (!slip) {
      await conn.rollback();
      return res.status(404).json({ error: 'ไม่พบใบหยิบนี้' });
    }
    if (!['open', 'partial'].includes(slip.status)) {
      await conn.rollback();
      return res.status(409).json({ error: `ใบหยิบนี้${STATUS_LABEL[slip.status]}แล้ว` });
    }
    // the slip may list one part on several lines (a bill's left row and right row picked with one code)
    const [openLines] = await conn.execute(
      `SELECT id, qty, picked_qty FROM pick_slip_lines
       WHERE slip_id = ? AND item_id = ? AND position <=> ? AND picked_qty < qty
       ORDER BY id FOR UPDATE`,
      [id, itemId, position]
    );
    if (openLines.length === 0) {
      await conn.rollback();
      return res.status(400).json({ error: 'อะไหล่นี้ไม่อยู่ในใบหยิบนี้ (หรือหยิบครบแล้ว) ระบบไม่ได้ตัดสต๊อก — ตรวจรหัสและข้างซ้าย/ขวาอีกครั้ง' });
    }
    const wanted = openLines.reduce((s, l) => s + l.qty - l.picked_qty, 0);
    if (qty > wanted) {
      await conn.rollback();
      return res.status(400).json({ error: `ใบหยิบต้องการอีก ${wanted} ชิ้น` });
    }
    const vehicleModel = [slip.brand, slip.model].filter(Boolean).join(' ').slice(0, 150) || null;
    const taken = await deductStock(conn, {
      itemId,
      lines: [{ position, qty }],
      note: `ใบหยิบ ${slip.slip_no}`,
      vehicleModel,
      car: { jobId: slip.job_id, plate: [slip.license_plate, slip.province].filter(Boolean).join(' ').slice(0, 60) || null },
      userId: req.user.id,
      shopId: req.shopId,
    });
    if (taken.error) {
      await conn.rollback();
      return res.status(taken.status).json({ error: taken.error });
    }
    await conn.query('UPDATE stock_item_movements SET pick_slip_id = ? WHERE id IN (?)', [id, taken.movementIds]);
    let toMark = qty;
    for (const l of openLines) {
      if (toMark === 0) break;
      const n = Math.min(toMark, l.qty - l.picked_qty);
      await conn.execute('UPDATE pick_slip_lines SET picked_qty = picked_qty + ? WHERE id = ?', [n, l.id]);
      toMark -= n;
    }
    const [[left]] = await conn.execute('SELECT COALESCE(SUM(qty - picked_qty), 0) AS n FROM pick_slip_lines WHERE slip_id = ?', [id]);
    const done = Number(left.n) === 0;
    await conn.execute(
      `UPDATE pick_slips SET status = ?, closed_at = ${done ? 'NOW()' : 'NULL'} WHERE id = ? AND shop_id = ?`,
      [done ? 'done' : 'partial', id, req.shopId]
    );
    await conn.commit();
    emitStockEvent('stock:item-updated', { shopId: req.shopId, entityType: 'stock_item', entityId: itemId, actorId: req.user.id });
    emitStockTxEvent('stock:tx-created', { shopId: req.shopId, txType: 'OUT', entityType: 'stock_item', entityId: itemId, actorId: req.user.id });
    res.json({ success: true, status: done ? 'done' : 'partial', left: Number(left.n), movement_ids: taken.movementIds });
  } catch (err) {
    if (conn) await conn.rollback().catch(() => {});
    console.error('Error paying out a pick slip line:', err);
    res.status(500).json({ error: 'ตัดสต๊อกตามใบหยิบไม่สำเร็จ' });
  } finally {
    if (conn) conn.release();
  }
});

router.post('/:id/cancel', requireRole('office'), async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ error: 'ข้อมูลไม่ถูกต้อง' });
  try {
    const [result] = await pool.execute(
      "UPDATE pick_slips SET status = 'cancelled', closed_at = NOW() WHERE id = ? AND shop_id = ? AND status IN ('open', 'partial')",
      [id, req.shopId]
    );
    if (result.affectedRows === 0) return res.status(409).json({ error: 'ยกเลิกไม่ได้ (ไม่พบใบหยิบ หรือปิดไปแล้ว)' });
    res.json({ success: true });
  } catch (err) {
    console.error('Error cancelling a pick slip:', err);
    res.status(500).json({ error: 'ยกเลิกใบหยิบไม่สำเร็จ' });
  }
});

module.exports = router;
