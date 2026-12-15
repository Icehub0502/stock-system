// GET /api/exports/all: the dashboard's "Export Excel" (every customer, car, sale and price of the branch).
const request = require('supertest');
const jwt = require('jsonwebtoken');
const pool = require('../src/db/pool');
const { createApp } = require('../src/app');
const { getOfficeToken, getManagerToken, createShop, dropShop, createCustomerWithVehicle, cleanupCustomer } = require('./helpers');

const app = createApp();
const as = (token) => ({ Authorization: `Bearer ${token}` });
const TAG = `ExpT${Date.now().toString(36)}`;

let managerToken;
let shopB;
let fxA;
const fxB = {};
const sheetOf = (body, name) => body.data.sheets.find((s) => s.name === name);
const hasText = (sheet, text) => sheet.rows.some((row) => row.some((cell) => String(cell ?? '').includes(text)));

async function addBill(shopId, customerId, vehicleId, receiptNo, date, lines) {
  const total = lines.reduce((sum, l) => sum + l.qty * l.price, 0);
  const [r] = await pool.query(
    `INSERT INTO receipts (shop_id, receipt_no, receipt_date, customer_id, vehicle_id, total_amount, payment_method)
     VALUES (?, ?, ?, ?, ?, ?, 'เงินสด')`,
    [shopId, receiptNo, date, customerId, vehicleId, total]
  );
  for (const l of lines) {
    await pool.query('INSERT INTO receipt_items (receipt_id, product_name_snapshot, qty, price, amount) VALUES (?, ?, ?, ?, ?)',
      [r.insertId, l.name, l.qty, l.price, l.qty * l.price]);
  }
}

beforeAll(async () => {
  managerToken = await getManagerToken();
  shopB = await createShop();
  fxA = await createCustomerWithVehicle({ namePrefix: `${TAG} A` });
  await pool.query("UPDATE vehicles SET brand = 'Toyota', model = 'Vios', year = 2015 WHERE id = ?", [fxA.vehicleId]);
  await addBill(1, fxA.customerId, fxA.vehicleId, `${TAG}-1`, '2026-11-02', [{ name: `${TAG} โช๊คหน้า`, qty: 2, price: 1500 }]);
  await addBill(1, fxA.customerId, fxA.vehicleId, `${TAG}-2`, '2026-11-20', [
    { name: `${TAG}  โช๊คหน้า `, qty: 2, price: 1700 },
    { name: `${TAG} ชุดย่อย`, qty: 1, price: 0 },
  ]);

  const [c] = await pool.query("INSERT INTO customers (shop_id, customer_code, customer_name, phone, found_via) VALUES (?, ?, ?, '0811111111', 'returning')",
    [shopB.shopId, `${TAG}B`.slice(0, 20), `${TAG} ลูกค้าสาขาอื่น`]);
  fxB.customerId = c.insertId;
  const [v] = await pool.query("INSERT INTO vehicles (shop_id, customer_id, brand, model, license_plate) VALUES (?, ?, 'Honda', 'City', ?)",
    [shopB.shopId, fxB.customerId, `${TAG}-B`.slice(0, 20)]);
  fxB.vehicleId = v.insertId;
  await addBill(shopB.shopId, fxB.customerId, fxB.vehicleId, `${TAG}-B1`, '2026-11-05', [{ name: `${TAG} แร็คสาขาอื่น`, qty: 1, price: 9000 }]);
});

afterAll(async () => {
  await cleanupCustomer(fxA.customerId);
  await cleanupCustomer(fxB.customerId);
  await pool.query("DELETE FROM dev_audit_log WHERE action = 'export_all_excel' AND shop_id IN (1, ?) AND created_at >= NOW() - INTERVAL 1 HOUR", [shopB.shopId]);
  await dropShop(shopB.shopId);
  await pool.end();
});

describe('GET /api/exports/all', () => {
  let body;
  beforeAll(async () => {
    const res = await request(app).get('/api/exports/all').set(as(managerToken));
    expect(res.status).toBe(200);
    body = res.body;
  });

  test('office staff and the accountant are refused', async () => {
    expect((await request(app).get('/api/exports/all').set(as(await getOfficeToken()))).status).toBe(403);
    const { id, username } = jwt.decode(managerToken);
    const accountant = jwt.sign({ id, username, role: 'accountant', shop_id: 1 }, process.env.JWT_SECRET, { expiresIn: '1h' });
    expect((await request(app).get('/api/exports/all').set(as(accountant))).status).toBe(403);
  });

  test('has every sheet the owner asked for', () => {
    expect(body.data.sheets.map((s) => s.name)).toEqual([
      'ลูกค้า', 'รถ', 'ยอดขายรายวัน', 'ยอดขายรายเดือน', 'ยอดขายรายปี', 'ยอดขายต่อคัน (ต่อบิล)',
      'ราคาอะไหล่ (รวมทุกรถ)', 'ราคาอะไหล่ ตามยี่ห้อ-รุ่น', 'รายการขายทุกบรรทัด (บิล)', 'รายการในใบเสนอราคา', 'ราคามาตรฐานตามรุ่นรถ',
    ]);
    body.data.sheets.forEach((s) => {
      expect(s.name.length).toBeLessThanOrEqual(31);
      s.rows.forEach((row) => expect(row).toHaveLength(s.columns.length));
    });
  });

  test('a customer and a car carry their bills and money', () => {
    const customer = sheetOf(body, 'ลูกค้า').rows.find((r) => r[0] === fxA.customerCode);
    expect(customer.slice(7, 11)).toEqual([1, 2, 6400, '2026-11-20']);
    const car = sheetOf(body, 'รถ').rows.find((r) => String(r[0]).startsWith('TEST-') && r[11] && r[11].startsWith(`${TAG} A`));
    expect(car.slice(2, 5)).toEqual(['Toyota', 'Vios', 2015]);
    expect(car.slice(13, 16)).toEqual([2, 6400, '2026-11-20']);
  });

  test('item prices are grouped by name (spaces ignored) and by brand / model; price-0 set lines are not prices', () => {
    const item = sheetOf(body, 'ราคาอะไหล่ (รวมทุกรถ)').rows.find((r) => r[0] === `${TAG} โช๊คหน้า`);
    // bills: 2 times, 4 pieces, min 1500, average 1600, max 1700, last 1700 on 2026-11-20
    expect(item.slice(2, 9)).toEqual([2, 4, 1500, 1600, 1700, 1700, '2026-11-20']);
    const perCar = sheetOf(body, 'ราคาอะไหล่ ตามยี่ห้อ-รุ่น').rows.find((r) => r[0] === `${TAG} โช๊คหน้า`);
    expect(perCar.slice(2, 5)).toEqual(['Toyota', 'Vios', 2]);
    expect(hasText(sheetOf(body, 'ราคาอะไหล่ (รวมทุกรถ)'), `${TAG} ชุดย่อย`)).toBe(false);
    expect(hasText(sheetOf(body, 'รายการขายทุกบรรทัด (บิล)'), `${TAG} ชุดย่อย`)).toBe(true);
  });

  test("another branch's customers, cars and sales are not in the file, and its own file has them", async () => {
    body.data.sheets.forEach((s) => expect(hasText(s, `${TAG} ลูกค้าสาขาอื่น`) || hasText(s, `${TAG} แร็คสาขาอื่น`)).toBe(false));
    const other = await request(app).get('/api/exports/all').set(as(shopB.managerToken));
    expect(other.status).toBe(200);
    expect(hasText(sheetOf(other.body, 'ลูกค้า'), `${TAG} ลูกค้าสาขาอื่น`)).toBe(true);
    expect(hasText(sheetOf(other.body, 'ราคาอะไหล่ (รวมทุกรถ)'), `${TAG} แร็คสาขาอื่น`)).toBe(true);
    other.body.data.sheets.forEach((s) => expect(hasText(s, `${TAG} โช๊คหน้า`)).toBe(false));
  });

  test('every export is written to the audit log', async () => {
    const [[row]] = await pool.query("SELECT COUNT(*) AS n FROM dev_audit_log WHERE action = 'export_all_excel' AND shop_id = 1 AND created_at >= NOW() - INTERVAL 5 MINUTE");
    expect(row.n).toBeGreaterThan(0);
  });
});
