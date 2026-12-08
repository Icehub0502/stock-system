const express = require('express');
const pool = require('../db/pool');
const { authenticate, requireRole } = require('../middleware/auth');
const { ownsRow } = require('../utils/tenant');
const { normalizeName } = require('../utils/normalizeName');
const { isServiceCategory, cleanCategoryText } = require('../utils/serviceCategories');

// How far back "ใช้บ่อย" (frequently used) looks
const USAGE_DAYS = 90;
const usageKey = (name) => normalizeName(cleanCategoryText(name));

// Bills (receipts) of the shop in the last USAGE_DAYS days that carry each item, matched by name: receipt lines
// keep only the printed name (service_item_id is almost never filled), so the name with spaces, case and
// punctuation ignored is the link. Returns Map(usageKey -> number of bills).
async function loadUsageByName(shopId) {
  const [rows] = await pool.query(
    `SELECT ri.product_name_snapshot AS name, COUNT(DISTINCT ri.receipt_id) AS bills
     FROM receipt_items ri
     JOIN receipts r ON r.id = ri.receipt_id AND r.shop_id = ?
     WHERE r.receipt_date >= CURDATE() - INTERVAL ? DAY
     GROUP BY ri.product_name_snapshot`,
    [shopId, USAGE_DAYS]
  );
  const usage = new Map();
  rows.forEach((r) => {
    const key = usageKey(r.name);
    if (key) usage.set(key, (usage.get(key) || 0) + Number(r.bills));
  });
  return usage;
}

const CATEGORY_ERROR = 'หมวดหมู่ไม่ถูกต้อง กรุณาเลือกหมวดจากรายการที่มีให้';

const router = express.Router();
router.use(authenticate);

router.get('/', requireRole('office'), async (req, res) => {
  try {
    const { search } = req.query;
    let query = `SELECT si.*, w.warranty_name, w.warranty_year, w.warranty_month, w.warranty_km
                 FROM service_items si
                 LEFT JOIN warranties w ON si.warranty_id = w.id
                 WHERE si.shop_id = ? AND si.is_active = 1`;
    const params = [req.shopId];
    if (search) {
      query += ' AND (si.product_name LIKE ? OR si.category LIKE ?)';
      const term = `%${search}%`;
      params.push(term, term);
    }
    query += ' ORDER BY si.category ASC, si.product_name ASC';
    // จำกัดแค่ตอนค้นหากว้าง ๆ (กันโหลดหนักถ้า search คำสั้นแล้วแมตช์เยอะมาก) — ตอน
    // โหลดทั้งแคตตาล็อกแบบไม่ค้นหา (หน้าสร้างใบเสนอราคาต้องเห็นครบทุกหมวด) ห้าม
    // ครอบ LIMIT เด็ดขาด เพราะเคยทำให้รายการท้าย ๆ ตามลำดับตัวอักษร (เช่น "โช๊คหน้า")
    // หายไปจากตัวเลือกเงียบ ๆ พอแคตตาล็อกโตเกิน 200 แถว
    if (search) {
      query += ' LIMIT 200';
    }
    const [rows] = await pool.execute(query, params);
    // ?with_usage=1: how many bills of this shop used each item lately (the item picker's "ใช้บ่อย")
    if (req.query.with_usage === '1') {
      const usage = await loadUsageByName(req.shopId);
      rows.forEach((r) => { r.usage_count = usage.get(usageKey(r.product_name)) || 0; });
    }
    res.json({ success: true, data: rows });
  } catch (err) {
    console.error('Error loading service items:', err);
    res.status(500).json({ error: 'โหลดรายการสินค้า/บริการไม่สำเร็จ' });
  }
});

router.get('/:id/components', requireRole('office'), async (req, res) => {
  try {
    const [rows] = await pool.execute(
      `SELECT c.* FROM service_item_components c
       JOIN service_items s ON s.id = c.service_item_id
       WHERE c.service_item_id = ? AND s.shop_id = ? ORDER BY c.sort_order ASC, c.id ASC`,
      [req.params.id, req.shopId]
    );
    res.json({ success: true, data: rows });
  } catch (err) {
    console.error('Error loading set components:', err);
    res.status(500).json({ error: 'โหลดรายการย่อยของชุดไม่สำเร็จ' });
  }
});

async function saveComponents(conn, serviceItemId, components) {
  await conn.execute('DELETE FROM service_item_components WHERE service_item_id = ?', [serviceItemId]);
  let sortOrder = 0;
  for (const comp of components) {
    const name = comp.component_name?.toString().trim();
    if (!name) continue;
    await conn.execute(
      'INSERT INTO service_item_components (service_item_id, component_name, default_qty, sort_order) VALUES (?, ?, ?, ?)',
      [serviceItemId, name, Number(comp.default_qty) > 0 ? Number(comp.default_qty) : 1, sortOrder]
    );
    sortOrder += 1;
  }
}

router.post('/', requireRole('office'), async (req, res) => {
  const { category, product_name, warranty_id, is_set, components } = req.body;
  if (!category || !product_name) {
    return res.status(400).json({ error: 'กรุณากรอกข้อมูลรายการสินค้า/บริการให้ครบถ้วน' });
  }
  if (!isServiceCategory(category)) {
    return res.status(400).json({ error: CATEGORY_ERROR });
  }
  if (is_set && (!Array.isArray(components) || components.filter((c) => c.component_name?.toString().trim()).length === 0)) {
    return res.status(400).json({ error: 'กรุณาเพิ่มรายการย่อยอย่างน้อยหนึ่งรายการสำหรับชุดสินค้า' });
  }

  let conn;
  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();

    if (warranty_id && !(await ownsRow(conn, 'warranties', warranty_id, req.shopId))) {
      await conn.rollback();
      return res.status(404).json({ error: 'ไม่พบการรับประกันที่เลือก' });
    }

    // A set carries a warranty for the whole group just like a regular
    // item — price is intentionally NOT stored here; staff fill it in per
    // line when the set is expanded on the receipt.
    const [result] = await conn.execute(
      'INSERT INTO service_items (shop_id, category, product_name, warranty_id, is_set) VALUES (?, ?, ?, ?, ?)',
      [req.shopId, category, product_name, warranty_id || null, is_set ? 1 : 0]
    );

    if (is_set) {
      await saveComponents(conn, result.insertId, components);
    }

    await conn.commit();
    res.status(201).json({ success: true, data: { id: result.insertId } });
  } catch (err) {
    if (conn) {
      try { await conn.rollback(); } catch (rollbackErr) { console.error('Rollback error:', rollbackErr); }
    }
    console.error('Error creating service item:', err);
    res.status(500).json({ error: 'สร้างรายการสินค้า/บริการไม่สำเร็จ' });
  } finally {
    if (conn) conn.release();
  }
});

router.put('/:id', requireRole('office'), async (req, res) => {
  const { category, product_name, warranty_id, is_active, is_set, components } = req.body;
  if (!category || !product_name) {
    return res.status(400).json({ error: 'กรุณากรอกข้อมูลรายการสินค้า/บริการให้ครบถ้วน' });
  }
  if (!isServiceCategory(category)) {
    return res.status(400).json({ error: CATEGORY_ERROR });
  }
  if (is_set && (!Array.isArray(components) || components.filter((c) => c.component_name?.toString().trim()).length === 0)) {
    return res.status(400).json({ error: 'กรุณาเพิ่มรายการย่อยอย่างน้อยหนึ่งรายการสำหรับชุดสินค้า' });
  }

  let conn;
  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();

    if (warranty_id && !(await ownsRow(conn, 'warranties', warranty_id, req.shopId))) {
      await conn.rollback();
      return res.status(404).json({ error: 'ไม่พบการรับประกันที่เลือก' });
    }

    const [result] = await conn.execute(
      'UPDATE service_items SET category = ?, product_name = ?, warranty_id = ?, is_active = ?, is_set = ? WHERE id = ? AND shop_id = ?',
      [
        category,
        product_name,
        warranty_id || null,
        is_active ? 1 : 0,
        is_set ? 1 : 0,
        req.params.id,
        req.shopId
      ]
    );

    if (result.affectedRows === 0) {
      await conn.rollback();
      return res.status(404).json({ error: 'ไม่พบรายการ' });
    }

    if (is_set) {
      await saveComponents(conn, req.params.id, components);
    } else {
      await conn.execute('DELETE FROM service_item_components WHERE service_item_id = ?', [req.params.id]);
    }

    await conn.commit();
    res.json({ success: true, message: 'อัปเดตรายการสำเร็จ' });
  } catch (err) {
    if (conn) {
      try { await conn.rollback(); } catch (rollbackErr) { console.error('Rollback error:', rollbackErr); }
    }
    console.error('Error updating service item:', err);
    res.status(500).json({ error: 'อัปเดตรายการไม่สำเร็จ' });
  } finally {
    if (conn) conn.release();
  }
});

router.delete('/:id', requireRole('office'), async (req, res) => {
  try {
    const [result] = await pool.execute('DELETE FROM service_items WHERE id = ? AND shop_id = ?', [req.params.id, req.shopId]);
    if (result.affectedRows === 0) {
      return res.status(404).json({ error: 'ไม่พบรายการ' });
    }
    res.json({ success: true, message: 'ลบรายการสำเร็จ' });
  } catch (err) {
    console.error('Error deleting service item:', err);
    res.status(500).json({ error: 'ลบรายการไม่สำเร็จ' });
  }
});

module.exports = router;
