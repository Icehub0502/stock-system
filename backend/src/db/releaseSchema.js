// release_acknowledgements: who has read which release note (src/data/releases.json) and when.
// One row per person per note — a person is asked once, whichever branch they are working in at the time.
// shop_id is the person's own shop (users.shop_id), so the manager's report of a branch lists its own staff.
async function migrateReleases(conn) {
  await conn.query(`
    CREATE TABLE IF NOT EXISTS release_acknowledgements (
      id INT AUTO_INCREMENT PRIMARY KEY,
      shop_id INT NOT NULL DEFAULT 1,
      user_id INT NOT NULL,
      release_id VARCHAR(20) NOT NULL,
      acknowledged_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uq_release_ack_user (user_id, release_id),
      KEY idx_release_ack_shop (shop_id, release_id),
      CONSTRAINT fk_release_acknowledgements_shop FOREIGN KEY (shop_id) REFERENCES shops(id),
      CONSTRAINT fk_release_acknowledgements_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
}

module.exports = { migrateReleases };
