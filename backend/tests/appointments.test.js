// Appointment calendar: time + booking channel on a scheduled quotation, the appointment history kept for statistics
// (appointment_log), and the per-day count of cars that really came in.
const request = require('supertest');
const { createApp } = require('../src/app');
const pool = require('../src/db/pool');
const { getOfficeToken, getManagerToken, cleanupCustomer } = require('./helpers');

const app = createApp();
const as = (token) => ({ Authorization: `Bearer ${token}` });
const TAG = Date.now().toString(36).slice(-6);

let office;
let customerId;
let vehicleId;
let quotationId;
let jobIds = [];

async function logRows() {
  const [rows] = await pool.query(
    `SELECT DATE_FORMAT(appointment_date, '%Y-%m-%d') AS d, TIME_FORMAT(appointment_time, '%H:%i') AS t, booking_channel,
            deposit_amount, ended_at, end_reason
       FROM appointment_log WHERE shop_id = 1 AND quotation_id = ? ORDER BY id`,
    [quotationId]
  );
  return rows;
}
async function quotation() {
  const res = await request(app).get('/api/quotations').set(as(office));
  return res.body.data.find((q) => q.id === quotationId);
}

beforeAll(async () => {
  office = await getOfficeToken();
  const [c] = await pool.query("INSERT INTO customers (shop_id, customer_code, customer_name) VALUES (1, ?, 'ลูกค้านัด')", [`AP${TAG}`]);
  customerId = c.insertId;
  const [v] = await pool.query(
    "INSERT INTO vehicles (shop_id, customer_id, brand, model, license_plate, mileage) VALUES (1, ?, 'Honda', 'City', ?, 0)",
    [customerId, `9ฮฬ${TAG.slice(-4)}`]
  );
  vehicleId = v.insertId;
  const [q] = await pool.query(
    `INSERT INTO quotations (shop_id, quotation_no, quotation_date, customer_id, vehicle_id, mileage, product_summary, total_amount)
     VALUES (1, ?, '2099-01-01', ?, ?, 0, '', 0)`,
    [`APQ${TAG}`, customerId, vehicleId]
  );
  quotationId = q.insertId;
});

afterAll(async () => {
  if (jobIds.length) await pool.query('DELETE FROM jobs WHERE id IN (?)', [jobIds]);
  await pool.query('DELETE FROM appointment_log WHERE shop_id = 1 AND quotation_id = ?', [quotationId]);
  await cleanupCustomer(customerId);
  await pool.end();
});

describe('scheduling with a time and a channel', () => {
  test('bad time or channel → 400', async () => {
    let res = await request(app).patch(`/api/quotations/${quotationId}/schedule`).set(as(office))
      .send({ scheduled_date: '2099-03-10', scheduled_time: '25:00' });
    expect(res.status).toBe(400);
    res = await request(app).patch(`/api/quotations/${quotationId}/schedule`).set(as(office))
      .send({ scheduled_date: '2099-03-10', booking_channel: 'tiktok' });
    expect(res.status).toBe(400);
    expect(await logRows()).toEqual([]);
  });

  test('time + channel + deposit are saved, listed and logged', async () => {
    const res = await request(app).patch(`/api/quotations/${quotationId}/schedule`).set(as(office))
      .send({ scheduled_date: '2099-03-10', scheduled_time: '9:30', booking_channel: 'facebook', deposit_amount: 500, deposit_date: '2099-03-01' });
    expect(res.status).toBe(200);
    const q = await quotation();
    expect(q.status).toBe('scheduled');
    expect(q.scheduled_time).toBe('09:30');
    expect(q.booking_channel).toBe('facebook');
    const rows = await logRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ d: '2099-03-10', t: '09:30', booking_channel: 'facebook', ended_at: null });
    expect(Number(rows[0].deposit_amount)).toBe(500);
  });

  test('same day and time again only refreshes the row; a new day ends it as "moved" and opens another', async () => {
    await request(app).patch(`/api/quotations/${quotationId}/schedule`).set(as(office))
      .send({ scheduled_date: '2099-03-10', scheduled_time: '09:30', booking_channel: 'phone' });
    let rows = await logRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].booking_channel).toBe('phone');

    // the job page sends a date only: the time is cleared, the channel is kept
    await request(app).patch(`/api/quotations/${quotationId}/schedule`).set(as(office)).send({ scheduled_date: '2099-03-12' });
    const q = await quotation();
    expect(q.scheduled_time).toBeNull();
    expect(q.booking_channel).toBe('phone');
    rows = await logRows();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ d: '2099-03-10', end_reason: 'moved' });
    expect(rows[0].ended_at).not.toBeNull();
    expect(rows[1]).toMatchObject({ d: '2099-03-12', t: null, booking_channel: 'phone', ended_at: null });
  });

  test('"ไม่ระบุวันนัด" ends the appointment as no_date and clears the time; history stays', async () => {
    await request(app).patch(`/api/quotations/${quotationId}/schedule`).set(as(office))
      .send({ scheduled_date: '2099-03-14', scheduled_time: '13:00' });
    const res = await request(app).patch(`/api/quotations/${quotationId}/no-date`).set(as(office)).send({});
    expect(res.status).toBe(200);
    const q = await quotation();
    expect(q.scheduled_time).toBeNull();
    const rows = await logRows();
    expect(rows).toHaveLength(3);
    expect(rows[2]).toMatchObject({ d: '2099-03-14', t: '13:00', end_reason: 'no_date' });
    expect(rows.every((r) => r.ended_at !== null)).toBe(true);
  });
});

describe('cars that really came in per day', () => {
  test('counts queue jobs by day inside the range; bad or too long range → 400', async () => {
    for (const day of ['2099-04-02', '2099-04-02', '2099-04-03']) {
      const [j] = await pool.query(
        "INSERT INTO jobs (shop_id, job_no, job_date, queue_no, customer_id, vehicle_id, status) VALUES (1, ?, ?, ?, ?, ?, 'received')",
        [`AP${TAG}-${jobIds.length}`, day, 900 + jobIds.length, customerId, vehicleId]
      );
      jobIds.push(j.insertId);
    }
    const res = await request(app).get('/api/quotations/calendar/summary?from=2099-04-01&to=2099-04-30').set(as(office));
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([
      { date: '2099-04-02', booked: 0, arrived: 2 },
      { date: '2099-04-03', booked: 0, arrived: 1 },
    ]);
    // a standing appointment counts as booked on its day; a moved one does not count on the old day
    await request(app).patch(`/api/quotations/${quotationId}/schedule`).set(as(office)).send({ scheduled_date: '2099-04-05' });
    await request(app).patch(`/api/quotations/${quotationId}/schedule`).set(as(office)).send({ scheduled_date: '2099-04-03' });
    const again = await request(app).get('/api/quotations/calendar/summary?from=2099-04-01&to=2099-04-30').set(as(office));
    expect(again.body.data).toEqual([
      { date: '2099-04-02', booked: 0, arrived: 2 },
      { date: '2099-04-03', booked: 1, arrived: 1 },
    ]);

    expect((await request(app).get('/api/quotations/calendar/summary?from=2099-04-30&to=2099-04-01').set(as(office))).status).toBe(400);
    expect((await request(app).get('/api/quotations/calendar/summary?from=2099-01-01&to=2099-06-01').set(as(office))).status).toBe(400);
    expect((await request(app).get('/api/quotations/calendar/summary?from=x&to=2099-04-01').set(as(office))).status).toBe(400);
  });

  test('needs a signed-in office user', async () => {
    const res = await request(app).get('/api/quotations/calendar/summary?from=2099-04-01&to=2099-04-30');
    expect(res.status).toBe(401);
  });
});

describe('deleting a quotation', () => {
  test('ends its open appointment as "deleted" and keeps the history row', async () => {
    await request(app).patch(`/api/quotations/${quotationId}/schedule`).set(as(office)).send({ scheduled_date: '2099-05-01' });
    const manager = await getManagerToken();
    const res = await request(app).delete(`/api/quotations/${quotationId}`).set(as(manager));
    expect(res.status).toBe(200);
    const rows = await logRows();
    expect(rows[rows.length - 1]).toMatchObject({ d: '2099-05-01', end_reason: 'deleted' });
  });
});
