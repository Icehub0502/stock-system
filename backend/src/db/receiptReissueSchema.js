// Replacement bills (November 2026): a customer whose bill from the old system was lost asks for a new one. The work
// was done and paid before this system existed, so the bill shows the real prices but must never count as a sale.
// It lives in its own tables, not in receipts, so none of the sales figures that read receipts (daily and monthly
// summaries, owner and manager statistics, payment breakdowns, the LINE bot, the car sequence number) can pick it up.
//
// receipt_reissues: one replacement bill. reissue_no is its own series (RE + date + number), apart from RC receipts.
//   issue_date is the day it was issued; original_ref says which old bill it replaces (typed freely: the old system
//   gave no data). Customer and car are required like on a receipt.
// receipt_reissue_items: its lines, with the same columns as receipt_items (warranty printed on the bill only; the
//   warranty register does not follow it, since its date is the issue date, not the day the work was done).
// Idempotent: safe to run on every start. Nothing existing is changed.

async function migrateReceiptReissues(conn) {
  await conn.query(`
    CREATE TABLE IF NOT EXISTS receipt_reissues (
      id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      shop_id INT NOT NULL DEFAULT 1,
      reissue_no VARCHAR(30) NOT NULL,
      issue_date DATE NOT NULL,
      customer_id BIGINT UNSIGNED NOT NULL,
      vehicle_id BIGINT UNSIGNED NOT NULL,
      mileage INT DEFAULT 0,
      original_ref VARCHAR(255) NOT NULL,
      remark TEXT DEFAULT NULL,
      total_amount DECIMAL(10,2) NOT NULL DEFAULT 0.00,
      created_by BIGINT UNSIGNED DEFAULT NULL,
      created_by_name VARCHAR(100) DEFAULT NULL,
      printed_at DATETIME DEFAULT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uq_reissue_shop_no (shop_id, reissue_no),
      INDEX idx_reissue_shop_date (shop_id, issue_date),
      CONSTRAINT fk_reissue_shop FOREIGN KEY (shop_id) REFERENCES shops(id),
      CONSTRAINT fk_reissue_customer FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE RESTRICT,
      CONSTRAINT fk_reissue_vehicle FOREIGN KEY (vehicle_id) REFERENCES vehicles(id) ON DELETE RESTRICT
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  await conn.query(`
    CREATE TABLE IF NOT EXISTS receipt_reissue_items (
      id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      reissue_id BIGINT UNSIGNED NOT NULL,
      service_item_id BIGINT UNSIGNED DEFAULT NULL,
      product_name_snapshot VARCHAR(255) DEFAULT NULL,
      qty INT DEFAULT 1,
      price DECIMAL(10,2) DEFAULT 0.00,
      amount DECIMAL(10,2) DEFAULT 0.00,
      warranty_name VARCHAR(255) DEFAULT NULL,
      warranty_year INT DEFAULT 0,
      warranty_month INT DEFAULT 0,
      warranty_km INT DEFAULT 0,
      CONSTRAINT fk_reissue_item_reissue FOREIGN KEY (reissue_id) REFERENCES receipt_reissues(id) ON DELETE CASCADE,
      CONSTRAINT fk_reissue_item_service FOREIGN KEY (service_item_id) REFERENCES service_items(id) ON DELETE SET NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
}

module.exports = { migrateReceiptReissues };
