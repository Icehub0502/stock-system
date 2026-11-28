const request = require('supertest');
const { createApp } = require('../src/app');
const pool = require('../src/db/pool');
const { restoreFromTrash } = require('../src/utils/trash');
const { getManagerToken, createCustomerWithVehicle, cleanupCustomer } = require('./helpers');

const app = createApp();

function todayStr() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// RC691128013: "อนุมัติ" on the card issued the full receipt, "← เสนอราคา" only changed the card, then the quotation
// was scheduled with a deposit, and the whole price stayed on the day's sales summary as an unpaid bill.
describe('an approval taken back takes its receipt back too', () => {
  let token;
  let fixture;
  let jobId;
  const receiptIds = [];

  const as = (req) => req.set('Authorization', `Bearer ${token}`);

  beforeAll(async () => {
    token = await getManagerToken();
  });

  beforeEach(async () => {
    fixture = await createCustomerWithVehicle({ namePrefix: 'Undo Approval Customer' });
    const created = await as(request(app).post('/api/jobs'))
      .send({ vehicle_id: fixture.vehicleId, customer_id: fixture.customerId, job_date: todayStr() });
    jobId = created.body.id;
    await pool.execute("UPDATE jobs SET status = 'quoted' WHERE id = ?", [jobId]);
    await as(request(app).patch(`/api/jobs/${jobId}/quote-draft`))
      .send({ items: [{ product_name: 'แร็ค OEM', quantity: 1, unit_price: 27000 }] });
  });

  afterEach(async () => {
    const [[job]] = await pool.query('SELECT quotation_id FROM jobs WHERE id = ?', [jobId]);
    const [[q]] = job?.quotation_id
      ? await pool.query('SELECT converted_receipt_id FROM quotations WHERE id = ?', [job.quotation_id])
      : [[null]];
    if (q?.converted_receipt_id) receiptIds.push(q.converted_receipt_id);
    if (receiptIds.length) {
      await pool.query('UPDATE quotations SET converted_receipt_id = NULL WHERE converted_receipt_id IN (?)', [receiptIds]);
      await pool.query('DELETE FROM receipts WHERE id IN (?)', [receiptIds]);
      await pool.query("DELETE FROM deleted_records WHERE entity = 'receipts' AND record_id IN (?)", [receiptIds]);
      receiptIds.length = 0;
    }
    await pool.execute('DELETE FROM jobs WHERE id = ?', [jobId]);
    if (job?.quotation_id) await pool.execute('DELETE FROM quotations WHERE id = ?', [job.quotation_id]);
    await cleanupCustomer(fixture.customerId);
  });

  async function approve() {
    const res = await as(request(app).post(`/api/jobs/${jobId}/quotation/approve`)).send();
    expect(res.status).toBe(200);
    receiptIds.push(res.body.receipt_id);
    return res.body;
  }

  async function state(quotationId, receiptId) {
    const [[q]] = await pool.query('SELECT status, converted_receipt_id, scheduled_date, deposit_amount, decline_note FROM quotations WHERE id = ?', [quotationId]);
    const [[r]] = await pool.query('SELECT id FROM receipts WHERE id = ?', [receiptId]);
    const [[trash]] = await pool.query("SELECT id FROM deleted_records WHERE entity = 'receipts' AND record_id = ?", [receiptId]);
    const summary = (await as(request(app).get('/api/receipts/by-date')).query({ date: todayStr() })).body.data;
    return { q, receiptExists: Boolean(r), trashId: trash?.id || null, onSummary: summary.some((s) => s.id === receiptId) };
  }

  test('"← เสนอราคา" from อนุมัติ trashes the unpaid receipt, the quotation is pending again and can then be scheduled with a deposit', async () => {
    const { quotation_id: quotationId, receipt_id: receiptId } = await approve();
    expect((await state(quotationId, receiptId)).onSummary).toBe(true);

    const back = await as(request(app).patch(`/api/jobs/${jobId}/status`)).send({ status: 'quoted' });
    expect(back.status).toBe(200);
    expect(back.body.undone_receipt_no).toBeTruthy();
    let s = await state(quotationId, receiptId);
    expect(s).toMatchObject({ receiptExists: false, onSummary: false });
    expect(s.trashId).toBeTruthy();
    expect(s.q).toMatchObject({ status: 'pending', converted_receipt_id: null });

    const sched = await as(request(app).patch(`/api/quotations/${quotationId}/schedule`))
      .send({ scheduled_date: '2099-01-02', deposit_amount: 7000, deposit_date: todayStr() });
    expect(sched.status).toBe(200);
    s = await state(quotationId, receiptId);
    expect(s.q).toMatchObject({ status: 'scheduled', converted_receipt_id: null, scheduled_date: '2099-01-02' });
    expect(Number(s.q.deposit_amount)).toBe(7000);

    // restoring the receipt from the trash links it back to the quotation
    await restoreFromTrash(s.trashId, { id: null, full_name: 'test' });
    const [[q]] = await pool.query('SELECT status, converted_receipt_id FROM quotations WHERE id = ?', [quotationId]);
    expect(q).toMatchObject({ status: 'approved', converted_receipt_id: receiptId });
  });

  test('scheduling, "no date" or declining an approved quotation takes its unpaid receipt back', async () => {
    const { quotation_id: quotationId, receipt_id: receiptId } = await approve();
    const sched = await as(request(app).patch(`/api/quotations/${quotationId}/schedule`))
      .send({ scheduled_date: '2099-01-02', deposit_amount: 5000, deposit_date: todayStr() });
    expect(sched.status).toBe(200);
    const s = await state(quotationId, receiptId);
    expect(s).toMatchObject({ receiptExists: false, onSummary: false });
    expect(s.q).toMatchObject({ status: 'scheduled', converted_receipt_id: null });
    expect(Number(s.q.deposit_amount)).toBe(5000);

    for (const step of [
      (id) => as(request(app).patch(`/api/quotations/${id}/no-date`)).send({}),
      (id) => as(request(app).patch(`/api/quotations/${id}/decline`)).send({ reason: 'other', note: 'ลูกค้าไม่ทำ' }),
    ]) {
      const approved = await as(request(app).patch(`/api/quotations/${quotationId}/approve`)).send();
      expect(approved.status).toBe(200);
      receiptIds.push(approved.body.receipt_id);
      expect((await step(quotationId)).status).toBe(200);
      const after = await state(quotationId, approved.body.receipt_id);
      expect(after).toMatchObject({ receiptExists: false, onSummary: false });
      expect(after.q.converted_receipt_id).toBeNull();
    }
    const [[final]] = await pool.query('SELECT status FROM quotations WHERE id = ?', [quotationId]);
    expect(final.status).toBe('declined');
  });

  test('a paid receipt is money taken: stepping back, scheduling or declining is refused and the receipt stays', async () => {
    const { quotation_id: quotationId, receipt_id: receiptId } = await approve();
    await pool.execute("UPDATE receipts SET payment_method = 'เงินสด' WHERE id = ?", [receiptId]);

    const back = await as(request(app).patch(`/api/jobs/${jobId}/status`)).send({ status: 'quoted' });
    expect(back.status).toBe(409);
    expect(back.body.error).toContain('ชำระเงินแล้ว');
    const [[job]] = await pool.query('SELECT status FROM jobs WHERE id = ?', [jobId]);
    expect(job.status).toBe('approved');

    expect((await as(request(app).patch(`/api/quotations/${quotationId}/schedule`)).send({ scheduled_date: '2099-01-02' })).status).toBe(409);
    expect((await as(request(app).patch(`/api/quotations/${quotationId}/decline`)).send({ reason: 'other', note: 'x' })).status).toBe(409);
    const s = await state(quotationId, receiptId);
    expect(s).toMatchObject({ receiptExists: true, trashId: null });
    expect(s.q).toMatchObject({ status: 'approved', converted_receipt_id: receiptId });
  });

  test('moving forward never undoes an approval made elsewhere (a job still before approval whose quotation was approved on the quotation page)', async () => {
    const { quotation_id: quotationId, receipt_id: receiptId } = await approve();
    await pool.execute("UPDATE jobs SET status = 'inspecting' WHERE id = ?", [jobId]);
    const res = await as(request(app).patch(`/api/jobs/${jobId}/status`)).send({ status: 'quoted' });
    expect(res.status).toBe(200);
    expect(res.body.undone_receipt_no).toBeNull();
    const s = await state(quotationId, receiptId);
    expect(s).toMatchObject({ receiptExists: true, trashId: null });
    expect(s.q).toMatchObject({ status: 'approved', converted_receipt_id: receiptId });
  });
});
