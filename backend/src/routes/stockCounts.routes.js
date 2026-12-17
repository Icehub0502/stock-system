// นับสต๊อก (stock counts), mounted at /api/stock-counts. See db/stockControlSchema.js for the tables.
//
// A manager opens a round for one category (or a spot check of a few random items). Staff scan what is on the shelf
// and type how many there are; the counting screen never shows the system's quantity (a blind count), so the number
// typed is what is on the shelf. Staff send the round for review, and a manager sees matched / short / over / not
// counted, can send lines back for a recount, and applies it: every counted line moves the stock by
// counted − (stock when the line was saved), so parts paid out or received during the count are kept. Items of the
// category nobody counted can be set to 0. Nothing is deleted; every change is a 'count' movement in the history.
//
//   GET    /                  rounds of the branch (open first)
//   POST   /                  open a round: { category_id } or { kind: 'spot', size }            (manager)
//   GET    /:id               the round and its lines (system quantities for managers only)
//   GET    /:id/find          ?code= (scanned) or ?q= (typed): items of the round to count
//   PUT    /:id/lines         { item_id, counts: [{ position, qty }] } save what was counted (qty null clears)
//   POST   /:id/submit        counters are done
//   POST   /:id/reopen        { line_ids } back to counting, the given lines cleared for a recount  (manager)
//   POST   /:id/apply         { zero_uncounted } adjust the stock                                   (manager)
//   POST   /:id/cancel        drop the round, nothing changes                                       (manager)
const express = require('express');
const pool = require('../db/pool');
const { authenticate, requireManager, roleRank } = require('../middleware/auth');
const { emitStockEvent } = require('../realtime');
const { positionsFor, positionLabel } = require('../utils/stockPositions');
const { unitLabel } = require('../utils/stockUnit');
const { extractScanCode } = require('../utils/scanCode');

const router = express.Router();
router.use(authenticate);

const MAX_QTY = 1000000;
const SPOT_DEFAULT = 10;
const SPOT_MAX = 30;
const STATUS_LABEL = { open: 'กำลังนับ', submitted: 'รอผู้จัดการตรวจ', applied: 'ปรับยอดแล้ว', cancelled: 'ยกเลิก' };

function parseId(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function isManager(user) {
  return roleRank(user.role) >= roleRank('manager');
}

async function loadCount(db, id, shopId, { lock = false } = {}) {
  const [[count]] = await db.execute(
    `SELECT sc.id, sc.kind, sc.category_id, sc.status, sc.note, sc.started_at, sc.submitted_at, sc.closed_at,
            c.name AS category_name, us.full_name AS started_by_name, ub.full_name AS submitted_by_name,
            uc.full_name AS closed_by_name
     FROM stock_takes sc
     LEFT JOIN stock_categories c ON c.id = sc.category_id AND c.shop_id = sc.shop_id
     LEFT JOIN users us ON us.id = sc.started_by
     LEFT JOIN users ub ON ub.id = sc.submitted_by
     LEFT JOIN users uc ON uc.id = sc.closed_by
     WHERE sc.id = ? AND sc.shop_id = ?${lock ? ' FOR UPDATE' : ''}`,
    [id, shopId]
  );
  return count || null;
}

function shapeCount(c) {
  return {
    id: c.id,
    kind: c.kind,
    category_id: c.category_id,
    category_name: c.category_name,
    title: c.kind === 'spot' ? 'สุ่มนับ' : `หมวด ${c.category_name || '-'}`,
    status: c.status,
    status_label: STATUS_LABEL[c.status],
    note: c.note,
    started_at: c.started_at,
    started_by_name: c.started_by_name,
    submitted_at: c.submitted_at,
    submitted_by_name: c.submitted_by_name,
    closed_at: c.closed_at,
    closed_by_name: c.closed_by_name,
  };
}

// Every countable slot (item + position) of a category: what "not counted" is measured against
function categorySlotsSql() {
  return `SELECT i.id AS item_id, p.position, COALESCE(p.qty, i.stock_qty) AS current_qty,
                 COALESCE(p.oem_code, i.oem_code) AS code, i.description, i.has_sides, i.has_axles, i.has_levels
          FROM stock_items i
          LEFT JOIN stock_item_positions p ON p.item_id = i.id
          WHERE i.shop_id = ? AND i.category_id = ? AND i.is_active = 1
            AND (i.has_sides = 0 AND i.has_axles = 0 AND i.has_levels = 0 OR p.item_id IS NOT NULL)`;
}

// tenant-ok: the count was loaded for req.shopId first; items are joined back through i.shop_id
async function loadLines(db, countId, shopId) {
  const [rows] = await db.execute(
    `SELECT l.id, l.item_id, l.position, l.counted_qty, l.system_qty, l.counted_at, l.applied_diff,
            u.full_name AS counted_by_name, i.description, i.oem_code, c.name AS category_name,
            COALESCE(p.oem_code, i.oem_code) AS code, COALESCE(p.qty, i.stock_qty) AS current_qty,
            COALESCE(i.avg_cost, i.manual_cost) AS unit_cost
     FROM stock_take_lines l
     JOIN stock_items i ON i.id = l.item_id
     JOIN stock_categories c ON c.id = i.category_id
     LEFT JOIN stock_item_positions p ON p.item_id = l.item_id AND p.position = l.position
     LEFT JOIN users u ON u.id = l.counted_by
     WHERE l.count_id = ? AND i.shop_id = ?
     ORDER BY l.counted_at IS NULL, l.counted_at DESC, l.id DESC`,
    [countId, shopId]
  );
  return rows;
}

function shapeLine(row, manager) {
  const line = {
    id: row.id,
    item_id: row.item_id,
    position: row.position,
    position_label: positionLabel(row.position),
    code: row.code,
    item_code: row.oem_code,
    description: row.description,
    category_name: row.category_name,
    counted_qty: row.counted_qty,
    counted_at: row.counted_at,
    counted_by_name: row.counted_by_name,
  };
  if (!manager) return line;
  const diff = row.counted_qty === null ? null : row.counted_qty - row.system_qty;
  return {
    ...line,
    system_qty: row.system_qty,
    current_qty: Number(row.current_qty),
    diff,
    result: row.counted_qty === null ? 'pending' : diff === 0 ? 'match' : diff < 0 ? 'short' : 'over',
    unit_cost: row.unit_cost === null ? null : Number(row.unit_cost),
    applied_diff: row.applied_diff,
  };
}

router.get('/', async (req, res) => {
  try {
    const [rows] = await pool.execute(
      `SELECT sc.id, sc.kind, sc.category_id, sc.status, sc.note, sc.started_at, sc.submitted_at, sc.closed_at,
              c.name AS category_name, us.full_name AS started_by_name, NULL AS submitted_by_name, NULL AS closed_by_name,
              (SELECT COUNT(*) FROM stock_take_lines l WHERE l.count_id = sc.id AND l.counted_qty IS NOT NULL) AS counted
       FROM stock_takes sc
       LEFT JOIN stock_categories c ON c.id = sc.category_id AND c.shop_id = sc.shop_id
       LEFT JOIN users us ON us.id = sc.started_by
       WHERE sc.shop_id = ?
       ORDER BY FIELD(sc.status, 'open', 'submitted', 'applied', 'cancelled'), sc.id DESC
       LIMIT 40`,
      [req.shopId]
    );
    res.json({ success: true, data: rows.map((r) => ({ ...shapeCount(r), counted: Number(r.counted) })) });
  } catch (err) {
    console.error('Error loading stock counts:', err);
    res.status(500).json({ error: 'โหลดรายการนับสต๊อกไม่สำเร็จ' });
  }
});

router.post('/', requireManager, async (req, res) => {
  const body = req.body || {};
  const spot = body.kind === 'spot';
  const categoryId = spot ? null : parseId(body.category_id);
  if (!spot && !categoryId) return res.status(400).json({ error: 'กรุณาเลือกหมวดที่จะนับ' });
  const size = spot ? Math.min(SPOT_MAX, Math.max(1, Number.parseInt(body.size, 10) || SPOT_DEFAULT)) : 0;
  const note = String(body.note ?? '').trim().slice(0, 255) || null;
  let conn;
  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();
    if (!spot) {
      const [[cat]] = await conn.execute(
        'SELECT id, name FROM stock_categories WHERE id = ? AND shop_id = ? AND is_active = 1 FOR UPDATE',
        [categoryId, req.shopId]
      );
      if (!cat) {
        await conn.rollback();
        return res.status(404).json({ error: 'ไม่พบหมวดนี้' });
      }
      const [[busy]] = await conn.execute(
        "SELECT id FROM stock_takes WHERE shop_id = ? AND category_id = ? AND status IN ('open', 'submitted') LIMIT 1",
        [req.shopId, categoryId]
      );
      if (busy) {
        await conn.rollback();
        return res.status(409).json({ error: `หมวด ${cat.name} มีรอบนับที่ยังไม่ปิดอยู่แล้ว — นับต่อในรอบเดิม`, count_id: busy.id });
      }
    }
    const [ins] = await conn.execute(
      'INSERT INTO stock_takes (shop_id, kind, category_id, note, started_by) VALUES (?, ?, ?, ?, ?)',
      [req.shopId, spot ? 'spot' : 'category', categoryId, note, req.user.id]
    );
    if (spot) {
      // items that are on the shelf or moved lately: a random handful each week keeps everyone honest
      const [items] = await conn.execute(
        `SELECT i.id, i.has_sides, i.has_axles, i.has_levels FROM stock_items i
         WHERE i.shop_id = ? AND i.is_active = 1
           AND (i.stock_qty > 0 OR EXISTS (SELECT 1 FROM stock_item_movements m
                                          WHERE m.item_id = i.id AND m.created_at >= NOW() - INTERVAL 60 DAY))
         ORDER BY RAND() LIMIT ${size}`,
        [req.shopId]
      );
      if (items.length === 0) {
        await conn.rollback();
        return res.status(400).json({ error: 'ยังไม่มีรายการในสต๊อกให้สุ่มนับ' });
      }
      for (const item of items) {
        const positions = positionsFor(item.has_sides, item.has_axles, item.has_levels);
        for (const position of positions.length ? positions : [null]) {
          await conn.execute(
            'INSERT INTO stock_take_lines (count_id, item_id, position, pos_key) VALUES (?, ?, ?, ?)',
            [ins.insertId, item.id, position, position || '']
          );
        }
      }
    }
    await conn.commit();
    res.status(201).json({ success: true, id: ins.insertId });
  } catch (err) {
    if (conn) await conn.rollback().catch(() => {});
    console.error('Error starting a stock count:', err);
    res.status(500).json({ error: 'เริ่มรอบนับไม่สำเร็จ' });
  } finally {
    if (conn) conn.release();
  }
});

router.get('/:id', async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ error: 'ข้อมูลไม่ถูกต้อง' });
  try {
    const count = await loadCount(pool, id, req.shopId);
    if (!count) return res.status(404).json({ error: 'ไม่พบรอบนับนี้' });
    const manager = isManager(req.user);
    const lines = await loadLines(pool, id, req.shopId);
    const counted = lines.filter((l) => l.counted_qty !== null).length;
    let total = lines.length;
    let uncounted = [];
    if (count.kind === 'category') {
      const [slots] = await pool.execute(categorySlotsSql(), [req.shopId, count.category_id]);
      total = slots.length;
      if (manager) {
        const done = new Set(lines.filter((l) => l.counted_qty !== null).map((l) => `${l.item_id}|${l.position || ''}`));
        uncounted = slots.filter((s) => !done.has(`${s.item_id}|${s.position || ''}`)).map((s) => ({
          item_id: s.item_id,
          position: s.position,
          position_label: positionLabel(s.position),
          code: s.code,
          description: s.description,
          current_qty: Number(s.current_qty),
        }));
      }
    }
    res.json({
      success: true,
      data: {
        ...shapeCount(count),
        can_review: manager,
        progress: { counted, total },
        lines: lines.map((l) => shapeLine(l, manager)),
        uncounted,
      },
    });
  } catch (err) {
    console.error('Error loading a stock count:', err);
    res.status(500).json({ error: 'โหลดรอบนับไม่สำเร็จ' });
  }
});

// Items of the round matching a scanned code or typed text, with what was counted of each position so far.
// A code of another category says which category it is in, so it can be put back where it belongs.
router.get('/:id/find', async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ error: 'ข้อมูลไม่ถูกต้อง' });
  const rawCode = String(req.query.code ?? '');
  const code = rawCode ? extractScanCode(rawCode) : '';
  const q = String(req.query.q ?? '').trim().slice(0, 100);
  if ((!code && q.length < 2) || code.length > 100 || rawCode.length > 2000) return res.json({ success: true, data: [] });
  try {
    const count = await loadCount(pool, id, req.shopId);
    if (!count) return res.status(404).json({ error: 'ไม่พบรอบนับนี้' });
    const match = code
      ? { sql: '(i.oem_code = ? OR EXISTS (SELECT 1 FROM stock_item_positions px WHERE px.item_id = i.id AND px.oem_code = ?))', params: [code, code] }
      : {
        sql: `(i.oem_code LIKE ? OR i.description LIKE ?
               OR EXISTS (SELECT 1 FROM stock_item_positions px WHERE px.item_id = i.id AND px.oem_code LIKE ?))`,
        params: [`%${q}%`, `%${q}%`, `%${q}%`],
      };
    const scope = count.kind === 'category'
      ? { sql: 'i.category_id = ?', params: [count.category_id] }
      : { sql: 'EXISTS (SELECT 1 FROM stock_take_lines sl WHERE sl.count_id = ? AND sl.item_id = i.id)', params: [id] };
    const [items] = await pool.execute(
      `SELECT i.id, i.description, i.oem_code, i.has_sides, i.has_axles, i.has_levels, i.count_unit, i.location, c.name AS category_name
       FROM stock_items i JOIN stock_categories c ON c.id = i.category_id
       WHERE i.shop_id = ? AND i.is_active = 1 AND ${scope.sql} AND ${match.sql}
       ORDER BY i.oem_code LIMIT 20`,
      [req.shopId, ...scope.params, ...match.params]
    );
    if (items.length === 0) {
      // the code exists, in another category (or is not part of this spot check)
      const [elsewhere] = await pool.execute(
        `SELECT c.name AS category_name FROM stock_items i JOIN stock_categories c ON c.id = i.category_id
         WHERE i.shop_id = ? AND i.is_active = 1 AND ${match.sql} LIMIT 1`,
        [req.shopId, ...match.params]
      );
      return res.json({ success: true, data: [], elsewhere: elsewhere[0]?.category_name || null });
    }
    const ids = items.map((i) => i.id);
    const [positions] = await pool.query('SELECT item_id, position, oem_code FROM stock_item_positions WHERE item_id IN (?)', [ids]);
    const [counted] = await pool.query(
      'SELECT item_id, position, counted_qty FROM stock_take_lines WHERE count_id = ? AND item_id IN (?)',
      [id, ids]
    );
    res.json({
      success: true,
      data: items.map((i) => {
        const slots = positionsFor(i.has_sides, i.has_axles, i.has_levels);
        return {
          item_id: i.id,
          description: i.description,
          unit: unitLabel(i),
          code: i.oem_code,
          category_name: i.category_name,
          location: i.location,
          positions: (slots.length ? slots : [null]).map((position) => ({
            position,
            position_label: positionLabel(position),
            code: position ? positions.find((p) => p.item_id === i.id && p.position === position)?.oem_code || null : i.oem_code,
            counted_qty: counted.find((l) => l.item_id === i.id && (l.position || null) === position)?.counted_qty ?? null,
          })),
        };
      }),
    });
  } catch (err) {
    console.error('Error finding an item to count:', err);
    res.status(500).json({ error: 'ค้นหาไม่สำเร็จ' });
  }
});

router.put('/:id/lines', async (req, res) => {
  const id = parseId(req.params.id);
  const itemId = parseId(req.body?.item_id);
  const counts = Array.isArray(req.body?.counts) ? req.body.counts : null;
  if (!id || !itemId || !counts || counts.length === 0 || counts.length > 8) {
    return res.status(400).json({ error: 'ข้อมูลไม่ถูกต้อง' });
  }
  for (const c of counts) {
    const ok = (c?.position === null || c?.position === undefined || typeof c.position === 'string')
      && (c?.qty === null || (Number.isInteger(c?.qty) && c.qty >= 0 && c.qty <= MAX_QTY));
    if (!ok) return res.status(400).json({ error: 'จำนวนต้องเป็นเลขจำนวนเต็มตั้งแต่ 0 ขึ้นไป' });
  }
  let conn;
  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();
    const count = await loadCount(conn, id, req.shopId, { lock: true });
    if (!count) {
      await conn.rollback();
      return res.status(404).json({ error: 'ไม่พบรอบนับนี้' });
    }
    if (count.status !== 'open') {
      await conn.rollback();
      return res.status(409).json({ error: `รอบนับนี้${STATUS_LABEL[count.status]} — แก้ไขไม่ได้แล้ว` });
    }
    const [[item]] = await conn.execute(
      'SELECT id, category_id, stock_qty, has_sides, has_axles, has_levels FROM stock_items WHERE id = ? AND shop_id = ? AND is_active = 1',
      [itemId, req.shopId]
    );
    if (!item) {
      await conn.rollback();
      return res.status(404).json({ error: 'ไม่พบรายการนี้ในสต๊อก' });
    }
    if (count.kind === 'category' && item.category_id !== count.category_id) {
      await conn.rollback();
      return res.status(400).json({ error: 'รายการนี้ไม่ได้อยู่ในหมวดที่กำลังนับ' });
    }
    if (count.kind === 'spot') {
      const [[listed]] = await conn.execute('SELECT 1 AS ok FROM stock_take_lines WHERE count_id = ? AND item_id = ? LIMIT 1', [id, itemId]);
      if (!listed) {
        await conn.rollback();
        return res.status(400).json({ error: 'รายการนี้ไม่ได้อยู่ในรายการสุ่มนับ' });
      }
    }
    const valid = positionsFor(item.has_sides, item.has_axles, item.has_levels);
    // where the item sits, typed while standing at the shelf
    if (req.body?.location !== undefined) {
      const location = String(req.body.location ?? '').replace(/s+/g, ' ').trim().slice(0, 30) || null;
      await conn.execute('UPDATE stock_items SET location = ? WHERE id = ? AND shop_id = ?', [location, itemId, req.shopId]);
    }
    for (const c of counts) {
      const position = c.position ?? null;
      if (valid.length > 0 ? !valid.includes(position) : position !== null) {
        await conn.rollback();
        return res.status(400).json({ error: valid.length > 0 ? 'รายการนี้แยกตำแหน่ง ต้องระบุตำแหน่งให้ถูกต้อง' : 'รายการนี้ไม่แยกตำแหน่ง' });
      }
      let systemQty = item.stock_qty;
      if (position) {
        const [[row]] = await conn.execute('SELECT qty FROM stock_item_positions WHERE item_id = ? AND position = ?', [itemId, position]);
        systemQty = row ? row.qty : 0;
      }
      if (c.qty === null) {
        await conn.execute(
          `UPDATE stock_take_lines SET counted_qty = NULL, system_qty = NULL, counted_by = NULL, counted_at = NULL
           WHERE count_id = ? AND item_id = ? AND pos_key = ?`,
          [id, itemId, position || '']
        );
      } else {
        await conn.execute(
          `INSERT INTO stock_take_lines (count_id, item_id, position, pos_key, counted_qty, system_qty, counted_by, counted_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, NOW())
           ON DUPLICATE KEY UPDATE counted_qty = VALUES(counted_qty), system_qty = VALUES(system_qty),
             counted_by = VALUES(counted_by), counted_at = NOW()`,
          [id, itemId, position, position || '', c.qty, systemQty, req.user.id]
        );
      }
    }
    await conn.commit();
    res.json({ success: true });
  } catch (err) {
    if (conn) await conn.rollback().catch(() => {});
    console.error('Error saving a counted line:', err);
    res.status(500).json({ error: 'บันทึกจำนวนที่นับไม่สำเร็จ' });
  } finally {
    if (conn) conn.release();
  }
});

async function changeStatus(req, res, { from, to, manager = false, before }) {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ error: 'ข้อมูลไม่ถูกต้อง' });
  let conn;
  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();
    const count = await loadCount(conn, id, req.shopId, { lock: true });
    if (!count) {
      await conn.rollback();
      return res.status(404).json({ error: 'ไม่พบรอบนับนี้' });
    }
    if (!from.includes(count.status)) {
      await conn.rollback();
      return res.status(409).json({ error: `รอบนับนี้${STATUS_LABEL[count.status]}แล้ว` });
    }
    if (before) {
      const refused = await before(conn, count);
      if (refused) {
        await conn.rollback();
        return res.status(400).json({ error: refused });
      }
    }
    const stamp = to === 'submitted' ? ', submitted_by = ?, submitted_at = NOW()'
      : to === 'open' ? ', submitted_by = NULL, submitted_at = NULL' : ', closed_by = ?, closed_at = NOW()';
    const params = to === 'open' ? [to, id, req.shopId] : [to, req.user.id, id, req.shopId];
    await conn.execute(`UPDATE stock_takes SET status = ?${stamp} WHERE id = ? AND shop_id = ?`, params);
    await conn.commit();
    res.json({ success: true, status: to });
  } catch (err) {
    if (conn) await conn.rollback().catch(() => {});
    console.error(`Error moving a stock count to ${to}${manager ? ' (manager)' : ''}:`, err);
    res.status(500).json({ error: 'บันทึกไม่สำเร็จ' });
  } finally {
    if (conn) conn.release();
  }
}

router.post('/:id/submit', (req, res) => changeStatus(req, res, {
  from: ['open'],
  to: 'submitted',
  before: async (conn, count) => {
    const [[row]] = await conn.execute('SELECT COUNT(*) AS n FROM stock_take_lines WHERE count_id = ? AND counted_qty IS NOT NULL', [count.id]);
    return Number(row.n) === 0 ? 'ยังไม่ได้นับรายการไหนเลย' : null;
  },
}));

router.post('/:id/cancel', requireManager, (req, res) => changeStatus(req, res, { from: ['open', 'submitted'], to: 'cancelled', manager: true }));

router.post('/:id/reopen', requireManager, (req, res) => {
  const lineIds = Array.isArray(req.body?.line_ids) ? req.body.line_ids.map(parseId) : [];
  if (lineIds.some((x) => !x) || lineIds.length > 2000) return res.status(400).json({ error: 'ข้อมูลไม่ถูกต้อง' });
  return changeStatus(req, res, {
    from: ['submitted'],
    to: 'open',
    manager: true,
    before: async (conn, count) => {
      if (lineIds.length > 0) {
        await conn.query(
          `UPDATE stock_take_lines SET counted_qty = NULL, system_qty = NULL, counted_by = NULL, counted_at = NULL
           WHERE count_id = ? AND id IN (?)`,
          [count.id, lineIds]
        );
      }
      return null;
    },
  });
});

// Sets one slot (item + position) to `next`, inside the caller's transaction, with a 'count' movement.
// The item row is already locked by the caller.
async function setSlot(conn, { item, position, next, countId, note, userId }) {
  let before = item.stock_qty;
  if (position) {
    const [[row]] = await conn.execute('SELECT qty FROM stock_item_positions WHERE item_id = ? AND position = ? FOR UPDATE', [item.id, position]);
    before = row ? row.qty : 0;
  }
  if (before === next) return 0;
  if (position) {
    await conn.execute(
      'INSERT INTO stock_item_positions (item_id, position, qty) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE qty = VALUES(qty)',
      [item.id, position, next]
    );
  } else {
    item.stock_qty = next;
  }
  await conn.execute(
    `INSERT INTO stock_item_movements (item_id, qty_before, qty_after, reason, position, note, user_id, stock_take_id)
     VALUES (?, ?, ?, 'count', ?, ?, ?, ?)`,
    [item.id, before, next, position, note, userId, countId]
  );
  return next - before;
}

router.post('/:id/apply', requireManager, async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ error: 'ข้อมูลไม่ถูกต้อง' });
  const zeroUncounted = req.body?.zero_uncounted === true;
  let conn;
  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();
    const count = await loadCount(conn, id, req.shopId, { lock: true });
    if (!count) {
      await conn.rollback();
      return res.status(404).json({ error: 'ไม่พบรอบนับนี้' });
    }
    if (!['open', 'submitted'].includes(count.status)) {
      await conn.rollback();
      return res.status(409).json({ error: `รอบนับนี้${STATUS_LABEL[count.status]}แล้ว` });
    }
    const [lines] = await conn.execute(
      'SELECT id, item_id, position, counted_qty, system_qty FROM stock_take_lines WHERE count_id = ? AND counted_qty IS NOT NULL ORDER BY item_id, id',
      [id]
    );
    if (lines.length === 0) {
      await conn.rollback();
      return res.status(400).json({ error: 'ยังไม่ได้นับรายการไหนเลย' });
    }
    // slots of the category nobody counted, set to 0 when the manager says they are not on the shelf
    let missing = [];
    if (zeroUncounted && count.kind === 'category') {
      const [slots] = await conn.execute(categorySlotsSql(), [req.shopId, count.category_id]);
      const done = new Set(lines.map((l) => `${l.item_id}|${l.position || ''}`));
      missing = slots.filter((s) => Number(s.current_qty) > 0 && !done.has(`${s.item_id}|${s.position || ''}`));
    }
    const itemIds = [...new Set([...lines.map((l) => l.item_id), ...missing.map((m) => m.item_id)])].sort((a, b) => a - b);
    const note = `นับสต๊อก รอบ #${id}`;
    let changed = 0;
    let plus = 0;
    let minus = 0;
    for (const itemId of itemIds) {
      const [[item]] = await conn.execute(
        'SELECT id, stock_qty, has_sides, has_axles, has_levels FROM stock_items WHERE id = ? AND shop_id = ? FOR UPDATE',
        [itemId, req.shopId]
      );
      if (!item) continue;
      const positioned = positionsFor(item.has_sides, item.has_axles, item.has_levels).length > 0;
      for (const line of lines.filter((l) => l.item_id === itemId)) {
        if (positioned !== Boolean(line.position)) continue; // the item was changed after it was counted
        let current = item.stock_qty;
        if (line.position) {
          const [[row]] = await conn.execute('SELECT qty FROM stock_item_positions WHERE item_id = ? AND position = ?', [itemId, line.position]);
          current = row ? row.qty : 0;
        }
        // what was on the shelf, plus what moved in or out since it was counted
        const next = Math.min(MAX_QTY, Math.max(0, current + (line.counted_qty - line.system_qty)));
        const diff = await setSlot(conn, { item, position: line.position, next, countId: id, note, userId: req.user.id });
        await conn.execute('UPDATE stock_take_lines SET applied_diff = ? WHERE id = ?', [diff, line.id]);
        if (diff) changed += 1;
        if (diff > 0) plus += diff;
        if (diff < 0) minus -= diff;
      }
      for (const slot of missing.filter((m) => m.item_id === itemId)) {
        const diff = await setSlot(conn, { item, position: slot.position, next: 0, countId: id, note: `${note}: ไม่พบของตอนนับ`, userId: req.user.id });
        if (diff) changed += 1;
        minus -= diff;
      }
      let total = item.stock_qty;
      if (positioned) {
        const [[sum]] = await conn.execute('SELECT COALESCE(SUM(qty), 0) AS total FROM stock_item_positions WHERE item_id = ?', [itemId]);
        total = Number(sum.total);
      }
      await conn.execute('UPDATE stock_items SET stock_qty = ? WHERE id = ? AND shop_id = ?', [total, itemId, req.shopId]);
    }
    await conn.execute(
      "UPDATE stock_takes SET status = 'applied', closed_by = ?, closed_at = NOW() WHERE id = ? AND shop_id = ?",
      [req.user.id, id, req.shopId]
    );
    await conn.commit();
    itemIds.forEach((itemId) => emitStockEvent('stock:item-updated', {
      shopId: req.shopId, entityType: 'stock_item', entityId: itemId, actorId: req.user.id,
    }));
    res.json({ success: true, changed, plus, minus, zeroed: missing.length });
  } catch (err) {
    if (conn) await conn.rollback().catch(() => {});
    console.error('Error applying a stock count:', err);
    res.status(500).json({ error: 'ปรับยอดตามที่นับไม่สำเร็จ' });
  } finally {
    if (conn) conn.release();
  }
});

module.exports = router;
