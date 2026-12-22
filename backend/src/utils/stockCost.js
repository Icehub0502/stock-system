// What an item costs: the average of the lines received for it, weighted by quantity. A line without its own price is
// valued at the cost typed on the item (manual_cost, สต๊อกรวม), and left out when the item has none either; cancelled
// receives are ignored. With no line to count the typed cost is used, and when that is missing too the item has no cost
// (null). Called whenever a received line gets its cost, a bill is closed, or the item's cost is typed.
async function recomputeItemCost(conn, itemId, shopId) {
  const [[row]] = await conn.query(
    `SELECT SUM(l.qty * COALESCE(l.unit_cost, i.manual_cost)) AS total, SUM(l.qty) AS qty
     FROM stock_receive_lines l
     JOIN receipt_sessions s ON s.id = l.receipt_session_id
     JOIN stock_items i ON i.id = l.item_id
     WHERE l.item_id = ? AND s.shop_id = ? AND i.shop_id = ? AND l.applied_at IS NOT NULL AND l.voided_at IS NULL
       AND COALESCE(l.unit_cost, i.manual_cost) IS NOT NULL`,
    [itemId, shopId, shopId]
  );
  const qty = Number(row.qty) || 0;
  if (qty > 0) {
    await conn.query('UPDATE stock_items SET avg_cost = ? WHERE id = ? AND shop_id = ?', [Math.round((Number(row.total) / qty) * 100) / 100, itemId, shopId]);
  } else {
    await conn.query('UPDATE stock_items SET avg_cost = manual_cost WHERE id = ? AND shop_id = ?', [itemId, shopId]);
  }
}

// price per piece from client input: null when empty, NaN-safe, never negative
function parseUnitCost(value) {
  if (value === undefined || value === null || value === '') return { value: null };
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 10000000) return { error: 'ต้นทุนต่อชิ้นไม่ถูกต้อง' };
  return { value: Math.round(n * 100) / 100 };
}

// The cost typed on the item in สต๊อกรวม (null clears it), then the item's cost worked out again
async function setItemCost(conn, itemId, shopId, cost) {
  await conn.query('UPDATE stock_items SET manual_cost = ? WHERE id = ? AND shop_id = ?', [cost, itemId, shopId]);
  await recomputeItemCost(conn, itemId, shopId);
}

module.exports = { recomputeItemCost, parseUnitCost, setItemCost };
