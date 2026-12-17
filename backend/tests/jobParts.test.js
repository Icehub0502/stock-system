// อะไหล่ของรถ / ต้องสั่ง: an approved bill becomes the parts of the car the shop keeps in stock, the system fills in the
// codes (the office changes a wrong one), the stock on the shelf is kept for the cars that need it (oldest first), what
// is short is ordered from a supplier, received parts are kept for the car that ordered them, and parts already paid
// out to a car are not asked for again.
const request = require('supertest');
const jwt = require('jsonwebtoken');
const pool = require('../src/db/pool');
const { createApp } = require('../src/app');
const { createShop, dropShop } = require('./helpers');
const { parseBillLines } = require('../src/utils/jobParts');

const app = createApp();
const as = (token) => ({ Authorization: `Bearer ${token}` });
const unique = Date.now().toString(36);
const today = (() => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
})();

let shop;
let otherShop;
let techToken;
let wingCat;
let tieRodCat;
let wingCity; // left / right, 1 + 1 on the shelf, fits the car
let wingOther; // left / right of another car
let tieRod; // plain, none on the shelf
let tieSupplier;
let bootCat;
let n = 0;

async function addCar(model = 'City', brand = 'Honda') {
  n += 1;
  const [c] = await pool.query('INSERT INTO customers (shop_id, customer_code, customer_name) VALUES (?, ?, ?)', [shop.shopId, `JP${unique}${n}`, `ลูกค้า ${n}`]);
  const [v] = await pool.query(
    "INSERT INTO vehicles (shop_id, customer_id, brand, model, license_plate, province, year) VALUES (?, ?, ?, ?, ?, 'กรุงเทพมหานคร', 2016)",
    [shop.shopId, c.insertId, brand, model, `กข ${1000 + n}`]
  );
  return { customerId: c.insertId, vehicleId: v.insertId };
}

async function addJob(car, items, queueNo) {
  n += 1;
  const [q] = await pool.query(
    "INSERT INTO quotations (shop_id, quotation_no, quotation_date, customer_id, vehicle_id, total_amount, status) VALUES (?, ?, ?, ?, ?, 0, 'approved')",
    [shop.shopId, `JQ${unique}${n}`.slice(0, 20), today, car.customerId, car.vehicleId]
  );
  for (const [name, qty, price] of items) {
    await pool.query('INSERT INTO quotation_items (quotation_id, product_name, quantity, unit_price) VALUES (?, ?, ?, ?)', [q.insertId, name, qty, price]);
  }
  const [j] = await pool.query(
    "INSERT INTO jobs (shop_id, job_no, job_date, queue_no, customer_id, vehicle_id, status, quotation_id) VALUES (?, ?, ?, ?, ?, ?, 'repairing', ?)",
    [shop.shopId, `JJ${unique}${n}`.slice(0, 20), today, queueNo, car.customerId, car.vehicleId, q.insertId]
  );
  return { jobId: j.insertId, quotationId: q.insertId };
}

async function addItem(catId, code, description, { sides = false, left = 0, right = 0, qty = 0 } = {}) {
  const [r] = await pool.query(
    'INSERT INTO stock_items (shop_id, category_id, oem_code, description, stock_qty, min_stock, has_sides) VALUES (?, ?, ?, ?, ?, 1, ?)',
    [shop.shopId, catId, code, description, sides ? left + right : qty, sides ? 1 : 0]
  );
  if (sides) {
    await pool.query("INSERT INTO stock_item_positions (item_id, position, qty, oem_code) VALUES (?, 'left', ?, ?), (?, 'right', ?, ?)",
      [r.insertId, left, `${code}-L`, r.insertId, right, `${code}-R`]);
  }
  return r.insertId;
}

const partsOf = async (jobId, token = shop.token) => (await request(app).get(`/api/job-parts/job/${jobId}`).set(as(token))).body.data;
const byName = (rows, text) => rows.filter((r) => r.line_name.includes(text));

beforeAll(async () => {
  shop = await createShop();
  otherShop = await createShop();
  techToken = jwt.sign({ id: shop.userId, username: 'office', role: 'technician', shop_id: shop.shopId }, process.env.JWT_SECRET, { expiresIn: '1h' });
  const [c1] = await pool.query("INSERT INTO stock_categories (shop_id, name, sort_order) VALUES (?, 'ปีกนก', 1)", [shop.shopId]);
  const [c2] = await pool.query("INSERT INTO stock_categories (shop_id, name, sort_order) VALUES (?, 'ลูกหมากคันชักนอก', 2)", [shop.shopId]);
  wingCat = c1.insertId;
  tieRodCat = c2.insertId;
  wingOther = await addItem(wingCat, `WO${unique}`, 'ปีกนกล่าง TOYOTA VIOS', { sides: true, left: 5, right: 5 });
  wingCity = await addItem(wingCat, `WC${unique}`, 'ปีกนกล่าง HONDA CITY ปี 2014-2019', { sides: true, left: 1, right: 1 });
  tieRod = await addItem(tieRodCat, `TR${unique}`, 'ลูกหมากคันชักนอก Honda City Jazz');
  // a part the shop keeps, but nothing of it for a City
  bootCat = (await pool.query("INSERT INTO stock_categories (shop_id, name, sort_order) VALUES (?, 'กันฝุ่นเพลา', 4)", [shop.shopId]))[0].insertId;
  await addItem(bootCat, `BT${unique}`, 'กันฝุ่นเพลา ISUZU D-MAX');
  // a category with nothing in it is not paid out of the stock
  await pool.query("INSERT INTO stock_categories (shop_id, name, sort_order) VALUES (?, 'กรองน้ำมันเครื่อง', 5)", [shop.shopId]);
  const [s] = await pool.query("INSERT INTO suppliers (shop_id, name, guide_categories) VALUES (?, 'ร้านลูกหมาก', 'ลูกหมาก')", [shop.shopId]);
  tieSupplier = s.insertId;
});

afterAll(async () => {
  await pool.query('DELETE FROM pick_slips WHERE shop_id = ?', [shop.shopId]);
  await pool.query('DELETE FROM job_parts WHERE shop_id = ?', [shop.shopId]);
  await pool.query('DELETE qi FROM quotation_items qi JOIN quotations q ON q.id = qi.quotation_id WHERE q.shop_id IN (?, ?)', [shop.shopId, otherShop.shopId]);
  await pool.query('DELETE FROM stock_receive_lines WHERE receipt_session_id IN (SELECT id FROM receipt_sessions WHERE shop_id = ?)', [shop.shopId]);
  await pool.query('DELETE FROM jobs WHERE shop_id = ?', [shop.shopId]);
  await dropShop(shop.shopId);
  await dropShop(otherShop.shopId);
});

test('bill lines: labour, discounts, package headers and parts the shop does not keep are left out; L+R is a left row and a right row; "A / B" is two parts', () => {
  const parts = parseBillLines([
    { product_name: 'ชุดโปรช่วงล่าง', quantity: 1, unit_price: 13000 },
    { product_name: '- ปีกนกล่าง L+R / ลูกหมากปีกนกล่าง L+R', quantity: 1, unit_price: 0 },
    { product_name: '- ประกอบติดตั้ง+ตั้งศูนย์', quantity: 1, unit_price: 0 },
    { product_name: 'ค่าแรงเปลี่ยนโช๊ค', quantity: 1, unit_price: 700 },
    { product_name: 'ส่วนลด', quantity: 1, unit_price: -500 },
    { product_name: 'โช๊ค KAYABA 4 ต้น รวมอุปกรณ์', quantity: 1, unit_price: 9000 },
    { product_name: 'เบ้าโช๊คหน้า ซ้าย-ขวา', quantity: 2, unit_price: 750 },
    { product_name: 'ลูกหมากปีกนกบน L+R', quantity: 4, unit_price: 3000 },
    { product_name: 'ผ้าเบรคหน้า 1 คู่', quantity: 1, unit_price: 1200 },
  ], [{ id: 1, name: 'ปีกนก' }, { id: 2, name: 'ลูกหมากปีกนก' }, { id: 3, name: 'โช้ค' }]);
  expect(parts.map((p) => [p.name, p.category_id, p.qty])).toEqual([
    ['ปีกนกล่าง ซ้าย', 1, 1],
    ['ปีกนกล่าง ขวา', 1, 1],
    ['ลูกหมากปีกนกล่าง ซ้าย', 2, 1],
    ['ลูกหมากปีกนกล่าง ขวา', 2, 1],
    ['โช๊ค KAYABA 4 ต้น รวมอุปกรณ์', 3, 4],
    ['เบ้าโช๊คหน้า ซ้าย', 3, 1],
    ['เบ้าโช๊คหน้า ขวา', 3, 1],
    // two cars' worth of a pair on one line: two of each side
    ['ลูกหมากปีกนกบน ซ้าย', 2, 2],
    ['ลูกหมากปีกนกบน ขวา', 2, 2],
    // brake pads are not kept in the stock (no category): left out
  ]);
});

test('bill lines: a wing arm\'s bushing is never paid out; its ball joint is not the arm; "ยางรัดกันโคลง" is "ยางกันโคลง"', () => {
  const lines = (names, categories) => parseBillLines(names.map((product_name) => ({ product_name, quantity: 1, unit_price: 0 })), categories)
    .map((p) => [p.name, p.category_id]);
  const cats = [{ id: 1, name: 'ปีกนก' }, { id: 4, name: 'ยางกันโคลง' }];
  expect(lines(['บูชปีกนกล่าง L+R', 'ยางบู๊ชปีกนกบน L', 'ลูกหมากปีกนกล่าง L', 'ยางรัดกันโคลง L+R'], cats)).toEqual([
    // no "ลูกหมากปีกนก" category: the ball joint is left out rather than taking the arm's code
    ['ยางรัดกันโคลง ซ้าย', 4],
    ['ยางรัดกันโคลง ขวา', 4],
  ]);
  expect(lines(['ลูกหมากปีกนกล่าง L'], [...cats, { id: 2, name: 'ลูกหมากปีกนก' }])).toEqual([['ลูกหมากปีกนกล่าง L', 2]]);
});

describe('the parts of a car', () => {
  let job1;
  let job2;

  test('off until a manager switches it on for the branch', async () => {
    const car = await addCar();
    job1 = await addJob(car, [
      ['ชุดโปรช่วงล่าง', 1, 7500],
      ['- ปีกนกล่าง L+R', 1, 0],
      ['- ลูกหมากคันชักนอก L+R', 1, 0],
      ['- ประกอบติดตั้ง รวมตั้งศูนย์', 1, 0],
      ['ค่าแรง', 1, 500],
      ['กรองน้ำมันเครื่อง', 1, 350],
      ['กันฝุ่นเพลา', 1, 900],
    ], '3');
    expect(await partsOf(job1.jobId)).toEqual({ enabled: false });
    expect((await request(app).get('/api/job-parts/orders').set(as(shop.token))).status).toBe(403);
    expect((await request(app).put('/api/job-parts/settings').set(as(shop.token)).send({ enabled: true })).status).toBe(403);
    const on = await request(app).put('/api/job-parts/settings').set(as(shop.managerToken)).send({ enabled: true, buyer_name: 'คุณเอ' });
    // switched on today: the cars from today on are tracked
    expect(on.body.data).toEqual({ enabled: true, buyer_name: 'คุณเอ', since: today });
    expect((await request(app).get('/api/job-parts/settings').set(as(otherShop.token))).body.data.enabled).toBe(false);
  });

  test('the approved bill becomes its parts; what the shop does not keep is left out, what it has none of for the car is to order', async () => {
    const data = await partsOf(job1.jobId);
    expect(data.enabled).toBe(true);
    expect(data.rows.map((r) => [r.line_name, r.state, r.qty])).toEqual([
      ['ปีกนกล่าง ซ้าย', 'pick_code', 1],
      ['ปีกนกล่าง ขวา', 'pick_code', 1],
      ['ลูกหมากคันชักนอก ซ้าย', 'pick_code', 1],
      ['ลูกหมากคันชักนอก ขวา', 'pick_code', 1],
      ['กันฝุ่นเพลา', 'to_order', 1],
    ]);
    expect(data.rows[0].car).toMatchObject({ queue_no: '3', vehicle: 'Honda City ปี 2016' });
    // nobody else sees them
    expect((await request(app).get(`/api/job-parts/job/${job1.jobId}`).set(as(otherShop.token))).body.data.enabled).toBe(false);
  });

  test('picking the code: the car\'s own part comes first, on the side its row names', async () => {
    const [wingLeft, wingRight] = byName((await partsOf(job1.jobId)).rows, 'ปีกนก');
    const cand = await request(app).get(`/api/job-parts/rows/${wingLeft.id}/candidates`).set(as(shop.token));
    expect(cand.body.data[0]).toMatchObject({ item_id: wingCity, suggested: { left: 1 } });
    expect((await request(app).post(`/api/job-parts/rows/${wingLeft.id}/pick`).set(as(techToken)).send({ item_id: wingCity, positions: { left: 1 } })).status).toBe(403);
    expect((await request(app).post(`/api/job-parts/rows/${wingLeft.id}/pick`).set(as(shop.token)).send({ item_id: wingCity, positions: { left: 1, right: 1 } })).status).toBe(400);
    expect((await request(app).post(`/api/job-parts/rows/${wingLeft.id}/pick`).set(as(shop.token)).send({ item_id: wingCity })).status).toBe(400);
    expect((await request(app).post(`/api/job-parts/rows/${wingLeft.id}/pick`).set(as(shop.token)).send({ item_id: wingCity, positions: { left: 1 } })).status).toBe(200);
    const candRight = await request(app).get(`/api/job-parts/rows/${wingRight.id}/candidates`).set(as(shop.token));
    expect(candRight.body.data[0]).toMatchObject({ item_id: wingCity, suggested: { right: 1 } });
    expect((await request(app).post(`/api/job-parts/rows/${wingRight.id}/pick`).set(as(shop.token)).send({ item_id: wingCity, positions: { right: 1 } })).status).toBe(200);
    for (const tieRow of byName((await partsOf(job1.jobId)).rows, 'คันชัก')) {
      expect((await request(app).post(`/api/job-parts/rows/${tieRow.id}/pick`).set(as(shop.token)).send({ item_id: tieRod })).status).toBe(200);
    }

    const rows = (await partsOf(job1.jobId)).rows;
    const wings = byName(rows, 'ปีกนก');
    expect(wings.map((r) => [r.position, r.code, r.state])).toEqual([
      ['left', `WC${unique}-L`, 'in_stock'],
      ['right', `WC${unique}-R`, 'in_stock'],
    ]);
    expect(byName(rows, 'คันชัก')).toEqual([0, 1].map(() => expect.objectContaining({
      qty: 1, state: 'to_order', short: 1, supplier_id: tieSupplier, supplier_source: 'category', state_label: 'Pre-Order | ร้านลูกหมาก',
    })));
    // no supplier known for the dust boot: the label says to find one
    expect(byName(rows, 'กันฝุ่นเพลา')[0].state_label).toBe('Pre-Order | หาร้านอะไหล่');
  });

  test('a part kept for one car is not paid out to another, unless a manager says so', async () => {
    job2 = await addJob(await addCar(), [['ปีกนกล่าง L', 1, 2500]], '7');
    const [row] = (await partsOf(job2.jobId)).rows;
    await request(app).post(`/api/job-parts/rows/${row.id}/pick`).set(as(shop.token)).send({ item_id: wingCity, positions: { left: 1 } });
    expect((await partsOf(job2.jobId)).rows[0]).toMatchObject({ position: 'left', state: 'to_order', short: 1 });

    const payOut = (jobId, token, extra = {}) => request(app).post('/api/stock-deductions').set(as(token))
      .send({ item_id: wingCity, lines: [{ position: 'left', qty: 1 }], job_id: jobId, ...extra });
    const refused = await payOut(job2.jobId, shop.token);
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('RESERVED');
    expect(refused.body.error).toContain('คิว 3');
    // the office cannot push it through; a manager can
    expect((await payOut(job2.jobId, shop.token, { override_reservation: true })).status).toBe(409);
    const forced = await payOut(job2.jobId, shop.managerToken, { override_reservation: true });
    expect(forced.status).toBe(201);
    expect((await partsOf(job2.jobId)).rows[0].state).toBe('used');
    // the first car's left side is now short: nothing left on the shelf
    expect(byName((await partsOf(job1.jobId)).rows, 'ปีกนก')[0]).toMatchObject({ position: 'left', state: 'to_order' });
    // paying the right side out to its own car is fine
    const own = await request(app).post('/api/stock-deductions').set(as(shop.token))
      .send({ item_id: wingCity, lines: [{ position: 'right', qty: 1 }], job_id: job1.jobId });
    expect(own.status).toBe(201);
    expect(byName((await partsOf(job1.jobId)).rows, 'ปีกนก')[1].state).toBe('used');
  });

  test('ordering: grouped by supplier with the message, no supplier says whom to ask', async () => {
    const res = await request(app).get('/api/job-parts/orders').set(as(shop.token));
    expect(res.status).toBe(200);
    const { groups, no_supplier_notice: notice } = res.body.data;
    expect(notice).toBe('ยังไม่ได้กำหนดร้านสำหรับอะไหล่รายการนี้ กรุณาสอบถามผู้รับผิดชอบการสั่งซื้ออะไหล่ (คุณเอ) ก่อนสั่ง');
    const tie = groups.find((g) => g.supplier_id === tieSupplier);
    expect(tie.message).toContain('เรียน ร้านลูกหมาก');
    expect(tie.message).toContain(`รหัสสินค้า: TR${unique}`);
    expect(tie.message).toContain('สำหรับรถ: Honda City ปี 2016');
    expect(tie.message).not.toMatch(/กข|ลูกค้า/); // no customer or plate goes to the supplier
    const none = groups.find((g) => g.supplier_id === null);
    expect(none.message).toBeNull();
    expect(none.rows.map((r) => r.line_name)).toEqual(expect.arrayContaining(['กันฝุ่นเพลา']));

    // the dust boot is not needed after all
    const filter = none.rows.find((r) => r.line_name === 'กันฝุ่นเพลา');
    expect((await request(app).patch(`/api/job-parts/rows/${filter.id}`).set(as(shop.token)).send({ not_needed: true })).status).toBe(200);
    const tieIds = tie.rows.map((r) => r.id);
    expect(tieIds).toHaveLength(2);
    expect((await request(app).post('/api/job-parts/orders/mark').set(as(shop.token)).send({ row_ids: tieIds, status: 'ordered' })).status).toBe(400);
    expect((await request(app).post('/api/job-parts/orders/mark').set(as(shop.token)).send({ row_ids: tieIds, status: 'ordered', supplier_id: tieSupplier })).status).toBe(200);
    const after = (await request(app).get('/api/job-parts/orders').set(as(shop.token))).body.data;
    expect(after.ordered.map((r) => r.id)).toEqual(expect.arrayContaining(tieIds));
    const tieRow = tie.rows[0];
    expect(after.groups.flatMap((g) => g.rows).some((r) => r.line_name === 'กันฝุ่นเพลา')).toBe(false);
    expect((await request(app).patch(`/api/job-parts/rows/${tieRow.id}`).set(as(otherShop.token)).send({ note: 'x' })).status).toBe(403);
  });

  test('received on a bill, the ordered part is kept for the car that ordered it', async () => {
    const session = await request(app).post('/api/transactions/receipt-session').set(as(shop.token)).send({ invoice_no: `JP${unique}`, supplier_name: 'ร้านลูกหมาก' });
    await request(app).post('/api/stock-receive/lines').set(as(shop.token)).send({ receipt_session_id: session.body.id, item_id: tieRod, qty: 2, unit_cost: 450 });
    const commit = await request(app).post(`/api/stock-receive/sessions/${session.body.id}/commit`).set(as(shop.token));
    expect(commit.status).toBe(200);
    expect(commit.body.for_cars).toEqual([expect.objectContaining({ car: 'คิว 3 · กข 1001 กรุงเทพมหานคร', code: `TR${unique}`, qty: 2 })]);
    const tie = byName((await partsOf(job1.jobId)).rows, 'คันชัก')[0];
    expect(tie).toMatchObject({ state: 'arrived', supplier_name: 'ร้านลูกหมาก', last_buy: expect.objectContaining({ unit_cost: 450 }) });
  });

  test('a line taken off the bill: untouched parts go, a picked part stays marked', async () => {
    await pool.query("DELETE FROM quotation_items WHERE quotation_id = ? AND product_name LIKE '%ปีกนก%'", [job1.quotationId]);
    await pool.query("INSERT INTO quotation_items (quotation_id, product_name, quantity, unit_price) VALUES (?, 'น้ำมันเกียร์', 1, 900)", [job1.quotationId]);
    const rows = (await partsOf(job1.jobId)).rows;
    expect(byName(rows, 'ปีกนก').every((r) => r.off_bill)).toBe(true);
    // gear oil is not kept in the stock: not on the car's list
    expect(byName(rows, 'น้ำมันเกียร์')).toEqual([]);
    // changing the code of an ordered part is refused
    const tie = byName(rows, 'คันชัก')[0];
    expect((await request(app).post(`/api/job-parts/rows/${tie.id}/unpick`).set(as(shop.token))).status).toBe(409);
  });

  test('left and right kept under two codes: each row offers its own side\'s code first', async () => {
    const [cat] = await pool.query("INSERT INTO stock_categories (shop_id, name, sort_order) VALUES (?, 'ลูกหมากกันโคลง', 3)", [shop.shopId]);
    const leftCode = await addItem(cat.insertId, `SBL${unique}`, 'ลูกหมากกันโคลง ซ้าย HONDA CITY', { qty: 1 });
    const rightCode = await addItem(cat.insertId, `SBR${unique}`, 'ลูกหมากกันโคลง ขวา HONDA CITY', { qty: 1 });
    const job = await addJob(await addCar(), [['ลูกหมากกันโคลง L+R', 1, 1800]], '9');
    const [leftRow, rightRow] = (await partsOf(job.jobId)).rows;
    expect([leftRow, rightRow].map((r) => [r.line_name, r.qty])).toEqual([['ลูกหมากกันโคลง ซ้าย', 1], ['ลูกหมากกันโคลง ขวา', 1]]);
    const firstOf = async (row) => (await request(app).get(`/api/job-parts/rows/${row.id}/candidates`).set(as(shop.token))).body.data[0].item_id;
    expect(await firstOf(leftRow)).toBe(leftCode);
    expect(await firstOf(rightRow)).toBe(rightCode);
    for (const [row, item] of [[leftRow, leftCode], [rightRow, rightCode]]) {
      expect((await request(app).post(`/api/job-parts/rows/${row.id}/pick`).set(as(shop.token)).send({ item_id: item })).status).toBe(200);
    }
    const rows = (await partsOf(job.jobId)).rows;
    expect(rows.map((r) => [r.code, r.qty, r.state])).toEqual([[`SBL${unique}`, 1, 'in_stock'], [`SBR${unique}`, 1, 'in_stock']]);
  });
});

describe('the system fills in the codes from the stock\'s fitments; the office changes a wrong one', () => {
  const CAMRY = 'Camry ASV50 (ปี 2012-2018)';
  const fit = (itemId, model, from, to, brand = 'TOYOTA') => pool.query(
    'INSERT INTO stock_item_fitments (item_id, brand, model, year_from, year_to) VALUES (?, ?, ?, ?, ?)', [itemId, brand, model, from, to]
  );
  const category = async (name) => (await pool.query('INSERT INTO stock_categories (shop_id, name, sort_order) VALUES (?, ?, 9)', [shop.shopId, name]))[0].insertId;
  let upperArm;
  let bushVios;
  let rackJob;
  let armJob;

  beforeAll(async () => {
    const rackCat = await category('แร็ค');
    const rack = await addItem(rackCat, `RK50${unique}`, 'แร็คพวงมาลัย OEM', { qty: 1 });
    await fit(rack, 'CAMRY ACV50', 2012, 2018);
    // the generation before, and the next one sharing only the year 2018
    await fit(await addItem(rackCat, `RK30${unique}`, 'แร็คพวงมาลัย OEM', { qty: 3 }), 'CAMRY ACV30', 2002, 2006);
    await fit(await addItem(rackCat, `RK70${unique}`, 'แร็คพวงมาลัย OEM', { qty: 3 }), 'CAMRY AXVH70', 2018, 2024);
    const armCat = await category('ปีกนกบน');
    upperArm = await addItem(armCat, `UA${unique}`, 'ปีกนกบน', { sides: true, left: 1, right: 1 });
    await fit(upperArm, 'CAMRY', 2012, 2018);
    bushVios = await addItem(await category('ยางกันโคลง'), `BV${unique}`, 'ยางกันโคลงหน้า', { qty: 4 });
    await fit(bushVios, 'VIOS', 2013, 2019);
  });

  test('one item fits the car: its code is picked and goes straight onto a pick slip', async () => {
    rackJob = await addJob(await addCar(CAMRY, 'Toyota'), [['แร็คพวงมาลัย', 1, 9000]], '21');
    const data = await partsOf(rackJob.jobId);
    expect(data.rows[0]).toMatchObject({ code: `RK50${unique}`, state: 'in_stock', auto_picked: true });
    expect(data.rows[0].needs_check).toBeUndefined();
    expect(data).toMatchObject({ ready_to_print: 1, open_slips: [] });
    const slip = await request(app).post('/api/pick-slips').set(as(shop.token)).send({ job_id: rackJob.jobId });
    expect(slip.status).toBe(201);
    expect(await partsOf(rackJob.jobId)).toMatchObject({ ready_to_print: 0, open_slips: [{ id: slip.body.id, slip_no: slip.body.slip_no, left: 1 }] });
  });

  test('a two-sided item: the left row takes the left code, the right row the right one', async () => {
    armJob = await addJob(await addCar(CAMRY, 'Toyota'), [['ปีกนกบน L+R', 1, 5000]], '22');
    const rows = (await partsOf(armJob.jobId)).rows;
    expect(rows.map((r) => [r.line_name, r.code, r.position])).toEqual([
      ['ปีกนกบน ซ้าย', `UA${unique}-L`, 'left'],
      ['ปีกนกบน ขวา', `UA${unique}-R`, 'right'],
    ]);
  });

  test('a code staff take back is not filled in again; the row offers the fitting codes as one-tap choices', async () => {
    const right = (await partsOf(armJob.jobId)).rows[1];
    expect((await request(app).post(`/api/job-parts/rows/${right.id}/unpick`).set(as(shop.token))).status).toBe(200);
    const again = byName((await partsOf(armJob.jobId)).rows, 'ขวา')[0];
    expect(again).toMatchObject({ state: 'pick_code', item_id: null });
    expect(again.choices).toEqual([expect.objectContaining({ item_id: upperArm, code: `UA${unique}-R`, stock: 1, fits: true, pick: { positions: { right: 1 } } })]);
    const pick = await request(app).post(`/api/job-parts/rows/${again.id}/pick`).set(as(shop.token)).send({ item_id: upperArm, ...again.choices[0].pick });
    expect(pick.status).toBe(200);
    expect(byName((await partsOf(armJob.jobId)).rows, 'ขวา')[0]).toMatchObject({ code: `UA${unique}-R`, auto_picked: false });
  });

  test('nothing in the stock is for the car: Pre-Order, straight onto the order list', async () => {
    const job = await addJob(await addCar(CAMRY, 'Toyota'), [['ยางกันโคลงหน้า', 2, 400]], '23');
    const [row] = (await partsOf(job.jobId)).rows;
    expect(row).toMatchObject({ item_id: null, state: 'to_order', auto_picked: true });
    const orders = (await request(app).get('/api/job-parts/orders').set(as(shop.token))).body.data;
    expect(orders.to_check).toBeUndefined();
    expect(orders.groups.flatMap((g) => g.rows).map((r) => r.id)).toContain(row.id);
    // staff know it is on the shelf after all: back to picking, by hand from now on
    expect((await request(app).patch(`/api/job-parts/rows/${row.id}`).set(as(shop.token)).send({ order_without_code: false })).status).toBe(200);
    const back = (await partsOf(job.jobId)).rows[0];
    expect(back).toMatchObject({ state: 'pick_code', auto_picked: false });
    expect(back.choices).toEqual([]);
    // picking a code the stock does not list for the car, and remembering it
    const pick = await request(app).post(`/api/job-parts/rows/${row.id}/pick`).set(as(shop.token)).send({ item_id: bushVios, remember_fitment: true });
    expect(pick.body.learned).toEqual({ brand: 'Toyota', model: 'Camry ASV50', year_from: 2012, year_to: 2018 });
    // the next Camry of that generation gets it by itself
    const next = await addJob(await addCar(CAMRY, 'Toyota'), [['ยางกันโคลงหน้า', 2, 400]], '24');
    expect((await partsOf(next.jobId)).rows[0]).toMatchObject({ code: `BV${unique}`, qty: 2, auto_picked: true });
    // remembered once only
    const [nextRow] = (await partsOf(next.jobId)).rows;
    await request(app).post(`/api/job-parts/rows/${nextRow.id}/unpick`).set(as(shop.token));
    const reopened = (await partsOf(next.jobId)).rows[0];
    const repick = await request(app).post(`/api/job-parts/rows/${reopened.id}/pick`).set(as(shop.token)).send({ item_id: bushVios, remember_fitment: true });
    expect(repick.body.learned).toBeNull();
    const [[count]] = await pool.query('SELECT COUNT(*) AS n FROM stock_item_fitments WHERE item_id = ?', [bushVios]);
    expect(count.n).toBe(2);
  });

  test('a code recorded for another car warns when picked; a Pre-Order row is picked from in one step', async () => {
    const job = await addJob(await addCar('City (ปี 2014-2019)', 'Honda'), [['ยางกันโคลงหน้า', 2, 400]], '27');
    const [row] = (await partsOf(job.jobId)).rows;
    expect(row).toMatchObject({ state: 'to_order', auto_picked: true });
    const cands = (await request(app).get(`/api/job-parts/rows/${row.id}/candidates`).set(as(shop.token))).body;
    const bush = cands.data.find((c) => c.item_id === bushVios);
    expect(bush).toMatchObject({ fits: false });
    expect(bush.other_car).toMatch(/VIOS/);
    // no need to put the row back to picking first
    expect((await request(app).post(`/api/job-parts/rows/${row.id}/pick`).set(as(shop.token)).send({ item_id: bushVios })).status).toBe(200);
    expect((await partsOf(job.jobId)).rows[0]).toMatchObject({ code: `BV${unique}`, qty: 2, state: 'to_order', auto_picked: false }); // the 4 on the shelf are kept for the two Camrys before
  });

  test('a car whose model is not known is left to staff', async () => {
    const job = await addJob(await addCar('', 'Toyota'), [['แร็คพวงมาลัย', 1, 9000]], '26');
    expect((await partsOf(job.jobId)).rows[0]).toMatchObject({ state: 'pick_code', auto_picked: false });
  });
});

describe('one code for both sides ("L/R"), and the ball joint / bushing that come with a wing arm', () => {
  const { isPairItem } = require('../src/utils/jobParts');
  let pairCat;
  let pairItem;
  let jointCat;

  beforeAll(async () => {
    pairCat = (await pool.query("INSERT INTO stock_categories (shop_id, name, sort_order) VALUES (?, 'ลูกหมากแร็ค', 9)", [shop.shopId]))[0].insertId;
    // one piece on the shelf is the left and the right
    pairItem = await addItem(pairCat, `PR${unique}`, 'ลูกหมากแร็ค HONDA CITY ,JAZZ,MOBILIO L/R', { qty: 1 });
    await pool.query("INSERT INTO stock_item_fitments (item_id, brand, model, year_from, year_to) VALUES (?, 'HONDA', 'MOBILIO', 2014, 2020)", [pairItem]);
    jointCat = (await pool.query("INSERT INTO stock_categories (shop_id, name, sort_order) VALUES (?, 'ลูกหมากปีกนก', 9)", [shop.shopId]))[0].insertId;
    await addItem(jointCat, `BJ${unique}`, 'ลูกหมากปีกนกบน ISUZU D-MAX');
  });

  test('a pair item is one whose name says both sides, with no left / right stock of its own', () => {
    expect(isPairItem({ has_sides: 0, description: 'ลูกหมากคันชักนอก HONDA CITY ,JAZZ,BRIO,MOBILIO L/R' })).toBe(true);
    expect(isPairItem({ has_sides: 0, description: 'ปีกนกล่าง LH/RH' })).toBe(true);
    expect(isPairItem({ has_sides: 0, description: 'ลูกหมากกันโคลง ซ้าย-ขวา' })).toBe(true);
    expect(isPairItem({ has_sides: 1, description: 'ปีกนกล่าง L/R' })).toBe(false);
    expect(isPairItem({ has_sides: 0, description: 'บูชคานหลัง TOYOTA VIOS 03 คู่' })).toBe(true);
    expect(isPairItem({ has_sides: 0, description: 'ซีลข้อเหวี่ยง OIL/RING' })).toBe(false);
    expect(isPairItem({ has_sides: 0, description: 'ลูกหมากคันชักนอก ซ้าย' })).toBe(false);
  });

  test('"L+R" on the bill and a pair item: one row for both sides that takes one piece, back to two rows when taken back', async () => {
    const job = await addJob(await addCar('Mobilio', 'Honda'), [['ลูกหมากแร็ค L+R', 1, 1500]], '31');
    let rows = (await partsOf(job.jobId)).rows;
    expect(rows.map((r) => [r.line_name, r.code, r.qty, r.pair, r.state])).toEqual([['ลูกหมากแร็ค ซ้าย+ขวา', `PR${unique}`, 1, true, 'in_stock']]);
    // brought in line with the bill again: still one row
    rows = (await partsOf(job.jobId)).rows;
    expect(rows).toHaveLength(1);

    expect((await request(app).post(`/api/job-parts/rows/${rows[0].id}/unpick`).set(as(shop.token))).status).toBe(200);
    rows = (await partsOf(job.jobId)).rows;
    expect(rows.map((r) => [r.line_name, r.state])).toEqual([['ลูกหมากแร็ค ซ้าย', 'pick_code'], ['ลูกหมากแร็ค ขวา', 'pick_code']]);
    expect(rows[1].choices[0]).toMatchObject({ item_id: pairItem, pair: true, stock: 1 });

    // picking it for one side covers the other
    expect((await request(app).post(`/api/job-parts/rows/${rows[1].id}/pick`).set(as(shop.token)).send({ item_id: pairItem, ...rows[1].choices[0].pick })).status).toBe(200);
    rows = (await partsOf(job.jobId)).rows;
    expect(rows.map((r) => [r.line_name, r.qty, r.pair, r.state])).toEqual([['ลูกหมากแร็ค ซ้าย+ขวา', 1, true, 'in_stock']]);
    const slip = await request(app).post('/api/pick-slips').set(as(shop.token)).send({ job_id: job.jobId });
    expect(slip.status).toBe(201);
    const [lines] = await pool.query('SELECT item_id, qty FROM pick_slip_lines WHERE slip_id = ?', [slip.body.id]);
    expect(lines).toEqual([{ item_id: pairItem, qty: 1 }]);
  });

  test('a stock item sold as "คู่" is one pair for the "L+R" of a bill, not two', async () => {
    const cat = (await pool.query("INSERT INTO stock_categories (shop_id, name, sort_order) VALUES (?, 'บูชคานหลัง', 9)", [shop.shopId]))[0].insertId;
    const bush = await addItem(cat, `RB${unique}`, 'บูชคานหลัง HONDA BRIO 2014 คู่', { qty: 2 });
    await pool.query("INSERT INTO stock_item_fitments (item_id, brand, model, year_from, year_to) VALUES (?, 'HONDA', 'BRIO', 2012, 2020)", [bush]);
    const job = await addJob(await addCar('Brio', 'Honda'), [['บูชคานหลัง L+R', 1, 1500]], '34');
    const rows = (await partsOf(job.jobId)).rows;
    expect(rows.map((r) => [r.line_name, r.code, r.qty, r.pair])).toEqual([['บูชคานหลัง ซ้าย+ขวา', `RB${unique}`, 1, true]]);
    const slip = await request(app).post('/api/pick-slips').set(as(shop.token)).send({ job_id: job.jobId });
    const [lines] = await pool.query('SELECT item_id, qty FROM pick_slip_lines WHERE slip_id = ?', [slip.body.id]);
    expect(lines).toEqual([{ item_id: bush, qty: 1 }]);
  });

  test('a side picked before pair items were known: the other side joins it', async () => {
    const job = await addJob(await addCar('Mobilio', 'Honda'), [['ลูกหมากแร็ค L+R', 1, 1500]], '32');
    const [row] = (await partsOf(job.jobId)).rows;
    await request(app).post(`/api/job-parts/rows/${row.id}/unpick`).set(as(shop.token));
    // what an older pick left behind: the right holds the item, the left is still to pick
    await pool.query(
      "UPDATE job_parts SET item_id = ? WHERE shop_id = ? AND job_id = ? AND line_name = 'ลูกหมากแร็ค ขวา'", [pairItem, shop.shopId, job.jobId]
    );
    const rows = (await partsOf(job.jobId)).rows;
    expect(rows.map((r) => [r.line_name, r.code, r.qty])).toEqual([['ลูกหมากแร็ค ซ้าย+ขวา', `PR${unique}`, 1]]);
  });

  test('the ball joint lines of a wing arm on the bill come with the arm, its bushing is left out; staff can still order one on its own', async () => {
    const job = await addJob(await addCar('City', 'Honda'), [
      ['ชุดโปรปีกนก', 1, 9000], ['- ปีกนกล่าง L+R', 1, 0], ['- ลูกหมากปีกนกล่าง L+R', 1, 0], ['- บูชปีกนกล่าง L+R', 1, 0],
      ['ลูกหมากปีกนกบน L+R', 1, 2000],
    ], '33');
    let rows = (await partsOf(job.jobId)).rows;
    expect(rows.filter((r) => /บูช/.test(r.line_name))).toEqual([]);
    const extras = rows.filter((r) => /^ลูกหมากปีกนกล่าง/.test(r.line_name));
    expect(extras).toHaveLength(2);
    extras.forEach((r) => expect(r).toMatchObject({ state: 'not_needed', with_arm: true, state_label: expect.stringMatching(/มากับปีกนก/) }));
    // an upper ball joint with no upper arm on the bill is changed on its own
    byName(rows, 'ลูกหมากปีกนกบน').forEach((r) => expect(r).toMatchObject({ with_arm: false, state: 'to_order' }));
    const orders = (await request(app).get('/api/job-parts/orders').set(as(shop.token))).body.data;
    const listed = orders.groups.flatMap((g) => g.rows).map((r) => r.id);
    extras.forEach((r) => expect(listed).not.toContain(r.id));

    // "สั่งแยก": this one is wanted after all, and stays so
    expect((await request(app).patch(`/api/job-parts/rows/${extras[0].id}`).set(as(shop.token)).send({ not_needed: false })).status).toBe(200);
    rows = (await partsOf(job.jobId)).rows;
    expect(rows.find((r) => r.id === extras[0].id)).toMatchObject({ with_arm: false });
    expect(rows.filter((r) => r.with_arm)).toHaveLength(1);
    expect(jointCat).toBeTruthy();
  });
});

describe('parts already paid out to a car, the start day, and the home page counts', () => {
  let rodCat;
  let rodPair;
  let stabCat;
  let stab;

  beforeAll(async () => {
    // the stock keeps the outer tie-rod end under a shorter category name than the bill's line
    rodCat = (await pool.query("INSERT INTO stock_categories (shop_id, name, sort_order) VALUES (?, 'ลูกหมากคันชัก', 9)", [shop.shopId]))[0].insertId;
    rodPair = await addItem(rodCat, `RP${unique}`, 'ลูกหมากคันชักนอก HONDA BR-V L/R', { qty: 3 });
    stabCat = (await pool.query("INSERT INTO stock_categories (shop_id, name, sort_order) VALUES (?, 'ยางรัดกันโคลงหลัง', 9)", [shop.shopId]))[0].insertId;
    stab = await addItem(stabCat, `ST${unique}`, 'ยางรัดกันโคลงหลัง', { qty: 6 });
  });

  test('a car paid out before its parts were listed: the codes paid out take the rows, nothing is asked twice', async () => {
    const job = await addJob(await addCar('BR-V', 'Honda'), [
      ['ชุดโปรช่วงล่าง', 1, 7500], ['- ปีกนกล่าง L+R', 1, 0], ['- ลูกหมากคันชักนอก L+R', 1, 0], ['- ยางรัดกันโคลงหลัง L+R', 1, 0],
    ], '41');
    const payOut = (item, lines) => request(app).post('/api/stock-deductions').set(as(shop.token)).send({ item_id: item, lines, job_id: job.jobId });
    // what was paid out by hand before the office opened the car: the wing arms with the City's code (the BR-V has none
    // in the stock), one pair tie-rod end for both sides, two stabiliser bushes
    expect((await payOut(wingOther, [{ position: 'left', qty: 1 }, { position: 'right', qty: 1 }])).status).toBe(201);
    expect((await payOut(rodPair, [{ qty: 1 }])).status).toBe(201);
    expect((await payOut(stab, [{ qty: 2 }])).status).toBe(201);
    const data = await partsOf(job.jobId);
    expect(data.rows.map((r) => [r.line_name, r.code, r.qty, r.state])).toEqual([
      ['ปีกนกล่าง ซ้าย', `WO${unique}-L`, 1, 'used'],
      ['ปีกนกล่าง ขวา', `WO${unique}-R`, 1, 'used'],
      ['ลูกหมากคันชักนอก ซ้าย+ขวา', `RP${unique}`, 1, 'used'],
      ['ยางรัดกันโคลงหลัง ซ้าย', `ST${unique}`, 1, 'used'],
      ['ยางรัดกันโคลงหลัง ขวา', `ST${unique}`, 1, 'used'],
    ]);
    expect(data.ready_to_print).toBe(0);
    // delivered without a question
    expect((await request(app).patch(`/api/jobs/${job.jobId}/status`).set(as(shop.token)).send({ status: 'delivered' })).status).toBe(200);
  });

  test('a car with parts not paid out: delivering warns, and goes on once staff saw it', async () => {
    const job = await addJob(await addCar('BR-V', 'Honda'), [['ยางรัดกันโคลงหลัง L', 1, 300]], '42');
    const deliver = (body) => request(app).patch(`/api/jobs/${job.jobId}/status`).set(as(shop.token)).send({ status: 'delivered', ...body });
    const warned = await deliver({});
    expect(warned.status).toBe(409);
    expect(warned.body).toMatchObject({ code: 'PARTS_NOT_PAID_OUT', parts: ['ยางรัดกันโคลงหลัง L'] });
    expect((await deliver({ parts_ack: true })).status).toBe(200);
    const [[h]] = await pool.query("SELECT note FROM job_status_history WHERE job_id = ? AND status = 'delivered'", [job.jobId]);
    expect(h.note).toBe('ส่งรถโดยอะไหล่ยังไม่ตัดสต๊อก (ยางรัดกันโคลงหลัง L)');
  });

  test('a car from before the branch started tracking shows no parts and is delivered without a question', async () => {
    const car = await addCar('BR-V', 'Honda');
    const job = await addJob(car, [['ยางรัดกันโคลงหลัง L', 1, 300]], '43');
    await pool.query("UPDATE jobs SET job_date = job_date - INTERVAL 3 DAY WHERE id = ?", [job.jobId]);
    expect(await partsOf(job.jobId)).toEqual({ enabled: false, before_start: true });
    const [[count]] = await pool.query('SELECT COUNT(*) AS n FROM job_parts WHERE job_id = ?', [job.jobId]);
    expect(count.n).toBe(0);
    expect((await request(app).patch(`/api/jobs/${job.jobId}/status`).set(as(shop.token)).send({ status: 'delivered' })).status).toBe(200);
  });

  test('the home page counts: suppliers to order from, slips waiting, cars to print', async () => {
    const res = await request(app).get('/api/job-parts/summary').set(as(shop.token));
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ enabled: true, slips_waiting: expect.any(Number), cars_to_print: expect.any(Number) });
    expect(res.body.data.order_suppliers).toBeGreaterThan(0);
    expect((await request(app).get('/api/job-parts/summary').set(as(otherShop.token))).body.data).toEqual({ enabled: false });
  });
});
