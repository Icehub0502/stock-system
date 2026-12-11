// Valuables sign-off at car intake: both signatures are saved together — with the new job from the add-queue form
// (POST /api/jobs { valuables }), or later on the job page (PUT /api/jobs/:id/valuables), which also signs again.
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { createApp } = require('../src/app');
const pool = require('../src/db/pool');
const {
  getOfficeToken, getManagerToken, getStockmanToken, createShop, dropShop, createCustomerWithVehicle, cleanupCustomer,
} = require('./helpers');

const app = createApp();
const TAG = Date.now().toString(36).slice(-6);
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const PNG2 = `${PNG.slice(0, -2)}AA==`;
const PNG_PREFIX = 'data:image/png;base64,';
const today = new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10);

let office;
let manager;
let stockman;
let accountant;
let sales;
let shopB;
let fixture;
const jobIds = [];
let jobB;

const as = (token) => ({ Authorization: `Bearer ${token}` });
const get = (id, token = office) => request(app).get(`/api/jobs/${id}/valuables`).set(as(token));
const sign = (id, body, token = office) => request(app).put(`/api/jobs/${id}/valuables`).set(as(token)).send(body);
const full = (extra = {}) => ({ staff_signature: PNG, customer_signature: PNG2, staff_name: 'สมชาย รับรถ', ...extra });

async function addJob(shopId, suffix) {
  const [r] = await pool.query(
    "INSERT INTO jobs (shop_id, job_no, queue_no, job_date, status) VALUES (?, ?, '99', ?, 'received')",
    [shopId, `VS${TAG}${suffix}`, today]
  );
  return r.insertId;
}

const createJob = (body) => request(app).post('/api/jobs').set(as(office))
  .send({ vehicle_id: fixture.vehicleId, customer_id: fixture.customerId, job_date: today, ...body });

beforeAll(async () => {
  office = await getOfficeToken();
  manager = await getManagerToken();
  stockman = await getStockmanToken();
  const officeUser = jwt.decode(office);
  const asRole = (role) => jwt.sign({ id: officeUser.id, username: officeUser.username, role, shop_id: 1 }, process.env.JWT_SECRET, { expiresIn: '1h' });
  accountant = asRole('accountant');
  sales = asRole('sales');
  shopB = await createShop();
  fixture = await createCustomerWithVehicle({ namePrefix: 'Valuables Test Customer' });
  jobIds.push(await addJob(1, 'a'));
  jobB = await addJob(shopB.shopId, 'b');
});

afterAll(async () => {
  await pool.query('DELETE FROM jobs WHERE id IN (?)', [[...jobIds, jobB]]);
  await cleanupCustomer(fixture.customerId);
  await dropShop(shopB.shopId);
  await pool.end();
});

describe('signing when the car is added to the queue', () => {
  test('the new job is saved with both signatures', async () => {
    const res = await createJob({ valuables: full({ note: 'ลูกค้าฝากเครื่องนำทางไว้ในรถ' }) });
    expect(res.status).toBe(201);
    jobIds.push(res.body.id);
    const seen = await get(res.body.id);
    expect(seen.body.data).toMatchObject({
      status: 'done', staff_name: 'สมชาย รับรถ', staff_signature: PNG, customer_signature: PNG2, note: 'ลูกค้าฝากเครื่องนำทางไว้ในรถ',
    });
    const [[row]] = await pool.query('SELECT shop_id, staff_user_id, customer_recorded_by FROM job_valuables_signoffs WHERE job_id = ?', [res.body.id]);
    expect(Number(row.shop_id)).toBe(1);
    expect(row.staff_user_id).toBe(jwt.decode(office).id);
    expect(row.customer_recorded_by).toBe(jwt.decode(office).id);
  });

  test('a bad signature refuses the whole queue: no job is created', async () => {
    const [[before]] = await pool.query('SELECT COUNT(*) n FROM jobs WHERE vehicle_id = ?', [fixture.vehicleId]);
    const res = await createJob({ valuables: { staff_signature: PNG, customer_signature: 'hello' } });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/ลายเซ็นลูกค้า/);
    const [[after]] = await pool.query('SELECT COUNT(*) n FROM jobs WHERE vehicle_id = ?', [fixture.vehicleId]);
    expect(after.n).toBe(before.n);
  });

  test('a job created without it (other callers) has no sign-off', async () => {
    const res = await createJob({});
    expect(res.status).toBe(201);
    jobIds.push(res.body.id);
    expect((await get(res.body.id)).body.data.status).toBe('none');
  });
});

describe('the job page', () => {
  test('a job without a sign-off is signed; the board shows it', async () => {
    const id = jobIds[0];
    expect((await get(id)).body.data).toMatchObject({ status: 'none', staff_signature: null, customer_signature: null });
    const res = await sign(id, full());
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ status: 'done', staff_signature: PNG, customer_signature: PNG2 });
    const board = await request(app).get(`/api/jobs?date=${today}`).set(as(office));
    expect(Number(board.body.data.find((j) => j.id === id).valuables_signed)).toBe(1);
  });

  test('office and sales sign again; every replaced sign-off is kept in the history table', async () => {
    const id = jobIds[0];
    expect((await sign(id, full({ staff_name: 'สมหญิง', customer_signature: PNG }))).status).toBe(200);
    const again = await sign(id, full({ staff_name: 'ฝ่ายขาย', note: 'เซ็นใหม่' }), sales);
    expect(again.status).toBe(200);
    expect(again.body.data).toMatchObject({ status: 'done', staff_name: 'ฝ่ายขาย', note: 'เซ็นใหม่' });
    const [history] = await pool.query(
      'SELECT staff_name, customer_signature FROM job_valuables_signoff_history WHERE job_id = ? AND shop_id = 1 ORDER BY id',
      [id]
    );
    expect(history.map((h) => h.staff_name)).toEqual(['สมชาย รับรถ', 'สมหญิง']);
    expect(history[1].customer_signature).toBe(PNG);
    const [current] = await pool.query('SELECT id FROM job_valuables_signoffs WHERE job_id = ? AND shop_id = 1', [id]);
    expect(current).toHaveLength(1);
  });

  test('the staff name defaults to the signed-in user', async () => {
    const res = await sign(jobIds[0], { staff_signature: PNG, customer_signature: PNG2 }, manager);
    expect(res.status).toBe(200);
    expect(res.body.data.staff_name).toBeTruthy();
  });

  test('a double tap saves one sign-off, without an error', async () => {
    const id = await addJob(1, 'd');
    jobIds.push(id);
    const [a, b] = await Promise.all([sign(id, full()), sign(id, full({ staff_name: 'อีกครั้ง' }))]);
    expect([a.status, b.status]).toEqual([200, 200]);
    const [rows] = await pool.query('SELECT id FROM job_valuables_signoffs WHERE job_id = ? AND shop_id = 1', [id]);
    expect(rows).toHaveLength(1);
  });

  test('the accountant sees it and changes nothing; the stockman does not see it', async () => {
    const id = jobIds[0];
    const seen = await get(id, accountant);
    expect(seen.status).toBe(200);
    expect(seen.body.data.status).toBe('done');
    expect((await sign(id, full(), accountant)).status).toBe(403);
    expect((await get(id, stockman)).status).toBe(403);
    expect((await sign(id, full(), stockman)).status).toBe(403);
  });
});

describe('input and branches', () => {
  test('both signatures must be PNG; long note or name and bad job ids are refused', async () => {
    const id = jobIds[0];
    expect((await sign(id, { staff_signature: PNG })).status).toBe(400);
    expect((await sign(id, { customer_signature: PNG })).status).toBe(400);
    expect((await sign(id, full({ staff_signature: 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD' }))).status).toBe(400);
    expect((await sign(id, full({ customer_signature: `${PNG_PREFIX}<script>alert(1)</script>` }))).status).toBe(400);
    expect((await sign(id, full({ staff_signature: `${PNG_PREFIX}${'A'.repeat(310 * 1024)}` }))).status).toBe(400);
    expect((await sign(id, full({ note: 'x'.repeat(256) }))).status).toBe(400);
    expect((await sign(id, full({ note: 42 }))).status).toBe(400);
    expect((await sign(id, full({ staff_name: 'ก'.repeat(101) }))).status).toBe(400);
    expect((await sign(id, [PNG])).status).toBe(400);
    expect((await get('abc')).status).toBe(400);
    expect((await get(999999999)).status).toBe(404);
    expect((await sign(999999999, full())).status).toBe(404);
  });

  test('another branch cannot see or sign this job, and this branch cannot reach theirs', async () => {
    const id = jobIds[0];
    const before = (await get(id)).body.data.staff_name;
    expect((await get(id, shopB.token)).status).toBe(404);
    expect((await sign(id, full({ staff_name: 'สาขาอื่น' }), shopB.token)).status).toBe(404);
    expect((await sign(jobB, full(), shopB.token)).status).toBe(200);
    const [[row]] = await pool.query('SELECT shop_id FROM job_valuables_signoffs WHERE job_id = ?', [jobB]);
    expect(Number(row.shop_id)).toBe(shopB.shopId);
    expect((await get(jobB, office)).status).toBe(404);
    expect((await sign(jobB, full(), office)).status).toBe(404);
    expect((await get(id)).body.data.staff_name).toBe(before);
  });
});
