// stock_imports: one row per Excel file imported on the สต๊อกรวม page, with every change it made (utils/stockImport.js).
// The quantity changes are in stock_item_movements too, like any other change; their note names the import.
async function migrateStockImports(conn) {
  await conn.query(`
    CREATE TABLE IF NOT EXISTS stock_imports (
      id INT AUTO_INCREMENT PRIMARY KEY,
      shop_id INT NOT NULL DEFAULT 1,
      user_id INT NOT NULL,
      file_name VARCHAR(200) NOT NULL DEFAULT '',
      created_items INT NOT NULL DEFAULT 0,
      updated_items INT NOT NULL DEFAULT 0,
      qty_changes INT NOT NULL DEFAULT 0,
      skipped_cells INT NOT NULL DEFAULT 0,
      changes LONGTEXT NOT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      KEY idx_stock_imports_shop (shop_id, id),
      CONSTRAINT fk_stock_imports_shop FOREIGN KEY (shop_id) REFERENCES shops(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
}

module.exports = { migrateStockImports };
