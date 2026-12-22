// Excel export / import of the stock page: GET /api/stock-items/export, POST /api/stock-items/import
// (preview without plan_id, save with it). Everything runs in a throw-away shop.
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { createApp } = require('../src/app');
const pool = require('../src/db/pool');
const { createShop, dropShop, getManagerToken } = require('./helpers');
const { fitmentsToText, textToFitments } = require('../src/utils/stockImport');

const app = createApp();
let shop;
let cat;
let cat2;

const as = (token) => ({ Authorization: `Bearer ${token}` });
const api = (method, url, token = shop.managerToken) => request(app)[method](`/api/stock-items${url}`).set(as(token));
const addItem = async (body) => {
  const res = await api('post', '').send({ category_id: cat, description: '', ...body });
  expect(res.status).toBe(201);
  return res.body.id;
};
// rows as the browser sends them: the line in Excel + the exported values
async function exported() {
  const res = await api('get', '/export');
  expect(res.status).toBe(200);
  const base = res.body.data.rows;
  return { base, rows: base.map((r, i) => ({ ...r, row: i + 2 })) };
}
const send = (file, extra = {}, token) => api('post', '/import', token).send({ ...file, file_name: 'stock.xlsx', ...extra });
async function preview(file) {
  const res = await send(file);
  expect(res.status).toBe(200);
  return res.body.data;
}
async function importFile(file) {
  const plan = await preview(file);
  expect(plan.errors).toEqual([]);
  const res = await send(file, { plan_id: plan.plan_id });
  expect(res.status).toBe(200);
  return { ...res.body.data, plan };
}
const getItem = async (id) => (await api('get', '')).body.find((i) => i.id === id);
const rowOf = (file, id, position = '') => file.rows.find((r) => r.id === String(id) && r.position === position);
const newRow = (over) => ({ row: 90, id: '', category: 'แร็ค', position: '', code: '', description: '', qty: '', min_stock: '', location: '', fitments: '', ...over });

beforeAll(async () => {
  shop = await createShop();
  const add = async (name) => (await pool.query('INSERT INTO stock_categories (shop_id, name, sort_order) VALUES (?, ?, 1)', [shop.shopId, name]))[0].insertId;
  cat = await add('แร็ค');
  cat2 = await add('โช๊ค');
});

beforeEach(async () => {
  await pool.query('DELETE m FROM stock_item_movements m JOIN stock_items i ON i.id = m.item_id WHERE i.shop_id = ?', [shop.shopId]);
  await pool.query('DELETE FROM stock_items WHERE shop_id = ?', [shop.shopId]);
  await pool.query('DELETE FROM stock_imports WHERE shop_id = ?', [shop.shopId]);
});

afterAll(async () => {
  await dropShop(shop.shopId);
  await pool.end();
});

describe('fitments as one cell', () => {
  test.each([
    [[], ''],
    [[{ brand: 'TOYOTA', model: 'VIGO', year_from: 2005, year_to: 2015 }, { brand: 'HONDA', model: 'CITY', year_from: null, year_to: null }], 'TOYOTA | VIGO | 2005-2015; HONDA | CITY'],
    [[{ brand: 'ISUZU', model: 'D-MAX / MU-7', year_from: 2012, year_to: null }], 'ISUZU | D-MAX / MU-7 | 2012+'],
    [[{ brand: 'KIA', model: 'PICANTO', year_from: null, year_to: 2010 }], 'KIA | PICANTO | -2010'],
    [[{ brand: 'MG', model: 'ZS', year_from: 2020, year_to: 2020 }], 'MG | ZS | 2020'],
  ])('written and read back the same', (fitments, text) => {
    expect(fitmentsToText(fitments)).toBe(text);
    expect(textToFitments(text)).toEqual({ fitments });
  });

  test('refuses what it cannot read', () => {
    ['TOYOTA VIGO', 'TOYOTA | VIGO | 48-58', 'TOYOTA | VIGO | 2015-2005', '| VIGO', 'A | B | 2005 | x'].forEach((text) => {
      expect(textToFitments(text).error).toBeTruthy();
    });
  });
});

test('a file imported back untouched changes nothing', async () => {
  await addItem({ oem_code: 'A-1', stock_qty: 3, description: 'แร็ค VIGO', fitments: [{ brand: 'TOYOTA', model: 'VIGO', year_from: 2005 }] });
  await addItem({ has_sides: true, codes: { left: 'L-1', right: 'R-1' }, stocks: { left: 1, right: 2 } });
  const file = await exported();
  expect(file.rows.map((r) => [r.position, r.code, r.qty])).toEqual([['', 'A-1', '3'], ['ซ้าย', 'L-1', '1'], ['ขวา', 'R-1', '2']]);
  const plan = await preview(file);
  expect(plan).toMatchObject({ errors: [], warnings: [], changes: [], new_items: [] });
  expect((await send(file, { plan_id: plan.plan_id })).status).toBe(400);
});

test('changed cells are saved, with the quantity in the history and the import kept', async () => {
  const plain = await addItem({ oem_code: 'A-1', stock_qty: 3 });
  const sided = await addItem({ has_sides: true, codes: { left: 'L-1', right: 'R-1' }, stocks: { left: 1, right: 2 } });
  const file = await exported();
  Object.assign(rowOf(file, plain), { qty: 10, description: 'แร็คใหม่', min_stock: '4', location: 'A-3', category: 'โช๊ค', fitments: 'TOYOTA | VIGO | 2005-2015' });
  Object.assign(rowOf(file, sided, 'ขวา'), { qty: '1,005', code: 'R-9' });
  rowOf(file, sided, 'ซ้าย').location = 'B-1'; // on one of the two rows is enough

  const before = await getItem(plain);
  await preview(file);
  expect(await getItem(plain)).toEqual(before); // a preview saves nothing

  const { import_id: importId, summary } = await importFile(file);
  expect(summary).toEqual({ updated_items: 2, created_items: 0, qty_changes: 2, skipped_cells: 0 });
  expect(await getItem(plain)).toMatchObject({
    category_id: cat2, stock_qty: 10, description: 'แร็คใหม่', min_stock: 4, location: 'A-3',
    fitments: [{ brand: 'TOYOTA', model: 'VIGO', year_from: 2005, year_to: 2015 }],
  });
  expect(await getItem(sided)).toMatchObject({
    stock_qty: 1006, location: 'B-1', oem_code: 'L-1',
    positions: [{ position: 'left', qty: 1, oem_code: 'L-1' }, { position: 'right', qty: 1005, oem_code: 'R-9' }],
  });

  const [moves] = await pool.query(
    `SELECT m.item_id, m.qty_before, m.qty_after, m.position, m.note FROM stock_item_movements m
     JOIN stock_items i ON i.id = m.item_id WHERE i.shop_id = ? AND m.reason = 'set' ORDER BY m.id`, [shop.shopId]
  );
  expect(moves).toEqual([
    { item_id: plain, qty_before: 3, qty_after: 10, position: null, note: `นำเข้า Excel #${importId}` },
    { item_id: sided, qty_before: 2, qty_after: 1005, position: 'right', note: `นำเข้า Excel #${importId}` },
  ]);
  const history = (await api('get', '/imports')).body.data;
  expect(history).toHaveLength(1);
  expect(history[0]).toMatchObject({ id: importId, file_name: 'stock.xlsx', updated_items: 2, qty_changes: 2 });

  // the same file once more: everything already stands like that
  expect((await preview(file)).changes).toEqual([]);
});

test('stock paid out after the export is not written over, the rest is saved', async () => {
  const id = await addItem({ oem_code: 'A-1', stock_qty: 5 });
  const file = await exported();
  Object.assign(rowOf(file, id), { qty: '8', location: 'C-1' });
  await api('patch', `/${id}/qty`).send({ set_to: 4, reason: 'recount' });

  const { plan } = await importFile(file);
  expect(plan.warnings).toHaveLength(1);
  expect(plan.warnings[0].message).toMatch(/จาก "5" เป็น "4"/);
  expect(await getItem(id)).toMatchObject({ stock_qty: 4, location: 'C-1' });
});

test('stock that changes between the preview and the confirmation: nothing saved, new preview returned', async () => {
  const id = await addItem({ oem_code: 'A-1', stock_qty: 5 });
  const file = await exported();
  Object.assign(rowOf(file, id), { qty: '8', location: 'C-1' });
  const plan = await preview(file);
  await api('patch', `/${id}/qty`).send({ set_to: 4, reason: 'recount' });

  const res = await send(file, { plan_id: plan.plan_id });
  expect(res.status).toBe(409);
  expect(res.body.data.warnings).toHaveLength(1);
  expect(await getItem(id)).toMatchObject({ stock_qty: 4, location: null });
  expect((await send(file, { plan_id: res.body.data.plan_id })).status).toBe(200);
});

test('new rows become items: plain, and left/right rows as one item each', async () => {
  const file = {
    base: [],
    rows: [
      newRow({ row: 2, code: 'N-1', description: 'ของใหม่', qty: '2', min_stock: '3', location: 'Z-1', fitments: 'HONDA | CITY' }),
      newRow({ row: 3, category: 'โช๊ค', position: 'หน้าซ้าย', code: 'FL', description: 'โช๊ค', qty: '1' }),
      newRow({ row: 4, category: 'โช๊ค', position: 'หน้าขวา', code: 'FR', description: 'โช๊ค', qty: '2' }),
      newRow({ row: 5, position: 'ซ้าย', code: 'S1', qty: '1' }),
      newRow({ row: 6, position: 'ขวา', code: 'S2', qty: '1' }),
      newRow({ row: 7, position: 'ซ้าย', code: 'S3' }),
    ],
  };
  const { summary, plan } = await importFile(file);
  expect(summary.created_items).toBe(4);
  expect(plan.new_items.map((n) => [n.row, n.code, n.qty])).toEqual([
    [2, 'N-1', 2], [3, 'หน้าซ้าย FL, หน้าขวา FR', 3], [5, 'ซ้าย S1, ขวา S2', 2], [7, 'ซ้าย S3', 0],
  ]);
  const items = (await api('get', '')).body;
  expect(items.find((i) => i.oem_code === 'N-1')).toMatchObject({ stock_qty: 2, min_stock: 3, location: 'Z-1', fitments: [{ brand: 'HONDA', model: 'CITY' }] });
  expect(items.find((i) => i.oem_code === 'FL').positions.map((p) => [p.position, p.qty])).toEqual([
    ['front_left', 1], ['front_right', 2], ['rear_left', 0], ['rear_right', 0],
  ]);
});

test('every mistake is reported with its line, and one mistake stops the whole file', async () => {
  const a = await addItem({ oem_code: 'A-1', stock_qty: 1 });
  const b = await addItem({ oem_code: 'B-1', stock_qty: 1 });
  const file = await exported();
  Object.assign(rowOf(file, a), { qty: '-2', category: 'ไม่มีจริง', fitments: 'มั่ว' });
  rowOf(file, b).location = 'OK-1';
  file.rows.push(
    { ...rowOf(file, b), row: 10 },
    { ...rowOf(file, b), row: 11, id: '999999999' },
    newRow({ row: 12, code: 'b-1' }),
    newRow({ row: 13, code: 'C-1', qty: '1.5' }),
    newRow({ row: 14, code: 'D-1' }), newRow({ row: 15, code: 'D-1' }),
    newRow({ row: 16 }),
    newRow({ row: 17, position: 'กลาง', code: 'E-1' }),
    newRow({ row: 18, code: 'x'.repeat(101) }),
  );
  const plan = await preview(file);
  const rowsWithErrors = new Set(plan.errors.map((e) => e.row));
  expect([...rowsWithErrors].sort((x, y) => x - y)).toEqual([2, 10, 11, 12, 13, 15, 16, 17, 18]);
  expect(plan.errors.filter((e) => e.row === 2)).toHaveLength(3);

  expect((await send(file, { plan_id: plan.plan_id })).status).toBe(409);
  expect((await getItem(b)).location).toBeNull();
  expect((await api('get', '')).body).toHaveLength(2);
});

test('changing the code to one already used in the category is refused; a deleted code comes back', async () => {
  const a = await addItem({ oem_code: 'A-1' });
  await addItem({ oem_code: 'B-1' });
  const gone = await addItem({ oem_code: 'OLD-1' });
  await api('delete', `/${gone}`);
  const file = await exported();
  rowOf(file, a).code = 'B-1';
  expect((await preview(file)).errors[0].message).toMatch(/B-1 ซ้ำ/);

  const { plan } = await importFile({ base: [], rows: [newRow({ code: 'OLD-1', qty: '2', location: 'Q-1' })] });
  expect(plan.new_items[0].restores).toBe(true);
  expect(await getItem(gone)).toMatchObject({ stock_qty: 2, location: 'Q-1' });
});

test('old items need the exported values; a file made by hand can only add', async () => {
  const id = await addItem({ oem_code: 'A-1', stock_qty: 1 });
  const { rows } = await exported();
  rows[0].qty = '9';
  expect((await preview({ rows, base: [] })).errors[0].message).toMatch(/ต้นฉบับ/);
  expect((await getItem(id)).stock_qty).toBe(1);
});

test('who may do it: office exports but does not import, the accountant neither saves; other shops are out of reach', async () => {
  const id = await addItem({ oem_code: 'A-1', stock_qty: 1 });
  const file = await exported();
  rowOf(file, id).qty = '9';
  expect((await api('get', '/export', shop.token)).status).toBe(200);
  expect((await send(file, {}, shop.token)).status).toBe(403);
  expect((await api('get', '/imports', shop.token)).status).toBe(403);
  const accountant = jwt.sign({ id: shop.userId, username: 'office', role: 'accountant', shop_id: shop.shopId }, process.env.JWT_SECRET, { expiresIn: '1h' });
  expect((await send(file, {}, accountant)).status).toBe(403);

  const otherShop = await send(file, {}, await getManagerToken());
  expect(otherShop.body.data.errors[0].message).toMatch(/ไม่พบเลขรายการ/);
  expect((await getItem(id)).stock_qty).toBe(1);
});

test('bad bodies are refused', async () => {
  expect((await api('post', '/import').send({})).status).toBe(400);
  expect((await api('post', '/import').send({ rows: [] })).status).toBe(400);
  expect((await api('post', '/import').send({ rows: ['x'] })).status).toBe(400);
  expect((await api('post', '/import').send({ rows: [newRow({ code: 'A' })], base: 'x' })).status).toBe(400);
});

test('two thousand rows are saved in one go', async () => {
  const rows = Array.from({ length: 2000 }, (_, i) => newRow({ row: i + 2, code: `BULK-${i}`, qty: '1' }));
  const started = Date.now();
  await importFile({ base: [], rows });
  expect((await exported()).rows).toHaveLength(2000);
  expect(Date.now() - started).toBeLessThan(40000);
}, 60000);

test('reference number and supplier: typed on the form, searched, exported, and changed through Excel', async () => {
  const supplierOf = async (name) => (await pool.query('SELECT id FROM suppliers WHERE shop_id = ? AND name = ?', [shop.shopId, name]))[0];

  // the form: a new supplier name is added to the branch's suppliers
  const id = await addItem({ oem_code: 'REF-1', ref_code: 'BB-778', supplier_name: 'BBTECT' });
  expect(await supplierOf('BBTECT')).toHaveLength(1);
  let item = await getItem(id);
  expect(item).toMatchObject({ ref_code: 'BB-778', supplier_name: 'BBTECT' });
  expect((await api('get', '?q=BB-778')).body.map((i) => i.id)).toEqual([id]);

  // the same name in another spelling is the same supplier; an empty name clears it; not sent = kept
  const put = (body) => api('put', `/${id}`).send({ category_id: cat, oem_code: 'REF-1', description: '', min_stock: 1, ...body });
  expect((await put({ supplier_name: ' bbtect ' })).status).toBe(200);
  expect(await supplierOf('BBTECT')).toHaveLength(1);
  expect((await put({})).status).toBe(200);
  expect(await getItem(id)).toMatchObject({ ref_code: 'BB-778', supplier_name: 'BBTECT' });
  expect((await put({ ref_code: '', supplier_name: '' })).status).toBe(200);
  item = await getItem(id);
  expect(item.ref_code).toBeNull();
  expect(item.supplier_name).toBeNull();
  expect((await put({ supplier_name: 'x'.repeat(151) })).status).toBe(400);

  // Excel: both columns are exported; a changed supplier is added when new; a new row carries them too
  await put({ ref_code: 'R-1', supplier_name: 'BBTECT' });
  const file = await exported();
  expect(rowOf(file, id)).toMatchObject({ ref_code: 'R-1', supplier: 'BBTECT' });
  Object.assign(rowOf(file, id), { ref_code: 'R-2', supplier: 'รัตนา' });
  file.rows.push(newRow({ code: 'REF-2', qty: '1', ref_code: 'X-9', supplier: 'BBTECT' }));
  const { plan } = await importFile(file);
  expect(plan.changes.map((c) => c.field).sort()).toEqual(['ref_code', 'supplier']);
  expect(await getItem(id)).toMatchObject({ ref_code: 'R-2', supplier_name: 'รัตนา' });
  const added = (await api('get', '?q=REF-2')).body[0];
  expect(added).toMatchObject({ ref_code: 'X-9', supplier_name: 'BBTECT' });

  // a file from before these columns existed still imports and leaves them alone
  const old = await exported();
  old.rows.forEach((r) => { delete r.ref_code; delete r.supplier; });
  old.base.forEach((r) => { delete r.ref_code; delete r.supplier; });
  rowOf(old, id).description = 'แก้จากไฟล์เก่า';
  await importFile(old);
  expect(await getItem(id)).toMatchObject({ description: 'แก้จากไฟล์เก่า', ref_code: 'R-2', supplier_name: 'รัตนา' });
});

test('a location typed when adding an item is kept', async () => {
  const id = await addItem({ oem_code: 'LOC-1', location: 'A-3' });
  expect((await getItem(id)).location).toBe('A-3');
});
