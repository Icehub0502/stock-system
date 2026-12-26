// The day a car came in, in the shop's time (+07:00) whatever time zone the database runs in. Not job_date: a car moved
// to another day (รถค้างส่ง) keeps the day it came in.
const cameInDaySql = (alias = 'j') =>
  `DATE(${alias}.created_at + INTERVAL (7 - ROUND(TIMESTAMPDIFF(SECOND, UTC_TIMESTAMP(), NOW()) / 3600)) HOUR)`;

const plateKey = (s) => String(s || '').replace(/[\s.-]/g, '');
const digitsOf = (s) => String(s || '').replace(/\D/g, '');

// Does a bill / case row (license_plate, phone) belong to the car in a close message? The plate decides when the message
// has one, else the phone; null when it has neither. Bot 3 drops a card whose car is not the one in the message
// (owner 2026-12-26): a message copied from the deposit day carries that day's queue number, which today may be
// another car's card.
function sameCarAsMessage(parsed, row) {
  const plate = plateKey(parsed.license_plate);
  if (plate.length >= 3) {
    const rowPlate = plateKey(row.license_plate);
    return rowPlate !== '' && plate.startsWith(rowPlate); // the message may carry the province after the plate
  }
  const phone = digitsOf(parsed.phone);
  if (phone.length >= 9) return digitsOf(row.phone) === phone;
  return null;
}

// Bot 3 finding the car in a close message when the number on the message finds no card of that car on that day:
// - a car moved to another day (owner 2026-12-18) took a new number on its new day, but the close message is often the
//   intake message of the day it came in, with its old number and date;
// - a car back on the deposit or appointment bill (owner 2026-12-26) has a card of that day under another number, but
//   the message is the deposit-day message with the deposit-day number.
// The car is found by the plate or phone in the message and a card of that day, or one that came in that day.
// Returns SQL conditions for a job `j` and a vehicle / customer (aliases given), or null when the message has neither.
function carOnDayFilter(parsed, day, { vehicle = 'v', customer = 'c' } = {}) {
  const plate = plateKey(parsed.license_plate);
  const phone = digitsOf(parsed.phone);
  const who = [];
  const whoParams = [];
  if (plate.length >= 3) {
    // the message may carry the province after the plate
    who.push(`(${vehicle}.license_plate <> '' AND ? LIKE CONCAT(REPLACE(REPLACE(REPLACE(${vehicle}.license_plate, ' ', ''), '-', ''), '.', ''), '%'))`);
    whoParams.push(plate);
  }
  if (phone.length >= 9) {
    who.push(`REPLACE(REPLACE(${customer}.phone, '-', ''), ' ', '') = ?`);
    whoParams.push(phone);
  }
  if (who.length === 0) return null;
  return {
    // a card of that day, or came in on that day and now sits on another day
    jobSql: `(j.job_date = ? OR (j.created_at >= DATE_SUB(?, INTERVAL 1 DAY) AND j.created_at < DATE_ADD(?, INTERVAL 2 DAY)
             AND ${cameInDaySql('j')} = ?))`,
    jobParams: [day, day, day, day],
    whoSql: `(${who.join(' OR ')})`,
    whoParams,
  };
}

module.exports = { cameInDaySql, carOnDayFilter, sameCarAsMessage };
