// GET /api/service-items?with_usage=1 (how often each item was billed lately, per shop) and the rule that an item's
// category must be one of the standard categories (src/utils/serviceCategories.js).
const request = require('supertest');
const pool = require('../src/db/pool');
const { createApp } = require('../src/app');
const { getOfficeToken, createShop, dropShop, createCustomerWithVehicle, cleanupCustomer } = require('./helpers');

const app = createApp();
const as = (token) => ({ Authorization: `Bearer ${token}` });
const TAG = `UsageT${Date.now().toString(36)}`;

let token;
let shopB;
let fxA;
let fxB;
const itemIds = [];

const insertItem = async (shopId, name, category = 'โช๊คอัพ') => {
  const [r] = await pool.query('INSERT INTO service_items (shop_id, category, product_name) VALUES (?, ?, ?)', [shopId, category, name]);
  itemIds.push(r.insertId);
  return r.insertId;
};
let receiptSeq = 0;
// one bill of the shop on the given date, with one line per name
const insertBill = async (shopId, fx, daysAgo, names) => {
  receiptSeq += 1;
  const [r] = await pool.query(
    `INSERT INTO receipts (shop_id, receipt_no, receipt_date, customer_id, vehicle_id, total_amount, payment_method)
     VALUES (?, ?, CURDATE() - INTERVAL ? DAY, ?, ?, 0, 'เงินสด')`,
    [shopId, `${TAG}-${receiptSeq}`.slice(0, 30), daysAgo, fx.customerId, fx.vehicleId]
  );
  for (const name of names) {
    await pool.query('INSERT INTO receipt_items (receipt_id, product_name_snapshot, qty, price, amount) VALUES (?, ?, 1, 0, 0)', [r.insertId, name]);
  }
};
const usageOf = (rows, id) => rows.find((r) => r.id === id)?.usage_count;

beforeAll(async () => {
  token = await getOfficeToken();
  shopB = await createShop();
  fxA = await createCustomerWithVehicle({ namePrefix: 'Usage A' });
  fxB = await createCustomerWithVehicle({ namePrefix: 'Usage B' });
});

afterAll(async () => {
  await pool.query('DELETE FROM service_items WHERE id IN (?)', [itemIds.length ? itemIds : [0]]);
  await cleanupCustomer(fxA.customerId);
  // shop B's bills belong to fxB: remove them before the shop goes
  await cleanupCustomer(fxB.customerId);
  await dropShop(shopB.shopId);
  await pool.end();
});

describe('GET /api/service-items?with_usage=1', () => {
  let shock;
  let joint;
  let unused;

  beforeAll(async () => {
    shock = await insertItem(1, `${TAG} โช๊คหน้า KYB`);
    joint = await insertItem(1, `${TAG} ลูกหมากล่าง`, 'ช่วงล่างหน้า');
    unused = await insertItem(1, `${TAG} ไม่เคยขาย`, 'อื่นๆ');
    await insertItem(shopB.shopId, `${TAG} โช๊คหน้า KYB`);
    // shop 1: the shock on 3 bills (one line printed with other spacing / case), the joint twice on one bill
    await insertBill(1, fxA, 1, [`${TAG} โช๊คหน้า KYB`, `${TAG} ลูกหมากล่าง`, `${TAG} ลูกหมากล่าง`]);
    await insertBill(1, fxA, 30, [`${TAG}  โช๊คหน้า  kyb `]);
    await insertBill(1, fxA, 89, [`${TAG} โช๊คหน้า KYB`]);
    // too old: not counted
    await insertBill(1, fxA, 120, [`${TAG} โช๊คหน้า KYB`, `${TAG} ไม่เคยขาย`]);
    // the other shop sells the same name a lot: must not count for shop 1
    for (let i = 0; i < 4; i += 1) await insertBill(shopB.shopId, fxB, 2, [`${TAG} โช๊คหน้า KYB`]);
  });

  test('counts the bills of this shop in the last 90 days, matching the name without spaces or case', async () => {
    const res = await request(app).get(`/api/service-items?with_usage=1&search=${encodeURIComponent(TAG)}`).set(as(token));
    expect(res.status).toBe(200);
    expect(usageOf(res.body.data, shock)).toBe(3);
    expect(usageOf(res.body.data, joint)).toBe(1); // two lines on one bill = one bill
    expect(usageOf(res.body.data, unused)).toBe(0);
  });

  test("another shop's bills and items are not counted or shown", async () => {
    const res = await request(app).get(`/api/service-items?with_usage=1&search=${encodeURIComponent(TAG)}`).set(as(shopB.token));
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].usage_count).toBe(4);
    expect(res.body.data.some((r) => itemIds.slice(0, 3).includes(r.id))).toBe(false);
  });

  test('without with_usage the list has no usage_count', async () => {
    const res = await request(app).get(`/api/service-items?search=${encodeURIComponent(TAG)}`).set(as(token));
    expect(res.body.data.length).toBe(3);
    expect(res.body.data.every((r) => !('usage_count' in r))).toBe(true);
  });
});

describe('category must be a standard one', () => {
  test('POST with a category outside the list is refused with a Thai message', async () => {
    const res = await request(app).post('/api/service-items').set(as(token)).send({ category: 'โช๊ค', product_name: `${TAG} ใหม่` });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/หมวด/);
  });

  test('POST with a standard category is saved', async () => {
    const res = await request(app).post('/api/service-items').set(as(token)).send({ category: 'ระบบเบรก', product_name: `${TAG} ผ้าเบรก` });
    expect(res.status).toBe(201);
    itemIds.push(res.body.data.id);
  });

  test('PUT with a category outside the list is refused and the item keeps its category', async () => {
    const id = await insertItem(1, `${TAG} แก้หมวด`, 'ล้อ');
    const bad = await request(app).put(`/api/service-items/${id}`).set(as(token)).send({ category: 'ล้อแม็ก', product_name: `${TAG} แก้หมวด`, is_active: 1 });
    expect(bad.status).toBe(400);
    const [[row]] = await pool.query('SELECT category FROM service_items WHERE id = ?', [id]);
    expect(row.category).toBe('ล้อ');
    const ok = await request(app).put(`/api/service-items/${id}`).set(as(token)).send({ category: 'ระบบเบรก', product_name: `${TAG} แก้หมวด`, is_active: 1 });
    expect(ok.status).toBe(200);
  });
});
