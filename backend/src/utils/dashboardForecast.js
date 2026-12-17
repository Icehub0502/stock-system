// Forecasts on the staff dashboard (routes/dashboard.routes.js), read from what the shop already records. Nothing here
// writes.
//   monthSales: where this month's sales end, as a range
//   carsAhead:  how many cars to expect on each of the next days (appointments + walk-ins)
const pool = require('../db/pool');
const { isOpenDay } = require('./shopDays');

const HISTORY_DAYS = 56; // 8 weeks: 8 of each weekday
const MIN_HISTORY_DAYS = 14; // less than this and a forecast is a guess
const THAI_WEEKDAYS = ['อาทิตย์', 'จันทร์', 'อังคาร', 'พุธ', 'พฤหัสบดี', 'ศุกร์', 'เสาร์'];

const pad = (n) => String(n).padStart(2, '0');
const toUtc = (s) => Date.parse(`${s}T00:00:00Z`);
function addDays(s, n) {
  const d = new Date(toUtc(s) + n * 86400000);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}
const weekdayOf = (s) => new Date(toUtc(s)).getUTCDay(); // 0 = Sunday
const daysBetween = (a, b) => Math.round((toUtc(b) - toUtc(a)) / 86400000) + 1;
function lastYear(d) {
  const s2 = `${Number(d.slice(0, 4)) - 1}${d.slice(4)}`;
  return s2.endsWith('-02-29') ? `${s2.slice(0, 7)}-28` : s2;
}
function monthEndOf(d) {
  const [y, m] = d.split('-').map(Number);
  return `${d.slice(0, 7)}-${pad(new Date(Date.UTC(y, m, 0)).getUTCDate())}`;
}

// The history window before today: the last 8 weeks, or from the first day the shop has data when that is later.
// null when there is too little to go on.
function historyWindow(today, firstDay) {
  const to = addDays(today, -1);
  let from = addDays(today, -HISTORY_DAYS);
  if (firstDay && firstDay > from) from = firstDay;
  if (!firstDay || from > to || daysBetween(from, to) < MIN_HISTORY_DAYS) return null;
  return { from, to };
}

// average per weekday over the window: values Map(day → number); days with nothing count as 0, days the shop was closed
// do not count. A weekday the shop is always closed on is 0: nothing is expected on it, whatever was dated there.
function weekdayAverages(win, values, holidays) {
  const sum = Array(7).fill(0);
  const n = Array(7).fill(0);
  for (let d = win.from; d <= win.to; d = addDays(d, 1)) {
    if (!isOpenDay(d, holidays)) continue;
    const w = weekdayOf(d);
    sum[w] += values.get(d) || 0;
    n[w] += 1;
  }
  return sum.map((s, w) => (n[w] ? s / n[w] : 0));
}

// How many days of selling the last 8 weeks weigh against this month's own days: at the start of a month only they
// count, half and half once 12 days are sold. Back-tested on Sep–Nov 2026 (average miss over the month: this blend 5.6%,
// the last 8 weeks alone 5.9%, this month alone 7.4%).
const HISTORY_WEIGHT = 12;
const RANGE_Z = 1.28; // the low–high range should hold the real month-end about 8 times out of 10

// The month's end from the days sold so far. Pure, so it can be tested and back-tested.
//   dayRevenue  Map(day → revenue) covering win and the month so far (today included, as far as it has sold)
// The level of sales per day is this month's blended with the last 8 weeks', both corrected for the weekdays they are
// made of (a Saturday sells about twice a Thursday); the open days left are then expected at that level × their weekday.
function projectMonth({ today, win, dayRevenue, holidays }) {
  const avg = weekdayAverages(win, dayRevenue, holidays);
  const known = avg.filter((a) => a > 0);
  const base = known.length ? known.reduce((s, a) => s + a, 0) / known.length : 0;
  const index = (d) => (base > 0 && avg[weekdayOf(d)] > 0 ? avg[weekdayOf(d)] / base : 1);

  const todayRevenue = dayRevenue.get(today) || 0;
  let before = 0; // sold this month up to yesterday
  let doneIndex = 0;
  for (let d = `${today.slice(0, 7)}-01`; d < today; d = addDays(d, 1)) {
    before += dayRevenue.get(d) || 0;
    if (isOpenDay(d, holidays)) doneIndex += index(d);
  }
  const level = (before + HISTORY_WEIGHT * base) / (doneIndex + HISTORY_WEIGHT);

  let rest = 0;
  let restIndex = 0;
  let restDays = 0; // today counts for the part of it still to come
  for (let d = today; d <= monthEndOf(today); d = addDays(d, 1)) {
    if (!isOpenDay(d, holidays)) continue;
    const expected = level * index(d);
    const toCome = d === today ? Math.max(0, expected - todayRevenue) : expected;
    const share = expected > 0 ? toCome / expected : 0;
    rest += toCome;
    restIndex += index(d) * share;
    restDays += share;
  }

  // how far single days stray from the average of their weekday, and how unsure that leaves the level itself
  let squares = 0;
  let n = 0;
  for (let d = win.from; d <= win.to; d = addDays(d, 1)) {
    if (!isOpenDay(d, holidays)) continue;
    squares += ((dayRevenue.get(d) || 0) - avg[weekdayOf(d)]) ** 2;
    n += 1;
  }
  const variance = squares / Math.max(1, n - known.length);
  const spread = RANGE_Z * Math.sqrt(variance * (restDays + (restIndex ** 2) / (doneIndex + HISTORY_WEIGHT)));
  const sold = before + todayRevenue;
  return { amount: sold + rest, spread, sold };
}

// against the target: reach = even the low end gets there, miss = not even the high end does
function outlookOf({ amount, low, high }, target) {
  if (!target) return null;
  if (low >= target) return 'reach';
  if (high < target) return 'miss';
  return amount >= target ? 'likely' : 'possible';
}

// Where this month's sales end (projectMonth), as a range. Once there are bills for the same month a year earlier, the
// pace that month went from this day to its end is averaged in (busy and quiet seasons).
async function monthSales(shopId, today, target, holidays) {
  const [[first]] = await pool.execute('SELECT MIN(receipt_date) AS d FROM receipts WHERE shop_id = ?', [shopId]);
  const firstDay = first && first.d ? String(first.d).slice(0, 10) : null;
  const win = historyWindow(today, firstDay);
  if (!win) return null;
  const [rows] = await pool.execute(
    `SELECT DATE_FORMAT(receipt_date, '%Y-%m-%d') AS day, SUM(total_amount) AS revenue
       FROM receipts WHERE shop_id = ? AND receipt_date BETWEEN ? AND ? GROUP BY day`,
    [shopId, win.from, today]
  );
  const dayRevenue = new Map(rows.map((r) => [r.day, Number(r.revenue)]));
  const { amount: byPace, spread, sold } = projectMonth({ today, win, dayRevenue, holidays });

  // last year's same month: how its sales went on from this day to the month's end
  let byLastYear = null;
  const lyToday = lastYear(today);
  const lyStart = `${lyToday.slice(0, 7)}-01`;
  if (firstDay <= lyStart) {
    const [[ly]] = await pool.execute(
      `SELECT COALESCE(SUM(CASE WHEN receipt_date <= ? THEN total_amount ELSE 0 END), 0) AS to_day,
              COALESCE(SUM(total_amount), 0) AS whole
         FROM receipts WHERE shop_id = ? AND receipt_date BETWEEN ? AND ?`,
      [lyToday, shopId, lyStart, monthEndOf(lyToday)]
    );
    const toDay = Number(ly.to_day);
    if (toDay > 0) byLastYear = sold * (Number(ly.whole) / toDay);
  }
  const amount = Math.round(byLastYear === null ? byPace : (byPace + byLastYear) / 2);
  const range = { amount, low: Math.round(Math.max(sold, amount - spread)), high: Math.round(amount + spread) };
  return {
    ...range,
    outlook: outlookOf(range, target),
    pct_of_target: target ? Math.round((amount / target) * 1000) / 10 : null,
    gap_to_target: target ? Math.round(amount - target) : null, // + over the target, − short of it
    method: byLastYear === null ? 'pace' : 'pace_and_last_year',
    history_from: win.from,
    history_to: win.to,
  };
}

// The next `days` days from today: appointments booked for each day (appointment_log rows still standing), how many
// of them should come (the share of booked cars that came over the last 8 weeks), and the walk-ins usual for that
// weekday (queue jobs over the last 8 weeks that did not come from an appointment).
async function carsAhead(shopId, today, holidays, days = 7) {
  const end = addDays(today, days - 1);
  const [booked] = await pool.execute(
    `SELECT DATE_FORMAT(t.appointment_date, '%Y-%m-%d') AS day, COUNT(*) AS n, COALESCE(SUM(t.came), 0) AS came
       FROM (SELECT l.quotation_id, MIN(l.appointment_date) AS appointment_date,
                    MAX(EXISTS (SELECT 1 FROM jobs j WHERE j.shop_id = l.shop_id AND j.quotation_id = l.quotation_id
                                  AND j.created_at >= l.set_at)) AS came
               FROM appointment_log l
              WHERE l.shop_id = ? AND l.appointment_date BETWEEN ? AND ? AND l.end_reason IS NULL
              GROUP BY l.quotation_id) t
      GROUP BY day`,
    [shopId, today, end]
  );
  const bookedOn = new Map(booked.map((r) => [r.day, { n: Number(r.n), came: Number(r.came) }]));

  const [[first]] = await pool.execute('SELECT MIN(job_date) AS d FROM jobs WHERE shop_id = ?', [shopId]);
  const win = historyWindow(today, first && first.d ? String(first.d).slice(0, 10) : null);
  let walkIn = Array(7).fill(0);
  let showRate = null;
  if (win) {
    // a walk-in: a queue job with no appointment set for its quotation before it was opened
    const [jobs] = await pool.execute(
      `SELECT DATE_FORMAT(j.job_date, '%Y-%m-%d') AS day, COUNT(*) AS n
         FROM jobs j
        WHERE j.shop_id = ? AND j.job_date BETWEEN ? AND ?
          AND NOT EXISTS (SELECT 1 FROM appointment_log l WHERE l.shop_id = j.shop_id AND l.quotation_id = j.quotation_id
                            AND l.set_at <= j.created_at)
        GROUP BY day`,
      [shopId, win.from, win.to]
    );
    walkIn = weekdayAverages(win, new Map(jobs.map((r) => [r.day, Number(r.n)])), holidays);
    const [[rate]] = await pool.execute(
      `SELECT COUNT(*) AS due, COALESCE(SUM(t.came), 0) AS came
         FROM (SELECT l.quotation_id,
                      MAX(EXISTS (SELECT 1 FROM jobs j WHERE j.shop_id = l.shop_id AND j.quotation_id = l.quotation_id
                                    AND j.created_at >= l.set_at)) AS came
                 FROM appointment_log l
                WHERE l.shop_id = ? AND l.appointment_date BETWEEN ? AND ? AND l.end_reason IS NULL
                GROUP BY l.quotation_id) t`,
      [shopId, win.from, win.to]
    );
    // a rate from a handful of appointments says little: until 10 are due, every booked car is counted as coming
    if (Number(rate.due) >= 10) showRate = Number(rate.came) / Number(rate.due);
  }

  const out = [];
  for (let i = 0; i < days; i += 1) {
    const day = addDays(today, i);
    const b = bookedOn.get(day) || { n: 0, came: 0 };
    // today: the booked cars that already came are certain; the rest are expected at the usual rate
    const expectedBooked = b.came + (b.n - b.came) * (showRate === null ? 1 : showRate);
    const closed = !isOpenDay(day, holidays);
    const w = closed ? 0 : walkIn[weekdayOf(day)];
    out.push({
      date: day,
      weekday: THAI_WEEKDAYS[weekdayOf(day)],
      closed,
      booked: b.n,
      expected_from_booked: Math.round(expectedBooked * 10) / 10,
      expected_walk_in: Math.round(w * 10) / 10,
      expected_cars: Math.round(expectedBooked + w),
    });
  }
  return {
    days: out,
    show_rate: showRate === null ? null : Math.round(showRate * 100),
    history_from: win ? win.from : null,
    history_to: win ? win.to : null,
  };
}

module.exports = { monthSales, projectMonth, outlookOf, carsAhead, weekdayAverages, historyWindow };
