// The days the shop is open, for numbers worked out per day (averages, what must be sold per day, forecasts).
// The shop is closed on Sundays. A bill dated on a Sunday still counts in every total; only the Sunday itself is not
// counted as a day to sell on.
const CLOSED_WEEKDAYS = [0]; // 0 = Sunday

const toUtc = (s) => Date.parse(`${s}T00:00:00Z`);
const isOpenWeekday = (weekday) => !CLOSED_WEEKDAYS.includes(weekday);
const isOpenDay = (s) => isOpenWeekday(new Date(toUtc(s)).getUTCDay());

// open days from..to ('YYYY-MM-DD'), both included
function countOpenDays(from, to) {
  let n = 0;
  for (let t = toUtc(from); t <= toUtc(to); t += 86400000) {
    if (isOpenWeekday(new Date(t).getUTCDay())) n += 1;
  }
  return n;
}

// The period just before `from` to compare from..to with: the same number of open days, so a stretch with more Sundays
// in it is not compared with one that has fewer. (Monday alone is compared back to Saturday, not to a closed Sunday.)
function previousPeriod(from, to) {
  const open = Math.max(1, countOpenDays(from, to));
  const prevTo = toUtc(from) - 86400000;
  let t = prevTo;
  let n = isOpenWeekday(new Date(t).getUTCDay()) ? 1 : 0;
  while (n < open) {
    t -= 86400000;
    if (isOpenWeekday(new Date(t).getUTCDay())) n += 1;
  }
  return { from: new Date(t).toISOString().slice(0, 10), to: new Date(prevTo).toISOString().slice(0, 10) };
}

module.exports = { isOpenWeekday, isOpenDay, countOpenDays, previousPeriod };
