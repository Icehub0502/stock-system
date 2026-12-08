// scripts/clean_invisible_item_names.js: zero-width characters out of item names and the price keys made from them.
const pool = require('../src/db/pool');
const { run, hasInvisible } = require('../scripts/clean_invisible_item_names');
const { normalizeName } = require('../src/utils/normalizeName');

const TAG = `ZwT${Date.now().toString(36)}`;
const ZWSP = String.fromCharCode(0x200B);
const dirtyName = `${TAG} แท่นเครื่อง${ZWSP} 3 ตัว`;
const dirtyKey = `${TAG.toLowerCase()}แท่นเครื่อง${ZWSP}3ตัว`;
let itemId;
let componentId;

const nameOf = async () => (await pool.query('SELECT product_name FROM service_items WHERE id = ?', [itemId]))[0][0].product_name;
const hiddenKeys = async () => (await pool.query('SELECT item_key FROM price_list_hidden WHERE shop_id = 1 AND item_name LIKE ?', [`${TAG}%`]))[0]
  .map((r) => r.item_key);

beforeAll(async () => {
  const [r] = await pool.query("INSERT INTO service_items (shop_id, category, product_name, is_set) VALUES (1, 'เครื่องยนต์', ?, 1)", [dirtyName]);
  itemId = r.insertId;
  const [c] = await pool.query('INSERT INTO service_item_components (service_item_id, component_name) VALUES (?, ?)', [itemId, `ยาง${ZWSP}แท่น`]);
  componentId = c.insertId;
  await pool.query('INSERT INTO price_list_hidden (shop_id, item_key, item_name) VALUES (1, ?, ?)', [dirtyKey, dirtyName]);
});

afterAll(async () => {
  await pool.query('DELETE FROM service_items WHERE id = ?', [itemId]);
  await pool.query('DELETE FROM price_list_hidden WHERE shop_id = 1 AND item_name LIKE ?', [`${TAG}%`]);
  await pool.query("DELETE FROM dev_audit_log WHERE action = 'invisible_item_names_apply' AND detail LIKE ?", [`%${TAG}%`]);
  await pool.end();
});

test('names and keys made by normalizeName ignore the characters', () => {
  expect(normalizeName(dirtyName)).toBe(normalizeName(`${TAG} แท่นเครื่อง 3 ตัว`));
  expect(hasInvisible(dirtyName)).toBe(true);
});

test('a dry run lists the rows and writes nothing', async () => {
  const report = await run(pool, false);
  expect(report.items.some((i) => i.id === itemId)).toBe(true);
  expect(report.keys.price_list_hidden).toBeGreaterThanOrEqual(1);
  expect(await nameOf()).toBe(dirtyName);
});

test('apply removes them from the name, the set parts and the stored key; a second run finds nothing', async () => {
  await run(pool, true);
  expect(await nameOf()).toBe(`${TAG} แท่นเครื่อง 3 ตัว`);
  const [[comp]] = await pool.query('SELECT component_name FROM service_item_components WHERE id = ?', [componentId]);
  expect(comp.component_name).toBe('ยางแท่น');
  expect(await hiddenKeys()).toEqual([normalizeName(dirtyName)]);
  const again = await run(pool, false);
  expect(again.items.some((i) => i.id === itemId)).toBe(false);
});
