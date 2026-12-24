// Branch transfer of an appointment (หน้านัดหมาย → "โอนสาขา"): the target branch gets a new quotation with the items,
// appointment and deposit; the old one stays as history (status 'transferred') and can no longer be changed.
const request = require('supertest');
const { createApp } = require('../src/app');
const pool = require('../src/db/pool');
const { getOfficeToken, cleanupCustomer, createShop, dropShop } = require('./helpers');

const app = createApp();
const as = (token) => ({ Authorization: `Bearer ${token}` });
const TAG = Date.now().toString(36).slice(-6);
const DIGITS = String(Date.now()).slice(-8);
const PHONE = `08${DIGITS.slice(0, 1)}-${DIGITS.slice(1, 4)}-${DIGITS.slice(4)}`;

let office;
let sibling;
let stranger;
let customerId;
let vehicleId;
const plate = `9ฬ${TAG.slice(-4)}`;

async function makeQuotation(suffix, { status = 'scheduled', date = '2099-05-10', time = '10:30:00', deposit = null } = {}) {
  const [q] = await pool.query(
    `INSERT INTO quotations (shop_id, quotation_no, quotation_date, customer_id, vehicle_id, mileage, product_summary,
                             total_amount, status, scheduled_date, scheduled_time, booking_channel, symptom,
                             deposit_amount, deposit_date)
     VALUES (1, ?, '2099-05-01', ?, ?, 1000, 'ปีกนก', 1500, ?, ?, ?, 'line', 'เสียงดัง', ?, ?)`,
    [`TRQ${TAG}${suffix}`, customerId, vehicleId, status, status === 'scheduled' ? date : null, status === 'scheduled' ? time : null,
      deposit, deposit ? '2099-04-30' : null]
  );
  await pool.query(
    `INSERT INTO quotation_items (quotation_id, product_name, quantity, unit_price, warranty_name, warranty_year)
     VALUES (?, 'ปีกนกล่าง ซ้าย', 1, 900, 'ประกัน 1 ปี', 1), (?, 'ค่าแรง', 1, 600, NULL, 0)`,
    [q.insertId, q.insertId]
  );
  if (status === 'scheduled') {
    await pool.query(
      `INSERT INTO appointment_log (shop_id, quotation_id, customer_id, vehicle_id, appointment_date, appointment_time, booking_channel)
       VALUES (1, ?, ?, ?, ?, ?, 'line')`,
      [q.insertId, customerId, vehicleId, date, time]
    );
  }
  return q.insertId;
}

beforeAll(async () => {
  office = await getOfficeToken();
  const [[shop1]] = await pool.query('SELECT group_id FROM shops WHERE id = 1');
  sibling = await createShop({ groupId: shop1.group_id });
  stranger = await createShop();
  const [c] = await pool.query(
    "INSERT INTO customers (shop_id, customer_code, customer_name, phone) VALUES (1, ?, 'ลูกค้าโอนสาขา', ?)",
    [`TR${TAG}`, PHONE]
  );
  customerId = c.insertId;
  const [v] = await pool.query(
    "INSERT INTO vehicles (shop_id, customer_id, brand, model, color, license_plate, province, mileage) VALUES (1, ?, 'Toyota', 'Sienta', 'ขาว', ?, 'กรุงเทพมหานคร', 1000)",
    [customerId, plate]
  );
  vehicleId = v.insertId;
});

afterAll(async () => {
  const [ids] = await pool.query('SELECT id FROM quotations WHERE shop_id = 1 AND customer_id = ?', [customerId]);
  if (ids.length) await pool.query('DELETE FROM appointment_log WHERE shop_id = 1 AND quotation_id IN (?)', [ids.map((r) => r.id)]);
  await cleanupCustomer(customerId);
  await dropShop(sibling.shopId);
  await dropShop(stranger.shopId);
  await pool.end();
});

test('the branch list holds only the other branches of the same group', async () => {
  const res = await request(app).get('/api/quotations/transfer-branches').set(as(office));
  expect(res.status).toBe(200);
  const ids = res.body.data.map((s) => s.id);
  expect(ids).toContain(sibling.shopId);
  expect(ids).not.toContain(stranger.shopId);
  expect(ids).not.toContain(1);
});

describe('moving a booked car to a sibling branch', () => {
  let sourceId;
  let newId;

  test('the new quotation carries the items, appointment and deposit; the old one becomes history', async () => {
    sourceId = await makeQuotation('a', { deposit: 500 });
    const res = await request(app).post(`/api/quotations/${sourceId}/transfer`).set(as(office)).send({ shop_id: sibling.shopId });
    expect(res.status).toBe(200);
    newId = res.body.quotation_id;
    expect(res.body.quotation_no).toMatch(/^IV\d{9}$/);

    const [[nq]] = await pool.query(
      `SELECT shop_id, status, DATE_FORMAT(scheduled_date, '%Y-%m-%d') AS d, TIME_FORMAT(scheduled_time, '%H:%i') AS t,
              booking_channel, symptom, deposit_amount, total_amount, customer_id, vehicle_id,
              transferred_from_shop_id, transferred_from_quotation_id
         FROM quotations WHERE id = ?`,
      [newId]
    );
    expect(nq).toMatchObject({
      shop_id: sibling.shopId, status: 'scheduled', d: '2099-05-10', t: '10:30', booking_channel: 'line',
      symptom: 'เสียงดัง', transferred_from_shop_id: 1, transferred_from_quotation_id: sourceId,
    });
    expect(Number(nq.deposit_amount)).toBe(500);
    expect(Number(nq.total_amount)).toBe(1500);

    const [[cust]] = await pool.query('SELECT shop_id, customer_name, phone FROM customers WHERE id = ?', [nq.customer_id]);
    expect(cust).toEqual({ shop_id: sibling.shopId, customer_name: 'ลูกค้าโอนสาขา', phone: PHONE });
    const [[car]] = await pool.query('SELECT shop_id, model, license_plate, province FROM vehicles WHERE id = ?', [nq.vehicle_id]);
    expect(car).toEqual({ shop_id: sibling.shopId, model: 'Sienta', license_plate: plate, province: 'กรุงเทพมหานคร' });

    const [items] = await pool.query(
      'SELECT product_id, product_name, unit_price, warranty_year FROM quotation_items WHERE quotation_id = ? ORDER BY id',
      [newId]
    );
    expect(items.map((i) => [i.product_id, i.product_name, Number(i.unit_price), i.warranty_year]))
      .toEqual([[null, 'ปีกนกล่าง ซ้าย', 900, 1], [null, 'ค่าแรง', 600, 0]]);

    const [[old]] = await pool.query(
      'SELECT status, transferred_to_shop_id, transferred_to_quotation_id FROM quotations WHERE id = ?',
      [sourceId]
    );
    expect(old).toEqual({ status: 'transferred', transferred_to_shop_id: sibling.shopId, transferred_to_quotation_id: newId });

    // appointment history: ended at the old branch, opened at the new one
    const [[oldLog]] = await pool.query('SELECT end_reason FROM appointment_log WHERE shop_id = 1 AND quotation_id = ?', [sourceId]);
    expect(oldLog.end_reason).toBe('transferred');
    const [[newLog]] = await pool.query(
      "SELECT DATE_FORMAT(appointment_date, '%Y-%m-%d') AS d, end_reason FROM appointment_log WHERE shop_id = ? AND quotation_id = ?",
      [sibling.shopId, newId]
    );
    expect(newLog).toEqual({ d: '2099-05-10', end_reason: null });
  });

  test('each branch list shows where the car went / came from', async () => {
    const mine = await request(app).get('/api/quotations').set(as(office));
    const old = mine.body.data.find((q) => q.id === sourceId);
    expect(old.status).toBe('transferred');
    expect(old.transferred_to_shop_name).toMatch(/^Test shop/);
    expect(old.transferred_to_quotation_no).toMatch(/^IV/);

    const theirs = await request(app).get('/api/quotations').set(as(sibling.token));
    const moved = theirs.body.data.find((q) => q.id === newId);
    expect(moved.transferred_from_quotation_no).toBe(`TRQ${TAG}a`);
    expect(moved.transferred_from_shop_name).toBeTruthy();
  });

  test('the old quotation can no longer be changed or moved again', async () => {
    let res = await request(app).patch(`/api/quotations/${sourceId}/schedule`).set(as(office)).send({ scheduled_date: '2099-06-01' });
    expect(res.status).toBe(409);
    res = await request(app).patch(`/api/quotations/${sourceId}/approve`).set(as(office)).send({});
    expect(res.status).toBe(409);
    res = await request(app).post(`/api/quotations/${sourceId}/transfer`).set(as(office)).send({ shop_id: sibling.shopId });
    expect(res.status).toBe(400);
    res = await request(app).patch(`/api/quotations/${sourceId}/mark-printed`).set(as(office));
    expect(res.status).toBe(200);
  });

  test('a second car of the same customer reuses the customer and car rows of the target branch', async () => {
    const id2 = await makeQuotation('b', { status: 'no_date' });
    const res = await request(app).post(`/api/quotations/${id2}/transfer`).set(as(office)).send({ shop_id: sibling.shopId });
    expect(res.status).toBe(200);
    const [rows] = await pool.query(
      'SELECT customer_id, vehicle_id, status FROM quotations WHERE id IN (?, ?) ORDER BY id',
      [newId, res.body.quotation_id]
    );
    expect(rows[1].customer_id).toBe(rows[0].customer_id);
    expect(rows[1].vehicle_id).toBe(rows[0].vehicle_id);
    expect(rows[1].status).toBe('no_date');
    const [[count]] = await pool.query('SELECT COUNT(*) AS n FROM customers WHERE shop_id = ? AND phone = ?', [sibling.shopId, PHONE]);
    expect(count.n).toBe(1);
  });
});

describe('refusals', () => {
  test('a branch of another owner → 404, nothing changes', async () => {
    const id = await makeQuotation('c');
    const res = await request(app).post(`/api/quotations/${id}/transfer`).set(as(office)).send({ shop_id: stranger.shopId });
    expect(res.status).toBe(404);
    const [[q]] = await pool.query('SELECT status FROM quotations WHERE id = ?', [id]);
    expect(q.status).toBe('scheduled');
  });

  test('an approved quotation or a quotation of another branch cannot be moved', async () => {
    const id = await makeQuotation('d', { status: 'approved' });
    let res = await request(app).post(`/api/quotations/${id}/transfer`).set(as(office)).send({ shop_id: sibling.shopId });
    expect(res.status).toBe(400);
    const other = await makeQuotation('e');
    res = await request(app).post(`/api/quotations/${other}/transfer`).set(as(sibling.token)).send({ shop_id: 1 });
    expect(res.status).toBe(404);
  });

  test('bad input → 400', async () => {
    const res = await request(app).post('/api/quotations/abc/transfer').set(as(office)).send({ shop_id: 'x' });
    expect(res.status).toBe(400);
  });
});
