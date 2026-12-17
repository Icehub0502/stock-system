// อะไหล่ของรถ / รายการสั่งอะไหล่, mounted at /api/job-parts. See utils/jobParts.js for how a bill becomes parts and
// how each part's state is worked out. Switched on per branch (GET/PUT /settings); while it is off nothing is
// created and the pages say so.
//
//   GET   /settings              { enabled, buyer_name }
//   PUT   /settings              manager and above
//   GET   /job/:jobId            the parts of a car (brought in line with its approved bill first)
//   GET   /rows/:id/candidates   stock items to pick for a part (?q= searches every category)
//   POST  /rows/:id/pick         { item_id, positions: { left: 1, ... } | qty, remember_fitment }   office and above
//   POST  /rows/:id/unpick       office and above
//   PATCH /rows/:id              { supplier_id, not_needed, order_without_code, note }   office and above
//   GET   /orders                what to order, grouped by supplier, with the message to send each one
//   GET   /summary               the counts on the home page: suppliers to order from, slips waiting, cars to print
//   POST  /orders/mark           { row_ids, status: 'ordered' | 'arrived' | 'to_order', supplier_id }   office and above
const express = require('express');
const pool = require('../db/pool');
const { authenticate, requireRole, requireManager } = require('../middleware/auth');
const { positionsFor, positionLabel } = require('../utils/stockPositions');
const { loadBillsForJobs } = require('../utils/stockOutReport');
const {
  getPartsSettings, syncJobParts, loadPartStates, suggestSuppliers, rankCandidates, suggestPositions,
  buildOrderMessage, noSupplierNotice, openJobSql, OPEN_JOB_STATUSES, loadPartCategories, beforeStart, slipReadyLines,
  carOf, carLabel, fits, loadCategoryItems, matchRows, choicesOf, pickRow, fitmentToLearn, otherCarOf,
  isPairItem, sideName,
} = require('../utils/jobParts');

const router = express.Router();
router.use(authenticate);

const MAX_QTY = 1000;

function parseId(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

const OFF_MESSAGE = 'ระบบอะไหล่ของรถยังไม่เปิดใช้ที่สาขานี้';

async function requireEnabled(req, res, next) {
  try {
    const settings = await getPartsSettings(pool, req.shopId);
    if (!settings.enabled) return res.status(403).json({ error: OFF_MESSAGE });
    req.partsSettings = settings;
    return next();
  } catch (err) {
    console.error('Error reading parts settings:', err);
    return res.status(500).json({ error: 'โหลดการตั้งค่าไม่สำเร็จ' });
  }
}

// Brings the parts of these jobs (all open jobs of the branch when jobIds is null) in line with their bills
async function sync(shopId, jobIds = null) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [jobs] = await conn.query(
      `SELECT j.id, j.customer_id, j.vehicle_id, DATE_FORMAT(j.job_date, '%Y-%m-%d') AS job_date, j.quotation_id, j.claim_id,
              v.brand, v.model, v.year
       FROM jobs j LEFT JOIN vehicles v ON v.id = j.vehicle_id
       WHERE j.shop_id = ? AND ${jobIds ? 'j.id IN (?)' : openJobSql()} ORDER BY j.id FOR UPDATE`,
      jobIds ? [shopId, jobIds] : [shopId, ...OPEN_JOB_STATUSES]
    );
    if (jobs.length > 0) {
      const bills = await loadBillsForJobs(shopId, jobs);
      await syncJobParts(conn, shopId, jobs, bills, await loadPartCategories(conn, shopId));
    }
    await conn.commit();
    return jobs;
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

// A part the stock cannot cover reads "Pre-Order | <supplier>" (the owner's wording), or "Pre-Order | หาร้านอะไหล่"
// when nobody knows yet where to order it from
const NO_SUPPLIER_LABEL = 'หาร้านอะไหล่';
function stateLabel(r, supplier) {
  if (r.state !== 'to_order' && r.state !== 'ordered') return r.state_label;
  const label = `Pre-Order | ${supplier.supplier_name || NO_SUPPLIER_LABEL}`;
  return r.state === 'ordered' ? `${label} · สั่งแล้ว รอของ` : label;
}

function shapeRow(r, supplier, { showCost }) {
  return {
    id: r.id,
    job_id: r.job_id,
    line_name: r.line_name,
    category_id: r.category_id,
    category_name: r.category_name,
    item_id: r.item_id,
    item_description: r.item_description,
    shelf: r.shelf || null,
    code: r.code,
    position: r.position,
    position_label: r.position_label,
    qty: r.qty,
    state: r.state,
    state_label: stateLabel(r, supplier),
    used: r.used,
    covered: r.covered,
    short: r.short,
    stock_now: r.stock_now,
    off_bill: Boolean(r.off_bill),
    order_without_code: Boolean(r.order_without_code),
    order_status: r.order_status,
    ordered_at: r.ordered_at,
    ordered_by_name: r.ordered_by_name,
    arrived_at: r.arrived_at,
    note: r.note,
    // the system picked the code (or found nothing in the stock for the car)
    auto_picked: Boolean(r.auto_picked),
    // one pair item (one piece = left + right) stands for the left and the right line of the bill
    pair: Boolean(r.covers_key),
    // a ball joint / bushing that comes with the wing arm on the bill
    with_arm: Number(r.with_arm) === 1,
    car: {
      queue_no: r.queue_no,
      job_date: r.job_date ? String(r.job_date instanceof Date ? r.job_date.toISOString() : r.job_date).slice(0, 10) : null,
      plate: [r.license_plate, r.province].filter(Boolean).join(' '),
      vehicle: [r.brand, r.model, r.year ? `ปี ${r.year}` : null].filter(Boolean).join(' '),
    },
    supplier_id: supplier.supplier_id,
    supplier_name: supplier.supplier_name,
    supplier_source: supplier.supplier_source,
    last_buy: showCost ? supplier.last_buy : (supplier.last_buy ? { ...supplier.last_buy, unit_cost: null } : null),
  };
}

async function shapeRows(shopId, rows, user) {
  const suppliers = await suggestSuppliers(pool, shopId, rows);
  const showCost = user.role !== 'sales';
  return rows.map((r, i) => shapeRow(r, suppliers[i], { showCost }));
}

// The shaped rows still to order, one group per suggested supplier (the parts nobody knows where to order last), each
// with the message to paste in that supplier's LINE chat. Used by the order page (every open car) and a car's own box.
async function orderGroups(shopId, shapedRows) {
  const [[shop]] = await pool.execute('SELECT name FROM shops WHERE id = ?', [shopId]);
  const groups = new Map();
  for (const r of shapedRows.filter((x) => x.state === 'to_order')) {
    const key = r.supplier_id || 0;
    if (!groups.has(key)) groups.set(key, { supplier_id: r.supplier_id, supplier_name: r.supplier_name, rows: [] });
    groups.get(key).rows.push(r);
  }
  return [...groups.values()]
    .sort((a, b) => (a.supplier_id ? 0 : 1) - (b.supplier_id ? 0 : 1) || String(a.supplier_name).localeCompare(String(b.supplier_name), 'th'))
    .map((g) => ({
      ...g,
      message: g.supplier_id ? buildOrderMessage({ shopName: shop?.name || 'ร้าน', supplierName: g.supplier_name, rows: g.rows }) : null,
    }));
}

router.get('/settings', async (req, res) => {
  try {
    res.json({ success: true, data: await getPartsSettings(pool, req.shopId) });
  } catch (err) {
    console.error('Error loading parts settings:', err);
    res.status(500).json({ error: 'โหลดการตั้งค่าไม่สำเร็จ' });
  }
});

router.put('/settings', requireManager, async (req, res) => {
  const body = req.body || {};
  if (body.enabled !== undefined && typeof body.enabled !== 'boolean') return res.status(400).json({ error: 'ข้อมูลไม่ถูกต้อง' });
  const buyer = body.buyer_name === undefined ? undefined : String(body.buyer_name ?? '').replace(/\s+/g, ' ').trim().slice(0, 100);
  try {
    const write = (key, value) => pool.execute(
      'INSERT INTO app_settings (shop_id, `key`, value) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE value = VALUES(value)',
      [req.shopId, key, value]
    );
    if (body.enabled !== undefined) {
      const before = await getPartsSettings(pool, req.shopId);
      await write('parts_tracking', body.enabled ? '1' : '0');
      // switched on: the cars from today on are tracked, the ones already on the board are left as they were
      if (body.enabled && !before.enabled && !before.since) {
        await write('parts_since', new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10));
      }
    }
    if (buyer !== undefined) await write('parts_buyer_name', buyer);
    res.json({ success: true, data: await getPartsSettings(pool, req.shopId) });
  } catch (err) {
    console.error('Error saving parts settings:', err);
    res.status(500).json({ error: 'บันทึกการตั้งค่าไม่สำเร็จ' });
  }
});

router.get('/job/:jobId', async (req, res) => {
  const jobId = parseId(req.params.jobId);
  if (!jobId) return res.status(400).json({ error: 'ข้อมูลไม่ถูกต้อง' });
  try {
    const settings = await getPartsSettings(pool, req.shopId);
    if (!settings.enabled) return res.json({ success: true, data: { enabled: false } });
    const [[job]] = await pool.execute('SELECT job_date FROM jobs WHERE id = ? AND shop_id = ?', [jobId, req.shopId]);
    if (!job) return res.status(404).json({ error: 'ไม่พบงานนี้' });
    // a car from before the branch started tracking its parts shows no parts box
    if (beforeStart(settings, job.job_date)) return res.json({ success: true, data: { enabled: false, before_start: true } });
    await sync(req.shopId, [jobId]);
    const rows = await loadPartStates(pool, req.shopId, { jobIds: [jobId] });
    const shaped = await shapeRows(req.shopId, rows, req.user);
    // the stock items that fit the car, as one-tap choices on the rows still to pick
    const toPick = rows.filter((r) => r.state === 'pick_code');
    if (toPick.length > 0) {
      const items = await loadCategoryItems(pool, req.shopId, [...new Set(toPick.map((r) => r.category_id))]);
      const matches = matchRows(toPick, items);
      for (const r of toPick) shaped.find((x) => x.id === r.id).choices = choicesOf(r, matches.get(r.id));
    }
    res.json({
      success: true,
      data: {
        enabled: true,
        buyer_name: settings.buyer_name,
        no_supplier_notice: noSupplierNotice(settings.buyer_name),
        car_label: rows.length > 0 ? carLabel(carOf(rows[0])) : '',
        rows: shaped,
        // this car's parts to order, one group per supplier with the message to copy
        order_groups: await orderGroups(req.shopId, shaped),
        // pieces a new pick slip would list now, and the car's slips still being picked
        ready_to_print: (await slipReadyLines(pool, req.shopId, jobId, rows)).reduce((sum, l) => sum + l.qty, 0),
        open_slips: await openSlipsOf(req.shopId, jobId),
      },
    });
  } catch (err) {
    console.error('Error loading the parts of a job:', err);
    res.status(500).json({ error: 'โหลดรายการอะไหล่ของรถไม่สำเร็จ' });
  }
});

async function openSlipsOf(shopId, jobId) {
  const [rows] = await pool.execute(
    `SELECT s.id, s.slip_no, s.status,
            (SELECT COALESCE(SUM(l.qty - l.picked_qty), 0) FROM pick_slip_lines l WHERE l.slip_id = s.id) AS left_qty
     FROM pick_slips s WHERE s.shop_id = ? AND s.job_id = ? AND s.status IN ('open', 'partial') ORDER BY s.id`,
    [shopId, jobId]
  );
  return rows.map((r) => ({ id: r.id, slip_no: r.slip_no, status: r.status, left: Number(r.left_qty) }));
}

async function loadRow(db, id, shopId, { lock = false } = {}) {
  const [[row]] = await db.execute(
    `SELECT jp.id, jp.job_id, jp.source_key, jp.line_name, jp.category_id, jp.item_id, jp.position, jp.qty,
            jp.order_status, jp.supplier_id, jp.sort_order, jp.covers_key, jp.with_arm, v.brand, v.model, v.year
     FROM job_parts jp
     JOIN jobs j ON j.id = jp.job_id AND j.shop_id = jp.shop_id
     LEFT JOIN vehicles v ON v.id = j.vehicle_id
     WHERE jp.id = ? AND jp.shop_id = ?${lock ? ' FOR UPDATE' : ''}`,
    [id, shopId]
  );
  return row || null;
}

router.get('/rows/:id/candidates', requireEnabled, async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ error: 'ข้อมูลไม่ถูกต้อง' });
  const q = String(req.query.q ?? '').trim().slice(0, 100);
  try {
    const row = await loadRow(pool, id, req.shopId);
    if (!row) return res.status(404).json({ error: 'ไม่พบรายการนี้' });
    if (!row.category_id && q.length < 2) return res.json({ success: true, data: [] });
    const like = `%${q}%`;
    const [items] = await pool.execute(
      `SELECT i.id, i.oem_code, i.description, i.stock_qty, i.has_sides, i.has_axles, i.has_levels, i.count_unit, c.name AS category_name
       FROM stock_items i JOIN stock_categories c ON c.id = i.category_id
       WHERE i.shop_id = ? AND i.is_active = 1
         AND ${q.length >= 2
    ? `(i.oem_code LIKE ? OR i.description LIKE ? OR EXISTS (SELECT 1 FROM stock_item_positions px WHERE px.item_id = i.id AND px.oem_code LIKE ?))`
    : 'i.category_id = ?'}
       LIMIT 400`,
      q.length >= 2 ? [req.shopId, like, like, like] : [req.shopId, row.category_id]
    );
    if (items.length === 0) return res.json({ success: true, data: [] });
    const ids = items.map((i) => i.id);
    const [positions] = await pool.query('SELECT item_id, position, qty, oem_code FROM stock_item_positions WHERE item_id IN (?)', [ids]);
    const [fitments] = await pool.query('SELECT item_id, brand, model, year_from, year_to FROM stock_item_fitments WHERE item_id IN (?)', [ids]);
    const enriched = items.map((i) => ({ ...i, fitments: fitments.filter((f) => f.item_id === i.id) }));
    const ranked = rankCandidates(enriched, { brand: row.brand, model: row.model, year: row.year, text: row.line_name }).slice(0, 12);
    const car = carOf(row);
    res.json({
      success: true,
      car_label: carLabel(car),
      data: ranked.map((i) => {
        const slots = positionsFor(i.has_sides, i.has_axles, i.has_levels);
        return {
          item_id: i.id,
          code: i.oem_code,
          description: i.description,
          category_name: i.category_name,
          stock_qty: i.stock_qty,
          score: i.score,
          fits: Boolean(car.base) && i.fitments.some((f) => fits(f, car)),
          // the item's own record says it is for another car: picking it is a warning, not something to remember
          other_car: otherCarOf(i, car),
          // one piece is the left and the right
          pair: isPairItem(i),
          positions: slots.map((p) => {
            const pos = positions.find((x) => x.item_id === i.id && x.position === p);
            return { position: p, position_label: positionLabel(p), qty: pos ? pos.qty : 0, code: pos ? pos.oem_code : null };
          }),
          suggested: slots.length ? suggestPositions(i, row.line_name, row.qty) : null,
        };
      }),
    });
  } catch (err) {
    console.error('Error loading part candidates:', err);
    res.status(500).json({ error: 'โหลดรายการอะไหล่ในสต๊อกไม่สำเร็จ' });
  }
});

router.post('/rows/:id/pick', requireRole('office'), requireEnabled, async (req, res) => {
  const id = parseId(req.params.id);
  const itemId = parseId(req.body?.item_id);
  if (!id || !itemId) return res.status(400).json({ error: 'ข้อมูลไม่ถูกต้อง' });
  let conn;
  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();
    const row = await loadRow(conn, id, req.shopId, { lock: true });
    if (!row) {
      await conn.rollback();
      return res.status(404).json({ error: 'ไม่พบรายการนี้' });
    }
    if (row.item_id || ['ordered', 'arrived'].includes(row.order_status)) {
      await conn.rollback();
      return res.status(409).json({ error: 'รายการนี้เลือกรหัสหรือสั่งไปแล้ว' });
    }
    const [[item]] = await conn.execute(
      'SELECT id, category_id, description, has_sides, has_axles, has_levels, count_unit FROM stock_items WHERE id = ? AND shop_id = ? AND is_active = 1',
      [itemId, req.shopId]
    );
    if (!item) {
      await conn.rollback();
      return res.status(404).json({ error: 'ไม่พบอะไหล่นี้ในสต๊อก' });
    }
    const slots = positionsFor(item.has_sides, item.has_axles, item.has_levels);
    const take = [];
    if (slots.length > 0) {
      const given = req.body?.positions && typeof req.body.positions === 'object' ? req.body.positions : null;
      if (!given) {
        await conn.rollback();
        return res.status(400).json({ error: 'อะไหล่นี้แยกตำแหน่ง กรุณาระบุจำนวนของแต่ละตำแหน่ง' });
      }
      for (const [position, raw] of Object.entries(given)) {
        const qty = Number(raw);
        if (!slots.includes(position) || !Number.isInteger(qty) || qty < 0 || qty > MAX_QTY) {
          await conn.rollback();
          return res.status(400).json({ error: 'ตำแหน่งหรือจำนวนไม่ถูกต้อง' });
        }
        if (qty > 0) take.push([position, qty]);
      }
    } else {
      const qty = req.body?.qty === undefined ? row.qty : Number(req.body.qty);
      if (!Number.isInteger(qty) || qty < 1 || qty > MAX_QTY) {
        await conn.rollback();
        return res.status(400).json({ error: 'จำนวนไม่ถูกต้อง' });
      }
      take.push([null, qty]);
    }
    const total = take.reduce((s, [, q]) => s + q, 0);
    if (total === 0 || total > row.qty) {
      await conn.rollback();
      return res.status(400).json({ error: `จำนวนรวมต้องอยู่ระหว่าง 1 ถึง ${row.qty} ชิ้น` });
    }
    // what is left of the bill line stays to be picked (e.g. the rear shocks after the front ones)
    await pickRow(conn, req.shopId, row, item, take);
    // staff know this code fits the car although the stock does not list it: remembered, so next time it is picked by itself
    let learned = null;
    if (req.body?.remember_fitment === true) {
      const [fitments] = await conn.execute('SELECT brand, model, year_from, year_to FROM stock_item_fitments WHERE item_id = ?', [item.id]);
      learned = fitmentToLearn({ fitments }, row);
      if (learned) {
        await conn.execute(
          'INSERT INTO stock_item_fitments (item_id, brand, model, year_from, year_to) VALUES (?, ?, ?, ?, ?)',
          [item.id, learned.brand, learned.model, learned.year_from, learned.year_to]
        );
      }
    }
    await conn.commit();
    res.json({ success: true, learned });
  } catch (err) {
    if (conn) await conn.rollback().catch(() => {});
    console.error('Error picking a part code:', err);
    res.status(500).json({ error: 'เลือกรหัสอะไหล่ไม่สำเร็จ' });
  } finally {
    if (conn) conn.release();
  }
});

router.post('/rows/:id/unpick', requireRole('office'), requireEnabled, async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ error: 'ข้อมูลไม่ถูกต้อง' });
  let conn;
  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();
    const row = await loadRow(conn, id, req.shopId, { lock: true });
    if (!row || !row.item_id) {
      await conn.rollback();
      return res.status(404).json({ error: 'ไม่พบรายการนี้' });
    }
    if (['ordered', 'arrived'].includes(row.order_status)) {
      await conn.rollback();
      return res.status(409).json({ error: 'รายการนี้สั่งไปแล้ว — ยกเลิกการสั่งก่อนเปลี่ยนรหัส' });
    }
    // staff took the code back: the system does not fill this row again by itself (nor mark it as coming with an arm).
    // A pair row goes back to a left row and a right row.
    const lines = row.covers_key
      ? [[row.source_key, sideName(row.line_name, row.source_key), row.sort_order], [row.covers_key, sideName(row.line_name, row.covers_key), row.sort_order + 1]]
      : [[row.source_key, row.line_name, row.sort_order]];
    for (const [key, name, order] of lines) {
      const [[open]] = await conn.execute(
        `SELECT id, qty FROM job_parts WHERE shop_id = ? AND job_id = ? AND source_key = ? AND item_id IS NULL AND order_status IS NULL
         LIMIT 1 FOR UPDATE`,
        [req.shopId, row.job_id, key]
      );
      if (open) await conn.execute('UPDATE job_parts SET qty = ?, auto_tried = 1, with_arm = 2 WHERE id = ? AND shop_id = ?', [open.qty + row.qty, open.id, req.shopId]);
      else {
        await conn.execute(
          'INSERT INTO job_parts (shop_id, job_id, source_key, line_name, category_id, qty, sort_order, auto_tried, with_arm) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 2)',
          [req.shopId, row.job_id, key, name, row.category_id, row.qty, order]
        );
      }
    }
    await conn.execute('DELETE FROM job_parts WHERE id = ? AND shop_id = ?', [id, req.shopId]);
    await conn.commit();
    res.json({ success: true });
  } catch (err) {
    if (conn) await conn.rollback().catch(() => {});
    console.error('Error un-picking a part code:', err);
    res.status(500).json({ error: 'เปลี่ยนรหัสไม่สำเร็จ' });
  } finally {
    if (conn) conn.release();
  }
});

router.patch('/rows/:id', requireRole('office'), requireEnabled, async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ error: 'ข้อมูลไม่ถูกต้อง' });
  const body = req.body || {};
  const sets = [];
  const params = [];
  try {
    const row = await loadRow(pool, id, req.shopId);
    if (!row) return res.status(404).json({ error: 'ไม่พบรายการนี้' });
    if (body.supplier_id !== undefined) {
      const supplierId = body.supplier_id === null ? null : parseId(body.supplier_id);
      if (body.supplier_id !== null && !supplierId) return res.status(400).json({ error: 'ร้านไม่ถูกต้อง' });
      if (supplierId) {
        const [[s]] = await pool.execute('SELECT id FROM suppliers WHERE id = ? AND shop_id = ?', [supplierId, req.shopId]);
        if (!s) return res.status(404).json({ error: 'ไม่พบร้านอะไหล่นี้' });
      }
      sets.push('supplier_id = ?');
      params.push(supplierId);
    }
    if (body.not_needed !== undefined) {
      if (typeof body.not_needed !== 'boolean') return res.status(400).json({ error: 'ข้อมูลไม่ถูกต้อง' });
      if (['ordered', 'arrived'].includes(row.order_status)) return res.status(409).json({ error: 'รายการนี้สั่งไปแล้ว — ยกเลิกการสั่งก่อน' });
      sets.push('order_status = ?');
      params.push(body.not_needed ? 'not_needed' : null);
      // a ball joint / bushing staff want after all although the arm is on the bill: it stays theirs to pick or order
      if (!body.not_needed && Number(row.with_arm) === 1) sets.push('with_arm = 2');
    }
    if (body.order_without_code !== undefined) {
      if (typeof body.order_without_code !== 'boolean') return res.status(400).json({ error: 'ข้อมูลไม่ถูกต้อง' });
      sets.push('order_without_code = ?', 'auto_picked = 0', 'auto_tried = 1');
      params.push(body.order_without_code ? 1 : 0);
    }
    if (body.note !== undefined) {
      sets.push('note = ?');
      params.push(String(body.note ?? '').trim().slice(0, 255) || null);
    }
    if (sets.length === 0) return res.status(400).json({ error: 'ไม่มีข้อมูลที่จะแก้ไข' });
    await pool.execute(`UPDATE job_parts SET ${sets.join(', ')} WHERE id = ? AND shop_id = ?`, [...params, id, req.shopId]);
    res.json({ success: true });
  } catch (err) {
    console.error('Error updating a job part:', err);
    res.status(500).json({ error: 'บันทึกไม่สำเร็จ' });
  }
});

router.get('/orders', requireEnabled, async (req, res) => {
  try {
    await sync(req.shopId);
    const rows = await shapeRows(req.shopId, await loadPartStates(pool, req.shopId), req.user);
    res.json({
      success: true,
      data: {
        buyer_name: req.partsSettings.buyer_name,
        no_supplier_notice: noSupplierNotice(req.partsSettings.buyer_name),
        groups: await orderGroups(req.shopId, rows),
        pick_code: rows.filter((r) => r.state === 'pick_code'),
        ordered: rows.filter((r) => r.state === 'ordered'),
        arrived: rows.filter((r) => r.state === 'arrived'),
      },
    });
  } catch (err) {
    console.error('Error loading the order list:', err);
    res.status(500).json({ error: 'โหลดรายการสั่งอะไหล่ไม่สำเร็จ' });
  }
});

// The home page's three counts: how many suppliers there is something to order from (the parts nobody knows where to
// order count as one), the pick slips waiting for the stockman, and the cars with parts on the shelf for them that no
// slip lists yet. The open cars are brought in line with their bills first, as on the order page, so a bill approved a
// minute ago is counted.
router.get('/summary', async (req, res) => {
  try {
    const settings = await getPartsSettings(pool, req.shopId);
    if (!settings.enabled) return res.json({ success: true, data: { enabled: false } });
    await sync(req.shopId);
    const states = await loadPartStates(pool, req.shopId);
    const toOrder = states.filter((r) => r.state === 'to_order');
    const suppliers = await suggestSuppliers(pool, req.shopId, toOrder);
    const [[slips]] = await pool.execute(
      "SELECT COUNT(*) AS n FROM pick_slips WHERE shop_id = ? AND status IN ('open', 'partial')",
      [req.shopId]
    );
    const printCars = [];
    for (const jobId of [...new Set(states.filter((r) => ['in_stock', 'arrived'].includes(r.state)).map((r) => r.job_id))]) {
      const own = states.filter((r) => r.job_id === jobId);
      if ((await slipReadyLines(pool, req.shopId, jobId, own)).length > 0) {
        const r = own[0];
        printCars.push({
          job_id: jobId,
          car: [r.queue_no ? `คิว ${r.queue_no}` : null, [r.license_plate, r.province].filter(Boolean).join(' ')].filter(Boolean).join(' · '),
        });
      }
    }
    res.json({
      success: true,
      data: {
        enabled: true,
        order_suppliers: new Set(suppliers.map((s) => s.supplier_id || 0)).size,
        order_parts: toOrder.length,
        slips_waiting: Number(slips.n),
        cars_to_print: printCars.length,
        print_cars: printCars,
      },
    });
  } catch (err) {
    console.error('Error loading the parts summary:', err);
    res.status(500).json({ error: 'โหลดสรุปอะไหล่ไม่สำเร็จ' });
  }
});

router.post('/orders/mark', requireRole('office'), requireEnabled, async (req, res) => {
  const ids = Array.isArray(req.body?.row_ids) ? req.body.row_ids.map(parseId) : [];
  const status = req.body?.status;
  if (ids.length === 0 || ids.length > 500 || ids.some((x) => !x) || !['ordered', 'arrived', 'to_order'].includes(status)) {
    return res.status(400).json({ error: 'ข้อมูลไม่ถูกต้อง' });
  }
  const supplierId = req.body?.supplier_id === undefined || req.body.supplier_id === null ? null : parseId(req.body.supplier_id);
  if (status === 'ordered' && !supplierId) {
    return res.status(400).json({ error: 'กรุณาเลือกร้านที่สั่งก่อน' });
  }
  try {
    if (supplierId) {
      const [[s]] = await pool.execute('SELECT id FROM suppliers WHERE id = ? AND shop_id = ?', [supplierId, req.shopId]);
      if (!s) return res.status(404).json({ error: 'ไม่พบร้านอะไหล่นี้' });
    }
    let result;
    if (status === 'ordered') {
      [result] = await pool.query(
        `UPDATE job_parts SET order_status = 'ordered', supplier_id = ?, ordered_by = ?, ordered_at = NOW(), arrived_at = NULL
         WHERE shop_id = ? AND id IN (?) AND (order_status IS NULL OR order_status = 'ordered')`,
        [supplierId, req.user.id, req.shopId, ids]
      );
    } else if (status === 'arrived') {
      [result] = await pool.query(
        "UPDATE job_parts SET order_status = 'arrived', arrived_at = NOW() WHERE shop_id = ? AND id IN (?) AND order_status = 'ordered'",
        [req.shopId, ids]
      );
    } else {
      [result] = await pool.query(
        `UPDATE job_parts SET order_status = NULL, ordered_by = NULL, ordered_at = NULL, arrived_at = NULL
         WHERE shop_id = ? AND id IN (?) AND order_status IN ('ordered', 'arrived')`,
        [req.shopId, ids]
      );
    }
    res.json({ success: true, changed: result.affectedRows });
  } catch (err) {
    console.error('Error marking parts as ordered:', err);
    res.status(500).json({ error: 'บันทึกไม่สำเร็จ' });
  }
});

module.exports = router;
