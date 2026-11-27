const request = require('supertest');
const { createApp } = require('../src/app');
const pool = require('../src/db/pool');
const { getOfficeToken, getManagerToken, getTechnicianToken } = require('./helpers');

const app = createApp();

describe('/api/claims — what a case takes out of stock and what the customer pays', () => {
  let officeToken;
  let managerToken;
  let techToken;
  let customerId;
  let vehicleId;
  let categoryId;
  let plainItem;
  let sidedItem;
  const suffix = Date.now().toString(36).toUpperCase();
  const claimIds = [];
  const receiptIds = [];
  const jobIds = [];
  let warrantyNo = null;

  const as = (token, req) => req.set('Authorization', `Bearer ${token}`);
  const parts = (id) => as(officeToken, request(app).get(`/api/claims/${id}/parts`));
  const deduct = (id, body, token = officeToken) => as(token, request(app).post(`/api/claims/${id}/parts/deduct`)).send(body);
  const charge = (id, body, token = officeToken) => as(token, request(app).post(`/api/claims/${id}/charge-receipt`)).send(body);

  async function makeClaim(items) {
    const res = await as(officeToken, request(app).post('/api/claims')).send({
      customer_id: customerId, vehicle_id: vehicleId, symptom: 'ทดสอบ', items,
    });
    claimIds.push(res.body.id);
    return res.body.id;
  }
  const stockOf = async (id) => {
    const [[row]] = await pool.query('SELECT stock_qty FROM stock_items WHERE id = ?', [id]);
    return row.stock_qty;
  };

  beforeAll(async () => {
    officeToken = await getOfficeToken();
    managerToken = await getManagerToken();
    techToken = await getTechnicianToken();
    const [c] = await pool.query("INSERT INTO customers (shop_id, customer_code, customer_name) VALUES (1, ?, 'ทดสอบเคลม')", [`CP${suffix}`]);
    customerId = c.insertId;
    const [v] = await pool.query("INSERT INTO vehicles (shop_id, customer_id, brand, model, license_plate) VALUES (1, ?, 'TOYOTA', 'VIGO', ?)", [customerId, `CP-${suffix}`]);
    vehicleId = v.insertId;
    const cat = await as(managerToken, request(app).post('/api/stock-items/categories')).send({ name: `CP-CAT-${suffix}` });
    categoryId = cat.body.id;
    plainItem = (await as(managerToken, request(app).post('/api/stock-items')).send({ category_id: categoryId, oem_code: `CP-P-${suffix}`, description: 'ลูกหมาก', stock_qty: 5 })).body.id;
    sidedItem = (await as(managerToken, request(app).post('/api/stock-items')).send({
      category_id: categoryId, has_sides: true, codes: { left: `CP-L-${suffix}`, right: `CP-R-${suffix}` }, stocks: { left: 2, right: 2 }, description: 'ปีกนก',
    })).body.id;
  });

  afterAll(async () => {
    await pool.query('DELETE FROM stock_item_movements WHERE item_id IN (?)', [[plainItem, sidedItem]]);
    await pool.query('DELETE FROM stock_items WHERE id IN (?)', [[plainItem, sidedItem]]);
    await pool.query('DELETE FROM stock_categories WHERE id = ?', [categoryId]);
    if (receiptIds.length) {
      await pool.query('DELETE FROM receipt_items WHERE receipt_id IN (?)', [receiptIds]);
      await pool.query('DELETE FROM receipts WHERE id IN (?)', [receiptIds]);
    }
    if (warrantyNo) await pool.query('DELETE FROM warranty_numbers WHERE shop_id = 1 AND warranty_no = ?', [warrantyNo]);
    if (jobIds.length) await pool.query('DELETE FROM jobs WHERE id IN (?)', [jobIds]);
    if (claimIds.length) await pool.query('DELETE FROM claims WHERE id IN (?)', [claimIds]);
    await pool.query('DELETE FROM vehicles WHERE id = ?', [vehicleId]);
    await pool.query('DELETE FROM customers WHERE id = ?', [customerId]);
  });

  test('taking a part out moves the stock, says which case, and giving it back returns it', async () => {
    const id = await makeClaim([{ product_name: 'ลูกหมาก', quantity: 2, unit_price: 0 }]);
    const res = await deduct(id, { item_id: plainItem, position: null, qty: 2 });
    expect(res.status).toBe(201);
    expect(await stockOf(plainItem)).toBe(3);

    const info = (await parts(id)).body.data;
    expect(info.moves).toHaveLength(1);
    expect(info.moves[0]).toMatchObject({ item_id: plainItem, qty: 2, code: `CP-P-${suffix}` });
    const [[mv]] = await pool.query('SELECT note, vehicle_model, claim_id FROM stock_item_movements WHERE id = ?', [res.body.movement_ids[0]]);
    expect(mv.note).toMatch(/^เคลม /);
    expect(mv.vehicle_model).toBe('TOYOTA VIGO');
    expect(mv.claim_id).toBe(id);

    expect((await as(managerToken, request(app).delete(`/api/stock-deductions/movements/${info.moves[0].id}`))).status).toBe(200);
    expect(await stockOf(plainItem)).toBe(5);
    expect((await parts(id)).body.data.moves).toEqual([]);
  });

  test('a position is required on a split item, and stock cannot go below zero', async () => {
    const id = await makeClaim([{ product_name: 'ปีกนก', quantity: 1, unit_price: 0 }]);
    expect((await deduct(id, { item_id: sidedItem, position: null, qty: 1 })).status).toBe(400);
    expect((await deduct(id, { item_id: sidedItem, position: 'left', qty: 3 })).status).toBe(400);
    expect((await deduct(id, { item_id: sidedItem, position: 'left', qty: 1 })).status).toBe(201);
    expect(await stockOf(sidedItem)).toBe(3);
    expect((await parts(id)).body.data.moves[0]).toMatchObject({ position: 'left', position_label: 'ซ้าย', code: `CP-L-${suffix}` });
  });

  test('saving the case again does not forget what it took', async () => {
    const id = await makeClaim([{ product_name: 'ลูกหมาก', quantity: 1, unit_price: 0 }]);
    await deduct(id, { item_id: plainItem, position: null, qty: 1 });
    const saved = await as(officeToken, request(app).put(`/api/claims/${id}`)).send({
      customer_id: customerId, vehicle_id: vehicleId, symptom: 'แก้ไข', items: [{ product_name: 'ลูกหมากใหม่', quantity: 1, unit_price: 0 }],
    });
    expect(saved.status).toBe(200);
    const info = (await parts(id)).body.data;
    expect(info.moves).toHaveLength(1);
    expect(info.items[0].product_name).toBe('ลูกหมากใหม่');
  });

  test('what the customer pays becomes a receipt of today and reaches the daily sales, once', async () => {
    const id = await makeClaim([
      { product_name: 'ค่าอะไหล่', quantity: 2, unit_price: 150 },
      { product_name: 'เปลี่ยนให้ฟรี', quantity: 1, unit_price: 0 },
    ]);
    expect((await parts(id)).body.data.charge_total).toBe(300);
    const daily = async () => (await as(managerToken, request(app).get('/api/receipts/daily-summary'))).body.data;
    const today = async () => {
      const [[{ d }]] = await pool.query("SELECT DATE_FORMAT(CURDATE(), '%Y-%m-%d') AS d");
      const row = (await daily()).find((r) => String(r.date).slice(0, 10) === d);
      return row || { total_revenue: 0, by_method: {} };
    };
    const before = await today();

    expect((await charge(id, { payment_method: 'ไม่มีช่องทางนี้' })).status).toBe(400);
    const res = await charge(id, { payment_method: 'เงินสด' });
    expect(res.status).toBe(201);
    expect(res.body.total_amount).toBe(300);
    receiptIds.push(res.body.receipt_id);

    const receipt = (await as(officeToken, request(app).get(`/api/receipts/${res.body.receipt_id}`))).body.data;
    expect(Number(receipt.total_amount)).toBe(300);
    expect(receipt.payment_method).toBe('เงินสด');
    expect(receipt.remark).toMatch(/^ค่าอะไหล่เคลม /);
    // every part of the case is on the customer's receipt, the free one at 0
    expect(receipt.items).toHaveLength(2);
    expect(receipt.items[0]).toMatchObject({ product_name_snapshot: 'ค่าอะไหล่' });
    expect(Number(receipt.items[0].amount)).toBe(300);
    expect(receipt.items[1].product_name_snapshot).toBe('เปลี่ยนให้ฟรี (เคลม ไม่คิดเงิน)');
    expect(Number(receipt.items[1].amount)).toBe(0);
    // a receipt without one makes the next server start fail (see db/init.js)
    expect(Number(receipt.car_sequence_no)).toBeGreaterThan(0);

    const after = await today();
    expect(Number(after.total_revenue) - Number(before.total_revenue)).toBe(300);

    expect((await charge(id, { payment_method: 'เงินสด' })).status).toBe(409);
    expect((await parts(id)).body.data.receipt).toMatchObject({ id: res.body.receipt_id, payment_method: 'เงินสด' });
    // the job page of a come-back reads the case to show the receipt is issued
    expect((await as(officeToken, request(app).get(`/api/claims/${id}`))).body.data.charge_receipt_no).toBe(res.body.receipt_no);
  });

  test('a case where everything is free gets a receipt for 0, marked as a claim on the day list', async () => {
    const empty = await makeClaim([]);
    expect((await charge(empty, {})).status).toBe(400);

    const free = await makeClaim([{ product_name: 'ลูกหมากคันชักนอก L+R', quantity: 2, unit_price: 0 }]);
    // no payment method is needed, and one sent is not used
    const res = await charge(free, { payment_method: 'เงินสด' });
    expect(res.status).toBe(201);
    expect(res.body.total_amount).toBe(0);
    receiptIds.push(res.body.receipt_id);
    const receipt = (await as(officeToken, request(app).get(`/api/receipts/${res.body.receipt_id}`))).body.data;
    expect(Number(receipt.total_amount)).toBe(0);
    expect(receipt.payment_method).toBe('ไม่คิดเงิน');
    expect(receipt.remark).toMatch(/^เคลม CLM-.* ไม่คิดเงิน$/);
    expect(receipt.items).toHaveLength(1);
    expect(receipt.items[0]).toMatchObject({ product_name_snapshot: 'ลูกหมากคันชักนอก L+R (เคลม ไม่คิดเงิน)', qty: 2 });

    const [[{ d }]] = await pool.query("SELECT DATE_FORMAT(CURDATE(), '%Y-%m-%d') AS d");
    const day = (await as(officeToken, request(app).get('/api/receipts/by-date').query({ date: d }))).body.data;
    const [[kase]] = await pool.query('SELECT claim_no FROM claims WHERE id = ?', [free]);
    expect(day.find((r) => r.id === res.body.receipt_id).claim_no).toBe(kase.claim_no);
    // a bill that is not a case's receipt is not a claim
    const [caseReceipts] = await pool.query('SELECT charge_receipt_id AS id FROM claims WHERE charge_receipt_id IS NOT NULL');
    const caseIds = new Set(caseReceipts.map((r) => Number(r.id)));
    expect(day.filter((r) => !caseIds.has(Number(r.id))).every((r) => r.claim_no === null)).toBe(true);
    expect((await charge(free, {})).status).toBe(409);
  });

  test('like a bill, the receipt can be issued without a payment method: waiting for payment until bot 3 closes it', async () => {
    const id = await makeClaim([{ product_name: 'แร็ค OEM', quantity: 1, unit_price: 1500 }]);
    const res = await charge(id, {});
    expect(res.status).toBe(201);
    expect(res.body.payment_method).toBeNull();
    receiptIds.push(res.body.receipt_id);
    const kase = (await as(officeToken, request(app).get(`/api/claims/${id}`))).body.data;
    expect(kase).toMatchObject({ charge_receipt_no: res.body.receipt_no, charge_payment_method: null, paid_at: null });
    const list = (await as(officeToken, request(app).get('/api/receipts')).query({ q: res.body.receipt_no })).body.data;
    expect(list.find((r) => r.id === res.body.receipt_id).is_paid).toBe(0);
    // once the bill is closed it reads as paid
    await pool.query('UPDATE claims SET paid_at = NOW() WHERE id = ?', [id]);
    const after = (await as(officeToken, request(app).get('/api/receipts')).query({ q: res.body.receipt_no })).body.data;
    expect(after.find((r) => r.id === res.body.receipt_id).is_paid).toBe(1);
  });

  test('"ไม่คิดเงิน" is kept for free claim receipts and cannot be a shop payment method', () => {
    const { validatePaymentMethods } = require('../src/utils/paymentMethods');
    expect(validatePaymentMethods(['เงินสด', 'ไม่คิดเงิน']).error).toMatch(/ไม่คิดเงิน/);
    expect(validatePaymentMethods(['เงินสด']).methods).toEqual(['เงินสด']);
  });

  test('the warranty picked on a case is saved with its parts and printed on the receipt', async () => {
    const id = await makeClaim([
      { product_name: 'ส่วนต่างเปลี่ยนแร็ค OEM', quantity: 1, unit_price: 1500, warranty_name: 'แร็ค 1 ปี', warranty_year: 1, warranty_month: 0, warranty_km: 20000 },
      { product_name: 'ลูกหมากคันชักนอก L+R', quantity: 2, unit_price: 0 },
      // no name means no warranty, whatever numbers come with it; nonsense numbers and prices are dropped
      { product_name: 'อื่น', quantity: 1, unit_price: 0, warranty_name: '  ', warranty_year: 5 },
      { product_name: 'อื่น 2', quantity: 1, unit_price: -50, warranty_name: 'ประกัน', warranty_year: 'abc', warranty_km: -1 },
    ]);
    const saved = (await as(officeToken, request(app).get(`/api/claims/${id}`))).body.data.items;
    expect(saved[0]).toMatchObject({ warranty_name: 'แร็ค 1 ปี', warranty_year: 1, warranty_km: 20000 });
    expect(saved[1]).toMatchObject({ warranty_name: null, warranty_year: 0 });
    expect(saved[2]).toMatchObject({ warranty_name: null, warranty_year: 0 });
    expect(saved[3]).toMatchObject({ warranty_name: 'ประกัน', warranty_year: 0, warranty_km: 0 });
    expect(Number(saved[3].unit_price)).toBe(0);

    // editing the case keeps the warranty that is sent again
    const edit = await as(officeToken, request(app).put(`/api/claims/${id}`)).send({
      customer_id: customerId, vehicle_id: vehicleId, symptom: 'ทดสอบ', items: saved.slice(0, 2),
    });
    expect(edit.status).toBe(200);

    const res = await charge(id, { payment_method: 'เงินสด' });
    expect(res.status).toBe(201);
    expect(res.body.total_amount).toBe(1500);
    receiptIds.push(res.body.receipt_id);
    const receipt = (await as(officeToken, request(app).get(`/api/receipts/${res.body.receipt_id}`))).body.data;
    expect(receipt.items).toHaveLength(2);
    expect(receipt.items[0]).toMatchObject({ product_name_snapshot: 'ส่วนต่างเปลี่ยนแร็ค OEM', warranty_name: 'แร็ค 1 ปี', warranty_year: 1, warranty_km: 20000 });
    expect(receipt.items[1]).toMatchObject({ warranty_name: null });
  });

  test('a part charged only a difference keeps its full price, printed on the receipt line; sales get the difference', async () => {
    const id = await makeClaim([
      { product_name: 'แร็ค OEM', quantity: 1, unit_price: 1500, full_price: 6000 },
      { product_name: 'ลูกหมากคันชักนอก L+R', quantity: 1, unit_price: 0, full_price: 800 },
      // a full price not above what is charged says nothing; nonsense is dropped
      { product_name: 'ค่าแรง', quantity: 1, unit_price: 300, full_price: 300 },
      { product_name: 'อื่น', quantity: 1, unit_price: 100, full_price: 'abc' },
    ]);
    const saved = (await as(officeToken, request(app).get(`/api/claims/${id}`))).body.data.items;
    expect(saved.map((it) => (it.full_price === null ? null : Number(it.full_price)))).toEqual([6000, 800, 300, null]);
    expect((await parts(id)).body.data.charge_total).toBe(1900);

    const res = await charge(id, { payment_method: 'เงินสด' });
    expect(res.status).toBe(201);
    expect(res.body.total_amount).toBe(1900);
    receiptIds.push(res.body.receipt_id);
    const items = (await as(officeToken, request(app).get(`/api/receipts/${res.body.receipt_id}`))).body.data.items;
    expect(items.map((it) => it.product_name_snapshot)).toEqual([
      'แร็ค OEM (ราคาเต็ม 6,000 เก็บส่วนต่าง)',
      'ลูกหมากคันชักนอก L+R (ราคาเต็ม 800 เคลม ไม่คิดเงิน)',
      'ค่าแรง',
      'อื่น',
    ]);
    expect(items.map((it) => Number(it.amount))).toEqual([1500, 0, 300, 100]);
  });

  test('a rack replaced on a come-back job can take a warranty number, and it shows on the case receipt', async () => {
    const id = await makeClaim([{ product_name: 'แร็ค OEM', quantity: 1, unit_price: 1500 }]);
    const [j] = await pool.query(
      `INSERT INTO jobs (shop_id, job_no, queue_no, job_date, customer_id, vehicle_id, status, claim_id)
       VALUES (1, ?, 1, CURDATE(), ?, ?, 'repairing', ?)`,
      [`CPJ-${suffix}`, customerId, vehicleId, id]
    );
    jobIds.push(j.insertId);
    const of = (query) => as(officeToken, request(app).get('/api/warranty-register/of')).query(query);
    // the job has no quotation: the rack is known from the case's parts
    expect((await of({ job_id: j.insertId })).body.data.has_rack).toBe(true);

    const [[used]] = await pool.query('SELECT COALESCE(MAX(warranty_no), 0) AS m FROM warranty_numbers WHERE shop_id = 1');
    warrantyNo = Number(used.m) + 5000;
    await pool.query('INSERT INTO warranty_numbers (shop_id, warranty_no, job_id, created_by) VALUES (1, ?, ?, ?)', [warrantyNo, j.insertId, 'test']);

    const res = await charge(id, { payment_method: 'เงินสด' });
    receiptIds.push(res.body.receipt_id);
    const receipt = (await as(officeToken, request(app).get(`/api/receipts/${res.body.receipt_id}`))).body.data;
    expect(receipt.warranty_label).toMatch(new RegExp(`${warrantyNo}$`));
    // the receipt finds the same number through the job, so it is not given a second one
    expect((await of({ receipt_id: res.body.receipt_id })).body.data.warranty_no).toBe(warrantyNo);
  });

  test('a deleted receipt can be issued again', async () => {
    const id = await makeClaim([{ product_name: 'ค่าอะไหล่', quantity: 1, unit_price: 100 }]);
    const first = await charge(id, { payment_method: 'คลิก' });
    await pool.query('DELETE FROM receipt_items WHERE receipt_id = ?', [first.body.receipt_id]);
    await pool.query('DELETE FROM receipts WHERE id = ?', [first.body.receipt_id]);
    expect((await parts(id)).body.data.receipt).toBeNull();
    expect((await as(officeToken, request(app).get(`/api/claims/${id}`))).body.data.charge_receipt_no).toBeNull();
    const second = await charge(id, { payment_method: 'คลิก' });
    expect(second.status).toBe(201);
    receiptIds.push(second.body.receipt_id);
  });

  test('access and validation', async () => {
    const id = await makeClaim([{ product_name: 'ค่าอะไหล่', quantity: 1, unit_price: 100 }]);
    expect((await deduct(id, { item_id: plainItem, position: null, qty: 1 }, techToken)).status).toBe(403);
    expect((await charge(id, { payment_method: 'เงินสด' }, techToken)).status).toBe(403);
    expect((await deduct(id, { item_id: plainItem, position: null, qty: 0 })).status).toBe(400);
    expect((await deduct(999999999, { item_id: plainItem, position: null, qty: 1 })).status).toBe(404);
    expect((await charge(999999999, { payment_method: 'เงินสด' })).status).toBe(404);
    expect((await parts(999999999)).status).toBe(404);
    expect((await deduct(id, { item_id: 999999999, position: null, qty: 1 })).status).toBe(404);
  });
});
