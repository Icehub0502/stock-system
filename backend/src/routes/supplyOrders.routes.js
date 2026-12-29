// Supply orders (POs) for things the shop itself uses — rules in utils/supplyOrders.js, tables in db/supplyOrderSchema.js.
//   GET    /api/supply-orders                 list (filters: status, from, to, q = item name)
//   GET    /api/supply-orders/stats           spend per month and the most bought items in a date range
//   GET    /api/supply-orders/pending-count   POs waiting for the signed-in approver's signature (menu badge)
//   GET    /api/supply-orders/item-names      names ordered before, with their last unit and price (suggestions)
//   GET    /api/supply-orders/:id             one PO with its lines and signatures
//   POST   /api/supply-orders/items           anyone: add lines to today's PO nobody has signed yet (or a new one)
//   PATCH  /api/supply-orders/:id/items/:itemId, DELETE same   approver: change / remove a line of an unsigned PO
//   POST   /api/supply-orders/:id/approve     approver signs (2 different people → approved)
//   POST   /api/supply-orders/:id/reopen      approver: takes the signatures off a PO not yet ordered, to change it
//   POST   /api/supply-orders/:id/reject      approver: will not be bought (reason required); kept, never deleted
//   POST   /api/supply-orders/:id/ordered     approver: bought / ordered from the shop (approved POs only)
//   POST   /api/supply-orders/:id/received    approver: arrived
// Approver = manager, owner or dev (not the accountant, who only reads — middleware/rolePolicy.js).
// Every write takes the branch's PO lock first (utils/documentNumberLock.js), so a line can never slip onto a PO while
// someone is signing it.
const express = require('express');
const pool = require('../db/pool');
const { authenticate, roleRank } = require('../middleware/auth');
const { lockDocumentNumbers } = require('../utils/documentNumberLock');
const {
  REQUIRED_APPROVALS, validateItems, addItemsToOpenOrder, loadOrder,
} = require('../utils/supplyOrders');

const router = express.Router();
router.use(authenticate);

const PNG_PREFIX = 'data:image/png;base64,';
const MAX_SIGNATURE_LENGTH = 300 * 1024;
const MAX_REASON = 255;
const STATUSES = ['pending', 'approved', 'ordered', 'received', 'rejected'];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const isApprover = (user) => roleRank(user.role) >= roleRank('manager') && user.role !== 'accountant';
const isRealId = (value) => /^\d+$/.test(String(value));

function requireApprover(req, res, next) {
  if (!isApprover(req.user)) return res.status(403).json({ error: 'เฉพาะผู้จัดการขึ้นไปเท่านั้น' });
  next();
}

function signatureError(signature) {
  if (typeof signature !== 'string' || !signature.startsWith(PNG_PREFIX)) return 'กรุณาเซ็นชื่อก่อนกดอนุมัติ';
  if (signature.length > MAX_SIGNATURE_LENGTH) return 'ลายเซ็นมีขนาดใหญ่เกินไป';
  const data = signature.slice(PNG_PREFIX.length);
  if (data.length < 20 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return 'ลายเซ็นต้องเป็นรูปภาพ PNG';
  return null;
}

function displayName(user) {
  return String(user.full_name || user.username || `ผู้ใช้ ${user.id}`).slice(0, 100);
}

// WHERE for the list and stats: dates on order_date, q on any line's name
function listFilters(query, shopId) {
  const where = ['o.shop_id = ?'];
  const params = [shopId];
  if (query.status === 'open') {
    where.push("o.status IN ('pending', 'approved', 'ordered')");
  } else if (STATUSES.includes(query.status)) {
    where.push('o.status = ?');
    params.push(query.status);
  }
  if (DATE_RE.test(String(query.from || ''))) { where.push('o.order_date >= ?'); params.push(query.from); }
  if (DATE_RE.test(String(query.to || ''))) { where.push('o.order_date <= ?'); params.push(query.to); }
  const q = String(query.q || '').trim().slice(0, 100);
  if (q) {
    where.push('EXISTS (SELECT 1 FROM supply_order_items s WHERE s.order_id = o.id AND s.name LIKE ?)');
    params.push(`%${q}%`);
  }
  return { where: where.join(' AND '), params };
}

router.get('/', async (req, res) => {
  try {
    const { where, params } = listFilters(req.query, req.shopId);
    const [rows] = await pool.query(
      `SELECT o.id, o.po_no, DATE_FORMAT(o.order_date, '%Y-%m-%d') AS order_date, o.status, o.reject_reason,
              o.approved_at, o.ordered_at, o.received_at,
              (SELECT COUNT(*) FROM supply_order_items i WHERE i.order_id = o.id) AS item_count,
              (SELECT COALESCE(SUM(ROUND(i.qty * i.unit_price, 2)), 0) FROM supply_order_items i WHERE i.order_id = o.id) AS total,
              (SELECT GROUP_CONCAT(DISTINCT i.requested_by SEPARATOR ', ') FROM supply_order_items i WHERE i.order_id = o.id) AS requested_by,
              (SELECT COUNT(*) FROM supply_order_approvals a WHERE a.order_id = o.id) AS signed_count,
              (SELECT COUNT(*) FROM supply_order_approvals a WHERE a.order_id = o.id AND a.user_id = ?) AS signed_by_me
       FROM supply_orders o
       WHERE ${where}
       ORDER BY o.order_date DESC, o.id DESC
       LIMIT 300`,
      [req.user.id, ...params]
    );
    // what each PO orders, shown in the list without opening it
    const linesByOrder = new Map(rows.map((r) => [r.id, []]));
    if (rows.length > 0) {
      const [lines] = await pool.query(
        `SELECT order_id, name, qty, unit FROM supply_order_items
         WHERE shop_id = ? AND order_id IN (${rows.map(() => '?').join(', ')}) ORDER BY id`,
        [req.shopId, ...rows.map((r) => r.id)]
      );
      lines.forEach((l) => linesByOrder.get(l.order_id).push({ name: l.name, qty: Number(l.qty), unit: l.unit }));
    }
    res.json({
      success: true,
      data: rows.map((r) => ({
        ...r,
        items: linesByOrder.get(r.id),
        item_count: Number(r.item_count),
        total: Number(r.total),
        signed_count: Number(r.signed_count),
        signed_by_me: Number(r.signed_by_me) > 0,
      })),
      required_approvals: REQUIRED_APPROVALS,
      can_approve: isApprover(req.user),
    });
  } catch (err) {
    console.error('Error listing supply orders:', err);
    res.status(500).json({ error: 'โหลดใบสั่งของไม่สำเร็จ' });
  }
});

// Spend counts what was approved or further (rejected and still-unsigned POs are not money spent)
router.get('/stats', async (req, res) => {
  try {
    const { where, params } = listFilters({ from: req.query.from, to: req.query.to }, req.shopId);
    const spent = `${where} AND o.status IN ('approved', 'ordered', 'received')`;
    const [months] = await pool.query(
      `SELECT DATE_FORMAT(o.order_date, '%Y-%m') AS month, COUNT(DISTINCT o.id) AS po_count,
              COALESCE(SUM(ROUND(i.qty * i.unit_price, 2)), 0) AS total
       FROM supply_orders o JOIN supply_order_items i ON i.order_id = o.id
       WHERE ${spent}
       GROUP BY month ORDER BY month DESC LIMIT 24`,
      params
    );
    const [items] = await pool.query(
      `SELECT i.name, i.unit, SUM(i.qty) AS qty, COALESCE(SUM(ROUND(i.qty * i.unit_price, 2)), 0) AS total,
              COUNT(DISTINCT o.id) AS po_count
       FROM supply_orders o JOIN supply_order_items i ON i.order_id = o.id
       WHERE ${spent}
       GROUP BY i.name, i.unit ORDER BY total DESC LIMIT 20`,
      params
    );
    res.json({
      success: true,
      data: {
        months: months.map((m) => ({ ...m, po_count: Number(m.po_count), total: Number(m.total) })),
        items: items.map((it) => ({ ...it, qty: Number(it.qty), total: Number(it.total), po_count: Number(it.po_count) })),
      },
    });
  } catch (err) {
    console.error('Error loading supply order stats:', err);
    res.status(500).json({ error: 'โหลดสถิติไม่สำเร็จ' });
  }
});

router.get('/pending-count', async (req, res) => {
  try {
    if (!isApprover(req.user)) return res.json({ success: true, data: { count: 0 } });
    const [[row]] = await pool.query(
      `SELECT COUNT(*) AS n FROM supply_orders o
       WHERE o.shop_id = ? AND o.status = 'pending'
         AND EXISTS (SELECT 1 FROM supply_order_items i WHERE i.order_id = o.id)
         AND NOT EXISTS (SELECT 1 FROM supply_order_approvals a WHERE a.order_id = o.id AND a.user_id = ?)`,
      [req.shopId, req.user.id]
    );
    res.json({ success: true, data: { count: Number(row.n) } });
  } catch (err) {
    console.error('Error counting supply orders to sign:', err);
    res.status(500).json({ error: 'โหลดจำนวนใบรออนุมัติไม่สำเร็จ' });
  }
});

// Each name once, with the unit and price it had the last time it was ordered
router.get('/item-names', async (req, res) => {
  try {
    const [rows] = await pool.query(
      `SELECT i.name, i.unit, i.unit_price
       FROM supply_order_items i
       JOIN (SELECT name, MAX(id) AS last_id FROM supply_order_items WHERE shop_id = ? GROUP BY name) last ON last.last_id = i.id
       WHERE i.shop_id = ?
       ORDER BY i.name
       LIMIT 500`,
      [req.shopId, req.shopId]
    );
    res.json({ success: true, data: rows.map((r) => ({ ...r, unit_price: Number(r.unit_price) })) });
  } catch (err) {
    console.error('Error loading supply item names:', err);
    res.status(500).json({ error: 'โหลดรายชื่อของไม่สำเร็จ' });
  }
});

router.get('/:id', async (req, res) => {
  try {
    if (!isRealId(req.params.id)) return res.status(400).json({ error: 'เลขใบไม่ถูกต้อง' });
    const order = await loadOrder(pool, req.shopId, req.params.id, { withSignatures: true });
    if (!order) return res.status(404).json({ error: 'ไม่พบใบสั่งของนี้' });
    res.json({
      success: true,
      data: {
        ...order,
        can_approve: isApprover(req.user),
        signed_by_me: order.approvals.some((a) => a.user_id === req.user.id),
      },
    });
  } catch (err) {
    console.error('Error loading supply order:', err);
    res.status(500).json({ error: 'โหลดใบสั่งของไม่สำเร็จ' });
  }
});

router.post('/items', async (req, res) => {
  const checked = validateItems(req.body?.items);
  if (checked.error) return res.status(400).json({ error: checked.error });
  let conn;
  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();
    const result = await addItemsToOpenOrder(conn, req.shopId, checked.items, {
      name: displayName(req.user), userId: req.user.id, source: 'web',
    });
    await conn.commit();
    res.status(201).json({ success: true, data: { id: result.orderId, po_no: result.poNo, created: result.created } });
  } catch (err) {
    if (conn) await conn.rollback().catch(() => {});
    console.error('Error adding supply order items:', err);
    res.status(500).json({ error: 'บันทึกรายการไม่สำเร็จ' });
  } finally {
    if (conn) conn.release();
  }
});

// Runs `work(conn, order)` on one PO inside a transaction holding the branch's PO lock and the order row.
// `work` returns { status, body } to answer with.
async function withOrder(req, res, work, failMessage) {
  if (!isRealId(req.params.id)) return res.status(400).json({ error: 'เลขใบไม่ถูกต้อง' });
  let conn;
  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();
    await lockDocumentNumbers(conn, req.shopId, 'supply_order');
    const [[order]] = await conn.query(
      `SELECT o.id, o.po_no, o.status,
              (SELECT COUNT(*) FROM supply_order_approvals a WHERE a.order_id = o.id) AS signed_count,
              (SELECT COUNT(*) FROM supply_order_items i WHERE i.order_id = o.id) AS item_count
       FROM supply_orders o WHERE o.id = ? AND o.shop_id = ? FOR UPDATE`,
      [req.params.id, req.shopId]
    );
    if (!order) {
      await conn.rollback();
      return res.status(404).json({ error: 'ไม่พบใบสั่งของนี้' });
    }
    order.signed_count = Number(order.signed_count);
    order.item_count = Number(order.item_count);
    const result = await work(conn, order);
    if (result.status >= 400) await conn.rollback();
    else await conn.commit();
    return res.status(result.status).json(result.body);
  } catch (err) {
    if (conn) await conn.rollback().catch(() => {});
    console.error(`${failMessage}:`, err);
    return res.status(500).json({ error: failMessage });
  } finally {
    if (conn) conn.release();
  }
}

const refuse = (status, error) => ({ status, body: { error } });
const ok = (data = {}) => ({ status: 200, body: { success: true, data } });
const UNSIGNED_ONLY = 'ใบนี้มีคนเซ็นแล้ว แก้รายการไม่ได้ — กด "แก้ไขใบนี้" เพื่อเอาลายเซ็นออกก่อน (ต้องเซ็นใหม่ครบ 2 คน)';

async function editableItem(conn, order, itemId, shopId) {
  if (order.status !== 'pending') return { error: refuse(409, 'แก้ได้เฉพาะใบที่รออนุมัติ') };
  if (order.signed_count > 0) return { error: refuse(409, UNSIGNED_ONLY) };
  if (!isRealId(itemId)) return { error: refuse(400, 'รายการไม่ถูกต้อง') };
  const [[item]] = await conn.query(
    'SELECT id FROM supply_order_items WHERE id = ? AND order_id = ? AND shop_id = ?',
    [itemId, order.id, shopId]
  );
  if (!item) return { error: refuse(404, 'ไม่พบรายการนี้ในใบ') };
  return { item };
}

router.patch('/:id/items/:itemId', requireApprover, (req, res) => withOrder(req, res, async (conn, order) => {
  const found = await editableItem(conn, order, req.params.itemId, req.shopId);
  if (found.error) return found.error;
  const checked = validateItems([req.body]);
  if (checked.error) return refuse(400, checked.error.replace(/^แถวที่ 1: /, ''));
  const it = checked.items[0];
  await conn.query(
    'UPDATE supply_order_items SET name = ?, qty = ?, unit = ?, unit_price = ? WHERE id = ? AND shop_id = ?',
    [it.name, it.qty, it.unit, it.unit_price, found.item.id, req.shopId]
  );
  return ok();
}, 'แก้รายการไม่สำเร็จ'));

router.delete('/:id/items/:itemId', requireApprover, (req, res) => withOrder(req, res, async (conn, order) => {
  const found = await editableItem(conn, order, req.params.itemId, req.shopId);
  if (found.error) return found.error;
  if (order.item_count <= 1) return refuse(409, 'เป็นรายการสุดท้ายของใบ — ถ้าไม่สั่งแล้วให้กด "ไม่อนุมัติ" แทน');
  await conn.query('DELETE FROM supply_order_items WHERE id = ? AND shop_id = ?', [found.item.id, req.shopId]);
  return ok();
}, 'ลบรายการไม่สำเร็จ'));

router.post('/:id/approve', requireApprover, (req, res) => withOrder(req, res, async (conn, order) => {
  if (order.status !== 'pending') return refuse(409, 'ใบนี้ไม่ได้รออนุมัติแล้ว');
  if (order.item_count === 0) return refuse(409, 'ใบนี้ยังไม่มีรายการ');
  const sigError = signatureError(req.body?.signature);
  if (sigError) return refuse(400, sigError);
  const [[mine]] = await conn.query(
    'SELECT id FROM supply_order_approvals WHERE order_id = ? AND user_id = ? AND shop_id = ?',
    [order.id, req.user.id, req.shopId]
  );
  if (mine) return refuse(409, 'คุณเซ็นใบนี้ไปแล้ว ต้องให้ผู้จัดการอีกคนเซ็น');
  await conn.query(
    `INSERT INTO supply_order_approvals (shop_id, order_id, user_id, user_name, user_role, signature, signed_at)
     VALUES (?, ?, ?, ?, ?, ?, NOW())`,
    [req.shopId, order.id, req.user.id, displayName(req.user), req.user.role, req.body.signature]
  );
  const signed = order.signed_count + 1;
  if (signed >= REQUIRED_APPROVALS) {
    await conn.query("UPDATE supply_orders SET status = 'approved', approved_at = NOW() WHERE id = ? AND shop_id = ?", [order.id, req.shopId]);
  }
  return ok({ signed_count: signed, status: signed >= REQUIRED_APPROVALS ? 'approved' : 'pending' });
}, 'บันทึกการอนุมัติไม่สำเร็จ'));

router.post('/:id/reopen', requireApprover, (req, res) => withOrder(req, res, async (conn, order) => {
  if (!['pending', 'approved'].includes(order.status)) return refuse(409, 'แก้ได้เฉพาะใบที่ยังไม่ได้สั่ง');
  if (order.signed_count === 0) return ok();
  await conn.query('DELETE FROM supply_order_approvals WHERE order_id = ? AND shop_id = ?', [order.id, req.shopId]);
  await conn.query("UPDATE supply_orders SET status = 'pending', approved_at = NULL WHERE id = ? AND shop_id = ?", [order.id, req.shopId]);
  return ok();
}, 'เปิดใบให้แก้ไม่สำเร็จ'));

router.post('/:id/reject', requireApprover, (req, res) => withOrder(req, res, async (conn, order) => {
  if (['received', 'rejected'].includes(order.status)) return refuse(409, 'ใบนี้ปิดไปแล้ว');
  const reason = String(req.body?.reason || '').trim();
  if (!reason) return refuse(400, 'กรุณาใส่เหตุผลที่ไม่อนุมัติ');
  if (reason.length > MAX_REASON) return refuse(400, `เหตุผลยาวได้ไม่เกิน ${MAX_REASON} ตัวอักษร`);
  await conn.query(
    "UPDATE supply_orders SET status = 'rejected', reject_reason = ?, rejected_by = ?, rejected_at = NOW() WHERE id = ? AND shop_id = ?",
    [reason, req.user.id, order.id, req.shopId]
  );
  return ok();
}, 'บันทึกไม่สำเร็จ'));

router.post('/:id/ordered', requireApprover, (req, res) => withOrder(req, res, async (conn, order) => {
  if (order.status !== 'approved') return refuse(409, `ต้องอนุมัติครบ ${REQUIRED_APPROVALS} คนก่อนจึงจะสั่งได้`);
  await conn.query("UPDATE supply_orders SET status = 'ordered', ordered_by = ?, ordered_at = NOW() WHERE id = ? AND shop_id = ?", [req.user.id, order.id, req.shopId]);
  return ok();
}, 'บันทึกไม่สำเร็จ'));

router.post('/:id/received', requireApprover, (req, res) => withOrder(req, res, async (conn, order) => {
  if (order.status !== 'ordered') return refuse(409, 'ต้องกด "สั่งแล้ว" ก่อน');
  await conn.query("UPDATE supply_orders SET status = 'received', received_by = ?, received_at = NOW() WHERE id = ? AND shop_id = ?", [req.user.id, order.id, req.shopId]);
  return ok();
}, 'บันทึกไม่สำเร็จ'));

module.exports = router;
