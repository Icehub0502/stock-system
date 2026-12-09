// Valuables sign-off at car intake: staff signs, then the customer; fixed once both signed (a manager starts it over).
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { createApp } = require('../src/app');
const pool = require('../src/db/pool');
const { getOfficeToken, getManagerToken, getStockmanToken, createShop, dropShop } = require('./helpers');

const app = createApp();
const TAG = Date.now().toString(36).slice(-6);
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const PNG2 = `${PNG.slice(0, -2)}AA==`;
const today = new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10);

let office;
let manager;
let stockman;
let accountant;
let shopB;
let jobId;
let jobB;

const as = (token) => ({ Authorization: `Bearer ${token}` });
const get = (id, token = office) => request(app).get(`/api/jobs/${id}/valuables`).set(as(token));
const signStaff = (id, body, token = office) => request(app).patch(`/api/jobs/${id}/valuables/staff`).set(as(token)).send(body);
const signCustomer = (id, body, token = office) => request(app).patch(`/api/jobs/${id}/valuables/customer`).set(as(token)).send(body);
const reset = (id, token) => request(app).post(`/api/jobs/${id}/valuables/reset`).set(as(token));

async function addJob(shopId, suffix) {
  const [r] = await pool.query(
    "INSERT INTO jobs (shop_id, job_no, queue_no, job_date, status) VALUES (?, ?, '99', ?, 'received')",
    [shopId, `VS${TAG}${suffix}`, today]
  );
  return r.insertId;
}

beforeAll(async () => {
  office = await getOfficeToken();
  manager = await getManagerToken();
  stockman = await getStockmanToken();
  const officeUser = jwt.decode(office);
  accountant = jwt.sign({ id: officeUser.id, username: officeUser.username, role: 'accountant', shop_id: 1 }, process.env.JWT_SECRET, { expiresIn: '1h' });
  shopB = await createShop();
  jobId = await addJob(1, 'a');
  jobB = await addJob(shopB.shopId, 'b');
});

afterAll(async () => {
  await pool.query('DELETE FROM jobs WHERE id IN (?, ?)', [jobId, jobB]);
  await dropShop(shopB.shopId);
  await pool.end();
});

describe('signing in order', () => {
  test('nothing signed yet', async () => {
    const res = await get(jobId);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ status: 'none', staff_signature: null, customer_signature: null, can_reset: false });
  });

  test('the customer cannot sign before the staff member', async () => {
    const res = await signCustomer(jobId, { signature: PNG });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/พนักงานรับรถเซ็นก่อน/);
  });

  test('a double tap on the first signature saves once, without an error', async () => {
    const extra = await addJob(1, 'd');
    try {
      const [a, b] = await Promise.all([signStaff(extra, { signature: PNG }), signStaff(extra, { signature: PNG2 })]);
      expect([a.status, b.status]).toEqual([200, 200]);
      const [rows] = await pool.query('SELECT id FROM job_valuables_signoffs WHERE job_id = ? AND shop_id = 1', [extra]);
      expect(rows).toHaveLength(1);
    } finally {
      await pool.query('DELETE FROM jobs WHERE id = ? AND shop_id = 1', [extra]);
    }
  });

  test('one side signed: staff only, and office may sign that step again while the customer has not', async () => {
    const first = await signStaff(jobId, { signature: PNG, staff_name: 'สมชาย รับรถ', note: 'ลูกค้าฝากเครื่องนำทางไว้ในรถ' });
    expect(first.status).toBe(200);
    expect(first.body.data).toMatchObject({ status: 'staff', staff_name: 'สมชาย รับรถ', staff_signature: PNG, customer_signature: null, note: 'ลูกค้าฝากเครื่องนำทางไว้ในรถ' });
    expect(first.body.data.staff_signed_at).toBeTruthy();
    const again = await signStaff(jobId, { signature: PNG2, staff_name: 'สมหญิง' });
    expect(again.status).toBe(200);
    expect(again.body.data).toMatchObject({ status: 'staff', staff_name: 'สมหญิง', staff_signature: PNG2, note: 'ลูกค้าฝากเครื่องนำทางไว้ในรถ' });
    // the board tells "waiting for the customer" apart from "not started"
    const board = await request(app).get(`/api/jobs?date=${today}`).set(as(office));
    const job = board.body.data.find((j) => j.id === jobId);
    expect(Number(job.valuables_staff_signed)).toBe(1);
    expect(Number(job.valuables_signed)).toBe(0);
  });

  test('both sides signed', async () => {
    const res = await signCustomer(jobId, { signature: PNG });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ status: 'done', staff_signature: PNG2, customer_signature: PNG });
    expect(res.body.data.customer_signed_at).toBeTruthy();
    const [[row]] = await pool.query('SELECT customer_recorded_by, shop_id FROM job_valuables_signoffs WHERE job_id = ?', [jobId]);
    expect(row.customer_recorded_by).toBe(jwt.decode(office).id);
    expect(Number(row.shop_id)).toBe(1);
  });

  test('the board shows the job as signed', async () => {
    const res = await request(app).get(`/api/jobs?date=${today}`).set(as(office));
    const job = res.body.data.find((j) => j.id === jobId);
    expect(Number(job.valuables_signed)).toBe(1);
  });
});

describe('once both have signed', () => {
  test('office staff cannot change either side or start over', async () => {
    expect((await signStaff(jobId, { signature: PNG })).status).toBe(409);
    expect((await signCustomer(jobId, { signature: PNG2 })).status).toBe(409);
    expect((await reset(jobId, office)).status).toBe(403);
    const res = await get(jobId);
    expect(res.body.data).toMatchObject({ status: 'done', staff_signature: PNG2, customer_signature: PNG, can_reset: false });
  });

  test('the accountant sees it and changes nothing; the stockman does not see it', async () => {
    const seen = await get(jobId, accountant);
    expect(seen.status).toBe(200);
    expect(seen.body.data).toMatchObject({ status: 'done', can_reset: false });
    expect((await signStaff(jobId, { signature: PNG }, accountant)).status).toBe(403);
    expect((await reset(jobId, accountant)).status).toBe(403);
    expect((await get(jobId, stockman)).status).toBe(403);
    expect((await signStaff(jobId, { signature: PNG }, stockman)).status).toBe(403);
  });

  test('a manager starts it over: the old signatures go to the history table, then it is signed again', async () => {
    expect((await get(jobId, manager)).body.data.can_reset).toBe(true);
    const res = await reset(jobId, manager);
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('none');
    const [history] = await pool.query(
      'SELECT staff_name, staff_signature, customer_signature, note, reset_by FROM job_valuables_signoff_history WHERE job_id = ? AND shop_id = 1',
      [jobId]
    );
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ staff_name: 'สมหญิง', staff_signature: PNG2, customer_signature: PNG, note: 'ลูกค้าฝากเครื่องนำทางไว้ในรถ', reset_by: jwt.decode(manager).id });
    expect((await signStaff(jobId, { signature: PNG })).body.data.status).toBe('staff');
    const board = await request(app).get(`/api/jobs?date=${today}`).set(as(office));
    expect(Number(board.body.data.find((j) => j.id === jobId).valuables_signed)).toBe(0);
  });
});

describe('input and branches', () => {
  test('anything but a PNG signature, a long note or name, a bad job id is refused', async () => {
    expect((await signStaff(jobId, { signature: 'hello' })).status).toBe(400);
    expect((await signStaff(jobId, { signature: 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD' })).status).toBe(400);
    expect((await signStaff(jobId, { signature: `${PNG_PREFIX()}<script>alert(1)</script>` })).status).toBe(400);
    expect((await signStaff(jobId, { signature: `${PNG_PREFIX()}${'A'.repeat(310 * 1024)}` })).status).toBe(400);
    expect((await signStaff(jobId, {})).status).toBe(400);
    expect((await signStaff(jobId, { signature: PNG, note: 'x'.repeat(256) })).status).toBe(400);
    expect((await signStaff(jobId, { signature: PNG, staff_name: 'ก'.repeat(101) })).status).toBe(400);
    expect((await get('abc')).status).toBe(400);
    expect((await get(999999999)).status).toBe(404);
  });

  test('another branch cannot see or sign this job, and this branch cannot reach theirs', async () => {
    expect((await get(jobId, shopB.token)).status).toBe(404);
    expect((await signStaff(jobId, { signature: PNG2 }, shopB.token)).status).toBe(404);
    expect((await reset(jobId, shopB.managerToken)).status).toBe(404);
    expect((await signStaff(jobB, { signature: PNG }, shopB.token)).status).toBe(200);
    const [[row]] = await pool.query('SELECT shop_id FROM job_valuables_signoffs WHERE job_id = ?', [jobB]);
    expect(Number(row.shop_id)).toBe(shopB.shopId);
    expect((await get(jobB, office)).status).toBe(404);
    expect((await signCustomer(jobB, { signature: PNG }, office)).status).toBe(404);
    // shop 1's sign-off was not touched by the other branch
    expect((await get(jobId)).body.data.staff_signature).toBe(PNG);
  });
});

function PNG_PREFIX() {
  return 'data:image/png;base64,';
}
