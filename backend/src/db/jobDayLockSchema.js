// Queue / job numbers of one shop on one day are handed out one transaction at a time (utils/jobDayLock.js).
//   job_day_locks               one row per (shop, day) that ever had a job numbered. The row holds no data: a
//                               transaction that numbers jobs locks it first, so a second one waits on this single
//                               row instead of meeting the first one half-way through the jobs indexes (the
//                               ER_LOCK_DEADLOCK seen on production on 2026-12-14).
//   jobs.idx_jobs_shop_date_queue  the queue-number lookup (shop_id + job_date) used idx_jobs_date_queue, which has no
//                               shop_id: "SELECT ... FOR UPDATE" of one branch locked the other branch's cars of the
//                               same day too, and two branches adding a car at once deadlocked.
async function indexExists(conn, table, index) {
  const [rows] = await conn.query(
    `SELECT 1 FROM information_schema.statistics
      WHERE table_schema = DATABASE() AND table_name = ? AND index_name = ? LIMIT 1`,
    [table, index]
  );
  return rows.length > 0;
}

async function migrateJobDayLocks(conn) {
  await conn.query(`
    CREATE TABLE IF NOT EXISTS job_day_locks (
      shop_id INT NOT NULL,
      job_date DATE NOT NULL,
      locked_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (shop_id, job_date),
      CONSTRAINT fk_job_day_locks_shop FOREIGN KEY (shop_id) REFERENCES shops(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  if (!(await indexExists(conn, 'jobs', 'idx_jobs_shop_date_queue'))) {
    await conn.query('ALTER TABLE jobs ADD INDEX idx_jobs_shop_date_queue (shop_id, job_date, queue_no)');
  }
}

module.exports = { migrateJobDayLocks };
