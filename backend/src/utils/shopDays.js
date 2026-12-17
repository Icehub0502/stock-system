// The days the shop is open, for numbers worked out per day (averages, what must be sold per day, forecasts).
// The shop is closed on Sundays and on the holidays its managers entered (shop_holidays). A bill dated on a closed day
// still counts in every total; only the day itself is not counted as a day to sell on.
const pool = require('../db/pool');

const CLOSED_WEEKDAYS = [0]; // 0 = Sunday
const NO_HOLIDAYS = new Set();

const toUtc = (s) => Date.parse(`${s}T00:00:00Z`);
const ymd = (t) => new Date(t).toISOString().slice(0, 10);
const isOpenWeekday = (weekday) => !CLOSED_WEEKDAYS.includes(weekday);
// holidays: Set of 'YYYY-MM-DD' (loadHolidays)
const isOpenDay = (s, holidays = NO_HOLIDAYS) => isOpenWeekday(new Date(toUtc(s)).getUTCDay()) && !holidays.has(s);

async function loadHolidays(shopId) {
  const [rows] = await pool.execute(
    "SELECT DATE_FORMAT(holiday_date, '%Y-%m-%d') AS day FROM shop_holidays WHERE shop_id = ?",
    [shopId]
  );
  return new Set(rows.map((r) => r.day));
}

// open days from..to ('YYYY-MM-DD'), both included
function countOpenDays(from, to, holidays = NO_HOLIDAYS) {
  let n = 0;
  for (let t = toUtc(from); t <= toUtc(to); t += 86400000) {
    if (isOpenDay(ymd(t), holidays)) n += 1;
  }
  return n;
}

// The period just before `from` to compare from..to with: the same number of open days, so a stretch with more closed
// days in it is not compared with one that has fewer. (Monday alone is compared back to Saturday, not to a closed Sunday.)
function previousPeriod(from, to, holidays = NO_HOLIDAYS) {
  const open = Math.max(1, countOpenDays(from, to, holidays));
  const prevTo = toUtc(from) - 86400000;
  let t = prevTo;
  let n = isOpenDay(ymd(t), holidays) ? 1 : 0;
  while (n < open) {
    t -= 86400000;
    if (isOpenDay(ymd(t), holidays)) n += 1;
  }
  return { from: ymd(t), to: ymd(prevTo) };
}

module.exports = { isOpenWeekday, isOpenDay, countOpenDays, previousPeriod, loadHolidays };
