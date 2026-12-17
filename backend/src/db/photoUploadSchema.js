// Car photos are sent one by one while the add-queue form is still being filled in (utils/jobPhotoUploads.js).
//   job_photo_uploads   one row per photo sent. job_id is empty until the photo is attached to a job; the row is kept
//                       for a day after that, so a repeated "attach" (lost answer on a phone) is recognised.
// Rows never attached to a job (form cancelled, app closed) are removed with their files after a day.
async function migratePhotoUploads(conn) {
  await conn.query(`
    CREATE TABLE IF NOT EXISTS job_photo_uploads (
      id CHAR(36) NOT NULL PRIMARY KEY,
      shop_id INT NOT NULL DEFAULT 1,
      user_id INT NOT NULL,
      photo_url VARCHAR(255) NOT NULL,
      thumb_url VARCHAR(255) DEFAULT NULL,
      job_id BIGINT UNSIGNED DEFAULT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      KEY idx_job_photo_uploads_created (created_at),
      CONSTRAINT fk_job_photo_uploads_shop FOREIGN KEY (shop_id) REFERENCES shops(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
}

module.exports = { migratePhotoUploads };
