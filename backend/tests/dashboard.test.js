// Staff dashboard stats: cars in / booked / came / did not come, channels, and — only for roles that may see money —
// revenue, gross profit and the brands / models / cars that came in most. Uses March 2001 so no other data mixes in.
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { createApp } = require('../src/app');
const pool = require('../src/db/pool');
const { getOfficeToken, getManagerToken, getStockmanToken, cleanupCustomer } = require('./helpers');

const app = createApp();
const as = (token) => ({ Authorization: `Bearer ${token}` });
const TAG = Date.now().toString(36).slice(-6);
const RANGE = { from: '2001-03-01', to: '2001-03-31' };

let office;
let manager;
let sales;
let stockman;
let customerId;
let vehicleId;
const quotationIds = [];
const jobIds = [];
let receiptId;

async function addQuotation(n) {
  const [q] = await pool.query(
    `INSERT INTO quotations (shop_id, quotation_no, quotation_date, customer_id, vehicle_id, mileage, product_summary, total_amount)
     VALUES (1, ?, '2001-02-20', ?, ?, 0, '', 0)`,
    [`DBQ${TAG}${n}`, customerId, vehicleId]
  );
  quotationIds.push(q.insertId);
  return q.insertId;
}
async function addLog(quotationId, date, channel, endReason = null) {
  await pool.query(
    `INSERT INTO appointment_log (shop_id, quotation_id, customer_id, vehicle_id, appointment_date, booking_channel, set_at,
                                  ended_at, end_reason)
     VALUES (1, ?, ?, ?, ?, ?, '2001-02-20 10:00:00', ?, ?)`,
    [quotationId, customerId, vehicleId, date, channel, endReason ? '2001-02-21 10:00:00' : null, endReason]
  );
}

beforeAll(async () => {
  office = await getOfficeToken();
  manager = await getManagerToken();
  stockman = await getStockmanToken();
  const { id, username, shop_id: shopId } = jwt.decode(office);
  sales = jwt.sign({ id, username, role: 'sales', shop_id: shopId }, process.env.JWT_SECRET, { expiresIn: '1h' });

  const [c] = await pool.query("INSERT INTO customers (shop_id, customer_code, customer_name) VALUES (1, ?, 'ลูกค้าแดชบอร์ด')", [`DB${TAG}`]);
  customerId = c.insertId;
  const [v] = await pool.query(
    "INSERT INTO vehicles (shop_id, customer_id, brand, model, license_plate, mileage) VALUES (1, ?, 'Hondadb', 'Citydb', ?, 0)",
    [customerId, `8ฮฬ${TAG.slice(-4)}`]
  );
  vehicleId = v.insertId;

  const came = await addQuotation(1);
  const noShow = await addQuotation(2);
  const moved = await addQuotation(3);
  await addLog(came, '2001-03-10', 'facebook');
  await addLog(noShow, '2001-03-12', null);
  await addLog(moved, '2001-03-15', 'line', 'moved');
  // 10 Mar: one car delivered the same day, one worked on and left overnight, one only checked (declined)
  const jobs = [
    [came, 'delivered', '2001-03-10 17:00:00'],
    [null, 'repairing', null],
    [null, 'rejected', null],
  ];
  for (const [i, [quotationId, status, closedAt]] of jobs.entries()) {
    const [j] = await pool.query(
      `INSERT INTO jobs (shop_id, job_no, job_date, customer_id, vehicle_id, quotation_id, status, closed_at)
       VALUES (1, ?, '2001-03-10', ?, ?, ?, ?, ?)`,
      [`DB${TAG}-${i}`, customerId, vehicleId, quotationId, status, closedAt]
    );
    jobIds.push(j.insertId);
  }
  const [r] = await pool.query(
    `INSERT INTO receipts (shop_id, receipt_no, receipt_date, customer_id, vehicle_id, total_amount, payment_method)
     VALUES (1, ?, '2001-03-10', ?, ?, 1000, 'เงินสด')`,
    [`DBR${TAG}`, customerId, vehicleId]
  );
  receiptId = r.insertId;
  // the booked car that came bought (quotation approved into this bill); the one that did not come declined
  await pool.query("UPDATE quotations SET status = 'approved', converted_receipt_id = ?, quotation_date = '2001-03-05' WHERE shop_id = 1 AND id = ?", [receiptId, came]);
  await pool.query("UPDATE quotations SET status = 'declined', quotation_date = '2001-03-06' WHERE shop_id = 1 AND id = ?", [noShow]);
  // a promo set: header line with the set price, its parts as "- " lines; plus a free extra (฿0), labour and a discount (not products)
  const lines = [['ชุดโปรช่วงล่างทดสอบ', 1, 900], ['- ปีกนกล่าง L+R', 1, 0], ['- ลูกหมาก L+R', 1, 0],
    ['เบ้าโช๊คหลังแถม', 1, 0], ['ค่าแรง', 1, 200], ['ส่วนลด', 1, -100]];
  for (const [name, qty, amount] of lines) {
    await pool.query(
      'INSERT INTO receipt_items (receipt_id, product_name_snapshot, qty, price, amount) VALUES (?, ?, ?, ?, ?)',
      [receiptId, name, qty, amount, amount]
    );
  }
});

afterAll(async () => {
  await pool.query('DELETE FROM receipts WHERE shop_id = 1 AND id = ?', [receiptId]);
  await pool.query('DELETE FROM jobs WHERE shop_id = 1 AND id IN (?)', [jobIds]);
  await pool.query('DELETE FROM appointment_log WHERE shop_id = 1 AND quotation_id IN (?)', [quotationIds]);
  await pool.query('DELETE FROM quotations WHERE shop_id = 1 AND id IN (?)', [quotationIds]);
  await cleanupCustomer(customerId);
  await pool.end();
});

const stats = (token, query = RANGE) => request(app).get('/api/dashboard/stats').query(query).set(as(token));

describe('GET /api/dashboard/stats', () => {
  test('bad or too long range → 400; not signed in → 401; stockman → 403', async () => {
    expect((await stats(office, { from: '2001-03-31', to: '2001-03-01' })).status).toBe(400);
    expect((await stats(office, { from: '2001-01-01', to: '2001-06-30' })).status).toBe(400);
    expect((await stats(office, { from: 'x', to: '2001-03-01' })).status).toBe(400);
    expect((await request(app).get('/api/dashboard/stats').query(RANGE)).status).toBe(401);
    expect((await stats(stockman)).status).toBe(403);
  });

  test('office sees the cars and appointments but no money', async () => {
    const res = await stats(office);
    expect(res.status).toBe(200);
    const d = res.body.data;
    expect(d.can_see_money).toBe(false);
    expect(d.money).toBeUndefined();
    expect(d.top).toBeUndefined();
    expect(d.insights).toBeUndefined();
    expect(d.range).toMatchObject({ days: 31, prev_from: '2001-01-29', prev_to: '2001-02-28' });
    expect(d.cars).toMatchObject({ arrived: 3, worked: 2, pending: 1, booked: 2, came: 1, no_show: 1, show_rate: 50 });
    expect(d.cars.prev).toMatchObject({ arrived: 0, booked: 0 });
    expect(d.cars.arrived_change_pct).toBeNull();
    expect(d.cars.by_channel).toEqual(expect.arrayContaining([{ channel: 'facebook', count: 1 }, { channel: 'unknown', count: 1 }]));
    expect(d.daily).toHaveLength(31);
    expect(d.daily.find((x) => x.date === '2001-03-10')).toEqual({ date: '2001-03-10', closed: false, arrived: 3, worked: 2, pending: 1, booked: 1, bills: 1, came_in: 0, not_done: 0 });
    expect(d.daily.find((x) => x.date === '2001-03-15').booked).toBe(0); // a moved appointment is not counted
  });

  test.each([['manager'], ['sales']])('%s sees revenue, profit and the top brands / models / cars', async (role) => {
    const res = await stats(role === 'manager' ? manager : sales);
    expect(res.status).toBe(200);
    const d = res.body.data;
    expect(d.can_see_money).toBe(true);
    expect(d.money).toMatchObject({ revenue: 1000, bills: 1, avg_bill: 1000, gross_profit: 1000 });
    expect(d.money.prev).toMatchObject({ revenue: 0, bills: 0 });
    expect(d.daily.find((x) => x.date === '2001-03-10').revenue).toBe(1000);
    expect(d.last_year).toBeUndefined(); // March 2000: before the system has any bill
    expect(d.top.brands).toEqual([{ brand: 'Hondadb', visits: 3, cars: 1 }]);
    expect(d.top.models).toEqual([{ brand: 'Hondadb', model: 'Citydb', visits: 3, cars: 1 }]);
    expect(d.top.vehicles[0]).toMatchObject({ id: vehicleId, visits: 3, revenue: 1000, customer_name: 'ลูกค้าแดชบอร์ด' });
    // the promo set is one product; its "- " parts, labour and discount are not products
    expect(d.top.products).toEqual([{ name: 'ชุดโปรช่วงล่างทดสอบ', bills: 1, qty: 1, revenue: 900, is_promo: true }]);

    const ins = d.insights;
    // revenue per category: the set in the promo category, labour on its own, the discount left out
    expect(ins.categories).toEqual([
      { category: 'ชุดโปรช่วงล่าง', revenue: 900, prev_revenue: 0, change_pct: null },
      { category: 'ค่าแรง', revenue: 200, prev_revenue: 0, change_pct: null },
    ]);
    expect(ins.quotations).toMatchObject({ offered: 2, approved: 1, declined: 1, close_rate: 50, approved_value: 0 });
    expect(ins.quotations.decline_reasons).toEqual([{ reason: 'ไม่ระบุเหตุผล', count: 1, value: 0 }]);
    // 10 Mar 2001 is a Saturday; March 2001 has 5 Saturdays
    const sat = ins.weekdays.find((w) => w.weekday === 'เสาร์');
    expect(sat).toEqual({ weekday: 'เสาร์', days: 5, avg_revenue: 200, avg_bills: 0.2, avg_cars: 0.6 });
    // Monday first; no Sunday: the shop is closed
    expect(ins.weekdays.map((w) => w.weekday)).toEqual(['จันทร์', 'อังคาร', 'พุธ', 'พฤหัสบดี', 'ศุกร์', 'เสาร์']);
    expect(ins.models_without_promo).toEqual([]); // the only car bought a promo set
    expect(ins.customers).toMatchObject({ customers: 1, new_customers: 1, returning_customers: 0, new_revenue: 1000 });
    expect(ins.channels).toEqual(expect.arrayContaining([
      { channel: 'facebook', booked: 1, came: 1, closed: 1, revenue: 1000 },
      { channel: 'unknown', booked: 1, came: 0, closed: 0, revenue: 0 },
    ]));
  });
});

describe('the same dates last year', () => {
  test('once a year has passed, the period is compared with the same dates a year earlier', async () => {
    const res = await stats(manager, { from: '2002-03-01', to: '2002-03-31' });
    expect(res.status).toBe(200);
    const d = res.body.data;
    expect(d.last_year).toMatchObject({ from: '2001-03-01', to: '2001-03-31', revenue: 1000 });
    expect(d.daily.find((x) => x.date === '2002-03-10').revenue_last_year).toBe(1000);
    // office never gets money
    const off = (await stats(office, { from: '2002-03-01', to: '2002-03-31' })).body.data;
    expect(off.last_year).toBeUndefined();
    expect(off.daily[0].revenue_last_year).toBeUndefined();
  });

  test('GET /yearly: money roles only; this year by month against last year', async () => {
    expect((await request(app).get('/api/dashboard/yearly').set(as(office))).status).toBe(403);
    const res = await request(app).get('/api/dashboard/yearly').set(as(sales));
    expect(res.status).toBe(200);
    const y = res.body.data;
    expect(y.months).toHaveLength(12);
    expect(y.prev_year).toBe(y.year - 1);
    expect(Object.keys(y.vs_last_year).sort()).toEqual(['last_month', 'month_to_date', 'today']);
    expect(y.vs_last_year.today).toHaveProperty('available');
    expect(y.years.find((x) => x.year === 2001)).toMatchObject({ revenue: expect.any(Number) });
  });
});

describe('monthly sales target', () => {
  test('cars that came in: counted on the day they came, moved or not, done or not', async () => {
    const before = (await request(app).get('/api/dashboard/target').set(as(office))).body.data;
    const day = { from: before.today, to: before.today };
    const beforeDaily = (await stats(office, day)).body.data.daily[0];
    const ids = [];
    for (const [status, history] of [['delivered', null], ['rejected', null], ['carout', 'rejected'], ['scheduled', null], ['quoted', null]]) {
      // job_date of another day: a car moved there (รถค้างส่ง) still counts on the day it came in
      const [r] = await pool.query(
        "INSERT INTO jobs (shop_id, job_no, queue_no, job_date, customer_id, vehicle_id, status) VALUES (1, ?, '1', '2099-01-01', ?, ?, ?)",
        [`DC${TAG}${ids.length}`, customerId, vehicleId, status]
      );
      ids.push(r.insertId);
      jobIds.push(r.insertId);
      if (history) await pool.query('INSERT INTO job_status_history (job_id, status) VALUES (?, ?)', [r.insertId, history]);
    }
    const after = (await request(app).get('/api/dashboard/target').set(as(office))).body.data;
    const diff = (k) => after.cars_today[k] - before.cars_today[k];
    expect([diff('came_in'), diff('worked'), diff('not_done'), diff('later'), diff('waiting')]).toEqual([5, 1, 2, 1, 1]);
    expect(after.cars_month.came_in - before.cars_month.came_in).toBe(5);
    // the daily chart counts them on the same day
    const afterDaily = (await stats(office, day)).body.data.daily[0];
    expect([afterDaily.came_in - beforeDaily.came_in, afterDaily.not_done - beforeDaily.not_done]).toEqual([5, 2]);
    await pool.query('DELETE FROM job_status_history WHERE job_id IN (?)', [ids]);
  });

  const pad = (n) => String(n).padStart(2, '0');
  const now = new Date();
  const month = `${now.getFullYear()}-${pad(now.getMonth() + 1)}`;
  const key = `sales_target:${month}`;
  let saved;

  beforeAll(async () => {
    const [[row]] = await pool.query('SELECT value FROM app_settings WHERE shop_id = 1 AND `key` = ?', [key]);
    saved = row ? row.value : undefined;
  });
  afterAll(async () => {
    if (saved === undefined) await pool.query('DELETE FROM app_settings WHERE shop_id = 1 AND `key` = ?', [key]);
    else await pool.query('UPDATE app_settings SET value = ? WHERE shop_id = 1 AND `key` = ?', [saved, key]);
  });

  const put = (token, body) => request(app).put('/api/dashboard/target').set(as(token)).send(body);

  test('who may see and set it', async () => {
    // office sees the bill counts only
    const off = await request(app).get('/api/dashboard/target').set(as(office));
    expect(off.status).toBe(200);
    expect(off.body.data).toHaveProperty('today_bills');
    expect(off.body.data).toHaveProperty('avg_bills_per_day');
    expect(off.body.data.cars_today).toEqual(expect.objectContaining({ came_in: expect.any(Number), not_done: expect.any(Number) }));
    expect(off.body.data).toHaveProperty('avg_not_done_per_day');
    expect(off.body.data.month_revenue).toBeUndefined();
    expect(off.body.data.target).toBeUndefined();
    expect((await request(app).get('/api/dashboard/target').set(as(sales))).status).toBe(200);
    expect((await put(sales, { month, amount: 100000 })).status).toBe(403);
    expect((await put(office, { month, amount: 100000 })).status).toBe(403);
    expect((await put(manager, { month: '2026-13', amount: 100000 })).status).toBe(400);
    expect((await put(manager, { month, amount: -5 })).status).toBe(400);
    expect((await put(manager, { month, amount: 'abc' })).status).toBe(400);
  });

  test('set → shows the month, what is missing and the % reached; clear → no target', async () => {
    expect((await put(manager, { month, amount: 1000000 })).status).toBe(200);
    const res = await request(app).get('/api/dashboard/target').set(as(manager));
    expect(res.status).toBe(200);
    const t = res.body.data;
    expect(t).toMatchObject({ month, target: 1000000, can_set: true });
    expect(t.remaining).toBe(Math.max(0, 1000000 - t.month_revenue));
    expect(t.pct).toBe(Math.round((t.month_revenue / 1000000) * 1000) / 10);
    const { countOpenDays } = require('../src/utils/shopDays');
    expect(t.days_left).toBe(countOpenDays(t.today, `${month}-${pad(t.days_in_month)}`));
    expect(t.avg_bills_per_day).toBe(Math.round((t.month_bills / Math.max(1, countOpenDays(`${month}-01`, t.today))) * 10) / 10);
    // today counts as a whole day, so what it has sold is not taken off what is needed per day
    const open = t.open_today ? t.remaining + t.today_revenue : t.remaining;
    if (t.remaining > 0 && t.days_left > 0) expect(Math.abs(t.need_per_day - open / t.days_left)).toBeLessThan(2);
    else if (t.remaining > 0) expect(t.need_per_day).toBeNull();
    else expect(t.need_per_day).toBe(0);
    expect(t.today_revenue).toBeLessThanOrEqual(t.month_revenue);

    expect((await put(manager, { month, amount: null })).status).toBe(200);
    const cleared = (await request(app).get('/api/dashboard/target').set(as(sales))).body.data;
    expect(cleared).toMatchObject({ target: null, remaining: null, pct: null, can_set: false });
  });
});

describe('forecasts', () => {
  const { weekdayAverages, historyWindow } = require('../src/utils/dashboardForecast');
  const pad = (n) => String(n).padStart(2, '0');
  const d0 = new Date();
  const today = `${d0.getFullYear()}-${pad(d0.getMonth() + 1)}-${pad(d0.getDate())}`;
  const d1 = new Date(d0.getFullYear(), d0.getMonth(), d0.getDate() + 1);
  const tomorrow = `${d1.getFullYear()}-${pad(d1.getMonth() + 1)}-${pad(d1.getDate())}`;
  let logId;

  afterAll(async () => {
    if (logId) await pool.query('DELETE FROM appointment_log WHERE shop_id = 1 AND id = ?', [logId]);
  });

  test('history window: the last 8 weeks, never before the first day with data, none under 14 days', () => {
    expect(historyWindow('2026-12-14', '2026-01-01')).toEqual({ from: '2026-10-19', to: '2026-12-13' });
    expect(historyWindow('2026-12-14', '2026-11-20')).toEqual({ from: '2026-11-20', to: '2026-12-13' });
    expect(historyWindow('2026-12-14', '2026-12-05')).toBeNull();
    expect(historyWindow('2026-12-14', null)).toBeNull();
  });

  test('weekday averages count the days with nothing as 0', () => {
    // 2026-11-30 is a Monday; two Mondays in the window, one with 100
    const avg = weekdayAverages({ from: '2026-11-30', to: '2026-12-13' }, new Map([['2026-11-30', 100]]), new Set());
    expect(avg[1]).toBe(50);
    expect(avg[2]).toBe(0);
  });

  test('Sundays are not days to sell on: not counted, and nothing is expected on them', () => {
    const { countOpenDays, isOpenDay } = require('../src/utils/shopDays');
    // 16–31 Dec 2026 is 16 days with two Sundays (20 and 27)
    expect(countOpenDays('2026-12-16', '2026-12-31')).toBe(14);
    expect(countOpenDays('2026-12-20', '2026-12-20')).toBe(0);
    expect(isOpenDay('2026-12-20')).toBe(false);
    expect(isOpenDay('2026-12-21')).toBe(true);
    // a bill dated on Sunday 6 Dec does not make the next Sundays sell
    const avg = weekdayAverages({ from: '2026-11-30', to: '2026-12-13' }, new Map([['2026-12-06', 70000], ['2026-12-07', 200]]), new Set());
    expect(avg[0]).toBe(0);
    expect(avg[1]).toBe(100);
  });

  test('the period compared with has the same number of open days', () => {
    const { countOpenDays, previousPeriod } = require('../src/utils/shopDays');
    // 1–16 Dec 2026: 14 open days; 15–30 Nov has only 13, so it starts on 14 Nov
    expect(previousPeriod('2026-12-01', '2026-12-16')).toEqual({ from: '2026-11-14', to: '2026-11-30' });
    expect(countOpenDays('2026-11-14', '2026-11-30')).toBe(14);
    expect(previousPeriod('2026-12-10', '2026-12-16')).toEqual({ from: '2026-12-03', to: '2026-12-09' });
    expect(previousPeriod('2026-12-16', '2026-12-16')).toEqual({ from: '2026-12-15', to: '2026-12-15' });
    expect(previousPeriod('2026-12-14', '2026-12-14')).toEqual({ from: '2026-12-12', to: '2026-12-13' }); // Monday → Saturday
    expect(previousPeriod('2026-12-13', '2026-12-13')).toEqual({ from: '2026-12-12', to: '2026-12-12' }); // a Sunday
  });

  test('GET /target carries the month-end forecast for money roles', async () => {
    const t = (await request(app).get('/api/dashboard/target').set(as(manager))).body.data;
    expect(t).toHaveProperty('forecast');
    if (t.forecast) {
      expect(t.forecast.low).toBeGreaterThanOrEqual(t.month_revenue - 1);
      expect(t.forecast.amount).toBeGreaterThanOrEqual(t.forecast.low);
      expect(t.forecast.high).toBeGreaterThanOrEqual(t.forecast.amount);
      expect(['pace', 'pace_and_last_year']).toContain(t.forecast.method);
    }
    const off = (await request(app).get('/api/dashboard/target').set(as(office))).body.data;
    expect(off.forecast).toBeUndefined();
  });

  describe('the month-end projection', () => {
    const { projectMonth, outlookOf } = require('../src/utils/dashboardForecast');
    const { isOpenDay } = require('../src/utils/shopDays');
    // 19 Oct – 13 Dec 2026, every open day 100 and Saturdays 200
    const history = (upTo, perDay = 100) => {
      const m = new Map();
      for (let t = Date.parse('2026-10-19'); t <= Date.parse(upTo); t += 86400000) {
        const d = new Date(t).toISOString().slice(0, 10);
        if (isOpenDay(d)) m.set(d, new Date(t).getUTCDay() === 6 ? perDay * 2 : perDay);
      }
      return m;
    };
    const win = { from: '2026-10-19', to: '2026-12-13' };
    const run = (dayRevenue, holidays = new Set()) => projectMonth({ today: '2026-12-14', win, dayRevenue, holidays });

    test('steady sales go on as they are, weekday by weekday, with no doubt left', () => {
      // December 2026: 23 open weekdays and 4 Saturdays
      const p = run(history('2026-12-13'));
      expect(Math.round(p.amount)).toBe(23 * 100 + 4 * 200);
      expect(Math.round(p.spread)).toBe(0);
    });

    test('a holiday still to come is not sold on; one in the past does not pull the average down', () => {
      expect(Math.round(run(history('2026-12-13'), new Set(['2026-12-31'])).amount)).toBe(3000);
      const closed = history('2026-12-13');
      closed.delete('2026-12-10');
      expect(Math.round(run(closed, new Set(['2026-12-10'])).amount)).toBe(3000);
    });

    test('what today sold so far counts once; a day better than usual is kept', () => {
      const day = history('2026-12-13');
      day.set('2026-12-14', 40);
      expect(Math.round(run(day).amount)).toBe(3100);
      day.set('2026-12-14', 500);
      expect(Math.round(run(day).amount)).toBe(3500);
    });

    test('a better month than the 8 weeks before lifts the rest of it, part of the way', () => {
      const day = history('2026-12-13');
      const usual = run(day).amount;
      ['01', '02', '03', '04', '07', '08', '09', '10', '11'].forEach((d) => day.set(`2026-12-${d}`, 150));
      const p = run(day);
      expect(p.amount).toBeGreaterThan(usual + 9 * 50);
      expect(p.amount).toBeLessThan(3100 * 1.5);
      expect(p.spread).toBeGreaterThan(0);
    });

    test('no sales at all: zero, not an error', () => {
      expect(run(new Map())).toEqual({ amount: 0, spread: 0, sold: 0 });
    });

    test('against the target', () => {
      const range = { low: 90, amount: 100, high: 110 };
      expect([80, 95, 105, 120].map((t) => outlookOf(range, t))).toEqual(['reach', 'likely', 'possible', 'miss']);
      expect(outlookOf(range, null)).toBeNull();
    });
  });

  describe('holidays', () => {
    const url = '/api/dashboard/holidays';
    const add = (token, body) => request(app).post(url).set(as(token)).send(body);
    const clear = () => pool.query("DELETE FROM shop_holidays WHERE shop_id = 1 AND holiday_date BETWEEN '2099-01-01' AND '2099-12-31'");
    beforeAll(clear);
    afterAll(clear);

    test('a manager adds a stretch (Sundays left out) and removes a day; others only read', async () => {
      const body = { from: '2099-01-01', to: '2099-01-05', note: 'ปีใหม่' }; // Thursday – Monday
      expect((await add(sales, body)).status).toBe(403);
      expect((await add(office, body)).status).toBe(403);
      const res = await add(manager, body);
      expect(res.status).toBe(201);
      expect(res.body.data.dates).toEqual(['2099-01-01', '2099-01-02', '2099-01-03', '2099-01-05']);
      expect((await add(manager, body)).status).toBe(201); // twice is fine
      const list = async () => (await request(app).get(url).set(as(office))).body.data.filter((h) => h.date.startsWith('2099'));
      expect(await list()).toHaveLength(4);
      expect((await request(app).delete(`${url}/2099-01-02`).set(as(sales))).status).toBe(403);
      expect((await request(app).delete(`${url}/2099-01-02`).set(as(manager))).status).toBe(200);
      expect((await request(app).delete(`${url}/2099-01-02`).set(as(manager))).status).toBe(404);
      expect((await list()).map((h) => h.date)).toEqual(['2099-01-01', '2099-01-03', '2099-01-05']);
    });

    test('bad dates are refused', async () => {
      for (const body of [{}, { from: 'x' }, { from: '2099-02-31' }, { from: '2099-02-02', to: '2099-02-01' },
        { from: '2099-01-01', to: '2099-03-01' }, { from: '2099-01-04' }, { from: '2099-01-01', note: 'x'.repeat(101) }]) {
        expect((await add(manager, body)).status).toBe(400);
      }
    });

    test('a holiday is not an open day', () => {
      const { countOpenDays, previousPeriod } = require('../src/utils/shopDays');
      const holidays = new Set(['2026-12-31', '2026-12-15']);
      expect(countOpenDays('2026-12-16', '2026-12-31', holidays)).toBe(13);
      expect(previousPeriod('2026-12-16', '2026-12-16', holidays)).toEqual({ from: '2026-12-14', to: '2026-12-15' });
    });
  });

  test('GET /cars-ahead: the next 7 days with the cars booked on each', async () => {
    const [r] = await pool.query(
      `INSERT INTO appointment_log (shop_id, quotation_id, customer_id, vehicle_id, appointment_date, booking_channel, set_at)
       VALUES (1, ?, ?, ?, ?, 'phone', NOW())`,
      [quotationIds[quotationIds.length - 1], customerId, vehicleId, tomorrow]
    );
    logId = r.insertId;
    expect((await request(app).get('/api/dashboard/cars-ahead').set(as(stockman))).status).toBe(403);
    const res = await request(app).get('/api/dashboard/cars-ahead').set(as(office));
    expect(res.status).toBe(200);
    const { days } = res.body.data;
    expect(days).toHaveLength(7);
    expect(days[0].date).toBe(today);
    const tmr = days.find((x) => x.date === tomorrow);
    expect(tmr.booked).toBeGreaterThanOrEqual(1);
    expect(tmr.expected_cars).toBe(Math.round(tmr.expected_from_booked + tmr.expected_walk_in));
  });
});
