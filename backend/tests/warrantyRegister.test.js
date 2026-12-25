const request = require('supertest');
const { createApp } = require('../src/app');
const pool = require('../src/db/pool');
const { getOfficeToken, getManagerToken, getTechnicianToken } = require('./helpers');
const { addMonths, warrantyStatus, isRackText, isRegisterText, todayInThailand } = require('../src/utils/warrantyStatus');

const app = createApp();

describe('warranty status — ends at the time limit or the distance limit, whichever comes first', () => {
  const base = { warrantyYear: 1, warrantyMonth: 0, warrantyKm: 100000, startDate: '2026-01-15', startKm: 50000, currentKm: 60000 };

  test('counts down time and distance', () => {
    const s = warrantyStatus({ ...base, today: '2026-06-15' });
    expect(s).toMatchObject({ status: 'active', expires_on: '2027-01-15', days_left: 214, km_limit: 150000, km_left: 90000 });
  });
  test('close to either limit is soon, past either limit is expired', () => {
    expect(warrantyStatus({ ...base, today: '2026-12-20' }).status).toBe('soon');
    expect(warrantyStatus({ ...base, today: '2026-06-15', currentKm: 149000 }).status).toBe('soon');
    expect(warrantyStatus({ ...base, today: '2027-01-15' }).days_left).toBe(0);
    expect(warrantyStatus({ ...base, today: '2027-01-16' }).status).toBe('expired');
    expect(warrantyStatus({ ...base, today: '2026-06-15', currentKm: 150000 }).status).toBe('expired');
  });
  test('a limit that does not apply does not end it', () => {
    const noKm = warrantyStatus({ ...base, warrantyKm: 0, warrantyYear: 0, warrantyMonth: 6, today: '2026-02-15' });
    expect(noKm).toMatchObject({ status: 'active', expires_on: '2026-07-15', km_limit: null, km_left: null });
    const kmOnly = warrantyStatus({ ...base, warrantyYear: 0, today: '2040-01-01' });
    expect(kmOnly).toMatchObject({ status: 'active', expires_on: null, days_left: null });
    const noReading = warrantyStatus({ ...base, startKm: 0, today: '2026-06-15' });
    expect(noReading).toMatchObject({ status: 'active', km_limit: null });
    expect(warrantyStatus({ warrantyYear: 0, warrantyMonth: 0, warrantyKm: 0, startDate: '2026-01-15' }).status).toBe('none');
  });
  test('a car reading below the bill does not add distance', () => {
    expect(warrantyStatus({ ...base, currentKm: 1000, today: '2026-06-15' }).km_left).toBe(100000);
  });
  test('month ends and leap years', () => {
    expect(addMonths('2026-01-31', 1)).toBe('2026-02-28');
    expect(addMonths('2028-02-29', 12)).toBe('2029-02-28');
    expect(addMonths('2026-11-15', 2)).toBe('2027-01-15');
  });
  test('today is the Thai date', () => {
    expect(todayInThailand(new Date('2026-11-06T18:00:00Z'))).toBe('2026-11-07');
  });
  test('which items the register follows', () => {
    expect(isRackText('เปลี่ยนแร็คพวงมาลัย')).toBe(true);
    expect(isRackText('ลูกหมากปลายแร็ค')).toBe(true);
    expect(isRackText('ลูกหมากปีกนก')).toBe(false);
    // typed with another mark over ร (PKS bills had "แร๊ค OEM"); "แรก" (first) is still not a rack
    expect(isRackText('แร๊ค OEM')).toBe(true);
    expect(isRackText('แร้ค')).toBe(true);
    expect(isRegisterText('แร๊ค OEM')).toBe(true);
    expect(isRackText('ตรวจเช็คครั้งแรก')).toBe(false);
    expect(isRegisterText('ลูกหมากปีกนก')).toBe(true);
    expect(isRegisterText('ชุดโปรช่วงล่าง')).toBe(true);
    expect(isRegisterText('เปลี่ยนน้ำมันเครื่อง')).toBe(false);
    expect(isRegisterText(null)).toBe(false);
  });
});

describe('/api/warranty-register', () => {
  let officeToken;
  let managerToken;
  let techToken;
  let customerId;
  let vehicleId;
  const suffix = Date.now().toString(36).toUpperCase();
  const jobIds = [];
  const receiptIds = [];
  let savedStart;
  let startNo;

  const as = (token, req) => req.set('Authorization', `Bearer ${token}`);
  const assign = (token, body) => as(token, request(app).post('/api/warranty-register/assign')).send(body);
  const of = (token, query) => as(token, request(app).get('/api/warranty-register/of')).query(query);
  const list = (query = {}) => as(officeToken, request(app).get('/api/warranty-register')).query(query);

  async function makeReceipt(items, { date = todayInThailand(), mileage = 50000 } = {}) {
    const [r] = await pool.query(
      `INSERT INTO receipts (shop_id, receipt_no, receipt_date, customer_id, vehicle_id, mileage, total_amount, car_sequence_no)
       VALUES (1, ?, ?, ?, ?, ?, 100, ?)`,
      [`WR-${suffix}-${receiptIds.length}`, date, customerId, vehicleId, mileage, 900000000 + (Date.now() % 90000000) + receiptIds.length]
    );
    receiptIds.push(r.insertId);
    for (const item of items) {
      await pool.query(
        `INSERT INTO receipt_items (receipt_id, product_name_snapshot, qty, price, amount, warranty_name, warranty_year, warranty_month, warranty_km)
         VALUES (?, ?, 1, 100, 100, ?, ?, ?, ?)`,
        [r.insertId, item.name, item.warranty ?? null, item.year ?? 0, item.month ?? 0, item.km ?? 0]
      );
    }
    return r.insertId;
  }

  async function makeJob(draftItems) {
    const [j] = await pool.query(
      `INSERT INTO jobs (shop_id, job_no, queue_no, job_date, customer_id, vehicle_id, status, quote_draft)
       VALUES (1, ?, 1, CURDATE(), ?, ?, 'inspecting', ?)`,
      [`WJ-${suffix}-${jobIds.length}`, customerId, vehicleId, JSON.stringify({ items: draftItems })]
    );
    jobIds.push(j.insertId);
    return j.insertId;
  }

  beforeAll(async () => {
    officeToken = await getOfficeToken();
    managerToken = await getManagerToken();
    techToken = await getTechnicianToken();
    const [c] = await pool.query("INSERT INTO customers (shop_id, customer_code, customer_name, phone) VALUES (1, ?, 'ทดสอบประกัน', '0800000000')", [`WR${suffix}`]);
    customerId = c.insertId;
    const [v] = await pool.query("INSERT INTO vehicles (shop_id, customer_id, brand, model, license_plate, mileage) VALUES (1, ?, 'TOYOTA', 'VIGO', ?, 60000)", [customerId, `WR-${suffix}`]);
    vehicleId = v.insertId;
    const [[shop]] = await pool.query('SELECT warranty_start_no FROM shops WHERE id = 1');
    savedStart = shop.warranty_start_no;
    const [[used]] = await pool.query('SELECT MAX(warranty_no) AS m FROM warranty_numbers WHERE shop_id = 1');
    startNo = (used.m || 0) + 1000;
  });

  afterAll(async () => {
    await pool.query('DELETE FROM warranty_numbers WHERE shop_id = 1 AND warranty_no >= ?', [startNo - 1000]);
    if (receiptIds.length) {
      await pool.query('DELETE FROM receipt_items WHERE receipt_id IN (?)', [receiptIds]);
      await pool.query('DELETE FROM receipts WHERE id IN (?)', [receiptIds]);
    }
    if (jobIds.length) await pool.query('DELETE FROM jobs WHERE id IN (?)', [jobIds]);
    await pool.query('DELETE FROM vehicles WHERE id = ?', [vehicleId]);
    await pool.query('DELETE FROM customers WHERE id = ?', [customerId]);
    await pool.query('UPDATE shops SET warranty_start_no = ? WHERE id = 1', [savedStart]);
  });

  test('no number can be given until a manager sets where the branch starts', async () => {
    await pool.query('UPDATE shops SET warranty_start_no = NULL WHERE id = 1');
    const job = await makeJob([{ product_name: 'เปลี่ยนแร็คพวงมาลัย' }]);
    const refused = await assign(officeToken, { job_id: job });
    expect(refused.status).toBe(400);
    expect(refused.body.error).toMatch(/เลขเริ่มต้น/);

    expect((await as(officeToken, request(app).put('/api/warranty-register/settings')).send({ start_no: startNo })).status).toBe(403);
    expect((await as(managerToken, request(app).put('/api/warranty-register/settings')).send({ start_no: 0 })).status).toBe(400);
    const saved = await as(managerToken, request(app).put('/api/warranty-register/settings')).send({ start_no: startNo });
    expect(saved.status).toBe(200);
    expect(saved.body.next_no).toBe(startNo);
  });

  test('a rack job gets the next number once, and it runs in order', async () => {
    const job = await makeJob([{ product_name: 'เปลี่ยนแร็คพวงมาลัย' }]);
    const first = await assign(officeToken, { job_id: job });
    expect(first.status).toBe(201);
    expect(first.body.warranty_no).toBe(startNo);
    expect(first.body.warranty_label).toMatch(new RegExp(`${startNo}$`));

    const again = await assign(officeToken, { job_id: job });
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ warranty_no: startNo, already: true });

    const other = await makeJob([{ product_name: 'แร็ค OEM' }]);
    expect((await assign(officeToken, { job_id: other })).body.warranty_no).toBe(startNo + 1);

    const info = await of(officeToken, { job_id: job });
    expect(info.body.data).toMatchObject({ has_rack: true, warranty_no: startNo, next_no: startNo + 2 });
  });

  test('racks only', async () => {
    const job = await makeJob([{ product_name: 'ลูกหมากปีกนก' }]);
    const res = await assign(officeToken, { job_id: job });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/แร็ค/);
    expect((await of(officeToken, { job_id: job })).body.data.has_rack).toBe(false);
  });

  test('a number on a job shows on its receipt, and the receipt does not get a second one', async () => {
    const job = await makeJob([{ product_name: 'แร็ค OEM' }]);
    const given = await assign(officeToken, { job_id: job });
    const receiptId = await makeReceipt([{ name: 'แร็ค OEM', warranty: 'แร็ค 1 ปี 100000 Km', year: 1, km: 100000 }]);
    const [q] = await pool.query(
      `INSERT INTO quotations (shop_id, quotation_no, quotation_date, customer_id, vehicle_id, total_amount, status, converted_receipt_id)
       VALUES (1, ?, CURDATE(), ?, ?, 100, 'approved', ?)`,
      [`WQ-${suffix}`, customerId, vehicleId, receiptId]
    );
    await pool.query('UPDATE jobs SET quotation_id = ?, quote_draft = NULL WHERE id = ?', [q.insertId, job]);

    const receipt = await as(officeToken, request(app).get(`/api/receipts/${receiptId}`));
    expect(receipt.body.data.warranty_label).toBe(given.body.warranty_label);
    const second = await assign(officeToken, { receipt_id: receiptId });
    expect(second.body).toMatchObject({ already: true, warranty_no: given.body.warranty_no });

    const row = (await list({ q: given.body.warranty_label })).body.data.rows[0];
    expect(row).toMatchObject({ receipt_id: receiptId, warranty_no: given.body.warranty_no, status: 'active', needs_number: false });
    await pool.query('UPDATE jobs SET quotation_id = NULL WHERE id = ?', [job]);
    await pool.query('DELETE FROM quotations WHERE id = ?', [q.insertId]);
  });

  test('a receipt with no job can get a number too', async () => {
    const receiptId = await makeReceipt([{ name: 'เปลี่ยนแร็ค', warranty: 'แร็ค 1 ปี 100000 Km', year: 1, km: 100000 }]);
    const before = (await list({ q: `WR-${suffix}`, status: 'needs_number' })).body.data.rows;
    expect(before.some((row) => row.receipt_id === receiptId)).toBe(true);
    const res = await assign(officeToken, { receipt_id: receiptId });
    expect(res.status).toBe(201);
    const after = (await list({ q: `WR-${suffix}`, status: 'needs_number' })).body.data.rows;
    expect(after.some((row) => row.receipt_id === receiptId)).toBe(false);
    expect((await as(officeToken, request(app).get(`/api/receipts/${receiptId}`))).body.data.warranty_label).toBe(res.body.warranty_label);
  });

  test('the register lists racks, suspension sets and ball joints, one row per warranty per bill', async () => {
    const receiptId = await makeReceipt([
      { name: 'ชุดโปรช่วงล่าง', warranty: 'ลูกหมาก 1 ปี 100000 Km', year: 1, km: 100000 },
      { name: '- ประกอบติดตั้ง', warranty: 'ลูกหมาก 1 ปี 100000 Km', year: 1, km: 100000 },
      { name: 'ลูกหมากไม่มีประกัน' },
      { name: 'เปลี่ยนน้ำมันเครื่อง' },
    ]);
    const rows = (await list({ q: `WR-${suffix}` })).body.data.rows.filter((row) => row.receipt_id === receiptId);
    expect(rows).toHaveLength(2);
    const covered = rows.find((row) => row.warranty_name);
    expect(covered.item_names).toEqual(['ชุดโปรช่วงล่าง', '- ประกอบติดตั้ง']);
    expect(covered).toMatchObject({ status: 'active', km_limit: 150000, km_left: 90000, needs_number: false });
    expect(rows.find((row) => !row.warranty_name).status).toBe('none');
  });

  test('an expired warranty is counted and filtered, and the job card shows only running ones', async () => {
    const receiptId = await makeReceipt([{ name: 'แร็คเก่า', warranty: 'แร็ค 1 ปี 100000 Km', year: 1, km: 100000 }], { date: '2020-01-01' });
    const res = await list({ status: 'expired', q: `WR-${suffix}` });
    expect(res.body.data.rows.some((row) => row.receipt_id === receiptId)).toBe(true);
    expect(res.body.data.counts.expired).toBeGreaterThan(0);
    const job = await makeJob([{ product_name: 'แร็ค OEM' }]);
    const running = (await of(officeToken, { job_id: job })).body.data.vehicle_warranties;
    expect(running.length).toBeGreaterThan(0);
    expect(running.some((row) => row.receipt_id === receiptId)).toBe(false);
  });

  test('typing a number is for managers, and a used number is refused', async () => {
    const job = await makeJob([{ product_name: 'แร็ค OEM' }]);
    expect((await assign(officeToken, { job_id: job, warranty_no: startNo + 500 })).status).toBe(403);
    expect((await assign(managerToken, { job_id: job, warranty_no: -1 })).status).toBe(400);
    expect((await assign(managerToken, { job_id: job, warranty_no: startNo })).status).toBe(409);
    const typed = await assign(managerToken, { job_id: job, warranty_no: startNo + 500 });
    expect(typed.body.warranty_no).toBe(startNo + 500);
    expect((await of(officeToken, { job_id: job })).body.data.next_no).toBe(startNo + 501);
  });

  test('voiding keeps the number on record, unused, and the job can take a new one', async () => {
    const job = await makeJob([{ product_name: 'แร็ค OEM' }]);
    const given = await assign(officeToken, { job_id: job });
    const info = (await of(officeToken, { job_id: job })).body.data;
    expect((await as(officeToken, request(app).post(`/api/warranty-register/numbers/${info.number_id}/void`))).status).toBe(403);
    expect((await as(managerToken, request(app).post(`/api/warranty-register/numbers/${info.number_id}/void`))).status).toBe(200);
    expect((await as(managerToken, request(app).post(`/api/warranty-register/numbers/${info.number_id}/void`))).status).toBe(404);
    const next = await assign(officeToken, { job_id: job });
    expect(next.body.warranty_no).toBe(given.body.warranty_no + 1);
    const voided = (await list({ status: 'void' })).body.data.rows;
    const row = voided.find((r) => r.warranty_no === given.body.warranty_no);
    expect(row).toMatchObject({ status: 'void', job_id: job, license_plate: `WR-${suffix}`, voided_by: expect.anything() });
    expect(row.voided_at).toBeTruthy();

    // looking for a voided number finds it, and it cannot be typed again
    const found = (await list({ q: given.body.warranty_label })).body.data.rows;
    expect(found.some((r) => r.status === 'void' && r.warranty_no === given.body.warranty_no)).toBe(true);
    const otherJob = await makeJob([{ product_name: 'แร็ค OEM' }]);
    const typedAgain = await assign(managerToken, { job_id: otherJob, warranty_no: given.body.warranty_no });
    expect(typedAgain.status).toBe(409);
    expect(typedAgain.body.error).toMatch(/ยกเลิก/);
  });

  test('the numbers page lists every number with its car, and a manager can change a number written wrongly', async () => {
    const numbers = (query = {}) => as(officeToken, request(app).get('/api/warranty-register/numbers')).query(query);
    const change = (token, id, warrantyNo) => as(token, request(app).put(`/api/warranty-register/numbers/${id}`)).send({ warranty_no: warrantyNo });
    const job = await makeJob([{ product_name: 'แร็ค OEM' }]);
    const given = (await assign(officeToken, { job_id: job })).body;
    const info = (await of(officeToken, { job_id: job })).body.data;

    const listed = await numbers({ q: `WR-${suffix}` });
    expect(listed.status).toBe(200);
    const row = listed.body.data.rows.find((r) => r.id === info.number_id);
    expect(row).toMatchObject({ warranty_no: given.warranty_no, status: 'waiting', job_id: job, license_plate: `WR-${suffix}`, customer_name: 'ทดสอบประกัน' });
    expect(listed.body.data.counts.void).toBeGreaterThan(0);
    expect((await numbers({ status: 'void' })).body.data.rows.every((r) => r.status === 'void')).toBe(true);
    expect((await numbers({ status: 'nope' })).status).toBe(400);
    expect((await as(techToken, request(app).get('/api/warranty-register/numbers'))).status).toBe(403);

    // change: managers only, a whole number, not one given or voided already
    const target = startNo + 700;
    expect((await change(officeToken, info.number_id, target)).status).toBe(403);
    expect((await change(managerToken, info.number_id, 0)).status).toBe(400);
    expect((await change(managerToken, info.number_id, startNo)).status).toBe(409);
    expect((await change(managerToken, 999999999, target)).status).toBe(404);
    const changed = await change(managerToken, info.number_id, target);
    expect(changed.status).toBe(200);
    expect(changed.body.warranty_no).toBe(target);
    expect((await of(officeToken, { job_id: job })).body.data.warranty_no).toBe(target);

    // a voided number cannot be changed
    expect((await as(managerToken, request(app).post(`/api/warranty-register/numbers/${info.number_id}/void`))).status).toBe(200);
    expect((await change(managerToken, info.number_id, target + 1)).status).toBe(400);
  });

  test('numbers from the old Excel sheet show what the sheet said, and a number it gave two cars stays taken', async () => {
    const no = startNo + 800;
    const code = `RT-${suffix}`;
    const [first] = await pool.query(
      `INSERT INTO warranty_numbers (shop_id, warranty_no, dup_seq, rack_code, item_text, customer_text, note, sold_date, source)
       VALUES (1, ?, 0, ?, 'Vios แร็ค Oem', '1กข1234', 'ปีกนก L+R', '2026-09-10', 'excel')`,
      [no, code]
    );
    await pool.query(
      `INSERT INTO warranty_numbers (shop_id, warranty_no, dup_seq, rack_code, item_text, customer_text, source)
       VALUES (1, ?, 1, ?, 'Altis แร็ค Oem', '2กค5678', 'excel')`,
      [no, code]
    );
    const listed = await as(officeToken, request(app).get('/api/warranty-register/numbers')).query({ q: code });
    expect(listed.status).toBe(200);
    expect(listed.body.data.rows).toHaveLength(2);
    expect(listed.body.data.rows.every((r) => r.status === 'sheet' && r.shared && r.warranty_no === no)).toBe(true);
    expect(listed.body.data.rows.find((r) => r.id === first.insertId))
      .toMatchObject({ rack_code: code, item_text: 'Vios แร็ค Oem', customer_text: '1กข1234', note: 'ปีกนก L+R', date: '2026-09-10' });
    expect((await as(officeToken, request(app).get('/api/warranty-register/numbers')).query({ status: 'sheet' })).body.data.counts.sheet).toBeGreaterThanOrEqual(2);

    // the number cannot be typed on a new job, even after its first car moves to another number
    const job = await makeJob([{ product_name: 'แร็ค OEM' }]);
    expect((await assign(managerToken, { job_id: job, warranty_no: no })).status).toBe(409);
    const moved = await as(managerToken, request(app).put(`/api/warranty-register/numbers/${first.insertId}`)).send({ warranty_no: no + 1 });
    expect(moved.status).toBe(200);
    expect((await assign(managerToken, { job_id: job, warranty_no: no })).status).toBe(409);
    const [[row]] = await pool.query('SELECT warranty_no, dup_seq FROM warranty_numbers WHERE id = ?', [first.insertId]);
    expect(row).toEqual({ warranty_no: no + 1, dup_seq: 0 });
  });

  test('reading the sheet: plates, short Buddhist-era years and typed dates', () => {
    const { plateKey, parseSheetDate } = require('../scripts/import-warranty-sheet');
    expect(plateKey('9 ทฐ 1234')).toBe('9ทฐ1234');
    expect(plateKey('กข-1234 กรุงเทพมหานคร')).toBe('กข1234');
    expect(plateKey('ช่างต้น')).toBe(null);
    expect(parseSheetDate(46281).date).toBe('2026-09-16');
    expect(parseSheetDate(25547).date).toBe('2026-12-10');
    expect(parseSheetDate('28/112026').date).toBe('2026-11-28');
    expect(parseSheetDate('6/6/206').date).toBe('2026-06-06');
    expect(parseSheetDate('2/10//2026').date).toBe('2026-10-02');
    expect(parseSheetDate('ไม่รู้')).toEqual({ date: null, raw: 'ไม่รู้' });
  });

  test('reading the sheet: a row marked "ข้าม" in the code, date or item cell is a voided number', () => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const XLSX = require(require.resolve('xlsx', { paths: [path.join(__dirname, '../../frontend')] }));
    const { readSheet } = require('../scripts/import-warranty-sheet');
    const sheet = XLSX.utils.aoa_to_sheet([
      ['title'],
      ['ที่', 'รหัสขาย', 'รหัสประกอบ', 'วันที่', 'รายการ', 'ลูกค้า', 'หมายเหตุ'],
      [1, 'SPK1', 'R-1', 46281, 'Vios แร็คOEM', 'กข1234'],
      [2, 'SPK2', 'ข้าม SPK นี้', 'ข้าม SPK นี้'],
      [3, 'SPK3', null, 46281, 'ข้าม SPK นี้เพราะคืนเงินลูกค้าแล้ว'],
      [4, 'SPK4', null, 46281, 'เคลมแร็ค ไม่ข้าม'],
    ]);
    const book = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(book, sheet, 'Sheet1');
    const file = path.join(os.tmpdir(), `warranty-sheet-${process.pid}.xlsx`);
    XLSX.writeFile(book, file);
    try {
      const { records } = readSheet(file);
      expect(records.map((r) => [r.warrantyNo, r.voided])).toEqual([[1, false], [2, true], [3, true], [4, false]]);
      expect(records[2].soldDate).toBe(null);
      expect(records[2].itemText).toContain('คืนเงิน');
    } finally {
      fs.unlinkSync(file);
    }
  });

  test('loading the sheet: jobs keep their own number first, a one-letter plate typo, and rows the sheet left blank', () => {
    const { matchOldJobs } = require('../scripts/import-warranty-sheet');
    const row = (warrantyNo, plate, itemText = 'แร็ค') => ({ warrantyNo, plate, itemText, customerText: plate, voided: false });
    const records = [
      row(1083, '9ทด1111'), // sheet typed one letter differently
      row(1153, 'ทส5555'),
      row(1164, '8ทค222'),
      row(1200, null, null), // left blank in the sheet
      row(1030, '7ทบ333'),
    ];
    const old = (warranty_no, job_id, license_plate, voided_at = null) => ({ warranty_no, job_id, license_plate, voided_at, created_by: 1 });
    const { kept, dropped } = matchOldJobs(records, [
      old(1030, 10, 'ทม4444'), // another car: dropped
      old(1083, 11, '9ทต1111'),
      old(1153, 12, '8ทค222'), // an earlier job of the same car must not take 1164 from the job that has it
      old(1164, 13, '8ทค222'),
      old(1200, 14, '5ทน666'),
    ]);
    expect(kept).toEqual(expect.arrayContaining([
      { old: 1083, now: 1083, jobId: 11 },
      { old: 1164, now: 1164, jobId: 13 },
      { old: 1200, now: 1200, jobId: 14 },
    ]));
    expect(kept).toHaveLength(3);
    expect(dropped.map((d) => d.warranty_no).sort()).toEqual([1030, 1153]);
    expect(records.find((r) => r.warrantyNo === 1164).jobId).toBe(13);
  });

  test('access: technicians are out, and another shop cannot reach this job', async () => {
    expect((await as(techToken, request(app).get('/api/warranty-register'))).status).toBe(403);
    expect((await of(officeToken, {})).status).toBe(400);
    expect((await of(officeToken, { job_id: 1, receipt_id: 1 })).status).toBe(400);
    expect((await of(officeToken, { job_id: 999999999 })).status).toBe(404);
    expect((await assign(officeToken, { job_id: 999999999 })).status).toBe(404);
  });
});
