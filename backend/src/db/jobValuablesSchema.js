// Valuables sign-off at car intake (routes/jobValuables.routes.js): the staff member who received the car signs that
// the customer took their valuables out, then the customer signs that the shop is not responsible for what is left.
//   job_valuables_signoffs         one row per job (a job is the car visit, whether or not it has a quotation yet).
//                                  Kept out of the jobs table: the signatures are images (base64 PNG, tens of KB each)
//                                  and the jobs list is read on every board refresh.
//   job_valuables_signoff_history  a full copy of a completed sign-off each time a manager starts it over — the
//                                  activity log does not keep images, so the signatures that were replaced live here.
const SIGNOFF_COLUMNS = `
      staff_user_id INT DEFAULT NULL,
      staff_name VARCHAR(100) DEFAULT NULL,
      staff_signature LONGTEXT DEFAULT NULL,
      staff_signed_at DATETIME DEFAULT NULL,
      customer_signature LONGTEXT DEFAULT NULL,
      customer_signed_at DATETIME DEFAULT NULL,
      customer_recorded_by INT DEFAULT NULL COMMENT 'the signed-in user who handed the screen to the customer',
      note VARCHAR(255) DEFAULT NULL`;

async function migrateJobValuables(conn) {
  await conn.query(`
    CREATE TABLE IF NOT EXISTS job_valuables_signoffs (
      id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      shop_id INT NOT NULL DEFAULT 1,
      job_id BIGINT UNSIGNED NOT NULL,${SIGNOFF_COLUMNS},
      updated_by INT DEFAULT NULL,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uq_job_valuables_job (job_id),
      KEY idx_job_valuables_shop (shop_id),
      CONSTRAINT fk_job_valuables_signoffs_shop FOREIGN KEY (shop_id) REFERENCES shops(id),
      CONSTRAINT fk_job_valuables_job FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  await conn.query(`
    CREATE TABLE IF NOT EXISTS job_valuables_signoff_history (
      id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      shop_id INT NOT NULL DEFAULT 1,
      job_id BIGINT UNSIGNED NOT NULL,${SIGNOFF_COLUMNS},
      reset_by INT DEFAULT NULL,
      reset_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      KEY idx_job_valuables_history_job (shop_id, job_id),
      CONSTRAINT fk_job_valuables_signoff_history_shop FOREIGN KEY (shop_id) REFERENCES shops(id),
      CONSTRAINT fk_job_valuables_history_job FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
}

module.exports = { migrateJobValuables };
