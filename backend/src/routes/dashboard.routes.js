// Staff dashboard numbers, mounted at /api/dashboard:
//   GET /stats?from=YYYY-MM-DD&to=YYYY-MM-DD
// Every period is compared with the period just before it that has the same number of open days.
// Numbers per day (averages, days left, needed per day, forecasts) count the days the shop is open: no Sundays
// and no holidays (utils/shopDays.js).
// cars: queue jobs opened (cars that came in), how many were really worked on (approved onward: not just checked /
//       declined / told to come back), how many of those were left in the shop overnight (not delivered the day they
//       came), appointments booked for the period (appointment_log rows still standing), how many came, did not come,
//       and the booking channels. Seen by office and above.
// money + top: revenue, bills, gross profit (same cost of goods as the owner page), best sellers (a promo set counts as
//       one product, its "- part" lines are not counted) and the brands / models / cars that came in most.
// insights (same roles, for planning promotions — utils/dashboardInsights.js): revenue per category against the previous
//       period, quotations approved / declined and why, revenue per weekday, car models whose cars never bought a promo
//       set, new vs returning customers, and what each booking channel brought in. Only roles that may see money: sales, manager, accountant, owner, dev — never office.
//   GET /target            bills today / this month (everyone) and, for roles that see money, this month's sales target,
//                          sales today / this month, what is still missing, % reached
//                          and where this month's sales are likely to end (forecast, a range)
//   GET /cars-ahead        cars to expect on each of the next 7 days: appointments + the usual walk-ins (everyone)
//   GET /yearly            sales per year and per month, this year against last year (to the same day and whole year)
//   GET /holidays          days the shop is closed besides Sundays, from the start of this month on (everyone)
//   POST /holidays         { from, to?, note? } add them — who may set the target; DELETE /holidays/:date removes one
//   PUT /target            { month: 'YYYY-MM', amount } set (or clear with amount null) a month's target — manager, owner,
//                          dev (not sales, not the accountant). Kept per month in app_settings ('sales_target:YYYY-MM').
// The stockman has no use for these (rolePolicy.js refuses him); his dashboard shows the stock only.
const express = require('express');
const pool = require('../db/pool');
const { cameInDaySql } = require('../utils/movedCarMatch');
const { authenticate, requireRole, roleRank } = require('../middleware/auth');
const { loadCogs } = require('./ownerStats.routes');
const insights = require('../utils/dashboardInsights');
const forecast = require('../utils/dashboardForecast');
const { isOpenDay, countOpenDays, previousPeriod, loadHolidays } = require('../utils/shopDays');
const { logAudit } = require('../utils/audit');

const router = express.Router();
router.use(authenticate, requireRole('office'));

const MAX_DAYS = 92;
// a car "worked on" — the customer approved the job (everything else: checked only, declined, told to come back)
const WORKED_STATUSES = ['approved', 'repairing', 'aligning', 'ready', 'delivered'];
const WORKED_SQL = WORKED_STATUSES.map((st) => `'${st}'`).join(',');
// per job: worked on, and worked on but still in the shop at the end of the day it came in
const JOB_FLAGS_SQL = `j.status IN (${WORKED_SQL}) AS worked,
            (j.status IN (${WORKED_SQL}) AND (j.closed_at IS NULL OR DATE(j.closed_at) > j.job_date)) AS pending`;
const TOP_LIMIT = 10;

const pad = (n) => String(n).padStart(2, '0');
const isDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`));
const toUtc = (s) => Date.parse(`${s}T00:00:00Z`);
function addDays(s, n) {
  const d = new Date(toUtc(s) + n * 86400000);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}
function localToday() {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// the same date a year earlier (29 Feb → 28 Feb)
function lastYear(d) {
  const s2 = `${Number(d.slice(0, 4)) - 1}${d.slice(4)}`;
  return s2.endsWith('-02-29') ? `${s2.slice(0, 7)}-28` : s2;
}

async function firstSaleDate(shopId) {
  const [[r]] = await pool.execute('SELECT MIN(receipt_date) AS d FROM receipts WHERE shop_id = ?', [shopId]);
  return r && r.d ? String(r.d).slice(0, 10) : null;
}

function canSeeMoney(role) {
  return role === 'sales' || roleRank(role) >= roleRank('manager');
}

// percent change from prev to cur; null when there is nothing to compare with
function change(cur, prev) {
  if (!prev) return null;
  return Math.round(((cur - prev) / prev) * 1000) / 10;
}

// the day a car came in, not job_date: a car moved to another day (รถค้างส่ง) is not counted twice
const CAME_IN_DAY_SQL = cameInDaySql('j');

// Cars that came in per day, done or not (owner 2026-12-18): worked on, not done (the customer said no, also once
// the car was taken down after that), booked to come back for the work, still waiting for the customer
const emptyCameIn = () => ({ came_in: 0, worked: 0, not_done: 0, later: 0, waiting: 0 });
async function carsCameInByDay(shopId, from, to) {
  const [rows] = await pool.execute(
    `SELECT DATE_FORMAT(t.day, '%Y-%m-%d') AS day, t.kind, COUNT(*) AS n FROM (
       SELECT ${CAME_IN_DAY_SQL} AS day,
              CASE WHEN j.status IN (${WORKED_SQL}) THEN 'worked'
                   WHEN j.status = 'rejected' OR (j.status = 'carout'
                     AND EXISTS (SELECT 1 FROM job_status_history h WHERE h.job_id = j.id AND h.status = 'rejected')) THEN 'not_done'
                   WHEN j.status IN ('scheduled', 'carout') THEN 'later'
                   ELSE 'waiting' END AS kind
         FROM jobs j
        WHERE j.shop_id = ? AND j.created_at >= DATE_SUB(?, INTERVAL 1 DAY) AND j.created_at < DATE_ADD(?, INTERVAL 2 DAY)
     ) t WHERE t.day BETWEEN ? AND ? GROUP BY t.day, t.kind`,
    [shopId, from, to, from, to]
  );
  const byDay = new Map();
  for (const r of rows) {
    if (!byDay.has(r.day)) byDay.set(r.day, emptyCameIn());
    const bucket = byDay.get(r.day);
    bucket.came_in += Number(r.n);
    bucket[r.kind] += Number(r.n);
  }
  return byDay;
}

// today and this month
async function carsCameIn(shopId, monthFrom, today) {
  const byDay = await carsCameInByDay(shopId, monthFrom, today);
  const month = emptyCameIn();
  for (const day of byDay.values()) for (const k of Object.keys(month)) month[k] += day[k];
  return { today: byDay.get(today) || emptyCameIn(), month };
}

async function carCounts(shopId, from, to, today, holidays) {
  const [[arrived]] = await pool.execute(
    `SELECT COUNT(*) AS n, COALESCE(SUM(t.worked), 0) AS worked, COALESCE(SUM(t.pending), 0) AS pending
       FROM (SELECT ${JOB_FLAGS_SQL} FROM jobs j WHERE j.shop_id = ? AND j.job_date BETWEEN ? AND ?) t`,
    [shopId, from, to]
  );
  // a booked car "came" when a queue job was opened for its quotation after the appointment was set
  const [[booked]] = await pool.execute(
    `SELECT COUNT(*) AS booked,
            COALESCE(SUM(t.came), 0) AS came,
            COALESCE(SUM(t.came = 0 AND t.appointment_date < ?), 0) AS no_show
       FROM (SELECT l.quotation_id, MIN(l.appointment_date) AS appointment_date,
                    MAX(EXISTS (SELECT 1 FROM jobs j
                                 WHERE j.shop_id = l.shop_id AND j.quotation_id = l.quotation_id
                                   AND j.created_at >= l.set_at)) AS came
               FROM appointment_log l
              WHERE l.shop_id = ? AND l.appointment_date BETWEEN ? AND ? AND l.end_reason IS NULL
              GROUP BY l.quotation_id) t`,
    [today, shopId, from, to]
  );
  const b = Number(booked.booked);
  const came = Number(booked.came);
  const noShow = Number(booked.no_show);
  const due = came + noShow; // appointments whose day has passed, or that already came
  const days = Math.max(1, countOpenDays(from, to, holidays));
  return {
    arrived: Number(arrived.n),
    arrived_per_day: Math.round((Number(arrived.n) / days) * 10) / 10,
    worked: Number(arrived.worked),
    pending: Number(arrived.pending),
    booked: b,
    came,
    no_show: noShow,
    show_rate: due > 0 ? Math.round((came / due) * 100) : null,
  };
}

async function billsDaily(shopId, from, to) {
  const [rows] = await pool.execute(
    `SELECT DATE_FORMAT(receipt_date, '%Y-%m-%d') AS day, COUNT(*) AS bills
       FROM receipts WHERE shop_id = ? AND receipt_date BETWEEN ? AND ? GROUP BY day`,
    [shopId, from, to]
  );
  return new Map(rows.map((r) => [r.day, Number(r.bills)]));
}

async function carDaily(shopId, from, to) {
  const [arrived] = await pool.execute(
    `SELECT t.day, COUNT(*) AS n, SUM(t.worked) AS worked, SUM(t.pending) AS pending
       FROM (SELECT DATE_FORMAT(j.job_date, '%Y-%m-%d') AS day, ${JOB_FLAGS_SQL}
               FROM jobs j WHERE j.shop_id = ? AND j.job_date BETWEEN ? AND ?) t
      GROUP BY t.day`,
    [shopId, from, to]
  );
  const [booked] = await pool.execute(
    `SELECT DATE_FORMAT(appointment_date, '%Y-%m-%d') AS day, COUNT(DISTINCT quotation_id) AS n
       FROM appointment_log
      WHERE shop_id = ? AND appointment_date BETWEEN ? AND ? AND end_reason IS NULL
      GROUP BY appointment_date`,
    [shopId, from, to]
  );
  return { jobs: new Map(arrived.map((r) => [r.day, r])), booked: new Map(booked.map((r) => [r.day, Number(r.n)])) };
}

async function channels(shopId, from, to) {
  const [rows] = await pool.execute(
    `SELECT COALESCE(t.channel, 'unknown') AS channel, COUNT(*) AS n
       FROM (SELECT quotation_id, MAX(booking_channel) AS channel
               FROM appointment_log
              WHERE shop_id = ? AND appointment_date BETWEEN ? AND ? AND end_reason IS NULL
              GROUP BY quotation_id) t
      GROUP BY channel ORDER BY n DESC`,
    [shopId, from, to]
  );
  return rows.map((r) => ({ channel: r.channel, count: Number(r.n) }));
}

async function money(shopId, from, to) {
  const [[r]] = await pool.execute(
    `SELECT COALESCE(SUM(total_amount), 0) AS revenue, COUNT(*) AS bills
       FROM receipts WHERE shop_id = ? AND receipt_date BETWEEN ? AND ?`,
    [shopId, from, to]
  );
  const revenue = Math.round(Number(r.revenue));
  const bills = Number(r.bills);
  const cost = await loadCogs([shopId], from, to);
  return {
    revenue,
    bills,
    avg_bill: bills > 0 ? Math.round(revenue / bills) : 0,
    cogs: cost.cogs,
    gross_profit: revenue - cost.cogs,
    margin_pct: revenue > 0 ? Math.round(((revenue - cost.cogs) / revenue) * 1000) / 10 : null,
    // share of the parts taken out of stock that have a known cost (null: no parts taken out)
    cost_coverage_pct: cost.coverage_pct,
  };
}

async function revenueDaily(shopId, from, to) {
  const [rows] = await pool.execute(
    `SELECT DATE_FORMAT(receipt_date, '%Y-%m-%d') AS day, COALESCE(SUM(total_amount), 0) AS revenue
       FROM receipts WHERE shop_id = ? AND receipt_date BETWEEN ? AND ? GROUP BY day`,
    [shopId, from, to]
  );
  return new Map(rows.map((x) => [x.day, Math.round(Number(x.revenue))]));
}

// Best sellers of the period by the number of bills they were on. A promo set is billed as a header line (the set name,
// with the set price) followed by its parts as "- ..." lines (frontend ReceiptFormModal / QuotationFormModal expand a set
// that way), so the "- " lines are left out and the header counts as one product. Labour and discount lines are left out,
// and so are ฿0 lines: those are extras put in for the customer with a set or a job, not something they bought (owner 12-14).
async function bestSellers(shopId, from, to) {
  const [rows] = await pool.execute(
    `SELECT TRIM(ri.product_name_snapshot) AS name, COUNT(DISTINCT ri.receipt_id) AS bills,
            COALESCE(SUM(ri.qty), 0) AS qty, COALESCE(SUM(ri.amount), 0) AS revenue
       FROM receipt_items ri JOIN receipts r ON r.id = ri.receipt_id
      WHERE r.shop_id = ? AND r.receipt_date BETWEEN ? AND ?
        AND ri.product_name_snapshot IS NOT NULL AND TRIM(ri.product_name_snapshot) <> ''
        AND TRIM(ri.product_name_snapshot) NOT LIKE '-%' AND ri.amount > 0
        AND ri.product_name_snapshot NOT LIKE '%ค่าแรง%' AND ri.product_name_snapshot NOT LIKE '%ส่วนลด%'
      GROUP BY name ORDER BY bills DESC, revenue DESC LIMIT ${TOP_LIMIT}`,
    [shopId, from, to]
  );
  const promoSets = await insights.loadPromoSets(shopId);
  return rows.map((x) => ({
    name: x.name,
    bills: Number(x.bills),
    qty: Number(x.qty),
    revenue: Math.round(Number(x.revenue)),
    is_promo: insights.isPromoName(x.name, promoSets),
  }));
}

// cars that came in (queue jobs) in the period, by brand, by model and by car; revenue from the bills of the period
async function tops(shopId, from, to) {
  const [brands] = await pool.execute(
    `SELECT v.brand, COUNT(*) AS visits, COUNT(DISTINCT j.vehicle_id) AS cars
       FROM jobs j JOIN vehicles v ON v.id = j.vehicle_id
      WHERE j.shop_id = ? AND j.job_date BETWEEN ? AND ?
      GROUP BY v.brand ORDER BY visits DESC, v.brand LIMIT ${TOP_LIMIT}`,
    [shopId, from, to]
  );
  const [models] = await pool.execute(
    `SELECT v.brand, v.model, COUNT(*) AS visits, COUNT(DISTINCT j.vehicle_id) AS cars
       FROM jobs j JOIN vehicles v ON v.id = j.vehicle_id
      WHERE j.shop_id = ? AND j.job_date BETWEEN ? AND ?
      GROUP BY v.brand, v.model ORDER BY visits DESC, v.brand, v.model LIMIT ${TOP_LIMIT}`,
    [shopId, from, to]
  );
  const [vehicles] = await pool.execute(
    `SELECT v.id, v.brand, v.model, v.license_plate, v.province, c.customer_name, COUNT(*) AS visits,
            (SELECT COALESCE(SUM(r.total_amount), 0) FROM receipts r
              WHERE r.shop_id = j.shop_id AND r.vehicle_id = v.id AND r.receipt_date BETWEEN ? AND ?) AS revenue
       FROM jobs j
       JOIN vehicles v ON v.id = j.vehicle_id
       LEFT JOIN customers c ON c.id = v.customer_id
      WHERE j.shop_id = ? AND j.job_date BETWEEN ? AND ?
      GROUP BY v.id, v.brand, v.model, v.license_plate, v.province, c.customer_name, j.shop_id
      ORDER BY visits DESC, revenue DESC LIMIT ${TOP_LIMIT}`,
    [from, to, shopId, from, to]
  );
  const num = (rows, keys) => rows.map((x) => {
    const o = { ...x };
    for (const k of keys) o[k] = Math.round(Number(o[k]));
    return o;
  });
  return {
    brands: num(brands, ['visits', 'cars']),
    models: num(models, ['visits', 'cars']),
    vehicles: num(vehicles, ['visits', 'revenue']),
  };
}

router.get('/stats', async (req, res) => {
  const { from, to } = req.query;
  if (!isDate(from) || !isDate(to) || from > to) {
    return res.status(400).json({ error: 'ช่วงวันที่ไม่ถูกต้อง' });
  }
  const days = (toUtc(to) - toUtc(from)) / 86400000 + 1;
  if (days > MAX_DAYS) {
    return res.status(400).json({ error: `เลือกได้ไม่เกิน ${MAX_DAYS} วัน` });
  }
  const today = localToday();
  const withMoney = canSeeMoney(req.user.role);
  try {
    const holidays = await loadHolidays(req.shopId);
    const { from: prevFrom, to: prevTo } = previousPeriod(from, to, holidays);
    const [cars, prevCars, daily, byChannel, billsByDay, cameInByDay] = await Promise.all([
      carCounts(req.shopId, from, to, today, holidays),
      carCounts(req.shopId, prevFrom, prevTo, today, holidays),
      carDaily(req.shopId, from, to),
      channels(req.shopId, from, to),
      billsDaily(req.shopId, from, to),
      carsCameInByDay(req.shopId, from, to),
    ]);
    const data = {
      range: { from, to, prev_from: prevFrom, prev_to: prevTo, days, open_days: countOpenDays(from, to, holidays) },
      can_see_money: withMoney,
      cars: {
        ...cars,
        prev: prevCars,
        arrived_change_pct: change(cars.arrived, prevCars.arrived),
        worked_change_pct: change(cars.worked, prevCars.worked),
        booked_change_pct: change(cars.booked, prevCars.booked),
        by_channel: byChannel,
      },
    };
    let revByDay = null;
    let revLastYearByDay = null;
    if (withMoney) {
      const sid = req.shopId;
      const lyFrom = lastYear(from);
      const lyTo = lastYear(to);
      const [firstSale, revLastYear] = await Promise.all([firstSaleDate(sid), revenueDaily(sid, lyFrom, lyTo)]);
      const [cur, prev, rev, top, products, categories, quotes, prevQuotes, weekdays, noPromo, mix, prevMix, byChannel2] =
        await Promise.all([
          money(sid, from, to),
          money(sid, prevFrom, prevTo),
          revenueDaily(sid, from, to),
          tops(sid, from, to),
          bestSellers(sid, from, to),
          insights.salesByCategory(sid, from, to, prevFrom, prevTo),
          insights.closeRate(sid, from, to),
          insights.closeRate(sid, prevFrom, prevTo),
          insights.salesByWeekday(sid, from, to, holidays),
          insights.modelsWithoutPromo(sid, from, to, TOP_LIMIT),
          insights.customerMix(sid, from, to),
          insights.customerMix(sid, prevFrom, prevTo),
          insights.channelResults(sid, from, to),
        ]);
      revByDay = rev;
      // the same dates a year earlier, once the system has bills for them
      if (firstSale && lyTo >= firstSale) {
        revLastYearByDay = revLastYear;
        let lyRevenue = 0;
        for (const v of revLastYear.values()) lyRevenue += v;
        data.last_year = {
          from: lyFrom, to: lyTo, revenue: lyRevenue, partial: lyFrom < firstSale, change_pct: change(cur.revenue, lyRevenue),
        };
      }
      data.money = {
        ...cur,
        prev,
        revenue_change_pct: change(cur.revenue, prev.revenue),
        profit_change_pct: change(cur.gross_profit, prev.gross_profit),
      };
      data.top = { ...top, products };
      data.insights = {
        categories,
        quotations: { ...quotes, prev_close_rate: prevQuotes.close_rate },
        weekdays,
        models_without_promo: noPromo,
        customers: { ...mix, prev: prevMix },
        channels: byChannel2,
      };
    }
    data.daily = [];
    for (let d = from; d <= to; d = addDays(d, 1)) {
      const job = daily.jobs.get(d);
      const row = {
        date: d,
        closed: !isOpenDay(d, holidays),
        arrived: job ? Number(job.n) : 0,
        worked: job ? Number(job.worked) : 0,
        pending: job ? Number(job.pending) : 0,
        booked: daily.booked.get(d) || 0,
        bills: billsByDay.get(d) || 0,
        // by the day the car came in, done or not (arrived above goes by job_date, so a moved car counts on its new day)
        came_in: cameInByDay.get(d)?.came_in || 0,
        not_done: cameInByDay.get(d)?.not_done || 0,
      };
      if (revByDay) row.revenue = revByDay.get(d) || 0;
      if (revLastYearByDay) row.revenue_last_year = revLastYearByDay.get(lastYear(d)) || 0;
      data.daily.push(row);
    }
    res.json({ success: true, data });
  } catch (err) {
    console.error('Error loading dashboard stats:', err.message);
    res.status(500).json({ error: 'โหลดสถิติไม่สำเร็จ' });
  }
});

// ── monthly sales target ─────────────────────────────────────────────────────

const TARGET_KEY = (month) => `sales_target:${month}`;
const MAX_TARGET = 1000000000;

function canSetTarget(role) {
  return roleRank(role) >= roleRank('manager') && role !== 'accountant';
}

async function readTarget(shopId, month) {
  const [[row]] = await pool.execute('SELECT value FROM app_settings WHERE shop_id = ? AND `key` = ?', [shopId, TARGET_KEY(month)]);
  if (!row) return null;
  try {
    const v = JSON.parse(row.value);
    return v && Number(v.amount) > 0 ? { amount: Number(v.amount), set_by: v.set_by || null, set_at: v.set_at || null } : null;
  } catch (err) {
    return null;
  }
}

// open days of the month before today
function daysElapsedBefore(monthFrom, today, holidays) {
  return today > monthFrom ? countOpenDays(monthFrom, addDays(today, -1), holidays) : 0;
}

router.get('/target', async (req, res) => {
  const withMoney = canSeeMoney(req.user.role);
  const today = localToday();
  const month = today.slice(0, 7);
  const monthFrom = `${month}-01`;
  const [y, m] = month.split('-').map(Number);
  const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const monthEnd = `${month}-${pad(daysInMonth)}`;
  try {
    const holidays = await loadHolidays(req.shopId);
    const openToday = isOpenDay(today, holidays);
    // open days only, today included. 0 when only closed days are left in the month
    const daysLeft = countOpenDays(today, monthEnd, holidays);
    const [[sums]] = await pool.execute(
      `SELECT COALESCE(SUM(total_amount), 0) AS month_revenue,
              COALESCE(SUM(CASE WHEN receipt_date = ? THEN total_amount ELSE 0 END), 0) AS today_revenue,
              COUNT(*) AS month_bills, COALESCE(SUM(receipt_date = ?), 0) AS today_bills
         FROM receipts WHERE shop_id = ? AND receipt_date BETWEEN ? AND ?`,
      [today, today, req.shopId, monthFrom, today]
    );
    const daysElapsed = Math.max(1, countOpenDays(monthFrom, today, holidays));
    const cars = await carsCameIn(req.shopId, monthFrom, today);
    const perDay = (n) => Math.round((n / daysElapsed) * 10) / 10;
    const bills = {
      month,
      today,
      days_in_month: daysInMonth,
      days_left: daysLeft,
      open_today: openToday,
      holidays: [...holidays].filter((d) => d >= monthFrom && d <= monthEnd).sort(),
      can_see_money: withMoney,
      today_bills: Number(sums.today_bills),
      month_bills: Number(sums.month_bills),
      avg_bills_per_day: Math.round((Number(sums.month_bills) / daysElapsed) * 10) / 10,
      cars_today: cars.today,
      cars_month: cars.month,
      avg_cars_per_day: perDay(cars.month.came_in),
      avg_not_done_per_day: perDay(cars.month.not_done),
    };
    if (!withMoney) return res.json({ success: true, data: bills });
    const target = await readTarget(req.shopId, month);
    const monthRevenue = Math.round(Number(sums.month_revenue));
    const ahead = await forecast.monthSales(req.shopId, today, target ? target.amount : null, holidays);
    const remaining = target ? Math.max(0, Math.round(target.amount - monthRevenue)) : null;
    // Per day, both up to yesterday: today counts as a whole day to sell on, so what it has sold so far is not taken off
    const beforeToday = Number(sums.month_revenue) - Number(sums.today_revenue);
    const daysBefore = daysElapsedBefore(monthFrom, today, holidays);
    res.json({
      success: true,
      data: {
        ...bills,
        target: target ? target.amount : null,
        target_set_at: target ? target.set_at : null,
        can_set: canSetTarget(req.user.role),
        today_revenue: Math.round(Number(sums.today_revenue)),
        month_revenue: monthRevenue,
        remaining,
        pct: target ? Math.round((monthRevenue / target.amount) * 1000) / 10 : null,
        forecast: ahead,
        // what is missing when no open day is left cannot be sold per day any more
        need_per_day: target && remaining > 0 ? (daysLeft > 0 ? Math.ceil((openToday ? target.amount - beforeToday : remaining) / daysLeft) : null) : (target ? 0 : null),
        avg_per_day: daysBefore > 0 ? Math.round(beforeToday / daysBefore) : null,
      },
    });
  } catch (err) {
    console.error('Error loading sales target:', err.message);
    res.status(500).json({ error: 'โหลดเป้ายอดขายไม่สำเร็จ' });
  }
});

// ── cars to expect on the next days ─────────────────────────────────────────

router.get('/cars-ahead', async (req, res) => {
  try {
    res.json({ success: true, data: await forecast.carsAhead(req.shopId, localToday(), await loadHolidays(req.shopId), 7) });
  } catch (err) {
    console.error('Error loading cars ahead:', err.message);
    res.status(500).json({ error: 'โหลดคาดการณ์รถเข้าไม่สำเร็จ' });
  }
});

// ── sales per year: this year against last year ─────────────────────────────

router.get('/yearly', async (req, res) => {
  if (!canSeeMoney(req.user.role)) return res.status(403).json({ error: 'คุณไม่มีสิทธิ์ดูยอดขาย' });
  const today = localToday();
  const year = Number(today.slice(0, 4));
  const prevYear = year - 1;
  const prevSameDay = lastYear(today);
  try {
    const [years] = await pool.execute(
      `SELECT YEAR(receipt_date) AS y, COALESCE(SUM(total_amount), 0) AS revenue, COUNT(*) AS bills
         FROM receipts WHERE shop_id = ? GROUP BY y ORDER BY y`,
      [req.shopId]
    );
    const [months] = await pool.execute(
      `SELECT YEAR(receipt_date) AS y, MONTH(receipt_date) AS m, COALESCE(SUM(total_amount), 0) AS revenue, COUNT(*) AS bills
         FROM receipts WHERE shop_id = ? AND receipt_date BETWEEN ? AND ? GROUP BY y, m`,
      [req.shopId, `${prevYear}-01-01`, `${year}-12-31`]
    );
    const [[ytd]] = await pool.execute(
      `SELECT COALESCE(SUM(CASE WHEN receipt_date BETWEEN ? AND ? THEN total_amount ELSE 0 END), 0) AS revenue,
              COALESCE(SUM(receipt_date BETWEEN ? AND ?), 0) AS bills,
              COALESCE(SUM(CASE WHEN receipt_date BETWEEN ? AND ? THEN total_amount ELSE 0 END), 0) AS prev_revenue,
              COALESCE(SUM(receipt_date BETWEEN ? AND ?), 0) AS prev_bills,
              MIN(receipt_date) AS first_sale
         FROM receipts WHERE shop_id = ?`,
      [`${year}-01-01`, today, `${year}-01-01`, today,
        `${prevYear}-01-01`, prevSameDay, `${prevYear}-01-01`, prevSameDay, req.shopId]
    );
    const firstSale = ytd.first_sale ? String(ytd.first_sale).slice(0, 10) : null;
    // the same day, this month to date, and last month — each against the same dates a year earlier
    const monthStartOf = (d) => `${d.slice(0, 7)}-01`;
    const monthEndOf = (d) => {
      const [yy, mm] = d.split('-').map(Number);
      return `${d.slice(0, 7)}-${pad(new Date(Date.UTC(yy, mm, 0)).getUTCDate())}`;
    };
    const lastMonthEnd = addDays(monthStartOf(today), -1);
    const lastMonthStart = monthStartOf(lastMonthEnd);
    const windows = {
      today: [today, today, lastYear(today), lastYear(today)],
      month_to_date: [monthStartOf(today), today, lastYear(monthStartOf(today)), lastYear(today)],
      last_month: [lastMonthStart, lastMonthEnd, lastYear(lastMonthStart), monthEndOf(lastYear(lastMonthStart))],
    };
    const sumRange = async (a, b) => {
      const [[r]] = await pool.execute(
        'SELECT COALESCE(SUM(total_amount), 0) AS revenue, COUNT(*) AS bills FROM receipts WHERE shop_id = ? AND receipt_date BETWEEN ? AND ?',
        [req.shopId, a, b]
      );
      return { revenue: Math.round(Number(r.revenue)), bills: Number(r.bills) };
    };
    const vsLastYear = {};
    await Promise.all(Object.entries(windows).map(async ([k, [a, b, pa, pb]]) => {
      const [cur, prev] = await Promise.all([sumRange(a, b), sumRange(pa, pb)]);
      // available once the system has bills for (part of) those dates a year earlier: the comparison then shows by itself
      const available = !!firstSale && pb >= firstSale;
      vsLastYear[k] = {
        from: a, to: b, prev_from: pa, prev_to: pb, available, ...cur, prev, change_pct: available ? change(cur.revenue, prev.revenue) : null,
      };
    }));
    // the same month last year as a whole, for "this month last year made ..."
    const thisMonthLastYearFull = await sumRange(lastYear(monthStartOf(today)), monthEndOf(lastYear(monthStartOf(today))));
    vsLastYear.month_to_date.prev_full_month = thisMonthLastYearFull;

    const cell = new Map(months.map((r) => [`${r.y}-${r.m}`, r]));
    const monthRows = [];
    for (let m = 1; m <= 12; m += 1) {
      const cur = cell.get(`${year}-${m}`);
      const prev = cell.get(`${prevYear}-${m}`);
      monthRows.push({
        month: m,
        revenue: cur ? Math.round(Number(cur.revenue)) : 0,
        bills: cur ? Number(cur.bills) : 0,
        prev_revenue: prev ? Math.round(Number(prev.revenue)) : 0,
        prev_bills: prev ? Number(prev.bills) : 0,
      });
    }
    const revenue = Math.round(Number(ytd.revenue));
    const prevRevenue = Math.round(Number(ytd.prev_revenue));
    const prevFull = years.find((r) => Number(r.y) === prevYear);
    res.json({
      success: true,
      data: {
        year,
        prev_year: prevYear,
        today,
        prev_same_day: prevSameDay,
        first_sale: firstSale,
        has_prev_year: !!prevFull,
        ytd: { revenue, bills: Number(ytd.bills) },
        prev_ytd: { revenue: prevRevenue, bills: Number(ytd.prev_bills) },
        prev_full: prevFull ? { revenue: Math.round(Number(prevFull.revenue)), bills: Number(prevFull.bills) } : null,
        change_pct: change(revenue, prevRevenue),
        vs_last_year: vsLastYear,
        months: monthRows,
        years: years.map((r) => ({ year: Number(r.y), revenue: Math.round(Number(r.revenue)), bills: Number(r.bills) })),
      },
    });
  } catch (err) {
    console.error('Error loading yearly sales:', err.message);
    res.status(500).json({ error: 'โหลดยอดขายรายปีไม่สำเร็จ' });
  }
});

// ── holidays ────────────────────────────────────────────────────────────────

const MAX_HOLIDAY_DAYS = 31;
const isRealDate = (s) => isDate(s) && addDays(s, 0) === s; // not 31 Feb

router.get('/holidays', async (req, res) => {
  try {
    const [rows] = await pool.execute(
      `SELECT DATE_FORMAT(holiday_date, '%Y-%m-%d') AS date, note FROM shop_holidays
       WHERE shop_id = ? AND holiday_date >= ? ORDER BY holiday_date LIMIT 400`,
      [req.shopId, `${localToday().slice(0, 7)}-01`]
    );
    res.json({ success: true, data: rows });
  } catch (err) {
    console.error('Error loading holidays:', err.message);
    res.status(500).json({ error: 'โหลดวันหยุดร้านไม่สำเร็จ' });
  }
});

router.post('/holidays', async (req, res) => {
  if (!canSetTarget(req.user.role)) return res.status(403).json({ error: 'เฉพาะผู้จัดการหรือเจ้าของร้านที่ตั้งวันหยุดได้' });
  const { from, to = from, note = '' } = req.body || {};
  if (!isRealDate(from) || !isRealDate(to) || from > to) return res.status(400).json({ error: 'วันที่ไม่ถูกต้อง' });
  if (typeof note !== 'string' || note.trim().length > 100) return res.status(400).json({ error: 'หมายเหตุยาวได้ไม่เกิน 100 ตัวอักษร' });
  const dates = [];
  for (let d = from; d <= to && dates.length <= MAX_HOLIDAY_DAYS; d = addDays(d, 1)) dates.push(d);
  if (dates.length > MAX_HOLIDAY_DAYS) return res.status(400).json({ error: `เพิ่มได้ครั้งละไม่เกิน ${MAX_HOLIDAY_DAYS} วัน` });
  const open = dates.filter((d) => isOpenDay(d)); // Sundays are closed anyway
  if (open.length === 0) return res.status(400).json({ error: 'วันอาทิตย์ร้านปิดอยู่แล้ว ไม่ต้องใส่' });
  try {
    await pool.query(
      'INSERT INTO shop_holidays (shop_id, holiday_date, note, created_by) VALUES ? ON DUPLICATE KEY UPDATE note = VALUES(note)',
      [open.map((d) => [req.shopId, d, note.trim(), req.user.id])]
    );
    await logAudit(req, 'shop_holiday_add', { shopId: req.shopId, detail: { dates: open, note: note.trim() } });
    res.status(201).json({ success: true, data: { dates: open } });
  } catch (err) {
    console.error('Error saving holidays:', err.message);
    res.status(500).json({ error: 'บันทึกวันหยุดร้านไม่สำเร็จ' });
  }
});

router.delete('/holidays/:date', async (req, res) => {
  if (!canSetTarget(req.user.role)) return res.status(403).json({ error: 'เฉพาะผู้จัดการหรือเจ้าของร้านที่ตั้งวันหยุดได้' });
  if (!isRealDate(req.params.date)) return res.status(400).json({ error: 'วันที่ไม่ถูกต้อง' });
  try {
    const [r] = await pool.execute('DELETE FROM shop_holidays WHERE shop_id = ? AND holiday_date = ?', [req.shopId, req.params.date]);
    if (r.affectedRows === 0) return res.status(404).json({ error: 'ไม่พบวันหยุดนี้' });
    await logAudit(req, 'shop_holiday_remove', { shopId: req.shopId, detail: { date: req.params.date } });
    return res.json({ success: true });
  } catch (err) {
    console.error('Error removing a holiday:', err.message);
    return res.status(500).json({ error: 'ลบวันหยุดร้านไม่สำเร็จ' });
  }
});

router.put('/target', async (req, res) => {
  if (!canSetTarget(req.user.role)) return res.status(403).json({ error: 'เฉพาะผู้จัดการหรือเจ้าของร้านที่ตั้งเป้าได้' });
  const { month, amount } = req.body || {};
  if (typeof month !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
    return res.status(400).json({ error: 'เดือนไม่ถูกต้อง' });
  }
  const clear = amount === null || amount === '';
  const value = Number(amount);
  if (!clear && (!Number.isFinite(value) || value <= 0 || value > MAX_TARGET)) {
    return res.status(400).json({ error: 'เป้ายอดขายต้องเป็นตัวเลขมากกว่า 0' });
  }
  try {
    const stored = clear
      ? { amount: null, set_by: req.user.id, set_at: new Date().toISOString() }
      : { amount: Math.round(value), set_by: req.user.id, set_at: new Date().toISOString() };
    await pool.execute(
      'INSERT INTO app_settings (shop_id, `key`, value) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE value = VALUES(value)',
      [req.shopId, TARGET_KEY(month), JSON.stringify(stored)]
    );
    res.json({ success: true, data: { month, target: stored.amount } });
  } catch (err) {
    console.error('Error saving sales target:', err.message);
    res.status(500).json({ error: 'บันทึกเป้ายอดขายไม่สำเร็จ' });
  }
});

module.exports = router;
module.exports.canSeeMoney = canSeeMoney;
