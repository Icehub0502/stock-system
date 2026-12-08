// Remove zero-width characters (pasted in from LINE / Word) from sale / service item names, and from the price keys
// made from such names — plan step 4 of docs/plans/repair-worksheet-part-images.md.
//
//   node scripts/clean_invisible_item_names.js            dry run: reads only, lists what would change
//   node scripts/clean_invisible_item_names.js --apply    writes, in one transaction
//
// What changes:
//   service_items.product_name, service_item_components.component_name   the characters are removed
//   model_item_prices / price_observations / price_list_hidden .item_key  rewritten as normalizeName() now makes it
// Names look the same on screen before and after. MySQL (utf8mb4_unicode_ci) already compares the old and new text as
// equal, so lookups in SQL and the unique keys are not affected; the code compares keys in JavaScript too, which is
// why the stored keys are rewritten. Bills and quotations keep the names they were printed with. Nothing is deleted.
// The old values are written to dev_audit_log (action invisible_item_names_apply) so a row can be put back by hand.
const { stripInvisible } = require('../src/utils/serviceCategories');
const { itemKey } = require('../src/utils/modelPrices');

const KEY_TABLES = ['model_item_prices', 'price_observations', 'price_list_hidden'];
const hasInvisible = (text) => typeof text === 'string' && stripInvisible(text) !== text;

// conn: a connection, already in a transaction when apply is true. Returns what changed (or would change).
async function cleanInvisible(conn, apply = false) {
  const lock = apply ? ' FOR UPDATE' : '';
  const report = { items: [], components: [], keys: {} };

  const [items] = await conn.query(`SELECT id, shop_id, product_name FROM service_items${lock}`);
  for (const r of items.filter((i) => hasInvisible(i.product_name))) {
    const name = stripInvisible(r.product_name);
    if (apply) {
      await conn.execute('UPDATE service_items SET product_name = ? WHERE id = ? AND shop_id = ? AND product_name = BINARY ?',
        [name, r.id, r.shop_id, r.product_name]);
    }
    report.items.push({ id: Number(r.id), shop_id: Number(r.shop_id), from: r.product_name, to: name });
  }

  const [components] = await conn.query(`SELECT id, component_name FROM service_item_components${lock}`);
  for (const r of components.filter((c) => hasInvisible(c.component_name))) {
    const name = stripInvisible(r.component_name);
    if (apply) {
      await conn.execute('UPDATE service_item_components SET component_name = ? WHERE id = ? AND component_name = BINARY ?',
        [name, r.id, r.component_name]);
    }
    report.components.push({ id: Number(r.id), from: r.component_name, to: name });
  }

  for (const table of KEY_TABLES) {
    // the same text compares equal with and without the characters, so keys are found and rewritten as raw bytes
    const [keys] = await conn.query(`SELECT DISTINCT item_key FROM ${table}${lock}`);
    report.keys[table] = 0;
    for (const { item_key: key } of keys.filter((k) => hasInvisible(k.item_key))) {
      const clean = itemKey(key);
      if (apply) {
        const [res] = await conn.execute(`UPDATE ${table} SET item_key = ? WHERE item_key = BINARY ?`, [clean, key]);
        report.keys[table] += res.affectedRows;
      } else {
        const [[n]] = await conn.query(`SELECT COUNT(*) AS n FROM ${table} WHERE item_key = BINARY ?`, [key]);
        report.keys[table] += Number(n.n);
      }
    }
  }
  return report;
}

function formatReport(report, apply) {
  const out = [`=== ${apply ? 'APPLY' : 'DRY RUN (ยังไม่เขียนอะไร)'} ===`];
  out.push(`ชื่อรายการขาย/บริการ: ${report.items.length}`);
  report.items.forEach((i) => out.push(`  shop ${i.shop_id} #${i.id} "${i.to}"`));
  out.push(`รายการย่อยของชุด: ${report.components.length}`);
  Object.entries(report.keys).forEach(([table, n]) => out.push(`${table}: ${n} แถว`));
  return out.join('\n');
}

async function run(db, apply = false) {
  const conn = await db.getConnection();
  try {
    if (!apply) return await cleanInvisible(conn, false);
    await conn.beginTransaction();
    try {
      const report = await cleanInvisible(conn, true);
      await conn.query("INSERT INTO dev_audit_log (username, action, detail) VALUES ('script', 'invisible_item_names_apply', ?)",
        [JSON.stringify({ items: report.items.map(({ id, from }) => ({ id, from })), components: report.components.map(({ id, from }) => ({ id, from })), keys: report.keys })]);
      await conn.commit();
      return report;
    } catch (err) {
      await conn.rollback();
      throw err;
    }
  } finally {
    conn.release();
  }
}

if (require.main === module) {
  const apply = process.argv.includes('--apply');
  const pool = require('../src/db/pool');
  run(pool, apply)
    .then((report) => console.log(formatReport(report, apply)))
    .catch((err) => {
      console.error('FAILED:', err.code || '', err.message);
      process.exitCode = 1;
    })
    .finally(() => pool.end());
}

module.exports = { cleanInvisible, run, hasInvisible };
