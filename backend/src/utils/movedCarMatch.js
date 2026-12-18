// The day a car came in, in the shop's time (+07:00) whatever time zone the database runs in. Not job_date: a car moved
// to another day (รถค้างส่ง) keeps the day it came in.
const cameInDaySql = (alias = 'j') =>
  `DATE(${alias}.created_at + INTERVAL (7 - ROUND(TIMESTAMPDIFF(SECOND, UTC_TIMESTAMP(), NOW()) / 3600)) HOUR)`;

const plateKey = (s) => String(s || '').replace(/[\s.-]/g, '');
const digitsOf = (s) => String(s || '').replace(/\D/g, '');

// Bot 3 closing a car that was moved to another day (owner 2026-12-18): the moved car took a new queue number on its
// new day, but the close message is often the intake message of the day it came in, with its old number and date. When
// the card finds nothing, the car is found by the day it came in and the plate or phone in that message.
// Returns SQL conditions for a job `j` and a vehicle / customer (aliases given), or null when the message has neither.
function movedCarFilter(parsed, day, { vehicle = 'v', customer = 'c' } = {}) {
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
    // came in on that day and now sits on another day
    jobSql: `j.created_at >= DATE_SUB(?, INTERVAL 1 DAY) AND j.created_at < DATE_ADD(?, INTERVAL 2 DAY)
             AND ${cameInDaySql('j')} = ? AND j.job_date <> ?`,
    jobParams: [day, day, day, day],
    whoSql: `(${who.join(' OR ')})`,
    whoParams,
  };
}

module.exports = { cameInDaySql, movedCarFilter };
