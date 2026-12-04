// Closing the holes in the stock (2026-12): hand edits are a manager's with a reason, opening stock comes in on a bill,
// deductions are dated at most a few days back by staff, a car is not delivered with its bill's parts never paid out
// unless someone says why, and the daily report lists what looked wrong that day.
// (Supplier and price on every receive bill: tests/supplierCost.test.js.)
const request = require('supertest');
const jwt = require('jsonwebtoken');
const pool = require('../src/db/pool');
const { createApp } = require('../src/app');
const { createShop, dropShop } = require('./helpers');

const app = createApp();
const as = (token) => ({ Authorization: `Bearer ${token}` });
const unique = Date.now().toString(36);
const localDay = (offset = 0) => {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

let shop;
let techToken;
let categoryId;
let itemId;
let n = 0;

async function addJob(items, status = 'ready') {
  n += 1;
  const [c] = await pool.query('INSERT INTO customers (shop_id, customer_code, customer_name) VALUES (?, ?, ?)', [shop.shopId, `SCT${unique}${n}`, `ลูกค้า ${n}`]);
  const [v] = await pool.query("INSERT INTO vehicles (shop_id, customer_id, brand, model, license_plate) VALUES (?, ?, 'Honda', 'City', ?)", [shop.shopId, c.insertId, `ขค ${2000 + n}`]);
  const [q] = await pool.query(
    "INSERT INTO quotations (shop_id, quotation_no, quotation_date, customer_id, vehicle_id, total_amount, status) VALUES (?, ?, ?, ?, ?, 0, 'approved')",
    [shop.shopId, `SCQ${unique}${n}`.slice(0, 20), localDay(), c.insertId, v.insertId]
  );
  for (const [name, price] of items) {
    await pool.query('INSERT INTO quotation_items (quotation_id, product_name, quantity, unit_price) VALUES (?, ?, 1, ?)', [q.insertId, name, price]);
  }
  const [j] = await pool.query(
    'INSERT INTO jobs (shop_id, job_no, job_date, queue_no, customer_id, vehicle_id, status, quotation_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [shop.shopId, `SCJ${unique}${n}`.slice(0, 20), localDay(), String(n), c.insertId, v.insertId, status, q.insertId]
  );
  return j.insertId;
}

beforeAll(async () => {
  shop = await createShop();
  techToken = jwt.sign({ id: shop.userId, username: 'office', role: 'technician', shop_id: shop.shopId }, process.env.JWT_SECRET, { expiresIn: '1h' });
  const [c] = await pool.query("INSERT INTO stock_categories (shop_id, name, sort_order) VALUES (?, 'ปีกนก', 1)", [shop.shopId]);
  categoryId = c.insertId;
  const res = await request(app).post('/api/stock-items').set(as(shop.managerToken))
    .send({ category_id: categoryId, oem_code: `SCI${unique}`, description: 'ปีกนกล่าง City', stock_qty: 10 });
  itemId = res.body.id;
});

afterAll(async () => {
  await pool.query('DELETE qi FROM quotation_items qi JOIN quotations q ON q.id = qi.quotation_id WHERE q.shop_id = ?', [shop.shopId]);
  await pool.query('DELETE FROM jobs WHERE shop_id = ?', [shop.shopId]);
  await dropShop(shop.shopId);
});

describe('changing a quantity by hand', () => {
  const patch = (token, body) => request(app).patch(`/api/stock-items/${itemId}/qty`).set(as(token)).send(body);

  test('only a manager, and only with a reason', async () => {
    expect((await patch(shop.token, { delta: -1, reason: 'damaged' })).status).toBe(403);
    expect((await patch(shop.managerToken, { delta: -1 })).status).toBe(400);
    expect((await patch(shop.managerToken, { delta: -1, reason: 'nonsense' })).status).toBe(400);
    expect((await patch(shop.managerToken, { delta: -1, reason: 'other' })).status).toBe(400); // "other" needs details
    const ok = await patch(shop.managerToken, { delta: -1, reason: 'damaged', note: 'ยางบูชฉีก' });
    expect(ok.status).toBe(200);
    const [[mv]] = await pool.query("SELECT note FROM stock_item_movements WHERE item_id = ? AND reason = 'adjust' ORDER BY id DESC LIMIT 1", [itemId]);
    expect(mv.note).toBe('แก้ยอดเอง: ของเสีย/ชำรุด — ยางบูชฉีก');
  });

  test('a new item starts at 0 for staff: what is on the shelf comes in on a bill', async () => {
    const make = (token, qty) => request(app).post('/api/stock-items').set(as(token))
      .send({ category_id: categoryId, oem_code: `SCN${unique}${qty}${token === shop.token ? 'o' : 'm'}`, description: 'ใหม่', stock_qty: qty });
    expect((await make(shop.token, 3)).status).toBe(403);
    expect((await make(shop.token, 0)).status).toBe(201);
    expect((await make(shop.managerToken, 3)).status).toBe(201);
  });
});

describe('a deduction dated back', () => {
  const deduct = (token, date) => request(app).post('/api/stock-deductions').set(as(token))
    .send({ item_id: itemId, lines: [{ qty: 1 }], vehicle_plate: 'กข 1234', deduction_date: date });

  test('staff may date it up to 3 days back; older is a manager\'s', async () => {
    const old = await deduct(techToken, localDay(-5));
    expect(old.status).toBe(403);
    expect(old.body.error).toContain('3 วัน');
    expect((await deduct(techToken, localDay(-2))).status).toBe(201);
    expect((await deduct(shop.managerToken, localDay(-10))).status).toBe(201);
  });
});

describe('delivering a car whose bill has parts', () => {
  const deliver = (jobId, body = {}) => request(app).patch(`/api/jobs/${jobId}/status`).set(as(shop.token)).send({ status: 'delivered', ...body });
  let unpaidJob;

  const tracking = (on) => pool.query(
    "INSERT INTO app_settings (shop_id, `key`, value) VALUES (?, 'parts_tracking', ?) ON DUPLICATE KEY UPDATE value = VALUES(value)",
    [shop.shopId, on ? '1' : '0']
  );

  test('a branch that does not track the parts of each car delivers without the question', async () => {
    await tracking(false);
    const job = await addJob([['ชุดโปรช่วงล่าง', 7500], ['- ปีกนกล่าง L+R', 0], ['ค่าแรง', 500]]);
    expect((await deliver(job)).status).toBe(200);
  });

  test('nothing paid out for it: delivering asks why, and keeps the reason', async () => {
    await tracking(true);
    unpaidJob = await addJob([['ชุดโปรช่วงล่าง', 7500], ['- ปีกนกล่าง L+R', 0], ['ค่าแรง', 500]]);
    const refused = await deliver(unpaidJob);
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ code: 'PARTS_NOT_PAID_OUT', parts: ['ปีกนกล่าง ซ้าย', 'ปีกนกล่าง ขวา'] });
    expect((await deliver(unpaidJob, { parts_reason: 'x' })).status).toBe(409); // a reason is words
    const ok = await deliver(unpaidJob, { parts_reason: 'ลูกค้านำอะไหล่มาเอง' });
    expect(ok.status).toBe(200);
    const [[h]] = await pool.query("SELECT note FROM job_status_history WHERE job_id = ? AND status = 'delivered'", [unpaidJob]);
    expect(h.note).toBe('ส่งรถโดยอะไหล่ยังไม่ตัดสต๊อก (ปีกนกล่าง ซ้าย, ปีกนกล่าง ขวา): ลูกค้านำอะไหล่มาเอง');
  });

  test('while อะไหล่ของรถ is paused for everyone, even a tracking branch delivers without the question', async () => {
    await tracking(true);
    process.env.PARTS_FLOW_PAUSED = '1';
    try {
      const job = await addJob([['ชุดโปรช่วงล่าง', 7500], ['- ปีกนกล่าง L+R', 0]]);
      const box = await request(app).get(`/api/job-parts/job/${job}`).set(as(shop.token));
      expect(box.status).toBe(200);
      expect(box.body.data.enabled).toBe(false); // the job page's parts box hides itself
      expect((await deliver(job)).status).toBe(200);
    } finally {
      process.env.PARTS_FLOW_PAUSED = '0';
    }
  });

  test('a bill of labour only, or parts paid out to the car: delivered without a question', async () => {
    const labour = await addJob([['ตั้งศูนย์', 400], ['ค่าแรง', 300]]);
    expect((await deliver(labour)).status).toBe(200);
    const paid = await addJob([['ปีกนกล่าง L', 2500]]);
    expect((await request(app).post('/api/stock-deductions').set(as(techToken)).send({ item_id: itemId, lines: [{ qty: 1 }], job_id: paid })).status).toBe(201);
    expect((await deliver(paid)).status).toBe(200);
  });

  test('the daily report lists the day\'s hand edits and the car delivered without its parts', async () => {
    const [[edit]] = await pool.query(
      "SELECT DATE_FORMAT(m.created_at + INTERVAL 7 HOUR, '%Y-%m-%d') AS day FROM stock_item_movements m WHERE m.item_id = ? AND m.reason = 'adjust' ORDER BY m.id DESC LIMIT 1",
      [itemId]
    );
    const res = await request(app).get('/api/reports/daily').query({ date: edit.day }).set(as(shop.managerToken));
    expect(res.status).toBe(200);
    const alerts = res.body.data.stock_alerts;
    expect(alerts.edits.some((e) => e.note === 'แก้ยอดเอง: ของเสีย/ชำรุด — ยางบูชฉีก' && e.kind === 'edit')).toBe(true);
    const [[h]] = await pool.query(
      "SELECT DATE_FORMAT(changed_at + INTERVAL 7 HOUR, '%Y-%m-%d') AS day FROM job_status_history WHERE job_id = ? AND status = 'delivered'",
      [unpaidJob]
    );
    const day = h.day === edit.day ? res : await request(app).get('/api/reports/daily').query({ date: h.day }).set(as(shop.managerToken));
    expect(day.body.data.stock_alerts.delivered.find((d) => d.job_id === unpaidJob).note).toContain('ลูกค้านำอะไหล่มาเอง');
  });
});
