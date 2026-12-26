// Fill in the supplier of stock items that have none, from the last receive bill they came in on (owner 2026-12-26).
// Since then, confirming a receive bill sets the supplier of its items (POST /stock-receive/sessions/:id/commit); this
// does the same once for items received before. Items that already have a supplier are left alone.
//
// Usage (from backend/):
//   node scripts/backfill-item-supplier.js           dry run: lists what would change, per branch
//   node scripts/backfill-item-supplier.js --apply   writes it
require('dotenv').config();
const pool = require('../src/db/pool');

const apply = process.argv.includes('--apply');

async function main() {
  const [rows] = await pool.query(
    `SELECT i.id, i.shop_id, i.description, rs.supplier_id, rs.supplier_name
     FROM stock_items i
     JOIN stock_item_movements m ON m.id = (
       SELECT MAX(m2.id) FROM stock_item_movements m2
       JOIN receipt_sessions s2 ON s2.id = m2.receipt_session_id
       WHERE m2.item_id = i.id AND m2.reason = 'receive' AND m2.voided_at IS NULL
         AND s2.shop_id = i.shop_id AND s2.supplier_id IS NOT NULL
     )
     JOIN receipt_sessions rs ON rs.id = m.receipt_session_id
     WHERE i.supplier_id IS NULL AND i.is_active = 1
     ORDER BY i.shop_id, rs.supplier_name, i.id`
  );
  const byShop = new Map();
  for (const r of rows) {
    if (!byShop.has(r.shop_id)) byShop.set(r.shop_id, new Map());
    const suppliers = byShop.get(r.shop_id);
    suppliers.set(r.supplier_name, (suppliers.get(r.supplier_name) || 0) + 1);
  }
  console.log(`${rows.length} item(s) without a supplier came in on a bill that names one`);
  for (const [shopId, suppliers] of byShop) {
    console.log(`  shop ${shopId}: ${[...suppliers].map(([name, n]) => `${name} ${n}`).join(', ')}`);
  }
  if (!apply) {
    console.log('dry run: nothing changed (add --apply to write)');
    return;
  }
  let changed = 0;
  for (const r of rows) {
    const [res] = await pool.execute(
      'UPDATE stock_items SET supplier_id = ? WHERE id = ? AND shop_id = ? AND supplier_id IS NULL',
      [r.supplier_id, r.id, r.shop_id]
    );
    changed += res.affectedRows;
  }
  console.log(`done: ${changed} item(s) now have their supplier`);
}

main()
  .catch((err) => {
    console.error('backfill failed:', err.message);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
