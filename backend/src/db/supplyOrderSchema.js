// Orders for things the shop itself uses (paper, cleaning, gloves...), not stock parts (routes/supplyOrders.routes.js,
// LINE bot 4: routes/lineWebhookBot4.routes.js).
//   supply_orders            one PO. All of a day's orders of a branch go on one PO until somebody signs it; an order
//                            after that opens a new PO. Never deleted: a PO that will not be bought is 'rejected'.
//                            status: pending (waiting for signatures) → approved (2 signatures) → ordered → received,
//                            or rejected at any step before received.
//   supply_order_items       the lines: what, how many, unit, price per unit, and who asked for it (LINE name or user).
//   supply_order_approvals   one signature per manager per PO (2 different people approve it). Removed when a manager
//                            reopens a signed PO to change it — the activity log keeps who signed and when.
async function migrateSupplyOrders(conn) {
  await conn.query(`
    CREATE TABLE IF NOT EXISTS supply_orders (
      id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      shop_id INT NOT NULL DEFAULT 1,
      po_no VARCHAR(20) NOT NULL,
      order_date DATE NOT NULL,
      status ENUM('pending','approved','ordered','received','rejected') NOT NULL DEFAULT 'pending',
      reject_reason VARCHAR(255) DEFAULT NULL,
      rejected_by INT DEFAULT NULL,
      rejected_at DATETIME DEFAULT NULL,
      approved_at DATETIME DEFAULT NULL,
      ordered_by INT DEFAULT NULL,
      ordered_at DATETIME DEFAULT NULL,
      received_by INT DEFAULT NULL,
      received_at DATETIME DEFAULT NULL,
      note VARCHAR(255) DEFAULT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uq_supply_orders_no (shop_id, po_no),
      KEY idx_supply_orders_date (shop_id, order_date),
      KEY idx_supply_orders_status (shop_id, status),
      CONSTRAINT fk_supply_orders_shop FOREIGN KEY (shop_id) REFERENCES shops(id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  await conn.query(`
    CREATE TABLE IF NOT EXISTS supply_order_items (
      id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      shop_id INT NOT NULL DEFAULT 1,
      order_id BIGINT UNSIGNED NOT NULL,
      name VARCHAR(150) NOT NULL,
      qty DECIMAL(10,2) NOT NULL,
      unit VARCHAR(30) DEFAULT NULL,
      unit_price DECIMAL(12,2) NOT NULL,
      requested_by VARCHAR(100) DEFAULT NULL,
      requested_user_id INT DEFAULT NULL COMMENT 'set when ordered on the web',
      source ENUM('line','web') NOT NULL DEFAULT 'web',
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      KEY idx_supply_order_items_order (order_id),
      KEY idx_supply_order_items_name (shop_id, name),
      CONSTRAINT fk_supply_order_items_shop FOREIGN KEY (shop_id) REFERENCES shops(id),
      CONSTRAINT fk_supply_order_items_order FOREIGN KEY (order_id) REFERENCES supply_orders(id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  await conn.query(`
    CREATE TABLE IF NOT EXISTS supply_order_approvals (
      id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      shop_id INT NOT NULL DEFAULT 1,
      order_id BIGINT UNSIGNED NOT NULL,
      user_id INT NOT NULL,
      user_name VARCHAR(100) NOT NULL,
      user_role VARCHAR(20) NOT NULL,
      signature LONGTEXT NOT NULL,
      signed_at DATETIME NOT NULL,
      UNIQUE KEY uq_supply_order_approvals_user (order_id, user_id),
      CONSTRAINT fk_supply_order_approvals_shop FOREIGN KEY (shop_id) REFERENCES shops(id),
      CONSTRAINT fk_supply_order_approvals_order FOREIGN KEY (order_id) REFERENCES supply_orders(id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
}

module.exports = { migrateSupplyOrders };
