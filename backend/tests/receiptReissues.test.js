const request = require('supertest');
const { createApp } = require('../src/app');
const pool = require('../src/db/pool');
const { getOfficeToken, getManagerToken, getTechnicianToken } = require('./helpers');
const { todayInThailand } = require('../src/utils/warrantyStatus');

const app = createApp();

describe('/api/receipt-reissues — a new bill for a lost old-system bill, never a sale', () => {
  let officeToken;
  let managerToken;
  let techToken;
  let customerId;
  let vehicleId;
  let otherVehicleId;
  const suffix = Date.now().toString(36).toUpperCase();
  const reissueIds = [];

  const as = (token, req) => req.set('Authorization', `Bearer ${token}`);
  const issue = (body, token = officeToken) => as(token, request(app).post('/api/receipt-reissues')).send(body);
  const base = () => ({
    customer_id: customerId,
    vehicle_id: vehicleId,
    mileage: 120000,
    original_ref: `ระบบเก่า ก.ย. 68 ${suffix}`,
    items: [
      { product_name_snapshot: 'แร็คบิว', qty: 1, price: 4500, warranty_name: 'แร็ค 1 ปี 100000 Km', warranty_year: 1, warranty_km: 100000 },
      { product_name_snapshot: 'ตั้งศูนย์', qty: 1, price: 500 },
    ],
  });

  beforeAll(async () => {
    officeToken = await getOfficeToken();
    managerToken = await getManagerToken();
    techToken = await getTechnicianToken();
    const [c] = await pool.query("INSERT INTO customers (shop_id, customer_code, customer_name) VALUES (1, ?, 'ทดสอบบิลแทน')", [`RR${suffix}`]);
    customerId = c.insertId;
    const [v] = await pool.query("INSERT INTO vehicles (shop_id, customer_id, brand, model, license_plate) VALUES (1, ?, 'TOYOTA', 'ALTIS', ?)", [customerId, `RR-${suffix}`]);
    vehicleId = v.insertId;
    const [c2] = await pool.query("INSERT INTO customers (shop_id, customer_code, customer_name) VALUES (1, ?, 'คนอื่น')", [`RX${suffix}`]);
    const [v2] = await pool.query("INSERT INTO vehicles (shop_id, customer_id, brand, model, license_plate) VALUES (1, ?, 'HONDA', 'CITY', ?)", [c2.insertId, `RX-${suffix}`]);
    otherVehicleId = v2.insertId;
  });

  afterAll(async () => {
    if (reissueIds.length) {
      await pool.query("DELETE FROM deleted_records WHERE entity = 'receipt_reissues' AND record_id IN (?)", [reissueIds]);
      await pool.query('DELETE FROM receipt_reissues WHERE id IN (?)', [reissueIds]);
    }
    await pool.query('DELETE FROM vehicles WHERE license_plate IN (?, ?)', [`RR-${suffix}`, `RX-${suffix}`]);
    await pool.query('DELETE FROM customers WHERE customer_code IN (?, ?)', [`RR${suffix}`, `RX${suffix}`]);
    await pool.end();
  });

  test('it is issued with the real prices, dated today, numbered RE…, and the sales figures do not move', async () => {
    const today = todayInThailand();
    const sales = async () => {
      const daily = (await as(managerToken, request(app).get('/api/receipts/daily-summary'))).body.data;
      const monthly = (await as(managerToken, request(app).get('/api/receipts/monthly-summary'))).body.data;
      const [[count]] = await pool.query('SELECT COUNT(*) AS n, COALESCE(MAX(car_sequence_no), 0) AS seq FROM receipts WHERE shop_id = 1');
      return { daily: JSON.stringify(daily), monthly: JSON.stringify(monthly), receipts: Number(count.n), seq: Number(count.seq) };
    };
    const before = await sales();

    const res = await issue(base());
    expect(res.status).toBe(201);
    reissueIds.push(res.body.reissue_id);
    const [y, m, d] = today.split('-');
    expect(res.body.reissue_no).toBe(`RE${String(Number(y) + 543).slice(-2)}${m}${d}${res.body.reissue_no.slice(-3)}`);
    expect(res.body.total_amount).toBe(5000);

    expect(await sales()).toEqual(before);

    const bill = (await as(officeToken, request(app).get(`/api/receipt-reissues/${res.body.reissue_id}`))).body.data;
    expect(String(bill.issue_date).slice(0, 10)).toBe(today);
    expect(bill).toMatchObject({ customer_name: 'ทดสอบบิลแทน', license_plate: `RR-${suffix}`, mileage: 120000, original_ref: `ระบบเก่า ก.ย. 68 ${suffix}` });
    expect(Number(bill.total_amount)).toBe(5000);
    expect(bill.items).toHaveLength(2);
    expect(bill.items[0]).toMatchObject({ product_name_snapshot: 'แร็คบิว', qty: 1, warranty_name: 'แร็ค 1 ปี 100000 Km', warranty_year: 1, warranty_km: 100000 });
    expect(Number(bill.items[0].amount)).toBe(4500);

    // the next one of the day takes the next number
    const second = await issue({ ...base(), items: [{ product_name_snapshot: 'ลูกหมาก', qty: 2, price: 300 }] });
    reissueIds.push(second.body.reissue_id);
    expect(Number(second.body.reissue_no.slice(-3))).toBe(Number(res.body.reissue_no.slice(-3)) + 1);
    expect(second.body.total_amount).toBe(600);
  });

  test('the list finds it by the old bill, the car or an item; printing is remembered', async () => {
    const res = await issue({ ...base(), original_ref: `หาเจอ-${suffix}` });
    reissueIds.push(res.body.reissue_id);
    const find = async (q) => (await as(officeToken, request(app).get('/api/receipt-reissues')).query({ q })).body.data.map((r) => r.id);
    expect(await find(`หาเจอ-${suffix}`)).toEqual([res.body.reissue_id]);
    expect(await find(`RR-${suffix}`)).toContain(res.body.reissue_id);
    expect(await find('แร็คบิว')).toContain(res.body.reissue_id);
    expect(await find(`ไม่มีทาง-${suffix}`)).toEqual([]);

    expect((await as(officeToken, request(app).patch(`/api/receipt-reissues/${res.body.reissue_id}/mark-printed`))).status).toBe(200);
    const listed = (await as(officeToken, request(app).get('/api/receipt-reissues'))).body.data.find((r) => r.id === res.body.reissue_id);
    expect(listed.printed_at).toBeTruthy();
  });

  test('what it needs: which old bill, the customer, a car of that customer, at least one item', async () => {
    expect((await issue({ ...base(), original_ref: '   ' })).status).toBe(400);
    expect((await issue({ ...base(), original_ref: 'x'.repeat(256) })).status).toBe(400);
    expect((await issue({ ...base(), customer_id: null })).status).toBe(400);
    expect((await issue({ ...base(), items: [] })).status).toBe(400);
    expect((await issue({ ...base(), items: [{ product_name_snapshot: 'ไม่มีจำนวน', qty: 'x', price: 100 }] })).status).toBe(400);
    expect((await issue({ ...base(), vehicle_id: otherVehicleId })).status).toBe(400);
    expect((await issue({ ...base(), customer_id: 999999999 })).status).toBe(400);
    const [[{ n }]] = await pool.query('SELECT COUNT(*) AS n FROM receipt_reissues WHERE customer_id = ? AND id NOT IN (?)', [customerId, reissueIds]);
    expect(Number(n)).toBe(0);
  });

  test('a new customer and car can be typed in, like on a receipt', async () => {
    const res = await issue({
      ...base(),
      customer_id: null,
      vehicle_id: null,
      newCustomer: { customer_name: `ลูกค้าใหม่ ${suffix}`, phone: null },
      newVehicle: { brand: 'ISUZU', model: 'D-MAX', license_plate: `RN-${suffix}` },
    });
    expect(res.status).toBe(201);
    reissueIds.push(res.body.reissue_id);
    const bill = (await as(officeToken, request(app).get(`/api/receipt-reissues/${res.body.reissue_id}`))).body.data;
    expect(bill).toMatchObject({ customer_name: `ลูกค้าใหม่ ${suffix}`, license_plate: `RN-${suffix}` });
    await pool.query('DELETE FROM receipt_reissues WHERE id = ?', [res.body.reissue_id]);
    await pool.query('DELETE FROM vehicles WHERE id = ?', [bill.vehicle_id]);
    await pool.query('DELETE FROM customers WHERE id = ?', [bill.customer_id]);
  });

  test('access: technicians are out, deleting is for managers and keeps a copy in the trash', async () => {
    const res = await issue(base());
    reissueIds.push(res.body.reissue_id);
    expect((await issue(base(), techToken)).status).toBe(403);
    expect((await as(techToken, request(app).get('/api/receipt-reissues'))).status).toBe(403);
    expect((await as(officeToken, request(app).delete(`/api/receipt-reissues/${res.body.reissue_id}`))).status).toBe(403);

    expect((await as(managerToken, request(app).delete(`/api/receipt-reissues/${res.body.reissue_id}`))).status).toBe(200);
    expect((await as(officeToken, request(app).get(`/api/receipt-reissues/${res.body.reissue_id}`))).status).toBe(404);
    expect((await as(managerToken, request(app).delete(`/api/receipt-reissues/${res.body.reissue_id}`))).status).toBe(404);
    const [[trash]] = await pool.query(
      "SELECT snapshot FROM deleted_records WHERE entity = 'receipt_reissues' AND record_id = ? ORDER BY id DESC LIMIT 1",
      [res.body.reissue_id]
    );
    // the copy holds its lines too, so a restore brings the whole bill back
    expect(String(trash.snapshot)).toContain('receipt_reissue_items');
    expect((await as(officeToken, request(app).get('/api/receipt-reissues/abc'))).status).toBe(404);
  });
});
