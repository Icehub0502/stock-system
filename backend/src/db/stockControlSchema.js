// Stock counts and the parts of each car (2026-12):
//   stock_takes        one counting round of a branch: a whole category ('category') or a few random items ('spot').
//                       open → submitted (counters are done) → applied (a manager confirmed, stock adjusted) / cancelled.
//   stock_take_lines   what was counted of an item (per position for left / right items). system_qty is the stock
//                       at the moment the line was saved, so applying adds counted − system_qty to the stock as it is
//                       then: parts paid out or received after an item was counted are not undone by the count.
//   job_parts           the parts a car's approved bill needs, one row per part (per position once a code is picked).
//                       source_key ties a row to its bill line by name and occurrence, because editing a bill
//                       re-creates its lines with new ids. Whether a row is covered by the stock, short (to order),
//                       or already paid out is worked out from the stock and the deductions of the job
//                       (utils/jobParts.js); only the ordering steps are stored (order_status).
//   stock_item_movements.reason 'count'  a stock change made by applying a count.
async function hasColumn(conn, table, column) {
  const [rows] = await conn.query(
    'SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ? LIMIT 1',
    [table, column]
  );
  return rows.length > 0;
}

async function migrateStockControl(conn) {
  await conn.query(`
    CREATE TABLE IF NOT EXISTS stock_takes (
      id INT AUTO_INCREMENT PRIMARY KEY,
      shop_id INT NOT NULL DEFAULT 1,
      kind ENUM('category','spot') NOT NULL DEFAULT 'category',
      category_id INT DEFAULT NULL,
      status ENUM('open','submitted','applied','cancelled') NOT NULL DEFAULT 'open',
      note VARCHAR(255) DEFAULT NULL,
      started_by INT NOT NULL,
      started_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      submitted_by INT DEFAULT NULL,
      submitted_at DATETIME DEFAULT NULL,
      closed_by INT DEFAULT NULL,
      closed_at DATETIME DEFAULT NULL,
      KEY idx_stock_takes_shop (shop_id, status),
      CONSTRAINT fk_stock_takes_shop FOREIGN KEY (shop_id) REFERENCES shops(id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  await conn.query(`
    CREATE TABLE IF NOT EXISTS stock_take_lines (
      id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      count_id INT NOT NULL,
      item_id INT NOT NULL,
      position VARCHAR(20) DEFAULT NULL,
      pos_key VARCHAR(20) NOT NULL DEFAULT '',
      counted_qty INT DEFAULT NULL,
      system_qty INT DEFAULT NULL,
      counted_by INT DEFAULT NULL,
      counted_at DATETIME DEFAULT NULL,
      applied_diff INT DEFAULT NULL,
      UNIQUE KEY uq_take_line (count_id, item_id, pos_key),
      KEY idx_take_lines_item (item_id),
      CONSTRAINT fk_take_lines_count FOREIGN KEY (count_id) REFERENCES stock_takes(id) ON DELETE CASCADE,
      CONSTRAINT fk_take_lines_item FOREIGN KEY (item_id) REFERENCES stock_items(id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await conn.query(`
    CREATE TABLE IF NOT EXISTS job_parts (
      id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      shop_id INT NOT NULL DEFAULT 1,
      job_id BIGINT UNSIGNED NOT NULL,
      source_key VARCHAR(300) NOT NULL,
      line_name VARCHAR(255) NOT NULL,
      category_id INT DEFAULT NULL,
      item_id INT DEFAULT NULL,
      position VARCHAR(20) DEFAULT NULL,
      qty INT NOT NULL DEFAULT 1,
      sort_order INT NOT NULL DEFAULT 0,
      supplier_id INT DEFAULT NULL,
      order_status ENUM('ordered','arrived','not_needed','cancelled') DEFAULT NULL,
      order_without_code TINYINT(1) NOT NULL DEFAULT 0,
      off_bill TINYINT(1) NOT NULL DEFAULT 0,
      ordered_by INT DEFAULT NULL,
      ordered_at DATETIME DEFAULT NULL,
      arrived_at DATETIME DEFAULT NULL,
      note VARCHAR(255) DEFAULT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      KEY idx_job_parts_job (job_id),
      KEY idx_job_parts_item (shop_id, item_id, position),
      KEY idx_job_parts_order (shop_id, order_status),
      CONSTRAINT fk_job_parts_shop FOREIGN KEY (shop_id) REFERENCES shops(id),
      CONSTRAINT fk_job_parts_job FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  // the bill line's place, so a part keeps its place in the list after a code is picked
  if (!(await hasColumn(conn, 'job_parts', 'sort_order'))) {
    await conn.query('ALTER TABLE job_parts ADD COLUMN sort_order INT NOT NULL DEFAULT 0 AFTER qty');
  }

  // the code picked by the system from the stock's fitments (auto_picked), and the staff member who checked it.
  // auto_tried: the system looked once; a row staff took back is never filled again by itself.
  if (!(await hasColumn(conn, 'job_parts', 'auto_tried'))) {
    await conn.query(`ALTER TABLE job_parts
      ADD COLUMN auto_tried TINYINT(1) NOT NULL DEFAULT 0,
      ADD COLUMN auto_picked TINYINT(1) NOT NULL DEFAULT 0,
      ADD COLUMN checked_at DATETIME DEFAULT NULL,
      ADD COLUMN checked_by INT DEFAULT NULL`);
  }

  // covers_key: a row holding a pair item (one code, "L/R" in its name: one piece is the left and the right) also stands
  //             for the other side's bill line, whose source_key this is.
  // with_arm:   a ball joint / bushing line of a wing arm on the same bill: it comes with the arm, nothing to pick or order
  //             (order_status 'not_needed').
  if (!(await hasColumn(conn, 'job_parts', 'covers_key'))) {
    await conn.query(`ALTER TABLE job_parts
      ADD COLUMN covers_key VARCHAR(300) DEFAULT NULL,
      ADD COLUMN with_arm TINYINT(1) NOT NULL DEFAULT 0`);
  }

  // where an item sits on the shelf (e.g. "A-3"), so a pick slip lists the parts in walking order
  if (!(await hasColumn(conn, 'stock_items', 'location'))) {
    await conn.query('ALTER TABLE stock_items ADD COLUMN location VARCHAR(30) DEFAULT NULL');
  }

  // ใบเบิกอะไหล่: the office hands the stockman a slip of the parts a car needs that are on the shelf; the stockman
  // scans the slip's QR, then each part, and every scan pays that part out to the car (a deduction with the job).
  await conn.query(`
    CREATE TABLE IF NOT EXISTS pick_slips (
      id INT AUTO_INCREMENT PRIMARY KEY,
      shop_id INT NOT NULL DEFAULT 1,
      slip_no VARCHAR(20) NOT NULL,
      job_id BIGINT UNSIGNED NOT NULL,
      status ENUM('open','partial','done','cancelled') NOT NULL DEFAULT 'open',
      issued_by INT NOT NULL,
      issued_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      closed_at DATETIME DEFAULT NULL,
      UNIQUE KEY uq_pick_slip_no (shop_id, slip_no),
      KEY idx_pick_slips_job (job_id),
      KEY idx_pick_slips_status (shop_id, status),
      CONSTRAINT fk_pick_slips_shop FOREIGN KEY (shop_id) REFERENCES shops(id),
      CONSTRAINT fk_pick_slips_job FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  await conn.query(`
    CREATE TABLE IF NOT EXISTS pick_slip_lines (
      id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      slip_id INT NOT NULL,
      job_part_id BIGINT UNSIGNED DEFAULT NULL,
      item_id INT NOT NULL,
      position VARCHAR(20) DEFAULT NULL,
      qty INT NOT NULL,
      picked_qty INT NOT NULL DEFAULT 0,
      KEY idx_pick_lines_slip (slip_id),
      CONSTRAINT fk_pick_lines_slip FOREIGN KEY (slip_id) REFERENCES pick_slips(id) ON DELETE CASCADE,
      CONSTRAINT fk_pick_lines_item FOREIGN KEY (item_id) REFERENCES stock_items(id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  // the slip a deduction was paid out on
  if (!(await hasColumn(conn, 'stock_item_movements', 'pick_slip_id'))) {
    await conn.query('ALTER TABLE stock_item_movements ADD COLUMN pick_slip_id INT DEFAULT NULL');
  }

  // what one unit of an item is, chosen by staff; NULL = read from its name (utils/stockUnit.js)
  if (!(await hasColumn(conn, 'stock_items', 'count_unit'))) {
    await conn.query("ALTER TABLE stock_items ADD COLUMN count_unit ENUM('piece','pair') DEFAULT NULL");
  }

  // ref_code: the shop's own or the supplier's reference number for an item (typed by staff, searchable)
  // supplier_id: the supplier the item is usually bought from (suppliers of the same branch; NULL = not set)
  if (!(await hasColumn(conn, 'stock_items', 'ref_code'))) {
    await conn.query(`ALTER TABLE stock_items
      ADD COLUMN ref_code VARCHAR(100) DEFAULT NULL,
      ADD COLUMN supplier_id INT DEFAULT NULL,
      ADD INDEX idx_stock_items_supplier (shop_id, supplier_id)`);
  }

  // why a car was delivered with parts of its bill never paid out of the stock (asked on delivery)
  if (!(await hasColumn(conn, 'job_status_history', 'note'))) {
    await conn.query('ALTER TABLE job_status_history ADD COLUMN note VARCHAR(255) DEFAULT NULL');
  }

  const [[reasonCol]] = await conn.query(
    `SELECT COLUMN_TYPE AS t FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = 'stock_item_movements' AND column_name = 'reason'`
  );
  if (reasonCol && !reasonCol.t.includes("'count'")) {
    await conn.query(
      "ALTER TABLE stock_item_movements MODIFY reason ENUM('create','adjust','set','receive','deduct','count') NOT NULL"
    );
  }
  // the count a 'count' movement came from
  if (!(await hasColumn(conn, 'stock_item_movements', 'stock_take_id'))) {
    await conn.query('ALTER TABLE stock_item_movements ADD COLUMN stock_take_id INT DEFAULT NULL');
  }
}

module.exports = { migrateStockControl };
