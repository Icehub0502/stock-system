const request = require('supertest');
const { createApp } = require('../src/app');
const pool = require('../src/db/pool');
const { getManagerToken, getOfficeToken, createCustomerWithVehicle, cleanupCustomer, createShop, dropShop } = require('./helpers');

const app = createApp();

// a day no other test writes to
const DAY = '2099-03-15';
const PREV_DAY = '2099-03-14';

describe('GET /api/reports/daily — รายงานผลประจำวัน', () => {
  let token;
  let fixture;
  const jobIds = [];
  let reasonId;
  let receiptId;
  let itemId;

  const as = (req, t = token) => req.set('Authorization', `Bearer ${t}`);

  async function addJob({ date = DAY, status, quotationStatus, declineReason = null, declineNote = null, claim = false, total = 10000, queueNo }) {
    const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    let quotationId = null;
    if (quotationStatus) {
      const [q] = await pool.execute(
        `INSERT INTO quotations (shop_id, quotation_no, quotation_date, customer_id, vehicle_id, total_amount, status, decline_reason, decline_note)
         VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [`TQ-${suffix}`, date, fixture.customerId, fixture.vehicleId, total, quotationStatus, declineReason, declineNote]
      );
      quotationId = q.insertId;
    }
    let claimId = null;
    if (claim) {
      const [[anyClaim]] = await pool.query('SELECT id FROM claims WHERE shop_id = 1 LIMIT 1');
      claimId = anyClaim ? anyClaim.id : null;
    }
    const [j] = await pool.execute(
      `INSERT INTO jobs (shop_id, job_no, job_date, queue_no, customer_id, vehicle_id, status, quotation_id, claim_id)
       VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [`TJ-${suffix}`, date, queueNo ?? jobIds.length + 1, fixture.customerId, fixture.vehicleId, status, quotationId, claimId]
    );
    jobIds.push(j.insertId);
    return { jobId: j.insertId, quotationId, claimId };
  }

  beforeAll(async () => {
    token = await getManagerToken();
    fixture = await createCustomerWithVehicle({ namePrefix: 'Daily Report Customer' });
    const [r] = await pool.execute("INSERT INTO decline_reasons (shop_id, label, sort_order) VALUES (1, ?, 99)", [`ราคาสูงไป-test-${Date.now()}`]);
    reasonId = r.insertId;

    await addJob({ status: 'repairing', quotationStatus: 'approved', total: 27000 }); // done, still in the shop
    await addJob({ status: 'delivered', quotationStatus: 'approved', total: 5000 }); // done, delivered
    await addJob({ status: 'rejected', quotationStatus: 'declined', declineReason: String(reasonId) }); // not done
    await addJob({ status: 'carout', quotationStatus: 'declined', declineReason: 'other', declineNote: 'ไปทำร้านอื่น' }); // not done
    await addJob({ status: 'scheduled', quotationStatus: 'scheduled' }); // appointment
    await addJob({ status: 'quoted', quotationStatus: 'pending' }); // still deciding
    await addJob({ status: 'inspecting' }); // not quoted yet
    await addJob({ date: PREV_DAY, status: 'delivered', quotationStatus: 'approved' }); // the day before: trend only

    const [rc] = await pool.execute(
      `INSERT INTO receipts (shop_id, receipt_no, receipt_date, customer_id, vehicle_id, total_amount, payment_method)
       VALUES (1, ?, ?, ?, ?, 32000, 'เงินสด')`,
      [`TR-${Date.now().toString(36)}`, DAY, fixture.customerId, fixture.vehicleId]
    );
    receiptId = rc.insertId;

    // one part paid out on the day, dated by hand, and one received at 08:30 Thai time (01:30 UTC)
    const [[item]] = await pool.query('SELECT id, user_id FROM (SELECT i.id, (SELECT id FROM users WHERE shop_id = 1 ORDER BY id LIMIT 1) AS user_id FROM stock_items i WHERE i.shop_id = 1 ORDER BY i.id LIMIT 1) x');
    itemId = item?.id;
    if (itemId) {
      await pool.execute(
        "INSERT INTO stock_item_movements (item_id, qty_before, qty_after, reason, user_id, vehicle_model, moved_at, note) VALUES (?, 5, 4, 'deduct', ?, 'TEST MODEL', ?, 'daily-report-test')",
        [itemId, item.user_id, `${DAY} 18:30:00`]
      );
      await pool.execute(
        "INSERT INTO stock_item_movements (item_id, qty_before, qty_after, reason, user_id, created_at, note) VALUES (?, 4, 7, 'receive', ?, ?, 'daily-report-test')",
        [itemId, item.user_id, `${PREV_DAY} 18:30:00`] // 01:30 Thai time on DAY
      );
    }
  });

  afterAll(async () => {
    await pool.execute("DELETE FROM stock_item_movements WHERE note = 'daily-report-test'");
    if (receiptId) await pool.execute('DELETE FROM receipts WHERE id = ?', [receiptId]);
    if (jobIds.length) await pool.query('DELETE FROM jobs WHERE id IN (?)', [jobIds]);
    await pool.execute('DELETE FROM decline_reasons WHERE id = ?', [reasonId]);
    await cleanupCustomer(fixture.customerId);
  });

  test('counts what became of each car of the day, the percentages of the quoted cars and why the others were not done', async () => {
    const res = await as(request(app).get('/api/reports/daily')).query({ date: DAY });
    expect(res.status).toBe(200);
    const { counts, rates, decline_reasons: reasons, jobs } = res.body.data;
    expect(counts).toMatchObject({ total: 7, quoted: 6, done: 2, declined: 2, appointment: 1, waiting: 1, not_quoted: 1, comeback: 0 });
    expect(rates.done).toBeCloseTo(33.3, 1);
    expect(rates.declined).toBeCloseTo(33.3, 1);
    expect(reasons.map((r) => r.label).sort()).toEqual(['อื่นๆ', expect.stringContaining('ราคาสูงไป-test')].sort());
    const other = jobs.find((j) => j.decline_reason === 'other');
    expect(other.decline_note).toBe('ไปทำร้านอื่น');
  });

  test('sales of the day, the cars of that day not delivered yet, and the 14-day trend', async () => {
    const { data } = (await as(request(app).get('/api/reports/daily')).query({ date: DAY })).body;
    expect(data.sales).toMatchObject({ bill_count: 1, total: 32000 });
    expect(data.sales.by_method['เงินสด']).toEqual({ bill_count: 1, total: 32000 });
    expect(data.pending.map((j) => j.status)).toEqual(['repairing']);
    expect(data.trend).toHaveLength(14);
    expect(data.trend[13]).toMatchObject({ date: DAY, cars: 7, done: 2, sales_total: 32000 });
    expect(data.trend[12]).toMatchObject({ date: PREV_DAY, cars: 1, done: 1 });
  });

  test('stock paid out and received are put on the Thai calendar day', async () => {
    if (!itemId) return; // test database without stock items
    const { data } = (await as(request(app).get('/api/reports/daily')).query({ date: DAY })).body;
    expect(data.deductions.filter((d) => d.note === 'daily-report-test')).toHaveLength(1);
    expect(data.received.filter((r) => r.qty === 3 && r.at.startsWith(PREV_DAY))).toHaveLength(1);
    const prev = (await as(request(app).get('/api/reports/daily')).query({ date: PREV_DAY })).body.data;
    expect(prev.received.filter((r) => r.at === `${PREV_DAY} 18:30:00`)).toHaveLength(0);
  });

  test('a bad date is refused, office staff may not open it, and another shop sees none of it', async () => {
    expect((await as(request(app).get('/api/reports/daily')).query({ date: '2099-02-30' })).status).toBe(400);
    expect((await as(request(app).get('/api/reports/daily'), await getOfficeToken()).query({ date: DAY })).status).toBe(403);
    const shop = await createShop();
    try {
      const res = await as(request(app).get('/api/reports/daily'), shop.managerToken).query({ date: DAY });
      expect(res.status).toBe(200);
      expect(res.body.data.counts.total).toBe(0);
      expect(res.body.data.sales.total).toBe(0);
    } finally {
      await dropShop(shop.shopId);
    }
  });
});
