// One-at-a-time numbering of jobs per shop per day (see db/jobDayLockSchema.js).
//
// Everything that hands out a job number (generateJobNo) or a queue number for a day — the add-queue form
// (POST /api/jobs), the LINE queue bot (createQuotationFromQueue) and moving cars to another day
// (PATCH /api/jobs/move-date) — calls lockJobDay() as the FIRST locking statement of its transaction.
// The second caller then waits on this one row while holding nothing, and goes on once the first has committed.
//
// Why first: the old code locked the day's jobs with "SELECT ... FOR UPDATE" on ranges of two different indexes
// (job_no, then job_date + queue_no). Two transactions that got the gap / part of the rows each and then wanted the
// other's part deadlocked (ER_LOCK_DEADLOCK on production, 2026-12-14). A lock taken late, after other rows are
// already held, could form the same kind of cycle again.
//
// INSERT ... ON DUPLICATE KEY UPDATE takes an exclusive lock on the primary-key row straight away (a plain
// INSERT IGNORE + SELECT ... FOR UPDATE would take a shared lock first, and two shared holders both upgrading
// to exclusive is itself a deadlock).
async function lockJobDay(conn, shopId, jobDate) {
  await conn.query(
    `INSERT INTO job_day_locks (shop_id, job_date) VALUES (?, ?)
     ON DUPLICATE KEY UPDATE locked_at = CURRENT_TIMESTAMP`,
    [shopId, jobDate]
  );
}

// InnoDB rolls the whole transaction back on a deadlock, so running it again from the start is safe
// (MySQL's own advice: "try restarting transaction").
function isDeadlock(err) {
  return Boolean(err) && (err.code === 'ER_LOCK_DEADLOCK' || err.errno === 1213);
}

// short random pause before a retry, so the transaction that won has time to commit
function deadlockBackoff(attempt) {
  const ms = 20 * attempt + Math.floor(Math.random() * 40);
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

module.exports = { lockJobDay, isDeadlock, deadlockBackoff };
