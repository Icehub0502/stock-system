const request = require('supertest');
const { createApp } = require('../src/app');
const pool = require('../src/db/pool');
const {
  getManagerToken, getOfficeToken, getTechnicianToken, createCustomerWithVehicle, cleanupCustomer, createShop, dropShop,
} = require('./helpers');

const app = createApp();

// a past day no other test writes to (a deduction cannot be dated in the future)
const DAY = '2021-03-15';
const NOTE = 'stock-out-report-test';

describe('every deduction names its car, and สรุปสินค้าออก groups the parts by car next to the bills', () => {
  let managerToken;
  let officeToken;
  let techToken;
  let fixture;
  let otherFixture;
  let plate;
  let categoryId;
  let itemId;
  let doneJob;
  let billedOnlyJob;
  let otherShop;
  const jobIds = [];
  const suffix = Date.now().toString(36);

  const as = (req, t) => req.set('Authorization', `Bearer ${t}`);
  const deduct = (body, t = managerToken) => as(request(app).post('/api/stock-deductions'), t)
    .send({ item_id: itemId, lines: [{ qty: 1 }], deduction_date: DAY, ...body });

  async function addJob(customer, { status, quotationStatus, items = [], queueNo }) {
    const s = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    let quotationId = null;
    if (quotationStatus) {
      const total = items.reduce((sum, i) => sum + i.qty * i.price, 0);
      const [q] = await pool.execute(
        `INSERT INTO quotations (shop_id, quotation_no, quotation_date, customer_id, vehicle_id, total_amount, status)
         VALUES (1, ?, ?, ?, ?, ?, ?)`,
        [`SQ-${s}`.slice(0, 20), DAY, customer.customerId, customer.vehicleId, total, quotationStatus]
      );
      quotationId = q.insertId;
      for (const i of items) {
        await pool.execute(
          'INSERT INTO quotation_items (quotation_id, product_name, quantity, unit_price) VALUES (?, ?, ?, ?)',
          [quotationId, i.name, i.qty, i.price]
        );
      }
    }
    const [j] = await pool.execute(
      `INSERT INTO jobs (shop_id, job_no, job_date, queue_no, customer_id, vehicle_id, status, quotation_id)
       VALUES (1, ?, ?, ?, ?, ?, ?, ?)`,
      [`SJ-${s}`.slice(0, 20), DAY, queueNo, customer.customerId, customer.vehicleId, status, quotationId]
    );
    jobIds.push(j.insertId);
    return { jobId: j.insertId, quotationId };
  }

  beforeAll(async () => {
    managerToken = await getManagerToken();
    officeToken = await getOfficeToken();
    techToken = await getTechnicianToken();
    fixture = await createCustomerWithVehicle({ namePrefix: 'Stock Out Customer' });
    otherFixture = await createCustomerWithVehicle({ namePrefix: 'Stock Out Other' });
    plate = `ทส ${String(Date.now()).slice(-4)}`;
    await pool.execute("UPDATE vehicles SET license_plate = ?, province = 'กรุงเทพมหานคร', brand = 'MG', model = 'ZS' WHERE id = ?", [plate, fixture.vehicleId]);

    const cat = await as(request(app).post('/api/stock-items/categories'), managerToken).send({ name: `SO-CAT-${suffix}` });
    categoryId = cat.body.id;
    const item = await as(request(app).post('/api/stock-items'), managerToken).send({
      category_id: categoryId, oem_code: `SO-${suffix}`, description: 'กันโคลงหน้า MG ZS', stock_qty: 50,
    });
    itemId = item.body.id;

    doneJob = await addJob(fixture, {
      status: 'repairing', quotationStatus: 'approved', queueNo: 3,
      items: [{ name: 'เปลี่ยนกันโคลงหน้า', qty: 2, price: 1500 }, { name: 'ค่าแรง', qty: 1, price: 500 }],
    });
    billedOnlyJob = await addJob(otherFixture, {
      status: 'delivered', quotationStatus: 'approved', queueNo: 4, items: [{ name: 'ตั้งศูนย์', qty: 1, price: 600 }],
    });
    await addJob(otherFixture, { status: 'carout', queueNo: 9 }); // left before this day, not listed for later days
    otherShop = await createShop();
  });

  afterAll(async () => {
    await pool.query('DELETE FROM stock_item_movements WHERE item_id = ?', [itemId]);
    await pool.query('DELETE FROM stock_items WHERE id = ?', [itemId]);
    await pool.execute('DELETE FROM stock_categories WHERE id = ?', [categoryId]);
    if (jobIds.length) await pool.query('DELETE FROM jobs WHERE id IN (?)', [jobIds]);
    await cleanupCustomer(fixture.customerId);
    await cleanupCustomer(otherFixture.customerId);
    await dropShop(otherShop.shopId);
  });

  test('the car list for a day: that day\'s cards for every role that pays parts out', async () => {
    const res = await as(request(app).get('/api/stock-deductions/cars').query({ date: DAY }), techToken);
    expect(res.status).toBe(200);
    const car = res.body.data.find((c) => c.job_id === doneJob.jobId);
    expect(car).toMatchObject({ queue_no: '3', plate: `${plate} กรุงเทพมหานคร`, vehicle: 'MG ZS', job_date: DAY });
    expect(car.quotation_no).toMatch(/^SQ-/);
    // a car still in the shop is listed the next day too, one that has gone is not
    const next = await as(request(app).get('/api/stock-deductions/cars').query({ date: '2021-03-16' }), techToken);
    const ids = next.body.data.map((c) => c.job_id);
    expect(ids).toContain(doneJob.jobId);
    expect(ids).not.toContain(billedOnlyJob.jobId);
    // another shop sees none of them
    const other = await as(request(app).get('/api/stock-deductions/cars').query({ date: DAY }), otherShop.token);
    expect(other.body.data.some((c) => jobIds.includes(c.job_id))).toBe(false);
  });

  test('a deduction must name its car: a card, a typed plate, or not a car with a note', async () => {
    const before = (await pool.query('SELECT stock_qty FROM stock_items WHERE id = ?', [itemId]))[0][0].stock_qty;
    const none = await deduct({});
    expect(none.status).toBe(400);
    expect(none.body.error).toContain('เลือกรถ');
    expect((await deduct({ no_vehicle: true })).status).toBe(400); // a note is required
    expect((await deduct({ vehicle_plate: 'ไม่มีเลข' })).status).toBe(400);
    expect((await deduct({ vehicle_plate: '1'.repeat(31) })).status).toBe(400);
    expect((await deduct({ job_id: 'abc' })).status).toBe(400);
    expect((await deduct({ job_id: 99999999 })).status).toBe(404);
    // another shop cannot pay a part out to this shop's car
    const otherItem = await as(request(app).post('/api/stock-items/categories'), otherShop.token).send({ name: `SO-B-${suffix}` });
    const bItem = await as(request(app).post('/api/stock-items'), otherShop.managerToken).send({ category_id: otherItem.body.id, oem_code: `SOB-${suffix}`, stock_qty: 3 });
    const cross = await as(request(app).post('/api/stock-deductions'), otherShop.token)
      .send({ item_id: bItem.body.id, lines: [{ qty: 1 }], job_id: doneJob.jobId });
    expect(cross.status).toBe(404); // the other shop's item and category go with dropShop
    expect((await pool.query('SELECT stock_qty FROM stock_items WHERE id = ?', [itemId]))[0][0].stock_qty).toBe(before);

    const picked = await deduct({ job_id: doneJob.jobId, lines: [{ qty: 2 }] }); // dated years back: a manager's
    expect(picked.status).toBe(201);
    const [[row]] = await pool.query('SELECT job_id, vehicle_plate, vehicle_model, no_vehicle FROM stock_item_movements WHERE id = ?', [picked.body.movement_ids[0]]);
    // the plate is kept as it was shown, and the car's model fills the model for the old usage report
    expect(row).toMatchObject({ job_id: doneJob.jobId, vehicle_plate: `${plate} กรุงเทพมหานคร`, vehicle_model: 'MG ZS', no_vehicle: 0 });

    expect((await deduct({ vehicle_plate: `  ${plate.replace(' ', '')}  ` })).status).toBe(201); // typed, same car
    // after a refresh the scan page lists what the technician paid out, with the car
    const recent = await as(request(app).get('/api/stock-deductions/mine/recent'), managerToken);
    expect(recent.body.data.find((d) => d.id === picked.body.movement_ids[0]).car_text).toBe(`คิว 3 · ${plate} กรุงเทพมหานคร`);
    expect((await deduct({ vehicle_plate: 'ขข 9999' })).status).toBe(201); // typed, not on the board
    expect((await deduct({ no_vehicle: true, note: NOTE })).status).toBe(201);
  });

  test('สรุปสินค้าออก: every part with its car, and each car next to what its bills charged', async () => {
    const res = await as(request(app).get('/api/reports/stock-out').query({ from: DAY, to: DAY }), managerToken);
    expect(res.status).toBe(200);
    const d = res.body.data;
    const mine = d.rows.filter((r) => r.part_code === `SO-${suffix}`);
    expect(mine).toHaveLength(4);
    expect(mine.every((r) => r.day === DAY)).toBe(true);

    const car = d.cars.find((c) => c.job_id === doneJob.jobId);
    expect(car).toMatchObject({ queue_no: '3', plate: `${plate} กรุงเทพมหานคร`, vehicle: 'MG ZS', deducted_qty: 3, flags: [] });
    // the plate typed by hand found the car on the board
    expect(car.deductions.some((r) => r.matched_by_plate)).toBe(true);
    expect(car.bills).toHaveLength(1);
    expect(car.bills[0].items).toEqual([
      { name: 'เปลี่ยนกันโคลงหน้า', qty: 2, unit_price: 1500 },
      { name: 'ค่าแรง', qty: 1, unit_price: 500 },
    ]);

    // approved and billed, nothing paid out for it
    const billedOnly = d.cars.find((c) => c.job_id === billedOnlyJob.jobId);
    expect(billedOnly).toMatchObject({ deducted_qty: 0, flags: ['no_stock'] });
    expect(billedOnly.bills[0].items[0].name).toBe('ตั้งศูนย์');

    expect(d.typed.find((g) => g.plate === 'ขข 9999').deductions).toHaveLength(1);
    expect(d.no_vehicle.some((r) => r.note === NOTE)).toBe(true);
    expect(d.summary.qty).toBeGreaterThanOrEqual(5);
  });

  test('the daily report names the car of each part paid out', async () => {
    const res = await as(request(app).get('/api/reports/daily').query({ date: DAY }), managerToken);
    const row = res.body.data.deductions.find((r) => r.part_code === `SO-${suffix}` && r.car);
    expect(row.car).toMatchObject({ job_id: doneJob.jobId, queue_no: '3' });
  });

  test('a bad range is refused, office staff may not open it, another shop sees none of it', async () => {
    const get = (q, t = managerToken) => as(request(app).get('/api/reports/stock-out').query(q), t);
    expect((await get({ from: '2021-02-31' })).status).toBe(400);
    expect((await get({ from: DAY, to: '2021-03-01' })).status).toBe(400);
    expect((await get({ from: '2021-01-01', to: '2021-12-31' })).status).toBe(400);
    expect((await get({ from: DAY, to: DAY }, officeToken)).status).toBe(403);
    const other = await get({ from: DAY, to: DAY }, otherShop.ownerToken || otherShop.token);
    if (other.status === 200) {
      expect(other.body.data.rows.some((r) => r.part_code === `SO-${suffix}`)).toBe(false);
      expect(other.body.data.cars.some((c) => jobIds.includes(c.job_id))).toBe(false);
    }
  });
});
