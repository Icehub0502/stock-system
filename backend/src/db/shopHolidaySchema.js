// shop_holidays: days a shop is closed besides Sundays (utils/shopDays.js). Entered by managers on the dashboard.
async function migrateShopHolidays(conn) {
  await conn.query(`
    CREATE TABLE IF NOT EXISTS shop_holidays (
      id INT AUTO_INCREMENT PRIMARY KEY,
      shop_id INT NOT NULL DEFAULT 1,
      holiday_date DATE NOT NULL,
      note VARCHAR(100) NOT NULL DEFAULT '',
      created_by INT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uq_shop_holiday (shop_id, holiday_date),
      CONSTRAINT fk_shop_holidays_shop FOREIGN KEY (shop_id) REFERENCES shops(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
}

module.exports = { migrateShopHolidays };
