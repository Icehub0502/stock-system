// ใบเบิกอะไหล่: the office issues a slip of the parts on the shelf kept for a car, the stockman scans each part off it and
// every scan pays that part out to the car. The stockman role sees and changes only the stock flow.
const request = require('supertest');
const jwt = require('jsonwebtoken');
const pool = require('../src/db/pool');
const { createApp } = require('../src/app');
const { createShop, dropShop } = require('./helpers');

const app = createApp();
const as = (token) => ({ Authorization: `Bearer ${token}` });
const unique = Date.now().toString(36);
const today = (() => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
})();

let shop;
let otherShop;
let stockmanToken;
let wing;
let tieRod;
let n = 0;

async function addJob(lines) {
  n += 1;
  const [c] = await pool.query('INSERT INTO customers (shop_id, customer_code, customer_name) VALUES (?, ?, ?)', [shop.shopId, `PS${unique}${n}`, `ลูกค้า ${n}`]);
  const [v] = await pool.query("INSERT INTO vehicles (shop_id, customer_id, brand, model, license_plate, year) VALUES (?, ?, 'Honda', 'City', ?, 2016)", [shop.shopId, c.insertId, `ฉช ${3000 + n}`]);
  const [q] = await pool.query(
    "INSERT INTO quotations (shop_id, quotation_no, quotation_date, customer_id, vehicle_id, total_amount, status) VALUES (?, ?, ?, ?, ?, 0, 'approved')",
    [shop.shopId, `PSQ${unique}${n}`.slice(0, 20), today, c.insertId, v.insertId]
  );
  for (const name of lines) {
    await pool.query('INSERT INTO quotation_items (quotation_id, product_name, quantity, unit_price) VALUES (?, ?, 1, 1000)', [q.insertId, name]);
  }
  const [j] = await pool.query(
    "INSERT INTO jobs (shop_id, job_no, job_date, queue_no, customer_id, vehicle_id, status, quotation_id) VALUES (?, ?, ?, ?, ?, ?, 'repairing', ?)",
    [shop.shopId, `PSJ${unique}${n}`.slice(0, 20), today, String(n), c.insertId, v.insertId, q.insertId]
  );
  return j.insertId;
}

// the parts of the car with their codes picked, as the office does on the job page
async function pickCodes(jobId) {
  const rows = (await request(app).get(`/api/job-parts/job/${jobId}`).set(as(shop.token))).body.data.rows;
  for (const r of rows) {
    // a bill's "L+R" is a left row and a right row; the wing arm keeps both sides under one code
    const side = r.line_name.includes('ขวา') ? 'right' : 'left';
    const body = r.line_name.includes('ปีกนก') ? { item_id: wing, positions: { [side]: r.qty } } : { item_id: tieRod, qty: r.qty };
    expect((await request(app).post(`/api/job-parts/rows/${r.id}/pick`).set(as(shop.token)).send(body)).status).toBe(200);
  }
}

beforeAll(async () => {
  shop = await createShop();
  otherShop = await createShop();
  stockmanToken = jwt.sign({ id: shop.userId, username: 'office', role: 'stockman', shop_id: shop.shopId }, process.env.JWT_SECRET, { expiresIn: '1h' });
  const [c1] = await pool.query("INSERT INTO stock_categories (shop_id, name, sort_order) VALUES (?, 'ปีกนก', 1)", [shop.shopId]);
  const [c2] = await pool.query("INSERT INTO stock_categories (shop_id, name, sort_order) VALUES (?, 'ลูกหมากคันชักนอก', 2)", [shop.shopId]);
  const [w] = await pool.query(
    "INSERT INTO stock_items (shop_id, category_id, oem_code, description, stock_qty, min_stock, has_sides, location) VALUES (?, ?, ?, 'ปีกนกล่าง City', 2, 1, 1, 'B-2')",
    [shop.shopId, c1.insertId, `PSW${unique}`]
  );
  wing = w.insertId;
  await pool.query("INSERT INTO stock_item_positions (item_id, position, qty, oem_code) VALUES (?, 'left', 1, ?), (?, 'right', 1, ?)",
    [wing, `PSW${unique}-L`, wing, `PSW${unique}-R`]);
  const [t] = await pool.query(
    "INSERT INTO stock_items (shop_id, category_id, oem_code, description, stock_qty, min_stock, location) VALUES (?, ?, ?, 'ลูกหมากคันชักนอก City', 5, 1, 'A-1')",
    [shop.shopId, c2.insertId, `PST${unique}`]
  );
  tieRod = t.insertId;
  await pool.query("INSERT INTO app_settings (shop_id, `key`, value) VALUES (?, 'parts_tracking', '1')", [shop.shopId]);
});

afterAll(async () => {
  await pool.query('DELETE FROM pick_slips WHERE shop_id = ?', [shop.shopId]);
  await pool.query('DELETE FROM job_parts WHERE shop_id = ?', [shop.shopId]);
  await pool.query('DELETE qi FROM quotation_items qi JOIN quotations q ON q.id = qi.quotation_id WHERE q.shop_id = ?', [shop.shopId]);
  await pool.query('DELETE FROM jobs WHERE shop_id = ?', [shop.shopId]);
  await dropShop(shop.shopId);
  await dropShop(otherShop.shopId);
});

describe('a pick slip', () => {
  let jobId;
  let slipId;

  test('the office issues it: the parts on the shelf for the car, by shelf, with a QR of the slip', async () => {
    jobId = await addJob(['ปีกนกล่าง L+R', 'ลูกหมากคันชักนอก L+R']);
    // nothing picked yet: nothing to hand out
    expect((await request(app).post('/api/pick-slips').set(as(shop.token)).send({ job_id: jobId })).status).toBe(400);
    await pickCodes(jobId);
    expect((await request(app).post('/api/pick-slips').set(as(stockmanToken)).send({ job_id: jobId })).status).toBe(403);
    const res = await request(app).post('/api/pick-slips').set(as(shop.token)).send({ job_id: jobId });
    expect(res.status).toBe(201);
    expect(res.body.slip_no).toMatch(/^PK\d{6}-001$/);
    slipId = res.body.id;
    const slip = (await request(app).get(`/api/pick-slips/${slipId}`).set(as(stockmanToken))).body.data;
    expect(slip.lines.map((l) => [l.location, l.code, l.qty])).toEqual([
      ['A-1', `PST${unique}`, 2],
      ['B-2', `PSW${unique}-L`, 1],
      ['B-2', `PSW${unique}-R`, 1],
    ]);
    expect(slip.car).toMatchObject({ queue_no: '1', vehicle: 'Honda City ปี 2016' });
    expect(slip.qr).toMatch(/^data:image\/png;base64,/);
    expect(slip.url).toMatch(new RegExp(`/pick-slips/${slipId}$`));
    // the same parts are not listed twice while the slip is open
    expect((await request(app).post('/api/pick-slips').set(as(shop.token)).send({ job_id: jobId })).status).toBe(400);
    expect((await request(app).get(`/api/pick-slips/${slipId}`).set(as(otherShop.token))).status).toBe(404);
  });

  test('the stockman scans the parts off it: each one is paid out to the car, the slip closes when all are out', async () => {
    const pick = (body) => request(app).post(`/api/pick-slips/${slipId}/pick`).set(as(stockmanToken)).send(body);
    expect((await pick({ item_id: wing, position: 'front_left' })).status).toBe(400); // not on the slip
    expect((await pick({ item_id: tieRod, qty: 3 })).status).toBe(400); // more than the slip asks
    const first = await pick({ item_id: tieRod, qty: 2 });
    expect(first.body).toMatchObject({ status: 'partial', left: 2 });
    expect((await pick({ item_id: wing, position: 'left' })).body).toMatchObject({ status: 'partial', left: 1 });
    expect((await pick({ item_id: wing, position: 'right' })).body).toMatchObject({ status: 'done', left: 0 });
    expect((await pick({ item_id: wing, position: 'right' })).status).toBe(409);

    const [moves] = await pool.query(
      "SELECT item_id, job_id, pick_slip_id, note FROM stock_item_movements WHERE pick_slip_id = ? AND reason = 'deduct' ORDER BY id", [slipId]
    );
    expect(moves).toHaveLength(3);
    expect(moves.every((m) => m.job_id === jobId && m.note.startsWith('ใบหยิบ PK'))).toBe(true);
    const rows = (await request(app).get(`/api/job-parts/job/${jobId}`).set(as(shop.token))).body.data.rows;
    expect(rows.every((r) => r.state === 'used')).toBe(true);
    const [[stock]] = await pool.query('SELECT stock_qty FROM stock_items WHERE id = ?', [tieRod]);
    expect(stock.stock_qty).toBe(3);
  });

  test('the stockman away: the office scans the slip in his place; a closed technician account cannot', async () => {
    const job = await addJob(['ลูกหมากคันชักนอก R']);
    await pickCodes(job);
    const issued = await request(app).post('/api/pick-slips').set(as(shop.token)).send({ job_id: job });
    expect(issued.status).toBe(201);
    const techToken = jwt.sign({ id: shop.userId, username: 'office', role: 'technician', shop_id: shop.shopId }, process.env.JWT_SECRET, { expiresIn: '1h' });
    const pick = (token) => request(app).post(`/api/pick-slips/${issued.body.id}/pick`).set(as(token)).send({ item_id: tieRod });
    expect((await pick(techToken)).status).toBe(403);
    expect((await pick(shop.token)).body).toMatchObject({ status: 'done', left: 0 });
  });

  test('a slip not paid out in full shows on the daily report; the office can cancel it', async () => {
    const job2 = await addJob(['ลูกหมากคันชักนอก L']);
    await pickCodes(job2);
    const issued = await request(app).post('/api/pick-slips').set(as(shop.token)).send({ job_id: job2 });
    expect(issued.body.slip_no).toMatch(/-003$/); // the third slip of the day
    const [[at]] = await pool.query("SELECT DATE_FORMAT(issued_at + INTERVAL 7 HOUR, '%Y-%m-%d') AS day FROM pick_slips WHERE id = ?", [issued.body.id]);
    const report = await request(app).get('/api/reports/daily').query({ date: at.day }).set(as(shop.managerToken));
    expect(report.body.data.stock_alerts.open_slips.find((s) => s.id === issued.body.id)).toMatchObject({ left_qty: 1, status: 'open' });
    expect((await request(app).post(`/api/pick-slips/${issued.body.id}/cancel`).set(as(stockmanToken))).status).toBe(403);
    expect((await request(app).post(`/api/pick-slips/${issued.body.id}/cancel`).set(as(shop.token))).status).toBe(200);
    const open = (await request(app).get('/api/pick-slips').set(as(stockmanToken))).body.data;
    expect(open.find((s) => s.id === issued.body.id).status).toBe('cancelled');
  });
});

describe('the stockman role', () => {
  test('stock work only: receive, pay out, count, the shelf; no sales, customers, costs or reports', async () => {
    const get = (path) => request(app).get(path).set(as(stockmanToken));
    expect((await get('/api/stock-items')).status).toBe(200);
    expect((await get('/api/pick-slips')).status).toBe(200);
    for (const path of ['/api/receipts', '/api/quotations', '/api/customers', '/api/reports/daily', '/api/stock-receive/costs/missing', '/api/users']) {
      expect({ path, status: (await get(path)).status }).toEqual({ path, status: 403 });
    }
    // the shelf of an item is the stockman's; its quantity is not
    const shelf = await request(app).put(`/api/stock-items/${tieRod}`).set(as(stockmanToken))
      .send({ category_id: (await pool.query('SELECT category_id FROM stock_items WHERE id = ?', [tieRod]))[0][0].category_id, oem_code: `PST${unique}`, description: 'ลูกหมากคันชักนอก City', min_stock: 1, location: 'A-2' });
    expect(shelf.status).toBe(200);
    expect((await pool.query('SELECT location FROM stock_items WHERE id = ?', [tieRod]))[0][0].location).toBe('A-2');
    expect((await request(app).patch(`/api/stock-items/${tieRod}/qty`).set(as(stockmanToken)).send({ delta: 1, reason: 'found' })).status).toBe(403);
    expect((await request(app).post('/api/quotations').set(as(stockmanToken)).send({})).status).toBe(403);
  });
});
