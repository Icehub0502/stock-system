// นับสต๊อก: a blind count per category (or a random spot check), reviewed and applied by a manager. Applying moves
// each counted slot by counted − (stock when it was counted), so deductions made during the count are kept.
const request = require('supertest');
const jwt = require('jsonwebtoken');
const pool = require('../src/db/pool');
const { createApp } = require('../src/app');
const { createShop, dropShop } = require('./helpers');

const app = createApp();
const as = (token) => ({ Authorization: `Bearer ${token}` });
const unique = Date.now().toString(36);

let shop;
let otherShop;
let techToken;
let categoryId;
let otherCategoryId;
let wing; // left / right item
let bolt; // plain item
let forgotten; // plain item nobody counts
let elsewhere; // item of another category

async function addItem(catId, code, { qty = 0, sides = false, left = 0, right = 0 } = {}) {
  const [r] = await pool.query(
    'INSERT INTO stock_items (shop_id, category_id, oem_code, description, stock_qty, min_stock, has_sides) VALUES (?, ?, ?, ?, ?, 1, ?)',
    [shop.shopId, catId, code, `item ${code}`, sides ? left + right : qty, sides ? 1 : 0]
  );
  if (sides) {
    await pool.query("INSERT INTO stock_item_positions (item_id, position, qty, oem_code) VALUES (?, 'left', ?, ?), (?, 'right', ?, ?)",
      [r.insertId, left, `${code}L`, r.insertId, right, `${code}R`]);
  }
  return r.insertId;
}

const qtyOf = async (itemId, position = null) => {
  if (position) return (await pool.query('SELECT qty FROM stock_item_positions WHERE item_id = ? AND position = ?', [itemId, position]))[0][0].qty;
  return (await pool.query('SELECT stock_qty FROM stock_items WHERE id = ?', [itemId]))[0][0].stock_qty;
};

beforeAll(async () => {
  shop = await createShop();
  otherShop = await createShop();
  techToken = jwt.sign({ id: shop.userId, username: 'office', role: 'technician', shop_id: shop.shopId }, process.env.JWT_SECRET, { expiresIn: '1h' });
  const [c1] = await pool.query('INSERT INTO stock_categories (shop_id, name, sort_order) VALUES (?, ?, 1)', [shop.shopId, `ปีกนก ${unique}`]);
  const [c2] = await pool.query('INSERT INTO stock_categories (shop_id, name, sort_order) VALUES (?, ?, 2)', [shop.shopId, `แร็ค ${unique}`]);
  categoryId = c1.insertId;
  otherCategoryId = c2.insertId;
  wing = await addItem(categoryId, `WG${unique}`, { sides: true, left: 4, right: 4 });
  bolt = await addItem(categoryId, `BT${unique}`, { qty: 3 });
  forgotten = await addItem(categoryId, `FG${unique}`, { qty: 2 });
  elsewhere = await addItem(otherCategoryId, `RK${unique}`, { qty: 1 });
});

afterAll(async () => {
  await dropShop(shop.shopId);
  await dropShop(otherShop.shopId);
});

describe('a category count', () => {
  let countId;

  test('a manager opens it, once per category; staff may not', async () => {
    expect((await request(app).post('/api/stock-counts').set(as(techToken)).send({ category_id: categoryId })).status).toBe(403);
    const res = await request(app).post('/api/stock-counts').set(as(shop.managerToken)).send({ category_id: categoryId });
    expect(res.status).toBe(201);
    countId = res.body.id;
    const again = await request(app).post('/api/stock-counts').set(as(shop.managerToken)).send({ category_id: categoryId });
    expect(again.status).toBe(409);
    expect(again.body.count_id).toBe(countId);
    expect((await request(app).post('/api/stock-counts').set(as(shop.managerToken)).send({ category_id: 99999999 })).status).toBe(404);
  });

  test('staff find what they scan without ever seeing the system quantity', async () => {
    const found = await request(app).get(`/api/stock-counts/${countId}/find`).query({ code: `WG${unique}R` }).set(as(techToken));
    expect(found.status).toBe(200);
    expect(found.body.data).toHaveLength(1);
    expect(found.body.data[0].positions.map((p) => p.position)).toEqual(['left', 'right']);
    expect(JSON.stringify(found.body)).not.toMatch(/"qty"|stock_qty|system_qty|current_qty/);
    // a label of another category says where it belongs
    const other = await request(app).get(`/api/stock-counts/${countId}/find`).query({ code: `RK${unique}` }).set(as(techToken));
    expect(other.body.data).toHaveLength(0);
    expect(other.body.elsewhere).toBe(`แร็ค ${unique}`);
    // a scanned JSON label of the old wing-arm stock is read too
    const json = await request(app).get(`/api/stock-counts/${countId}/find`).query({ code: JSON.stringify({ sku: `BT${unique}`, name: 'x' }) }).set(as(techToken));
    expect(json.body.data[0].item_id).toBe(bolt);
  });

  test('counting: per position, a plain item, and refusals', async () => {
    const put = (body, token = techToken) => request(app).put(`/api/stock-counts/${countId}/lines`).set(as(token)).send(body);
    expect((await put({ item_id: wing, counts: [{ position: 'left', qty: 2 }, { position: 'right', qty: 4 }] })).status).toBe(200);
    expect((await put({ item_id: bolt, counts: [{ position: null, qty: 5 }] })).status).toBe(200);
    expect((await put({ item_id: wing, counts: [{ position: null, qty: 1 }] })).status).toBe(400); // needs a side
    expect((await put({ item_id: bolt, counts: [{ position: null, qty: -1 }] })).status).toBe(400);
    expect((await put({ item_id: elsewhere, counts: [{ position: null, qty: 1 }] })).status).toBe(400); // other category
    expect((await put({ item_id: bolt, counts: [{ position: null, qty: 1 }] }, otherShop.managerToken)).status).toBe(404);

    const staffView = await request(app).get(`/api/stock-counts/${countId}`).set(as(techToken));
    expect(staffView.body.data.progress).toEqual({ counted: 3, total: 4 });
    expect(staffView.body.data.lines[0]).not.toHaveProperty('system_qty');
    expect(staffView.body.data.uncounted).toEqual([]);

    const review = await request(app).get(`/api/stock-counts/${countId}`).set(as(shop.managerToken));
    const byKey = Object.fromEntries(review.body.data.lines.map((l) => [`${l.item_id}|${l.position || ''}`, l]));
    expect(byKey[`${wing}|left`]).toMatchObject({ system_qty: 4, counted_qty: 2, diff: -2, result: 'short' });
    expect(byKey[`${wing}|right`]).toMatchObject({ diff: 0, result: 'match' });
    expect(byKey[`${bolt}|`]).toMatchObject({ system_qty: 3, counted_qty: 5, diff: 2, result: 'over' });
    expect(review.body.data.uncounted.map((u) => u.item_id)).toEqual([forgotten]);
    expect((await request(app).get(`/api/stock-counts/${countId}`).set(as(otherShop.managerToken))).status).toBe(404);
  });

  test('sent for review it is locked; a manager sends lines back for a recount', async () => {
    expect((await request(app).post(`/api/stock-counts/${countId}/submit`).set(as(techToken))).status).toBe(200);
    const late = await request(app).put(`/api/stock-counts/${countId}/lines`).set(as(techToken)).send({ item_id: bolt, counts: [{ position: null, qty: 9 }] });
    expect(late.status).toBe(409);
    const review = await request(app).get(`/api/stock-counts/${countId}`).set(as(shop.managerToken));
    const left = review.body.data.lines.find((l) => l.item_id === wing && l.position === 'left');
    expect((await request(app).post(`/api/stock-counts/${countId}/reopen`).set(as(techToken)).send({ line_ids: [left.id] })).status).toBe(403);
    expect((await request(app).post(`/api/stock-counts/${countId}/reopen`).set(as(shop.managerToken)).send({ line_ids: [left.id] })).status).toBe(200);
    const after = await request(app).get(`/api/stock-counts/${countId}`).set(as(techToken));
    expect(after.body.data.status).toBe('open');
    expect(after.body.data.progress.counted).toBe(2);
    // recounted: 3 on the left after all
    await request(app).put(`/api/stock-counts/${countId}/lines`).set(as(techToken)).send({ item_id: wing, counts: [{ position: 'left', qty: 3 }] });
  });

  test('applying keeps what moved during the count and can set the uncounted to 0', async () => {
    // a part paid out after the bolt was counted (3 → 2 on the shelf and in the system)
    const out = await request(app).post('/api/stock-deductions').set(as(techToken))
      .send({ item_id: bolt, lines: [{ qty: 1 }], vehicle_plate: 'กก 1234' });
    expect(out.status).toBe(201);
    expect((await request(app).post(`/api/stock-counts/${countId}/apply`).set(as(techToken)).send({})).status).toBe(403);
    const res = await request(app).post(`/api/stock-counts/${countId}/apply`).set(as(shop.managerToken)).send({ zero_uncounted: true });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ changed: 3, plus: 2, minus: 3, zeroed: 1 });
    expect(await qtyOf(wing, 'left')).toBe(3);
    expect(await qtyOf(wing, 'right')).toBe(4);
    expect(await qtyOf(wing)).toBe(7);
    expect(await qtyOf(bolt)).toBe(4); // 2 now + (5 counted − 3 when counted)
    expect(await qtyOf(forgotten)).toBe(0);
    expect(await qtyOf(elsewhere)).toBe(1);
    const [moves] = await pool.query("SELECT item_id, qty_before, qty_after, note FROM stock_item_movements WHERE stock_take_id = ? AND reason = 'count' ORDER BY id", [countId]);
    expect(moves).toHaveLength(3);
    expect(moves.find((m) => m.item_id === forgotten).note).toContain('ไม่พบของ');
    expect((await request(app).post(`/api/stock-counts/${countId}/apply`).set(as(shop.managerToken)).send({})).status).toBe(409);
    // a new round of the category can start once this one is closed
    const next = await request(app).post('/api/stock-counts').set(as(shop.managerToken)).send({ category_id: categoryId });
    expect(next.status).toBe(201);
    expect((await request(app).post(`/api/stock-counts/${next.body.id}/cancel`).set(as(shop.managerToken))).status).toBe(200);
  });
});

describe('a spot check', () => {
  test('a few random items are listed; only those can be counted', async () => {
    const res = await request(app).post('/api/stock-counts').set(as(shop.managerToken)).send({ kind: 'spot', size: 2 });
    expect(res.status).toBe(201);
    const view = await request(app).get(`/api/stock-counts/${res.body.id}`).set(as(techToken));
    expect(view.body.data.kind).toBe('spot');
    const listed = [...new Set(view.body.data.lines.map((l) => l.item_id))];
    expect(listed).toHaveLength(2);
    expect(view.body.data.lines.every((l) => l.counted_qty === null)).toBe(true);
    const notListed = [wing, bolt, forgotten, elsewhere].find((id) => !listed.includes(id));
    const put = await request(app).put(`/api/stock-counts/${res.body.id}/lines`).set(as(techToken))
      .send({ item_id: notListed, counts: [{ position: null, qty: 1 }] });
    expect(put.status).toBe(400);
    expect((await request(app).post(`/api/stock-counts/${res.body.id}/submit`).set(as(techToken))).status).toBe(400); // nothing counted
    expect((await request(app).post(`/api/stock-counts/${res.body.id}/cancel`).set(as(shop.managerToken))).status).toBe(200);
  });
});
