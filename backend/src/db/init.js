const mysql = require('mysql2/promise');
const bcrypt = require('bcryptjs');
require('dotenv').config();

const DB_HOST = process.env.DB_HOST || 'localhost';
const DB_PORT = process.env.DB_PORT || 3306;
const DB_USER = process.env.DB_USER || 'root';
const DB_PASSWORD = process.env.DB_PASSWORD || '';
const DB_NAME = process.env.DB_NAME || 'stock_system';

// ===== เพิ่ม Pool =====
const pool = mysql.createPool({
  host: DB_HOST,
  port: DB_PORT,
  user: DB_USER,
  password: DB_PASSWORD,
  database: DB_NAME,
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0
});

// error code ที่หมายถึง "คอลัมน์/ดัชนี/FK นี้มีอยู่แล้ว" — เกิดขึ้นได้ปกติเมื่อรัน
// migration ซ้ำทุกครั้งที่บูต (ตารางถูกสร้างไปแล้วจากการบูตครั้งก่อน) ปลอดภัยที่จะข้าม
// error code อื่น (เช่น สิทธิ์ไม่พอ, disk เต็ม, lock timeout) ต้องโยนต่อ ไม่ให้เงียบหาย
const IGNORABLE_ALTER_ERROR_CODES = new Set([
  'ER_DUP_FIELDNAME',          // ADD COLUMN ที่มีอยู่แล้ว
  'ER_DUP_KEYNAME',            // ADD INDEX/KEY ที่มีอยู่แล้ว
  'ER_DUP_KEY',                // ADD INDEX/UNIQUE ที่ชนกับ index เดิม
  'ER_FK_DUP_NAME',            // ADD CONSTRAINT (FOREIGN KEY) ที่มีอยู่แล้ว
  'ER_CANT_DROP_FIELD_OR_KEY', // DROP COLUMN ที่ถูกลบไปแล้ว (รันซ้ำทุกครั้งที่บูต)
]);

async function columnExists(conn, table, column) {
  const [rows] = await conn.query(
    'SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?',
    [table, column]
  );
  return rows.length > 0;
}

function ignoreIfAlreadyApplied(err) {
  if (IGNORABLE_ALTER_ERROR_CODES.has(err.code)) return;
  // error จริง (ไม่ใช่แค่ "มีอยู่แล้ว") — log แล้วโยนต่อให้บูตล้มเหลว แทนที่จะเงียบไป
  console.error('[init-db] Migration ALTER failed:', err.message);
  throw err;
}

async function initDatabase() {
  const rootConn = await mysql.createConnection({
    host: DB_HOST,
    port: DB_PORT,
    user: DB_USER,
    password: DB_PASSWORD
  });

  await rootConn.query(
    `CREATE DATABASE IF NOT EXISTS \`${DB_NAME}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`
  );

  await rootConn.end();

  const conn = await mysql.createConnection({
    host: DB_HOST,
    port: DB_PORT,
    user: DB_USER,
    password: DB_PASSWORD,
    database: DB_NAME
  });

  await conn.query(`
    CREATE TABLE IF NOT EXISTS users (
      id INT AUTO_INCREMENT PRIMARY KEY,
      username VARCHAR(100) UNIQUE NOT NULL,
      password_hash VARCHAR(255) NOT NULL,
      full_name VARCHAR(255),
      role ENUM('office','technician') NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await conn.query(`
    CREATE TABLE IF NOT EXISTS racks (
      id INT AUTO_INCREMENT PRIMARY KEY,
      model_code VARCHAR(100) UNIQUE NOT NULL,
      name VARCHAR(255) NOT NULL,
      stock_qty INT NOT NULL DEFAULT 0,
      min_stock INT NOT NULL DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await conn.query(`
    CREATE TABLE IF NOT EXISTS receipt_sessions (
      id INT AUTO_INCREMENT PRIMARY KEY,
      invoice_no VARCHAR(100) NOT NULL,
      user_id INT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT fk_receipt_session_user FOREIGN KEY (user_id) REFERENCES users(id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await conn.query(`
    CREATE TABLE IF NOT EXISTS wing_arms (
      id INT AUTO_INCREMENT PRIMARY KEY,
      sku VARCHAR(100) UNIQUE NOT NULL,
      name VARCHAR(255) NOT NULL,
      position ENUM('upper','lower') NOT NULL DEFAULT 'lower',
      axle ENUM('front','rear') NOT NULL DEFAULT 'front',
      side ENUM('left','right') NOT NULL,
      stock_qty INT NOT NULL DEFAULT 0,
      min_stock INT NOT NULL DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await conn.query(`
    CREATE TABLE IF NOT EXISTS transactions (
      id INT AUTO_INCREMENT PRIMARY KEY,
      rack_id INT DEFAULT NULL,
      wing_arm_id INT DEFAULT NULL,
      type ENUM('IN','OUT') NOT NULL,
      qty INT NOT NULL,
      user_id INT NOT NULL,
      note VARCHAR(255),
      receipt_session_id INT DEFAULT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT fk_tx_rack FOREIGN KEY (rack_id) REFERENCES racks(id) ON DELETE CASCADE,
      CONSTRAINT fk_tx_wing_arm FOREIGN KEY (wing_arm_id) REFERENCES wing_arms(id) ON DELETE CASCADE,
      CONSTRAINT fk_tx_user FOREIGN KEY (user_id) REFERENCES users(id),
      CONSTRAINT fk_tx_receipt_session FOREIGN KEY (receipt_session_id) REFERENCES receipt_sessions(id) ON DELETE SET NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await conn.query(`
    CREATE TABLE IF NOT EXISTS customers (
      id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      customer_code VARCHAR(20) UNIQUE NOT NULL COMMENT 'CM-0001',
      customer_name VARCHAR(255) NOT NULL,
      phone VARCHAR(30) DEFAULT NULL,
      line_id VARCHAR(100) DEFAULT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await conn.query(`
    CREATE TABLE IF NOT EXISTS quotations (
      id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      quotation_no VARCHAR(20) UNIQUE NOT NULL COMMENT 'IV260630001',
      quotation_date DATE NOT NULL,
      customer_id BIGINT UNSIGNED NOT NULL,
      car_brand VARCHAR(100),
      car_model VARCHAR(100),
      car_color VARCHAR(50),
      license_plate VARCHAR(50),
      product_summary TEXT,
      total_amount DECIMAL(12,2) NOT NULL DEFAULT 0,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      CONSTRAINT fk_quotation_customer FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE RESTRICT
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await conn.query(`
    CREATE TABLE IF NOT EXISTS products (
      id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      category VARCHAR(100) DEFAULT NULL,
      parts VARCHAR(100) NOT NULL,
      description TEXT NOT NULL,
      brand VARCHAR(100) DEFAULT NULL,
      price DECIMAL(10,2) DEFAULT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await conn.query(`
    ALTER TABLE products
    MODIFY COLUMN id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT
  `).catch(ignoreIfAlreadyApplied);

  // category ไม่เคยถูกเขียน/อ่านจริงในโค้ด (POST /product-costs ไม่ส่งค่านี้เลย —
  // หน้าเว็บคำนวณหมวดหมู่จาก description แบบ dynamic ผ่าน detectCategory() แทน)
  // แต่ตอนสร้างตารางครั้งแรกตั้งเป็น NOT NULL ไว้ ทำให้ INSERT พังด้วย
  // ER_NO_DEFAULT_FOR_FIELD ทุกครั้งที่เพิ่มอะไหล่ใหม่ — ผ่อนเป็น nullable ให้ตรงกับ
  // การใช้งานจริง (เหมือน brand/price ที่ nullable อยู่แล้ว)
  await conn.query(`
    ALTER TABLE products
    MODIFY COLUMN category VARCHAR(100) DEFAULT NULL
  `).catch(ignoreIfAlreadyApplied);

  await conn.query(`
    CREATE TABLE IF NOT EXISTS quotation_items (
      id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      quotation_id BIGINT UNSIGNED NOT NULL,
      product_id BIGINT UNSIGNED,
      product_name VARCHAR(255) NOT NULL,
      quantity INT NOT NULL DEFAULT 1,
      unit_price DECIMAL(12, 2) NOT NULL,
      CONSTRAINT fk_quotation_item FOREIGN KEY (quotation_id) REFERENCES quotations(id) ON DELETE CASCADE,
      CONSTRAINT fk_product_item FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE SET NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  // เจ้าของร้านยืนยันว่าบิลที่ออกจริงไม่มี Vat 7% เลย — ลบคอลัมน์ที่คำนวณอัตโนมัติ
  // (GENERATED ALWAYS AS quantity * unit_price * 0.07) ออก เพราะไม่เคยถูกใช้แสดงผล
  // หรือรวมเป็นยอดใด ๆ ที่ลูกค้าเห็นอยู่แล้ว (ตรวจสอบแล้วว่าไม่มี route/หน้าไหนอ่านค่านี้
  // ไปคำนวณยอดรวม) ใช้ DROP COLUMN แบบ idempotent — ถ้าคอลัมน์ถูกลบไปแล้วจากการบูต
  // ครั้งก่อน MySQL จะโยน ER_CANT_DROP_FIELD_OR_KEY ซึ่งถูกดักไว้ใน ignoreIfAlreadyApplied
  await conn.query(`
    ALTER TABLE quotation_items
    DROP COLUMN vat
  `).catch(ignoreIfAlreadyApplied);

  // Mirrors receipt_items' warranty columns so a quotation can carry the
  // same warranty info as a receipt (picked from the same service_items
  // catalog) — these get copied onto the receipt_items row created when a
  // quotation is approved, same as picking the item directly on a receipt.
  await conn.query(`
    ALTER TABLE quotation_items
    ADD COLUMN warranty_name VARCHAR(255) DEFAULT NULL,
    ADD COLUMN warranty_year INT DEFAULT 0,
    ADD COLUMN warranty_month INT DEFAULT 0,
    ADD COLUMN warranty_km INT DEFAULT 0
  `).catch(ignoreIfAlreadyApplied);

  await conn.query(`
    CREATE TABLE IF NOT EXISTS vehicles (
      id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      customer_id BIGINT UNSIGNED NOT NULL,
      brand VARCHAR(100) NOT NULL,
      model VARCHAR(100) NOT NULL,
      color VARCHAR(50) DEFAULT NULL,
      license_plate VARCHAR(50) DEFAULT NULL,
      mileage INT DEFAULT 0,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      CONSTRAINT fk_vehicle_customer FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  // จังหวัดของทะเบียน — เลขทะเบียนซ้ำกันได้ถ้าคนละจังหวัด (ไม่บังคับกรอก; รถเดิมที่ยังไม่มี
  // จังหวัดถือว่าตรงกับทุกจังหวัดจนกว่าจะกรอก — ดู findVehicle ใน AddJobModal.jsx)
  await conn.query(`
    ALTER TABLE vehicles
    ADD COLUMN province VARCHAR(50) DEFAULT NULL
  `).catch(ignoreIfAlreadyApplied);

  // ปีรถ — เสริม ไม่บังคับกรอก (ระบบจับคู่อะไหล่ตามรุ่นจะข้ามการกรองปีถ้าไม่มีค่านี้
  // แทนที่จะบล็อก) เพิ่มเพื่อรองรับระบบจับคู่แร็ค/ปีกนกตามรุ่น+ช่วงปีที่ทำตอนอนุมัติ
  // ใบเสนอราคา (ดู rack_fitments/wing_arm_fitments ด้านล่าง)
  await conn.query(`
    ALTER TABLE vehicles
    ADD COLUMN year INT DEFAULT NULL
  `).catch(ignoreIfAlreadyApplied);

  await conn.query(`
    CREATE TABLE IF NOT EXISTS warranties (
      id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      warranty_name VARCHAR(255) NOT NULL,
      warranty_year INT DEFAULT 0,
      warranty_month INT DEFAULT 0,
      warranty_km INT DEFAULT 0,
      is_active TINYINT(1) DEFAULT 1
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await conn.query(`
    CREATE TABLE IF NOT EXISTS service_items (
      id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      category VARCHAR(100) NOT NULL,
      product_name VARCHAR(255) NOT NULL,
      warranty_id BIGINT UNSIGNED DEFAULT NULL,
      is_active TINYINT(1) DEFAULT 1,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT fk_service_warranty FOREIGN KEY (warranty_id) REFERENCES warranties(id) ON DELETE SET NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  // Product "sets" (e.g. "ชุดโปรช่วงล่าง"): a service_items row flagged
  // is_set=1 carries one combined price for the whole set; its parts list
  // lives in service_item_components and is only used client-side to
  // expand the set into separate line items when picked on a receipt.
  await conn.query(`
    ALTER TABLE service_items
    ADD COLUMN is_set TINYINT(1) NOT NULL DEFAULT 0,
    ADD COLUMN set_price DECIMAL(10,2) DEFAULT NULL
  `).catch(ignoreIfAlreadyApplied);

  // The picture of the part on the repair worksheet (a key of frontend/src/utils/partImages.js, or 'none'). NULL: the
  // picture is guessed from the item name. Set by managers on the sale / service items page (2026-12-08).
  await conn.query('ALTER TABLE service_items ADD COLUMN part_type VARCHAR(50) DEFAULT NULL').catch(ignoreIfAlreadyApplied);

  await conn.query(`
    CREATE TABLE IF NOT EXISTS service_item_components (
      id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      service_item_id BIGINT UNSIGNED NOT NULL,
      component_name VARCHAR(255) NOT NULL,
      default_qty INT NOT NULL DEFAULT 1,
      sort_order INT NOT NULL DEFAULT 0,
      CONSTRAINT fk_set_component_item FOREIGN KEY (service_item_id) REFERENCES service_items(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await conn.query(`
    CREATE TABLE IF NOT EXISTS receipts (
      id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      receipt_no VARCHAR(30) NOT NULL UNIQUE,
      receipt_date DATE NOT NULL,
      customer_id BIGINT UNSIGNED NOT NULL,
      vehicle_id BIGINT UNSIGNED NOT NULL,
      mileage INT DEFAULT 0,
      remark TEXT DEFAULT NULL,
      payment_method VARCHAR(50) DEFAULT NULL,
      technician_name VARCHAR(100) DEFAULT NULL,
      total_amount DECIMAL(10,2) NOT NULL DEFAULT 0.00,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      CONSTRAINT fk_receipt_customer FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE RESTRICT,
      CONSTRAINT fk_receipt_vehicle FOREIGN KEY (vehicle_id) REFERENCES vehicles(id) ON DELETE RESTRICT
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await conn.query(`
    ALTER TABLE receipts
    ADD COLUMN payment_method VARCHAR(50) DEFAULT NULL,
    ADD COLUMN technician_name VARCHAR(100) DEFAULT NULL
  `).catch(ignoreIfAlreadyApplied);

  await conn.query(`
    ALTER TABLE receipts
    ADD COLUMN printed_at TIMESTAMP NULL DEFAULT NULL
  `).catch(ignoreIfAlreadyApplied);

  // Mirrors quotations.customer_signature — either captured directly on a
  // walk-in receipt, or copied over automatically when an approved
  // quotation (which already has one) is converted.
  await conn.query(`
    ALTER TABLE receipts
    ADD COLUMN customer_signature LONGTEXT DEFAULT NULL
  `).catch(ignoreIfAlreadyApplied);

  // Mirrors quotations.deposit_amount/deposit_date — receipts เก็บ snapshot
  // ของฟิลด์ที่ลูกค้าเห็น (เหมือน remark/mileage/payment_method ด้านบน) แทนการ
  // join กลับไปที่ quotations เดิม ค่าจะถูกคัดลอกมาตอนใบเสนอราคาถูกอนุมัติ
  await conn.query(`
    ALTER TABLE receipts
    ADD COLUMN deposit_amount DECIMAL(10,2) NULL,
    ADD COLUMN deposit_date DATE NULL
  `).catch(ignoreIfAlreadyApplied);

  // Quotation approval workflow: pending -> approved (auto-converted to a
  // receipt) or scheduled (customer asked to come back on scheduled_date).
  // Added via ALTER (not the CREATE TABLE above) because vehicles/receipts
  // must already exist for the FKs, and this runs on every boot against a
  // possibly-already-created table from before this feature existed.
  await conn.query(`
    ALTER TABLE quotations
    ADD COLUMN vehicle_id BIGINT UNSIGNED DEFAULT NULL,
    ADD COLUMN mileage INT DEFAULT 0,
    ADD COLUMN remark TEXT DEFAULT NULL,
    ADD COLUMN status ENUM('pending','approved','scheduled') NOT NULL DEFAULT 'pending',
    ADD COLUMN scheduled_date DATE DEFAULT NULL,
    ADD COLUMN converted_receipt_id BIGINT UNSIGNED DEFAULT NULL,
    ADD CONSTRAINT fk_quotation_vehicle FOREIGN KEY (vehicle_id) REFERENCES vehicles(id) ON DELETE SET NULL,
    ADD CONSTRAINT fk_quotation_receipt FOREIGN KEY (converted_receipt_id) REFERENCES receipts(id) ON DELETE SET NULL
  `).catch(ignoreIfAlreadyApplied);

  // queue_no: a hand-entered job/queue number (replaces showing the auto
  // customer_code in the printed header — staff track their own numbering).
  // symptom: the customer's reported issue with the vehicle, captured before
  // quoting repairs.
  await conn.query(`
    ALTER TABLE quotations
    ADD COLUMN queue_no VARCHAR(50) DEFAULT NULL,
    ADD COLUMN symptom TEXT DEFAULT NULL
  `).catch(ignoreIfAlreadyApplied);

  // customer_signature: a base64 PNG data URI captured on the shop's
  // tablet/phone — stored as-is (no file-upload pipeline in this app yet,
  // and a hand-drawn signature is only a few KB). Carried over onto the
  // receipt created when the quotation is approved, so it doesn't need to
  // be captured twice.
  await conn.query(`
    ALTER TABLE quotations
    ADD COLUMN customer_signature LONGTEXT DEFAULT NULL
  `).catch(ignoreIfAlreadyApplied);

  // เพิ่มค่า 'no_date' + 'declined' ให้ status — เคยมี MODIFY COLUMN ตรงนี้ 2 ครั้ง
  // ประกาศ ENUM แค่ ('pending','approved','scheduled','no_date','declined') ตรงๆ
  // ซึ่งกลายเป็นบั๊กซ้ำสองรอบแล้ว (ครั้งแรก: รันซ้ำทุกบูตแล้ว truncate แถวที่เป็น
  // 'declined' ที่เพิ่งมีจริง — แก้โดยรวมเป็นก้อนเดียว แต่ยังไม่ได้ป้องกันรอบต่อไป;
  // ครั้งที่สอง 22 ส.ค. 69: พอเพิ่ม 'parts_ready' ในการ์ด quote_draft/มัดจำ
  // (promoteDraftToQuotation) แล้วมีแถวจริงเป็น 'parts_ready' MODIFY สองก้อนนี้ที่
  // ยัง MODIFY กลับไปเป็น ENUM แคบแบบเดิมทุกบูต ก็ไป truncate แถวนั้นซ้ำ ทำให้
  // production ขึ้น 502 ค้าง restart loop ทั้งวัน) — บทเรียนคือ MODIFY COLUMN บน
  // ENUM ต้องมีแค่ "ก้อนเดียวที่ประกาศชุดค่าสุดท้ายจริง" เท่านั้นในทั้งไฟล์ ห้ามมี
  // ก้อนเก่าที่ประกาศ ENUM แคบกว่าหลงเหลือให้รันซ้ำอีกเด็ดขาด จึงลบทั้งสองก้อนทิ้ง
  // (ปลอดภัย — ฐานข้อมูลใหม่ล้วนก็กระโดดจาก ENUM เดิมตอน CREATE TABLE ไปเป็นชุด
  // ค่าสุดท้ายที่ก้อน MODIFY แบบมีการ์ดด้านล่าง (ค้นหา 'parts_ready') ได้ในทีเดียว)

  // Mirrors receipts.printed_at — lets the list show a persisted "พิมพ์แล้ว"
  // state per quotation instead of forgetting as soon as the modal closes.
  await conn.query(`
    ALTER TABLE quotations
    ADD COLUMN printed_at TIMESTAMP NULL DEFAULT NULL
  `).catch(ignoreIfAlreadyApplied);

  // requested_queue_no: เลขคิวที่พนักงาน "พิมพ์มาจริง" ก่อนถูกเปลี่ยนอัตโนมัติ (ดู
  // createQuotationFromQueue ใน lineWebhook.routes.js) — เกิดเมื่อเลขคิวชนกับของ
  // ลูกค้าคนอื่นในวันเดียวกัน ระบบจะเปลี่ยน queue_no จริงให้เป็นเลขถัดไปที่ว่าง แต่
  // เก็บเลขเดิมที่พิมพ์มาไว้ที่นี่ด้วย เพื่อให้ลูกค้าคนเดิมพิมพ์เลขคิวเดิมซ้ำอีกครั้ง
  // (หมายถึง "แก้ไขใบเดิม") ยังจับคู่กับใบที่ถูกเปลี่ยนเลขไปแล้วได้ถูกต้อง แทนที่จะ
  // เปิดใบใหม่ซ้อน
  await conn.query(`
    ALTER TABLE quotations
    ADD COLUMN requested_queue_no VARCHAR(50) DEFAULT NULL
  `).catch(ignoreIfAlreadyApplied);

  // closed_at: ตราเวลาที่บิลนี้ "ปิด" แล้ว (ลูกค้าชำระเงินเสร็จผ่านเทมเพลตไลน์ ดู
  // createQuotationFromQueue ใน lineWebhook.routes.js) — ไม่ใช้ status ENUM ใหม่
  // (status ยังเป็น 'approved' เหมือนบิลอนุมัติทั่วไปที่ยังไม่ปิด) เพราะ closed_at
  // เป็นแค่ "ล็อกไม่ให้ merge/ชนคิวอีก" ไม่ใช่สถานะงานที่ต้องแสดงแยกในหน้าเว็บ บิลที่
  // ปิดแล้วจะไม่ถูกจับคู่เป็นใบเดิมอีก (กันแก้ไขบิลที่จบงานไปแล้ว) และเลขคิวของมันจะ
  // ถูกปล่อยว่างให้ลูกค้าคนใหม่ใช้ได้ (ดู takenByOther/existing lookup queries)
  await conn.query(`
    ALTER TABLE quotations
    ADD COLUMN closed_at TIMESTAMP NULL DEFAULT NULL
  `).catch(ignoreIfAlreadyApplied);

  // deposit_amount/deposit_date: เงินมัดจำที่ลูกค้าวางไว้ตอนเปิดใบเสนอราคา (ก่อนงาน
  // เสร็จจริง) และวันที่วางมัดจำ — ไม่บังคับกรอก (NULL ได้) เพราะใบเสนอราคาส่วนใหญ่
  // ไม่มีมัดจำ ค่าจะถูกคัดลอกไปที่ receipts ตอนอนุมัติ เหมือนกับ remark/mileage/
  // payment_method ที่ทำอยู่แล้ว (ดู quotations.routes.js และ lineWebhook.routes.js)
  await conn.query(`
    ALTER TABLE quotations
    ADD COLUMN deposit_amount DECIMAL(10,2) NULL,
    ADD COLUMN deposit_date DATE NULL
  `).catch(ignoreIfAlreadyApplied);

  await conn.query(`
    CREATE TABLE IF NOT EXISTS receipt_items (
      id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      receipt_id BIGINT UNSIGNED NOT NULL,
      service_item_id BIGINT UNSIGNED DEFAULT NULL,
      product_name_snapshot VARCHAR(255) DEFAULT NULL,
      qty INT DEFAULT 1,
      price DECIMAL(10,2) DEFAULT 0.00,
      amount DECIMAL(10,2) DEFAULT 0.00,
      warranty_name VARCHAR(255) DEFAULT NULL,
      warranty_year INT DEFAULT 0,
      warranty_month INT DEFAULT 0,
      warranty_km INT DEFAULT 0,
      CONSTRAINT fk_receipt_item_receipt FOREIGN KEY (receipt_id) REFERENCES receipts(id) ON DELETE CASCADE,
      CONSTRAINT fk_receipt_item_service FOREIGN KEY (service_item_id) REFERENCES service_items(id) ON DELETE SET NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  // The physical "ใบแจ้งซ่อม" checklist form (fixed sections/sub-items, not
  // a variable line-item list like receipts/quotations) — stored as one
  // JSON blob since the shape is owned and rendered entirely by the
  // frontend; the backend just persists and returns it opaquely.
  await conn.query(`
    CREATE TABLE IF NOT EXISTS repair_notices (
      id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      code VARCHAR(20) NOT NULL,
      customer_id BIGINT UNSIGNED DEFAULT NULL,
      vehicle_id BIGINT UNSIGNED DEFAULT NULL,
      quotation_id BIGINT UNSIGNED DEFAULT NULL,
      notice_date DATE NOT NULL,
      checklist JSON NOT NULL,
      checked_by VARCHAR(100) DEFAULT NULL,
      repaired_by VARCHAR(100) DEFAULT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      CONSTRAINT fk_repair_notice_customer FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE SET NULL,
      CONSTRAINT fk_repair_notice_vehicle FOREIGN KEY (vehicle_id) REFERENCES vehicles(id) ON DELETE SET NULL,
      CONSTRAINT fk_repair_notice_quotation FOREIGN KEY (quotation_id) REFERENCES quotations(id) ON DELETE SET NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  // repair_notices.code (RN-####) ไม่มี UNIQUE constraint มาตั้งแต่แรก ต่างจาก
  // quotation_no/receipt_no/customer_code ที่มี — เพิ่มไว้เป็นตัวกันสำรองระดับ DB
  // ถ้า generateRepairNoticeCode/generateCode (ที่ล็อกด้วย FOR UPDATE ในทรานแซกชัน
  // อยู่แล้ว) มีช่องโหว่หลุดออกมาได้บ้าง จะได้ error ที่ ER_DUP_ENTRY ชัดเจนแทนที่จะ
  // ปล่อยให้เอกสาร 2 ใบใช้เลขเดียวกันเงียบ ๆ
  // (skipped once the table is per shop: tenantSchema.js replaces this key with (shop_id, code), and adding
  //  the old single-shop key back on every start would stop a second shop from using the same code)
  if (!(await columnExists(conn, 'repair_notices', 'shop_id'))) {
    await conn.query(`
      ALTER TABLE repair_notices
      ADD UNIQUE KEY uk_repair_notices_code (code)
    `).catch(ignoreIfAlreadyApplied);
  }

  // เคลม (claim) — บันทึกอิสระ ไม่ผูกกับใบเสร็จ/ใบเสนอราคาเดิม (เจ้าของร้านยืนยันแล้ว
  // ว่าไม่ต้องอ้างอิงบิลเก่า แค่เก็บว่าลูกค้า/รถคันไหนมาเคลม อาการอะไร เปลี่ยนอะไหล่
  // อะไรไปบ้าง) — customer_id/vehicle_id เป็น RESTRICT ไม่ใช่ CASCADE/SET NULL เหมือน
  // repair_notices เพราะถ้าลบลูกค้า/รถทิ้งไม่ควรทำให้ประวัติเคลมหายไปเงียบ ๆ ไม่มี
  // status/workflow ตามที่เจ้าของร้านสั่ง — เก็บไว้เป็นประวัติเฉย ๆ
  await conn.query(`
    CREATE TABLE IF NOT EXISTS claims (
      id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      claim_no VARCHAR(30) NOT NULL UNIQUE,
      customer_id BIGINT UNSIGNED NOT NULL,
      vehicle_id BIGINT UNSIGNED NOT NULL,
      claim_date DATE NOT NULL,
      symptom TEXT,
      remark TEXT,
      created_by INT DEFAULT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      CONSTRAINT fk_claim_customer FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE RESTRICT,
      CONSTRAINT fk_claim_vehicle FOREIGN KEY (vehicle_id) REFERENCES vehicles(id) ON DELETE RESTRICT,
      CONSTRAINT fk_claim_user FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  // อะไหล่ที่เปลี่ยนระหว่างเคลม — ไม่ผูก FK ไปที่ service_items เพราะบางครั้งพนักงาน
  // พิมพ์ชื่ออะไหล่เองสด ๆ ไม่มีในแคตตาล็อก (เหมือน quotation_items/receipt_items
  // ที่เก็บ product_name ตรง ๆ ไม่ใช่แค่ product_id) unit_price อนุญาตให้เป็น 0 ได้
  // เพราะของเคลมบางชิ้นเปลี่ยนให้ฟรีตามประกัน
  await conn.query(`
    CREATE TABLE IF NOT EXISTS claim_items (
      id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      claim_id BIGINT UNSIGNED NOT NULL,
      product_name VARCHAR(255) NOT NULL,
      quantity INT NOT NULL DEFAULT 1,
      unit_price DECIMAL(12, 2) NOT NULL DEFAULT 0,
      CONSTRAINT fk_claim_item_claim FOREIGN KEY (claim_id) REFERENCES claims(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  // ดัชนีเสริมประสิทธิภาพ query ที่ใช้บ่อย — ไม่ใช่ constraint ใหม่ ไม่กระทบข้อมูลเดิม
  // customers.phone: ใช้กับ WHERE phone = ? ใน LINE webhook (ดู lineWebhook.routes.js)
  await conn.query(`
    ALTER TABLE customers
    ADD INDEX idx_customers_phone (phone)
  `).catch(ignoreIfAlreadyApplied);
  // บิลที่ลูกค้าจ่ายหลายช่องทาง (เช่น เงินสด + บัตรเครดิต) — เก็บเฉพาะบิลที่จ่าย ≥ 2 ช่องทาง
  // บิลช่องทางเดียวใช้ receipts.payment_method ตามเดิม (ดู applyReceiptSplits)
  await conn.query(`
    CREATE TABLE IF NOT EXISTS receipt_payments (
      id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      receipt_id BIGINT UNSIGNED NOT NULL,
      method VARCHAR(50) NOT NULL,
      amount DECIMAL(10,2) NOT NULL,
      UNIQUE KEY uq_receipt_payment_method (receipt_id, method),
      CONSTRAINT fk_receipt_payment_receipt FOREIGN KEY (receipt_id) REFERENCES receipts(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);


  // receipts.receipt_date: ใช้กับ WHERE r.receipt_date = ? (ดู receipts.routes.js)
  await conn.query(`
    ALTER TABLE receipts
    ADD INDEX idx_receipts_receipt_date (receipt_date)
  `).catch(ignoreIfAlreadyApplied);

  // quotations(customer_id, queue_no, quotation_date): รองรับการค้นหาใบเสนอราคา
  // เดิมของลูกค้าคนเดียวกัน+เลขคิวเดียวกันใน createQuotationFromQueue (LINE bot)
  await conn.query(`
    ALTER TABLE quotations
    ADD INDEX idx_quotations_customer_queue_date (customer_id, queue_no, quotation_date)
  `).catch(ignoreIfAlreadyApplied);

  // เก็บ message id ของ LINE ที่ประมวลผลแล้ว (กันสร้างใบเสนอราคาซ้ำตอน LINE ส่ง
  // webhook ซ้ำ/retry) ลงฐานข้อมูลแทนหน่วยความจำล้วน (Set/Map เดิมใน
  // lineWebhook.routes.js) — เดิมข้อมูลนี้หายทุกครั้งที่ PM2 restart/deploy ทำให้
  // ข้อความที่เคยประมวลผลไปแล้วกลับถูกสร้างใบเสนอราคาซ้ำได้ถ้า LINE retry มาหลัง
  // restart พอดี quotation_id/quotation_no/customer_id/vehicle_id/was_new_* ถูก
  // เติมทีหลังเฉพาะข้อความที่ "เปิดใบใหม่" เท่านั้น (ดู trackMessageQuotation) ใช้
  // ตอนจัดการ unsend — ข้อความอื่นแถวนี้จะมีแค่ message_id เก็บไว้เฉย ๆ
  await conn.query(`
    CREATE TABLE IF NOT EXISTS processed_line_messages (
      id INT AUTO_INCREMENT PRIMARY KEY,
      message_id VARCHAR(64) NOT NULL UNIQUE,
      quotation_id BIGINT UNSIGNED NULL,
      quotation_no VARCHAR(20) NULL,
      customer_id BIGINT UNSIGNED NULL,
      vehicle_id BIGINT UNSIGNED NULL,
      was_new_customer TINYINT(1) DEFAULT 0,
      was_new_vehicle TINYINT(1) DEFAULT 0,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  // เก็บค่า config ทั่วไปแบบ key-value สำหรับ LINE bot เช่น group id ที่จะใช้ push
  // ข้อความเชิงรุก (proactive) หา — บันทึกอัตโนมัติครั้งแรกที่มีข้อความจากกลุ่มนั้น
  // เข้ามา (ดู lineWebhook.routes.js) ไม่ต้องตั้งค่าเอง ใช้ตารางแยกแทนเพิ่มคอลัมน์
  // แคตตาล็อกราคาอะไหล่ตามยี่ห้อ+รุ่นรถ สำหรับฟีเจอร์เสนอราคา — เลือก
  // ยี่ห้อ → รุ่น → อะไหล่ แล้วราคาเด้งขึ้นมาเอง (ดู quotePartPrices.routes.js)
  // แยกจากตาราง products เดิม (ต้นทุนภายใน ไม่มีคอลัมน์รุ่นรถ) โดยตั้งใจ กัน
  // ปนกับข้อมูลต้นทุนที่มีอยู่แล้ว image_data เก็บเป็น base64 data URI ตรงๆ
  // แบบเดียวกับ customer_signature (ระบบนี้ยังไม่มี file-upload pipeline)
  await conn.query(`
    CREATE TABLE IF NOT EXISTS quote_part_prices (
      id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      brand VARCHAR(100) NOT NULL,
      model VARCHAR(100) NOT NULL,
      part_name VARCHAR(255) NOT NULL,
      description VARCHAR(500) DEFAULT NULL,
      price DECIMAL(10,2) NOT NULL DEFAULT 0,
      image_data LONGTEXT DEFAULT NULL,
      is_active TINYINT(1) NOT NULL DEFAULT 1,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_quote_part_brand_model (brand, model)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  // uniq_quote_part กัน import_quote_parts_for_all_models.js สร้างแถวซ้ำถ้ารันซ้ำ
  // (ใช้ INSERT IGNORE ยึดคีย์นี้) — ปลอดภัยที่จะรันซ้ำทุกครั้งที่บูตแบบ
  // ignoreIfAlreadyApplied เพราะถ้ามีข้อมูลซ้ำอยู่ก่อนแล้ว (ไม่ควรมี แต่กันไว้)
  // จะได้ error คนละแบบ (ER_DUP_ENTRY) ซึ่งไม่ควรเงียบไว้ ต้องแก้ข้อมูลก่อน
  // (skipped once the table is per shop — see the note at uk_repair_notices_code)
  if (!(await columnExists(conn, 'quote_part_prices', 'shop_id'))) {
    await conn.query(`
      ALTER TABLE quote_part_prices
      ADD UNIQUE KEY uniq_quote_part (brand, model, part_name)
    `).catch(ignoreIfAlreadyApplied);
  }

  // needs_price: แถวที่ import_quote_parts_for_all_models.js สร้างให้อัตโนมัติ
  // ทุกรุ่นรถ (ราคาเริ่มต้น 0 เพราะไม่มีราคาจริงในไฟล์ต้นทาง) ใช้ flag นี้เตือน
  // หน้าคีออส/หน้าจัดการไม่ให้เผลอเสนอราคา 0 บาทให้ลูกค้าจริงก่อนแก้ราคา — แถวที่
  // ออฟฟิศพิมพ์ราคาเองจากหน้าเว็บ (POST /quote-parts ปกติ) จะไม่ติด flag นี้
  await conn.query(`
    ALTER TABLE quote_part_prices
    ADD COLUMN needs_price TINYINT(1) NOT NULL DEFAULT 0
  `).catch(ignoreIfAlreadyApplied);

  // category: หมวดหมู่อะไหล่ (เช่น "1. โช้คอัพ + อุปกรณ์โช้ค") จาก
  // suspension_parts_seed.json — ใช้ทำตัวกรองหมวดหมู่ในหน้าคีออสตอนเลือกอะไหล่
  // (ยังไม่มีตอนสร้างตารางครั้งแรก ต้อง backfill ย้อนหลังด้วย
  // backend/scripts/backfill_part_categories.js สำหรับแถวที่ import ไปแล้ว)
  await conn.query(`
    ALTER TABLE quote_part_prices
    ADD COLUMN category VARCHAR(150) DEFAULT NULL
  `).catch(ignoreIfAlreadyApplied);

  // idx_quote_part_part_name: UNIQUE KEY (brand, model, part_name) ที่มีอยู่แล้ว
  // ใช้กับคำค้น "WHERE part_name = ?" เดี่ยวๆ ไม่ได้ (part_name ไม่ใช่คอลัมน์แรก
  // ของ index) ทำให้ import_part_images.js/backfill_part_categories.js (รันทีละ
  // part_name ข้ามทุกรุ่นรถ) ต้อง full scan ทั้งตารางทุกครั้ง ช้ามากเมื่อมี ~7 หมื่นแถว
  await conn.query(`
    ALTER TABLE quote_part_prices
    ADD INDEX idx_quote_part_part_name (part_name)
  `).catch(ignoreIfAlreadyApplied);

  // แคตตาล็อกอ้างอิงยี่ห้อ+รุ่นรถมาตรฐาน (นำเข้าจากไฟล์ Excel ที่เจ้าของร้าน
  // เตรียมมา — ดู backend/scripts/import_vehicle_models.js) ใช้เป็นตัวเลือก
  // ยี่ห้อ/รุ่นในหน้าเสนอราคา (ทั้งตอนเลือกยี่ห้อ→รุ่นในหน้าคีออส และตอนกรอกราคา
  // อะไหล่ในหน้าจัดการ) แทนการพิมพ์เอง กันข้อความยี่ห้อ/รุ่นสะกดไม่ตรงกันระหว่าง
  // สองหน้า ซึ่งจะทำให้ค้นหาราคาอะไหล่ไม่เจอ — ตารางนี้เป็นข้อมูลอ้างอิงล้วนๆ
  // ไม่ผูก FK กับ quote_part_prices (ซึ่งเก็บ brand/model เป็น snapshot ข้อความ
  // ธรรมดา ไม่ใช่ FK) เพราะราคาที่กรอกไปแล้วต้องไม่หายไปแม้จะแก้/ลบรายการอ้างอิงนี้
  await conn.query(`
    CREATE TABLE IF NOT EXISTS vehicle_models (
      id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      brand VARCHAR(100) NOT NULL,
      model VARCHAR(150) NOT NULL,
      year_range VARCHAR(50) DEFAULT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uniq_vehicle_model (brand, model, year_range),
      INDEX idx_vehicle_model_brand (brand)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  // staff_signature/staff_name: ลายเซ็นฝั่ง "ผู้เสนอราคา" (พนักงาน) คู่กับ
  // customer_signature ที่มีอยู่แล้ว (ลายเซ็นลูกค้า) — เก็บเป็น base64 PNG
  // data URI แบบเดียวกัน วาดสดผ่าน SignatureModal ตัวเดิม
  await conn.query(`
    ALTER TABLE quotations
    ADD COLUMN staff_signature LONGTEXT DEFAULT NULL,
    ADD COLUMN staff_name VARCHAR(100) DEFAULT NULL
  `).catch(ignoreIfAlreadyApplied);

  // ช่องทางที่ลูกค้าเจอร้าน (Google Map/Facebook/เพื่อนแนะนำ/อื่นๆ — ดู PATCH
  // /customers/:id/found-via) เก็บไว้ประกอบการตัดสินใจยิงโฆษณา — found_via เป็นค่า
  // คงที่จากชุดตัวเลือกที่กำหนดไว้ (ดู FOUND_VIA_VALUES ใน customers.routes.js) ไม่ใช่
  // ข้อความอิสระ เพื่อให้สรุปสถิติ (หน้า CustomerChannelPage.jsx) จัดกลุ่มได้ถูกต้อง —
  // found_via_note เก็บรายละเอียดเพิ่มเติมเฉพาะตอนเลือก "อื่นๆ ระบุ" เท่านั้น
  await conn.query(`
    ALTER TABLE customers
    ADD COLUMN found_via VARCHAR(50) DEFAULT NULL,
    ADD COLUMN found_via_note TEXT DEFAULT NULL
  `).catch(ignoreIfAlreadyApplied);

  // เหตุผลที่ลูกค้าไม่ได้ทำ (กด "ลูกค้าไม่ได้ทำ" — ดู PATCH /quotations/:id/decline) —
  // decline_reason เป็นค่าคงที่จากชุดตัวเลือกที่กำหนดไว้ (ดู DECLINE_REASONS ใน
  // quotations.routes.js) ไม่ใช่ข้อความอิสระ เพื่อให้สรุปสถิติ (หน้า
  // DeclinedSummaryPage.jsx) จัดกลุ่มได้ถูกต้อง — decline_note เก็บรายละเอียดเพิ่มเติม
  // เฉพาะตอนเลือกเหตุผล "อื่นๆ ระบุ" เท่านั้น
  await conn.query(`
    ALTER TABLE quotations
    ADD COLUMN decline_reason VARCHAR(50) DEFAULT NULL,
    ADD COLUMN decline_note TEXT DEFAULT NULL
  `).catch(ignoreIfAlreadyApplied);

  // 'parts_ready': ลูกค้ามัดจำรออะไหล่เข้า (status='no_date' เดิม ยังไม่รู้วันแน่นอน)
  // แล้วอะไหล่มาถึงร้าน — ออฟฟิศโทรแจ้งลูกค้าแล้ว แต่ลูกค้ายังไม่ได้ยืนยันวันที่จะ
  // เข้ามาทำจริง (ถ้ายืนยันแล้วค่อยตั้ง scheduled_date ผ่าน /schedule ตามปกติ ซึ่ง
  // จะเปลี่ยน status เป็น 'scheduled' ไปเลย) แยกจาก 'no_date' เพื่อให้หน้านัดหมาย
  // (AppointmentsPage.jsx) แสดง 3 กลุ่มชัดเจน: รอของ/โทรแจ้งแล้ว/มีวันนัดแล้ว
  //
  // เช็คก่อนว่ามี 'parts_ready' ในนิยามคอลัมน์อยู่แล้วหรือยัง แทนที่จะรัน MODIFY
  // COLUMN แบบ .catch(ignoreIfAlreadyApplied) เหมือนคอลัมน์อื่น ๆ — เพราะ MODIFY
  // COLUMN บน ENUM ทำให้ MySQL re-validate ข้อมูลทุกแถวในตารางใหม่ทุกครั้งที่รันคำสั่ง
  // นี้ (ไม่ใช่แค่ครั้งแรก) ถ้ามีแถวไหนมีค่า status ที่ไม่ตรงกับ ENUM พอดี (เช่น
  // ค่าว่างที่หลุดมาจากบั๊กเก่า/การเขียนข้อมูลผิดพลาดที่ไหนสักที่) จะทำให้ ALTER
  // ล้มเหลวด้วย error "Data truncated" ทุกครั้งที่บูต เซิร์ฟเวอร์รันไม่ขึ้นเลย (เกิด
  // เหตุการณ์นี้จริงบนโปรดักชัน 22 ส.ค. 69 — ทั้งที่ตอน deploy ครั้งแรกผ่านฉลุย)
  const [[statusColumnInfo]] = await conn.query(`
    SELECT COLUMN_TYPE FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'quotations' AND COLUMN_NAME = 'status'
  `);
  if (statusColumnInfo && !statusColumnInfo.COLUMN_TYPE.includes("'parts_ready'")) {
    await conn.query(`
      ALTER TABLE quotations
      MODIFY COLUMN status ENUM('pending','approved','scheduled','no_date','declined','parts_ready') NOT NULL DEFAULT 'pending'
    `).catch(ignoreIfAlreadyApplied);
  }

  // ในตารางอื่นเพราะเป็น config ระดับระบบ ไม่ผูกกับ entity ไหนโดยเฉพาะ
  await conn.query(`
    CREATE TABLE IF NOT EXISTS app_settings (
      \`key\` VARCHAR(100) PRIMARY KEY,
      value TEXT,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  // bill_date: วันที่ของบิลรับสินค้า แยกจาก created_at (เวลาที่กดคีย์เข้าระบบจริง) —
  // พนักงานลืมคีย์บิลแล้วมาคีย์ย้อนหลังได้ โดยเลือกวันที่ของบิลเอง (ดู
  // TechnicianScanPage.jsx) วันที่นี้มีผลกับ "วันของบิล" อย่างเดียว ไม่ย้อนวันที่ของ
  // ประวัติรับเข้าสต็อก (transactions.created_at) ซึ่งยังเป็นเวลาจริงที่สแกนเสมอ —
  // เจ้าของร้านเลือกแบบนี้เพื่อให้ยังตรวจสอบย้อนหลังได้ว่าคีย์เข้าระบบจริงตอนไหน
  // แถวเก่าที่มีอยู่ก่อนหน้า backfill ให้เท่ากับวันของ created_at (ดู UPDATE ด้านล่าง)
  await conn.query(`
    ALTER TABLE receipt_sessions
    ADD COLUMN bill_date DATE DEFAULT NULL
  `).catch(ignoreIfAlreadyApplied);

  await conn.query(`
    UPDATE receipt_sessions SET bill_date = DATE(created_at) WHERE bill_date IS NULL
  `);

  // vehicle_model: บันทึกอัตโนมัติตอนตัดสต๊อก (ดู StockDeductionPage.jsx +
  // vehicleModelFromName.js) ว่าอะไหล่ชิ้นนี้ถูกจ่ายออกไปใช้กับรถรุ่นไหน — ดึงจากชื่อ
  // รายการอะไหล่เอง (ชื่อระบุรุ่นรถอยู่แล้ว เช่น "แร็ค CHEVROLET AVEO ปี 2007-2013")
  // ไม่ให้พนักงานพิมพ์ซ้ำ ใช้สรุปรายงานว่าควรสต๊อกอะไหล่ของรถรุ่นไหนเป็นพิเศษ (ดู
  // GET /transactions/usage-report) เจ้าของร้านเลือกไม่รวม racks/wing_arms เป็นตาราง
  // เดียว เพราะมี QR code พิมพ์ติดชั้นวางจริงอยู่แล้วที่อ้างอิง endpoint เดิม — เชื่อม
  // สองระบบผ่าน transactions ที่ทั้งคู่บันทึกร่วมกันอยู่แล้ว (rack_id/wing_arm_id
  // แบบ nullable คู่ขนาน) แทน — vehicle_brand เป็นคอลัมน์ที่เคยออกแบบไว้ตอนแรกให้
  // พนักงานเลือกยี่ห้อเองแยกต่างหาก แต่เปลี่ยนใจใช้ชื่อรายการอัตโนมัติทั้งหมดแทน จึง
  // เหลือเป็นคอลัมน์ที่ไม่มีโค้ดไหนเขียนอีกแล้ว (ไม่ลบ — ข้อมูล/schema ที่ deploy ไป
  // แล้วไม่ควรย้อนแก้โดยไม่จำเป็น)
  await conn.query(`
    ALTER TABLE transactions
    ADD COLUMN vehicle_brand VARCHAR(100) DEFAULT NULL,
    ADD COLUMN vehicle_model VARCHAR(150) DEFAULT NULL
  `).catch(ignoreIfAlreadyApplied);

  // ── ระบบคิวรับรถ (subdomain queue.champ-powerspk.com) ──
  // jobs = งานรับรถ 1 คัน ต่อ 1 แถว แยกจาก quotations เพราะรถที่เข้ามาแล้ว "ยังไม่
  // เสนอราคา" (เพิ่งรับเข้า/กำลังตรวจเช็ค) ต้องมีคิวและกินช่องยกได้ก่อน — ใบเสนอราคา
  // ค่อยผูกทีหลังตอนตรวจเช็คเสร็จผ่าน quotation_id (NULL ได้) วิธีนี้ไม่ต้องแตะ
  // schema/สถานะของ quotations เดิมที่ระบบสต๊อก+บอทไลน์ใช้อยู่เลย
  //
  // status เก็บเป็น VARCHAR ไม่ใช่ ENUM — ต่างจาก quotations.status ที่เป็น ENUM
  // เพราะการเพิ่ม/แก้สถานะงานหน้าร้านมีแนวโน้มเปลี่ยนบ่อยกว่า และ ENUM ต้อง MODIFY
  // COLUMN ทุกครั้งที่เพิ่มค่า ซึ่งเคยทำให้บูตพังมาแล้ว (ดูคอมเมนต์ยาวที่
  // quotations.status ด้านบน) ค่าที่ยอมรับตรวจที่ชั้น API แทน (utils/jobStatusFlow.js)
  await conn.query(`
    CREATE TABLE IF NOT EXISTS jobs (
      id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      job_no VARCHAR(20) NOT NULL UNIQUE COMMENT 'JB-260820-001',
      queue_no VARCHAR(20) DEFAULT NULL COMMENT 'เลขคิวของวัน รันอัตโนมัติ แก้เองได้',
      job_date DATE NOT NULL COMMENT 'วันที่รับรถ (คีย์ย้อนหลังได้)',
      customer_id BIGINT UNSIGNED DEFAULT NULL,
      vehicle_id BIGINT UNSIGNED DEFAULT NULL,
      quotation_id BIGINT UNSIGNED DEFAULT NULL COMMENT 'ผูกตอนเสนอราคา',
      mileage_in INT DEFAULT NULL,
      symptom TEXT DEFAULT NULL COMMENT 'อาการที่ลูกค้าแจ้ง',
      status VARCHAR(20) NOT NULL DEFAULT 'received',
      bay VARCHAR(20) DEFAULT NULL COMMENT 'ช่องยก H1-H11 / ตั้งศูนย์',
      technician VARCHAR(100) DEFAULT NULL,
      est_minutes INT DEFAULT NULL COMMENT 'เวลาซ่อมโดยประมาณ (นาที)',
      note TEXT DEFAULT NULL,
      received_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      closed_at DATETIME DEFAULT NULL COMMENT 'ส่งรถ/เอารถลงแล้ว',
      created_by INT DEFAULT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      CONSTRAINT fk_job_customer FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE SET NULL,
      CONSTRAINT fk_job_vehicle FOREIGN KEY (vehicle_id) REFERENCES vehicles(id) ON DELETE SET NULL,
      CONSTRAINT fk_job_quotation FOREIGN KEY (quotation_id) REFERENCES quotations(id) ON DELETE SET NULL,
      CONSTRAINT fk_job_user FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL,
      KEY idx_jobs_date_queue (job_date, queue_no),
      KEY idx_jobs_status (status),
      KEY idx_jobs_bay (bay),
      KEY idx_jobs_quotation (quotation_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  // ใบแจ้งซ่อมแบบใหม่ (RepairWorksheetPrintModal.jsx) ไม่มีแถวของตัวเองใน DB เลย —
  // พิมพ์ตรงจากรายการในใบเสนอราคาทันที ไม่บันทึกอะไร (ดูคอมเมนต์ในไฟล์นั้น) เพราะงั้น
  // สถานะ "พิมพ์แล้วหรือยัง" ที่จะโชว์ในหน้ารายการงานวันนี้ (JobBoardPage.jsx) ต้องเก็บ
  // ไว้ที่ jobs ตรงๆ แทน (มิเรอร์ pattern เดียวกับ receipts.printed_at/
  // quotations.printed_at — ดูคอมเมนต์จุดนั้น)
  await conn.query(`
    ALTER TABLE jobs
    ADD COLUMN repair_notice_printed_at TIMESTAMP NULL DEFAULT NULL
  `).catch(ignoreIfAlreadyApplied);

  // กำหนดรับรถโดยประมาณ — พนักงานตั้งเองได้จากหน้า "รถที่ยังไม่ได้ส่งรถ" (ดู
  // GET /jobs/pending-delivery) ไม่ผูกกับ quotations.scheduled_date (อันนั้นคือวันนัด
  // ที่ลูกค้าจะ "เอารถมา" ก่อนเริ่มงาน) เพราะฟิลด์นี้คือวันที่คาดว่าจะ "ส่งรถคืน" หลัง
  // รับรถเข้ามาแล้ว คนละความหมาย คนละช่วงเวลากันเลย
  await conn.query(`
    ALTER TABLE jobs
    ADD COLUMN expected_pickup_date DATE NULL DEFAULT NULL
  `).catch(ignoreIfAlreadyApplied);

  // รายชื่อช่าง — ใช้เติม dropdown "มอบหมายให้ช่าง" ที่การ์ดงาน (JobBoardPage.jsx)
  // แทนที่ dropdown ช่องยกเดิม (เจ้าของร้านสั่งตัดออก ไม่ได้ใช้ประโยชน์) เพิ่มชื่อใหม่
  // ได้เองจากหน้าเว็บเมื่อรับช่างเข้าใหม่ — ไม่ผูกกับ users (บัญชีล็อกอิน) เพราะช่าง
  // ส่วนใหญ่ไม่มีบัญชีของตัวเอง แค่เป็นชื่อให้เลือกมอบหมายงานเฉย ๆ
  await conn.query(`
    CREATE TABLE IF NOT EXISTS technicians (
      id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      name VARCHAR(100) NOT NULL UNIQUE,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  for (const name of ['เอ็ม', 'ไทด์', 'ปอนด์', 'เจย์', 'ไป่', 'ต๊อด', 'ควา']) {
    await conn.query('INSERT IGNORE INTO technicians (name) VALUES (?)', [name]);
  }

  // เหตุผลที่ลูกค้าไม่ได้ทำ — ย้ายจากลิสต์ตายตัวในโค้ด (เคยซ้ำกันอยู่ 2 ที่ ทั้ง
  // frontend/src/utils/declineReasons.js และ DECLINE_REASON_VALUES ใน
  // quotations.routes.js) มาเป็นตารางที่เจ้าของร้านแก้ไขได้จากหน้าตั้งค่าแทน — เหมือน
  // technicians เป๊ะ ๆ (ลิสต์เล็ก ๆ ที่เจ้าของร้านดูแลเอง ไม่ผูก FK กับ quotations
  // เพราะ decline_reason แค่เก็บ id เป็น string ไว้เทียบ ลบเหตุผลทิ้งไปแล้วแถวเก่าจะ
  // ตกไปกอง "อื่นๆ" ในหน้าสรุปเฉย ๆ ไม่พังอะไร)
  await conn.query(`
    CREATE TABLE IF NOT EXISTS decline_reasons (
      id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      label VARCHAR(100) NOT NULL UNIQUE,
      sort_order INT NOT NULL DEFAULT 0,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  const DEFAULT_DECLINE_REASONS = [
    ['ราคาสูงไป', 1, 'price_high'],
    ['งบไม่พอ', 2, 'budget'],
    ['ขอใบเสนอราคา', 3, 'quote_only'],
    ['นำรถมาทำวันอื่น', 4, 'other_day'],
  ];
  for (const [label, sortOrder] of DEFAULT_DECLINE_REASONS) {
    await conn.query('INSERT IGNORE INTO decline_reasons (label, sort_order) VALUES (?, ?)', [label, sortOrder]);
  }
  // ย้ายข้อมูลเก่า: quotations.decline_reason เดิมเก็บ slug คงที่ ('price_high' ฯลฯ)
  // ตอนนี้เปลี่ยนไปเก็บ id ของ decline_reasons แทน (ยกเว้น 'other' ที่ยังเป็นค่าคงที่
  // เหมือนเดิมเพราะต้องมี decline_note คู่กันเสมอ) — รันซ้ำได้ทุกครั้งที่บูตอย่างปลอดภัย
  // เพราะหลังย้ายรอบแรกแล้วจะไม่มีแถวไหนตรงกับ slug เก่าอีก (WHERE ไม่เจอแถว = no-op)
  for (const [label, , oldSlug] of DEFAULT_DECLINE_REASONS) {
    await conn.query(
      'UPDATE quotations SET decline_reason = (SELECT id FROM decline_reasons WHERE label = ?) WHERE decline_reason = ?',
      [label, oldSlug]
    );
  }

  // ประวัติการเปลี่ยนสถานะ — เก็บทุกครั้งที่เปลี่ยน ใครเปลี่ยน เมื่อไหร่ ใช้ดูย้อนหลัง
  // ว่ารถคันนี้ค้างอยู่ขั้นไหนนานเกินไป และคำนวณเวลาที่ใช้ซ่อมจริงต่อคัน
  await conn.query(`
    CREATE TABLE IF NOT EXISTS job_status_history (
      id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      job_id BIGINT UNSIGNED NOT NULL,
      status VARCHAR(20) NOT NULL,
      changed_by INT DEFAULT NULL,
      changed_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT fk_job_history_job FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE,
      CONSTRAINT fk_job_history_user FOREIGN KEY (changed_by) REFERENCES users(id) ON DELETE SET NULL,
      KEY idx_job_history_job (job_id, changed_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  // รูปรถตอนรับเข้าคิว — ถ่าย/เลือกได้หลายรูป จัดลำดับได้ (sort_order) รูปแรก
  // (sort_order=0) ใช้เป็นรูปหน้าปกแสดงในการ์ดที่หน้ารายการงานวันนี้ เก็บเป็น
  // base64 data URI ตรงๆ เหมือน customers/quotations.customer_signature และ
  // quote_part_prices.image_data — ระบบนี้ไม่มี file-upload pipeline แยกต่างหาก
  // (ดู utils/resizeImage.js ฝั่งหน้าเว็บที่ย่อรูปก่อนส่งมาเก็บ กัน DB บวม)
  await conn.query(`
    CREATE TABLE IF NOT EXISTS job_photos (
      id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      job_id BIGINT UNSIGNED NOT NULL,
      photo_data LONGTEXT NOT NULL,
      sort_order INT NOT NULL DEFAULT 0,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT fk_job_photo_job FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE,
      KEY idx_job_photo_job (job_id, sort_order)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  // photo_type: แยก "รูปรถตอนรับเข้าคิว" (intake — เดิม เก็บครั้งเดียวตอนสร้างงาน)
  // ออกจาก "รูปอะไหล่ของใหม่ก่อนใส่" (part — เพิ่ม/ลบ/จัดลำดับได้ตลอดหลังอนุมัติ
  // ให้ลูกค้าดูว่าเปลี่ยนอะไหล่ของจริงตามที่เสนอราคาไว้ ดู POST/DELETE
  // /jobs/:id/part-photos) ใช้ ADD COLUMN ธรรมดา (ไม่ใช่ MODIFY COLUMN บน ENUM ที่
  // มีอยู่แล้ว) เพื่อไม่ให้ซ้ำรอยบั๊กเดิม (ดูคอมเมนต์ยาวที่ ALTER TABLE quotations
  // ด้านบน — MODIFY COLUMN บน ENUM ที่มีข้อมูลจริงอยู่แล้ว re-validate ทุกแถวใหม่
  // ทุกครั้งที่รัน อันตรายกว่า ADD COLUMN ที่พอมีคอลัมน์แล้วจะ error แบบ "มีอยู่แล้ว"
  // เฉย ๆ ที่ ignoreIfAlreadyApplied ดักได้ปลอดภัย)
  await conn.query(`
    ALTER TABLE job_photos
    ADD COLUMN photo_type ENUM('intake','part') NOT NULL DEFAULT 'intake'
  `).catch(ignoreIfAlreadyApplied);

  // photo_thumb_data: รูปย่อจริง ๆ (ไม่ใช่รูปเต็มขนาด 1280px ที่ใช้พิมพ์/ดูรายละเอียด)
  // สำหรับ subquery "photo_thumb" ใน GET /jobs ที่ดึงมาโชว์บนการ์ดรายการงานวันนี้
  // ทุกงานในวันนั้น — พบว่าเดิมใช้ photo_data (รูปเต็ม ~650-800KB ต่อรูป) เป็น thumb
  // ตรง ๆ ทำให้โหลดหน้าคิววันนี้หนักหลาย MB ทุกครั้ง (เจ้าของร้านแจ้งเว็บช้า) รูปเก่าที่
  // ยังไม่มี thumb จะ fallback ไปใช้ photo_data เหมือนเดิมใน query (ดู jobs.routes.js)
  // ไม่ต้อง backfill ย้อนหลัง เพราะงานปิดหมุนเวียนทุกวันอยู่แล้ว
  await conn.query(`
    ALTER TABLE job_photos
    ADD COLUMN photo_thumb_data LONGTEXT DEFAULT NULL
  `).catch(ignoreIfAlreadyApplied);

  // purged_at: the photo's file was removed after the keep period (utils/photoRetention.js). The row stays, so a job
  // still says how many photos it had; every list of photos leaves these rows out.
  await conn.query(`
    ALTER TABLE job_photos
    ADD COLUMN purged_at DATETIME DEFAULT NULL
  `).catch(ignoreIfAlreadyApplied);
  await conn.query('ALTER TABLE job_photos ADD KEY idx_job_photo_created (created_at)').catch(ignoreIfAlreadyApplied);

  // quote_draft: ร่างรายการ/ราคา/ลายเซ็นก่อนตัดสินใจ (อนุมัติ/นัดวันมาทำ/ไม่ทำ) —
  // ยังไม่ใช่ใบเสนอราคาจริง เก็บเป็น JSON บนงานเอง กันไม่ให้ทุกครั้งที่พนักงานติ๊ก
  // เลือกอะไหล่ในหน้ารายละเอียดงานสร้างแถวจริงใน quotations ทันที (เจ้าของร้านขอ —
  // เห็นว่ารกพื้นที่ถ้ายังไม่ตัดสินใจอะไรเลย) โครงสร้าง: { items:[{product_name,
  // quantity,unit_price}], remark, deposit_amount, deposit_date,
  // customer_signature, staff_signature, staff_name } — ถูกเคลียร์ทิ้งเมื่อ
  // "โปรโมท" กลายเป็นใบเสนอราคาจริงแล้ว (ดู POST /jobs/:id/quotation/* ใน
  // jobs.routes.js)
  await conn.query(`
    ALTER TABLE jobs
    ADD COLUMN quote_draft JSON DEFAULT NULL
  `).catch(ignoreIfAlreadyApplied);

  // เลขคันสะสมทั้งชีวิตร้าน (car_sequence_no) — ร้านเปิดมาก่อนระบบนี้จะมีอยู่ เคยทำรถ
  // ไปแล้วเป็นพันคันโดยไม่มีข้อมูลอยู่ในระบบเลย เจ้าของร้านกำหนดว่าบิลแรกที่อนุมัติ
  // "วันนี้" (วันที่ไมเกรชันนี้รันจริงครั้งแรก) ต้องได้เลข 1396 พอดี ส่วนบิลเก่าทั้งหมด
  // ที่มีอยู่แล้วในระบบ (ก่อนวันนี้) ให้นับถอยหลังจาก 1395 ลงไปเรื่อย ๆ ตามลำดับวันที่ใน
  // บิล (เก่าสุดได้เลขน้อยสุด) — WHERE car_sequence_no IS NULL กันรันซ้ำทุกครั้งที่บูต
  // ไม่กระทบบิลที่เคยได้เลขไปแล้ว ไปข้างหน้าเลขนี้ได้จาก generateCarSequenceNo() ตอน
  // สร้างบิลใหม่โดยตรง (ดู quotations.routes.js/receipts.routes.js/lineWebhook.routes.js)
  // ไม่ต้องพึ่งไมเกรชันนี้อีก — เคสนี้ครอบคลุมแค่บิลที่ค้างไม่มีเลขตอนบูตครั้งแรกเท่านั้น
  await conn.query(`
    ALTER TABLE receipts
    ADD COLUMN car_sequence_no INT UNIQUE NULL DEFAULT NULL
  `).catch(ignoreIfAlreadyApplied);

  const CAR_SEQUENCE_START = 1396;
  const [historicalReceipts] = await conn.query(
    `SELECT id FROM receipts WHERE car_sequence_no IS NULL AND receipt_date < CURDATE()
     ORDER BY receipt_date ASC, created_at ASC, id ASC`
  );
  const [todayOrLaterReceipts] = await conn.query(
    `SELECT id FROM receipts WHERE car_sequence_no IS NULL AND receipt_date >= CURDATE()
     ORDER BY receipt_date ASC, created_at ASC, id ASC`
  );
  if (historicalReceipts.length > 0 || todayOrLaterReceipts.length > 0) {
    let nextNo = CAR_SEQUENCE_START - historicalReceipts.length;
    for (const row of historicalReceipts) {
      await conn.query('UPDATE receipts SET car_sequence_no = ? WHERE id = ?', [nextNo, row.id]);
      nextNo += 1;
    }

    const [[{ maxNo }]] = await conn.query(
      'SELECT COALESCE(MAX(car_sequence_no), ?) AS maxNo FROM receipts', [CAR_SEQUENCE_START - 1]
    );
    nextNo = Math.max(CAR_SEQUENCE_START, maxNo + 1);
    for (const row of todayOrLaterReceipts) {
      await conn.query('UPDATE receipts SET car_sequence_no = ? WHERE id = ?', [nextNo, row.id]);
      nextNo += 1;
    }
  }

  // ══════════════════════════════════════════════════════════════════════
  // สต๊อกรวม (หน้า /stock-all) — ตารางแยกอิสระ 3 ตัว ไม่แตะ racks/wing_arms เดิมเลย
  // (ย้ายข้อมูลจากระบบเดิมมาทีหลังเมื่อเจ้าของร้านทดลองใช้แล้ว) แยกจากตาราง parts/
  // stock_ledger ของแผนรื้อระบบสต๊อกเดิมโดยตั้งใจ: นี่คือเวอร์ชันง่าย — หมวดหมู่ +
  // รหัส OEM + รายละเอียด + จำนวน — กรอกเองได้ทันทีไม่ต้องรอย้ายข้อมูล
  // ══════════════════════════════════════════════════════════════════════
  await conn.query(`
    CREATE TABLE IF NOT EXISTS stock_categories (
      id         INT AUTO_INCREMENT PRIMARY KEY,
      name       VARCHAR(100) NOT NULL UNIQUE,
      sort_order INT NOT NULL DEFAULT 0,
      is_active  TINYINT(1) NOT NULL DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  // is_active=0 คือ "ซ่อน" (ไม่ลบจริง ตามกฎห้ามลบข้อมูลโปรดักชัน) รหัส OEM ซ้ำได้
  // ข้ามหมวดแต่ซ้ำในหมวดเดียวกันไม่ได้
  await conn.query(`
    CREATE TABLE IF NOT EXISTS stock_items (
      id          INT AUTO_INCREMENT PRIMARY KEY,
      category_id INT NOT NULL,
      oem_code    VARCHAR(100) NOT NULL,
      description VARCHAR(500) NOT NULL DEFAULT '',
      stock_qty   INT NOT NULL DEFAULT 0,
      min_stock   INT NOT NULL DEFAULT 1,
      is_active   TINYINT(1) NOT NULL DEFAULT 1,
      created_at  DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at  DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uq_stock_item_code (category_id, oem_code),
      INDEX idx_stock_item_oem (oem_code),
      CONSTRAINT fk_stock_item_cat FOREIGN KEY (category_id) REFERENCES stock_categories(id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  // ของที่แยกตำแหน่ง (ปีกนก ลูกหมาก โช๊ค ฯลฯ): has_sides = แยกซ้าย/ขวา, has_axles = แยก
  // หน้า/หลัง ติ๊กได้ทั้งสองอย่างพร้อมกัน (โช๊ค = หน้าซ้าย/หน้าขวา/หลังซ้าย/หลังขวา) —
  // ยอดจริงแต่ละตำแหน่งอยู่ที่ stock_item_positions ส่วน stock_qty เก็บผลรวมทุกตำแหน่ง
  // (API เป็นตัวเดียวที่เขียน ต้องคงให้เท่ากับผลรวมเสมอ) oem_code_right ใช้เมื่อรหัสซ้าย/
  // ขวาไม่เหมือนกัน (เช่น 51350/51360) — has_sides/has_axles เปลี่ยนหลังสร้างไม่ได้
  // (stock_left/stock_right เป็นคอลัมน์รุ่นแรกที่เลิกใช้แล้ว อาจยังค้างอยู่ในฐานข้อมูลที่
  // เคยรันรุ่นแรก ไม่มีโค้ดไหนอ่าน/เขียนอีก)
  await conn.query(`ALTER TABLE stock_items ADD COLUMN has_sides TINYINT(1) NOT NULL DEFAULT 0`).catch(ignoreIfAlreadyApplied);
  await conn.query(`ALTER TABLE stock_items ADD COLUMN has_axles TINYINT(1) NOT NULL DEFAULT 0`).catch(ignoreIfAlreadyApplied);
  // has_levels = แยกบน/ล่าง (เช่น ปีกนกบน/ปีกนกล่างของรถคันเดียวกัน) ติ๊กรวมกับซ้าย/ขวา และ
  // หน้า/หลังได้ — ตำแหน่ง = หน้า/หลัง → บน/ล่าง → ซ้าย/ขวา (ดู utils/stockPositions.js)
  await conn.query(`ALTER TABLE stock_items ADD COLUMN has_levels TINYINT(1) NOT NULL DEFAULT 0`).catch(ignoreIfAlreadyApplied);
  await conn.query(`ALTER TABLE stock_items ADD COLUMN oem_code_right VARCHAR(100) DEFAULT NULL`).catch(ignoreIfAlreadyApplied);
  // The receipt bill an item was created from on the scan page (a code not in stock yet), NULL for items
  // made on the สต๊อกรวม page. Such an item is hidden again if its bill line is removed before anything
  // was ever received (see hideUnusedScanItem in utils/stockItemCreate.js).
  // Two items joined into one left/right item (utils/stockPair.js): the hidden right-hand item remembers where it went,
  // and the kept item its name from before, so the join can be undone.
  await conn.query(`ALTER TABLE stock_items ADD COLUMN merged_into_id INT DEFAULT NULL`).catch(ignoreIfAlreadyApplied);
  await conn.query(`ALTER TABLE stock_items ADD INDEX idx_stock_item_merged (merged_into_id)`).catch(ignoreIfAlreadyApplied);
  await conn.query(`ALTER TABLE stock_items ADD COLUMN pre_pair_description VARCHAR(500) DEFAULT NULL`).catch(ignoreIfAlreadyApplied);
  await conn.query(`ALTER TABLE stock_items ADD COLUMN created_in_session_id INT DEFAULT NULL`).catch(ignoreIfAlreadyApplied);

  // position: left | right | front | rear | front_left | front_right | rear_left | rear_right
  await conn.query(`
    CREATE TABLE IF NOT EXISTS stock_item_positions (
      item_id  INT NOT NULL,
      position VARCHAR(20) NOT NULL,
      qty      INT NOT NULL DEFAULT 0,
      PRIMARY KEY (item_id, position),
      CONSTRAINT fk_sip_item FOREIGN KEY (item_id) REFERENCES stock_items(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  // รหัส OEM ของแต่ละตำแหน่ง (ซ้าย/ขวา/หน้า/หลัง ฯลฯ มักคนละรหัส) — stock_items.oem_code
  // ยังเป็นรหัสหลัก (รหัสของตำแหน่งแรกที่มีรหัส) ไว้ใช้เป็นกุญแจไม่ซ้ำและค้นหา ส่วน
  // oem_code_right เลิกใช้แล้ว เพิ่มคอลัมน์ได้ครั้งแรกเท่านั้นถึงจะคัดลอกรหัสเดิมเข้ามา
  // (กันรันซ้ำทุกครั้งที่บูตแล้วทับรหัสที่ผู้ใช้เคลียร์ออกเอง)
  let addedPositionCode = true;
  await conn.query(`ALTER TABLE stock_item_positions ADD COLUMN oem_code VARCHAR(100) DEFAULT NULL`)
    .catch((err) => { ignoreIfAlreadyApplied(err); addedPositionCode = false; });
  if (addedPositionCode) {
    await conn.query(`
      UPDATE stock_item_positions p JOIN stock_items i ON i.id = p.item_id
      SET p.oem_code = i.oem_code
      WHERE p.position IN ('left', 'front', 'front_left')
    `);
    await conn.query(`
      UPDATE stock_item_positions p JOIN stock_items i ON i.id = p.item_id
      SET p.oem_code = i.oem_code_right
      WHERE p.position IN ('right', 'rear', 'front_right') AND i.oem_code_right IS NOT NULL
    `);
  }

  // รุ่นรถ/ปีที่อะไหล่ชิ้นนี้ใช้ได้ (ได้หลายแถวต่อชิ้น) year_from/year_to เป็น NULL =
  // ไม่ระบุปี
  await conn.query(`
    CREATE TABLE IF NOT EXISTS stock_item_fitments (
      id        BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      item_id   INT NOT NULL,
      brand     VARCHAR(100) NOT NULL,
      model     VARCHAR(100) NOT NULL,
      year_from INT DEFAULT NULL,
      year_to   INT DEFAULT NULL,
      INDEX idx_sif_item (item_id),
      INDEX idx_sif_model (brand, model),
      CONSTRAINT fk_sif_item FOREIGN KEY (item_id) REFERENCES stock_items(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  // ประวัติทุกครั้งที่ยอดเปลี่ยน (เขียนอย่างเดียว) ไว้ไล่ตรวจย้อนหลังว่าใครแก้ยอดอะไร
  // เมื่อไหร่ โดยไม่ต้องขุด binlog
  await conn.query(`
    CREATE TABLE IF NOT EXISTS stock_item_movements (
      id         BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      item_id    INT NOT NULL,
      qty_before INT NOT NULL,
      qty_after  INT NOT NULL,
      reason     ENUM('create','adjust','set') NOT NULL,
      note       VARCHAR(255) DEFAULT NULL,
      user_id    INT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_sim_item (item_id, created_at),
      CONSTRAINT fk_sim_item FOREIGN KEY (item_id) REFERENCES stock_items(id),
      CONSTRAINT fk_sim_user FOREIGN KEY (user_id) REFERENCES users(id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  // ของแยกตำแหน่ง: บอกว่าแถวประวัตินี้เปลี่ยนตำแหน่งไหน (qty_before/after เป็นยอดของ
  // ตำแหน่งนั้น) NULL = ของธรรมดา (คอลัมน์ side รุ่นแรกเลิกใช้แล้ว)
  await conn.query(`ALTER TABLE stock_item_movements ADD COLUMN position VARCHAR(20) DEFAULT NULL`).catch(ignoreIfAlreadyApplied);

  // รับเข้าตามบิล (หน้าสแกน → สต๊อกรวม): reason='receive' ผูกกับ receipt_sessions ผ่าน
  // receipt_session_id — voided_at = ยกเลิกรายการรับเข้านี้แล้ว (ไม่ลบแถว เก็บประวัติไว้ และ
  // ยอดถูกหักคืนด้วยแถว 'adjust' ใหม่) ENUM ขยายเฉพาะเมื่อยังไม่มีค่า 'receive' (กัน ALTER
  // ซ้ำทุกครั้งที่บูต)
  await conn.query(`ALTER TABLE stock_item_movements ADD COLUMN receipt_session_id INT DEFAULT NULL`).catch(ignoreIfAlreadyApplied);
  await conn.query(`ALTER TABLE stock_item_movements ADD COLUMN voided_at DATETIME DEFAULT NULL`).catch(ignoreIfAlreadyApplied);
  await conn.query(`ALTER TABLE stock_item_movements ADD INDEX idx_sim_session (receipt_session_id)`).catch(ignoreIfAlreadyApplied);
  const [[reasonCol]] = await conn.query(
    `SELECT COLUMN_TYPE AS t FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = 'stock_item_movements' AND column_name = 'reason'`
  );
  // 'deduct' = ตัดสต๊อก (หน้าตัดสต๊อก/จ่ายออกที่หน้าสแกน) — ขยาย ENUM เมื่อยังไม่มีค่านี้
  if (reasonCol && !reasonCol.t.includes("'deduct'")) {
    await conn.query(`ALTER TABLE stock_item_movements MODIFY reason ENUM('create','adjust','set','receive','deduct') NOT NULL`);
  }
  // การตัดสต๊อก: vehicle_model = รถที่ใช้อะไหล่ชิ้นนี้ (ไว้สรุปรายงาน), moved_at = วันที่ของออกจริง
  // (ตัดย้อนหลังได้ — NULL = ใช้ created_at), legacy_tx_id = รายการจากตาราง transactions ของ
  // ระบบเก่าที่ซิงก์เข้ามา (UNIQUE กันซิงก์ซ้ำ) ดู scripts/sync-legacy-deductions.js
  await conn.query(`ALTER TABLE stock_item_movements ADD COLUMN vehicle_model VARCHAR(150) DEFAULT NULL`).catch(ignoreIfAlreadyApplied);
  await conn.query(`ALTER TABLE stock_item_movements ADD COLUMN moved_at DATETIME DEFAULT NULL`).catch(ignoreIfAlreadyApplied);
  await conn.query(`ALTER TABLE stock_item_movements ADD COLUMN legacy_tx_id BIGINT DEFAULT NULL`).catch(ignoreIfAlreadyApplied);
  await conn.query(`ALTER TABLE stock_item_movements ADD UNIQUE KEY uq_sim_legacy_tx (legacy_tx_id)`).catch(ignoreIfAlreadyApplied);
  // Which car a deduction was for (the owner's rule, 2026-11-29: every deduction names its car, for the stock-out
  // report by car and bill). job_id = the job card picked from the board; vehicle_plate = the plate as shown then
  // (a snapshot, or typed by hand when the car is not on the board); no_vehicle = not for a car (shop use, with a note).
  // Rows from before this rule have none of them.
  await conn.query(`ALTER TABLE stock_item_movements ADD COLUMN job_id BIGINT UNSIGNED DEFAULT NULL`).catch(ignoreIfAlreadyApplied);
  await conn.query(`ALTER TABLE stock_item_movements ADD COLUMN vehicle_plate VARCHAR(60) DEFAULT NULL`).catch(ignoreIfAlreadyApplied);
  await conn.query(`ALTER TABLE stock_item_movements ADD COLUMN no_vehicle TINYINT(1) NOT NULL DEFAULT 0`).catch(ignoreIfAlreadyApplied);
  await conn.query(`ALTER TABLE stock_item_movements ADD INDEX idx_sim_job (job_id)`).catch(ignoreIfAlreadyApplied);

  // รายการรับเข้าที่ "ยังไม่บวกสต๊อก" ของบิลที่กำลังสแกน — สแกน/กรอกจำนวนแล้วเก็บไว้ที่นี่ก่อน
  // (แก้จำนวน/ลบได้) ยอดสต๊อกจริงบวกตอนกดเสร็จสิ้นเท่านั้น (POST /stock-receive/sessions/:id/commit)
  // ตอนยืนยัน แต่ละแถวจะกลายเป็นแถว 'receive' ใน stock_item_movements แล้วตีตรา applied_at
  // เก็บไว้เป็นหลักฐาน — แถวที่ยังไม่ยืนยัน (applied_at IS NULL) ค้างอยู่กับบิลได้แม้ปิดหน้าไปก่อน
  await conn.query(`
    CREATE TABLE IF NOT EXISTS stock_receive_lines (
      id                 BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      receipt_session_id INT NOT NULL,
      item_id            INT NOT NULL,
      position           VARCHAR(20) DEFAULT NULL,
      qty                INT NOT NULL,
      user_id            INT NOT NULL,
      created_at         DATETIME DEFAULT CURRENT_TIMESTAMP,
      applied_at         DATETIME DEFAULT NULL,
      INDEX idx_srl_session (receipt_session_id, applied_at),
      CONSTRAINT fk_srl_session FOREIGN KEY (receipt_session_id) REFERENCES receipt_sessions(id) ON DELETE CASCADE,
      CONSTRAINT fk_srl_item FOREIGN KEY (item_id) REFERENCES stock_items(id),
      CONSTRAINT fk_srl_user FOREIGN KEY (user_id) REFERENCES users(id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  // หมวดตั้งต้น — ใส่เฉพาะตอนตารางยังว่างเปล่า (ถ้าเจ้าของร้านลบ/เปลี่ยนชื่อหมวดแล้ว
  // บูตครั้งต่อไปต้องไม่งอกกลับมา)
  const [[{ catCount }]] = await conn.query('SELECT COUNT(*) AS catCount FROM stock_categories');
  if (catCount === 0) {
    const defaults = ['แร็ค', 'ปีกนก', 'โช๊ค', 'ลูกหมากกันโคลง', 'ยางรัดกันโคลง', 'ลูกหมากปลาย'];
    for (let i = 0; i < defaults.length; i += 1) {
      await conn.query('INSERT INTO stock_categories (name, sort_order) VALUES (?, ?)', [defaults[i], i + 1]);
    }
  }

  const [userRows] = await conn.query(
    'SELECT COUNT(*) AS c FROM users'
  );

  if (userRows[0].c === 0) {
    await conn.query(
      'INSERT INTO users (username, password_hash, full_name, role) VALUES (?, ?, ?, ?)',
      ['admin', bcrypt.hashSync('admin123', 10), 'Office Admin', 'office']
    );

    await conn.query(
      'INSERT INTO users (username, password_hash, full_name, role) VALUES (?, ?, ?, ?)',
      ['tech1', bcrypt.hashSync('tech123', 10), 'ช่าง 1', 'technician']
    );
  }

  // SaaS phase 1: shops table + shop_id on every shop-owned table (see tenantSchema.js)
  await require('./tenantSchema').migrateTenants(conn);

  // role levels (technician < office < manager < owner < dev) — see roleSchema.js
  await require('./roleSchema').migrateRoles(conn);

  // trash (deleted records, restorable by the administrator) + platform-wide settings — see trashSchema.js
  await require('./trashSchema').migrateTrash(conn);

  // branch groups (one owner, several shops), audit log, users.is_active — see groupSchema.js
  await require('./groupSchema').migrateGroups(conn);

  // shared parts catalogue (master book + per-shop adjustments) and vehicle model review status — see catalogSchema.js
  await require('./catalogSchema').migrateCatalog(conn);

  // standard prices per vehicle generation (per branch group) + the prices staff typed — see priceSchema.js
  await require('./priceSchema').migratePrices(conn);

  // print header per branch (logo, company details, colour) — see docSettingsSchema.js
  await require('./docSettingsSchema').migrateDocSettings(conn);

  // activity log of every change made by a user (read by the administrator only)
  await require('./activityLogSchema').migrateActivityLog(conn);

  // parts suppliers and the cost of what is received (see supplierSchema.js)
  await require('./supplierSchema').migrateSuppliers(conn);

  // customer cases on top of claims: type, status, how it was fixed, follow-up calls (see claimCaseSchema.js)
  await require('./claimCaseSchema').migrateClaimCases(conn);

  // rack warranty numbers per branch (see warrantySchema.js)
  await require('./warrantySchema').migrateWarrantyRegister(conn);

  // replacement bills for old-system bills that were lost, kept out of sales (see receiptReissueSchema.js)
  await require('./receiptReissueSchema').migrateReceiptReissues(conn);

  // stock counts and the parts each car's bill needs (see stockControlSchema.js)
  await require('./stockControlSchema').migrateStockControl(conn);

  // who has read which release note shown after a deploy (see releaseSchema.js)
  await require('./releaseSchema').migrateReleases(conn);

  // staff + customer sign that valuables were taken out of the car at intake (see jobValuablesSchema.js)
  await require('./jobValuablesSchema').migrateJobValuables(conn);

  // Facebook page inbox + appointment drafts read from the chat (Beta, dev only — see fbInboxSchema.js)
  await require('./fbInboxSchema').migrateFbInbox(conn);

  // appointment time + booking channel on scheduled quotations, for the calendar view (see appointmentSchema.js)
  await require('./appointmentSchema').migrateAppointments(conn);

  // engine size + gearbox of a car (see vehicleSpecSchema.js)
  await require('./vehicleSpecSchema').migrateVehicleSpec(conn);

  // job / queue numbers handed out one transaction per shop per day + per-shop queue index (see jobDayLockSchema.js)
  await require('./jobDayLockSchema').migrateJobDayLocks(conn);

  // car photos sent one by one before the job exists
  await require('./photoUploadSchema').migratePhotoUploads(conn);

  // Excel files imported on the stock page
  await require('./stockImportSchema').migrateStockImports(conn);

  // days a shop is closed besides Sundays
  await require('./shopHolidaySchema').migrateShopHolidays(conn);

  // quotation / receipt numbers handed out one transaction per shop (see documentNumberLockSchema.js)
  await require('./documentNumberLockSchema').migrateDocumentNumberLocks(conn);

  // orders for things the shop itself uses, signed by 2 managers (see supplyOrderSchema.js)
  await require('./supplyOrderSchema').migrateSupplyOrders(conn);

  // Manager page starts from zero on 2026-10-30: only cars / quotations / deposits from that day on are counted
  // (INSERT IGNORE: a cutoff that is already stored is never moved)
  await conn.query("INSERT IGNORE INTO app_settings (shop_id, `key`, value) SELECT id, 'manager_page_since', '2026-10-30' FROM shops");

  await conn.end();

  console.log(`[init-db] Database "${DB_NAME}" ready`);
}

// ===== สำคัญ =====
module.exports = initDatabase;

// รันตรง ๆ
if (require.main === module) {
  initDatabase()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}