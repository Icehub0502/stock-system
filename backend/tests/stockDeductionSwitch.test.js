// A branch switching paying parts out of the stock off for a while: GET/PUT /api/stock-deductions/settings, and every
// deduction refused while it is off. Runs in a throw-away shop.
const request = require('supertest');
const { createApp } = require('../src/app');
const pool = require('../src/db/pool');
const { createShop, dropShop } = require('./helpers');

const app = createApp();
let shop;
let itemId;

const as = (token) => ({ Authorization: `Bearer ${token}` });
const settings = (token) => request(app).get('/api/stock-deductions/settings').set(as(token));
const setTo = (token, enabled) => request(app).put('/api/stock-deductions/settings').set(as(token)).send({ enabled });
const deduct = (token) => request(app).post('/api/stock-deductions').set(as(token))
  .send({ item_id: itemId, lines: [{ qty: 1 }], vehicle_plate: 'ทดสอบ 1234' });
const qty = async () => (await pool.query('SELECT stock_qty FROM stock_items WHERE id = ?', [itemId]))[0][0].stock_qty;

beforeAll(async () => {
  shop = await createShop();
  const [cat] = await pool.query('INSERT INTO stock_categories (shop_id, name, sort_order) VALUES (?, ?, 1)', [shop.shopId, 'แร็ค']);
  const res = await request(app).post('/api/stock-items').set(as(shop.managerToken))
    .send({ category_id: cat.insertId, oem_code: 'SW-1', description: 'ทดสอบ', stock_qty: 5 });
  itemId = res.body.id;
});

afterAll(async () => {
  await dropShop(shop.shopId);
});

test('on by default; a manager switches it off and nothing can be paid out until it is on again', async () => {
  expect((await settings(shop.token)).body.data).toEqual({ enabled: true });
  expect((await deduct(shop.token)).status).toBe(201);
  expect(await qty()).toBe(4);

  expect((await setTo(shop.token, false)).status).toBe(403); // office may not switch it
  expect((await setTo(shop.managerToken, 'no')).status).toBe(400);
  expect((await setTo(shop.managerToken, false)).body.data).toEqual({ enabled: false });
  expect((await settings(shop.token)).body.data).toEqual({ enabled: false });

  const refused = await deduct(shop.token);
  expect(refused.status).toBe(409);
  expect(refused.body.error).toMatch(/ปิดการตัดสต๊อก/);
  expect(await qty()).toBe(4);

  expect((await setTo(shop.managerToken, true)).body.data).toEqual({ enabled: true });
  expect((await deduct(shop.token)).status).toBe(201);
  expect(await qty()).toBe(3);
});
