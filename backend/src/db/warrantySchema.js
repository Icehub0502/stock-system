// The warranty register: a running number (SPK 123, PKS 1) for every bill that replaces a rack.
//
// warranty_numbers: one row per number, per branch. A number is taken on the job (it prints on the repair notice before
// any receipt exists) or on a receipt with no job; a job reaches its receipt through quotations.converted_receipt_id.
// A number given by mistake is voided, never reused and never deleted, so the paper trail has no holes.
//
// shops.warranty_start_no: the number a branch starts from. Empty until a manager sets it, because SPK continues from an
// Excel sheet and must not hand out 1 again. PKS starts from 1, as the owner decided (2026-11-06).
// Idempotent: safe to run on every start.

async function columnExists(conn, table, column) {
  const [rows] = await conn.query(
    'SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?',
    [table, column]
  );
  return rows.length > 0;
}

async function migrateWarrantyRegister(conn) {
  await conn.query(`
    CREATE TABLE IF NOT EXISTS warranty_numbers (
      id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      shop_id INT NOT NULL DEFAULT 1,
      warranty_no INT NOT NULL,
      job_id BIGINT UNSIGNED DEFAULT NULL,
      receipt_id BIGINT UNSIGNED DEFAULT NULL,
      created_by VARCHAR(100) DEFAULT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      voided_at DATETIME DEFAULT NULL,
      voided_by VARCHAR(100) DEFAULT NULL,
      UNIQUE KEY uq_warranty_no (shop_id, warranty_no),
      KEY idx_warranty_no_job (job_id),
      KEY idx_warranty_no_receipt (receipt_id),
      CONSTRAINT fk_warranty_no_shop FOREIGN KEY (shop_id) REFERENCES shops(id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  if (!(await columnExists(conn, 'shops', 'warranty_start_no'))) {
    await conn.query('ALTER TABLE shops ADD COLUMN warranty_start_no INT DEFAULT NULL');
    await conn.query("UPDATE shops SET warranty_start_no = 1 WHERE code = 'champpowerpks'");
  }

  // Numbers brought in from the branch's old Excel sheet carry what the sheet said (rack code, item, customer/plate,
  // note, date), since most of them belong to no job in this system. The sheet gave a few numbers to two cars; the
  // second one is kept with dup_seq 1, so a number handed out here (always dup_seq 0) is still unique.
  const sheetColumns = [
    ['dup_seq', 'TINYINT UNSIGNED NOT NULL DEFAULT 0'],
    ['rack_code', 'VARCHAR(100) DEFAULT NULL'],
    ['item_text', 'VARCHAR(255) DEFAULT NULL'],
    ['customer_text', 'VARCHAR(100) DEFAULT NULL'],
    ['note', 'VARCHAR(255) DEFAULT NULL'],
    ['sold_date', 'DATE DEFAULT NULL'],
    ['source', 'VARCHAR(20) DEFAULT NULL'],
  ];
  for (const [column, definition] of sheetColumns) {
    if (!(await columnExists(conn, 'warranty_numbers', column))) {
      await conn.query(`ALTER TABLE warranty_numbers ADD COLUMN ${column} ${definition}`);
    }
  }
  const [keyColumns] = await conn.query(
    `SELECT COLUMN_NAME FROM information_schema.STATISTICS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'warranty_numbers' AND INDEX_NAME = 'uq_warranty_no'`
  );
  if (!keyColumns.some((row) => row.COLUMN_NAME === 'dup_seq')) {
    await conn.query(
      `ALTER TABLE warranty_numbers DROP INDEX uq_warranty_no, ADD UNIQUE KEY uq_warranty_no (shop_id, warranty_no, dup_seq)`
    );
  }
}

module.exports = { migrateWarrantyRegister };
