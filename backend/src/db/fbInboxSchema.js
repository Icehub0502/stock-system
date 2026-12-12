// Facebook page inbox (Beta, dev only — routes/fbWebhook.routes.js, routes/fbInbox.routes.js, utils/fbInbox.js).
//   fb_pages            which shop a Facebook page belongs to. A routing table like `shops`: the webhook looks a page
//                       up before it knows the shop, so it is not a shop-owned table (not in SHOP_TABLES).
//   fb_conversations    one row per customer (PSID) per page.
//   fb_messages         both sides of the chat: 'in' = customer, 'out' = the shop (sent from our system or echoed back
//                       by Meta when staff answer in the page inbox). `mid` is unique, so retries and echoes of our
//                       own replies are stored once.
//   fb_booking_drafts   appointment details read from the chat, waiting for a person to confirm or dismiss them.
// Times in these tables are written by the app in UTC ('YYYY-MM-DD HH:MM:SS'), never with NOW(): the 24-hour reply
// window and "today" must not depend on the database server's time zone.
async function migrateFbInbox(conn) {
  await conn.query(`
    CREATE TABLE IF NOT EXISTS fb_pages (
      page_id VARCHAR(64) NOT NULL PRIMARY KEY,
      shop_id INT NOT NULL DEFAULT 1,
      name VARCHAR(150) DEFAULT NULL,
      is_active TINYINT(1) NOT NULL DEFAULT 1,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      KEY idx_fb_pages_shop (shop_id),
      CONSTRAINT fk_fb_pages_shop FOREIGN KEY (shop_id) REFERENCES shops(id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  await conn.query(`
    CREATE TABLE IF NOT EXISTS fb_conversations (
      id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      shop_id INT NOT NULL DEFAULT 1,
      page_id VARCHAR(64) NOT NULL,
      psid VARCHAR(64) NOT NULL,
      display_name VARCHAR(150) DEFAULT NULL,
      last_message_at DATETIME DEFAULT NULL,
      last_message_text VARCHAR(200) DEFAULT NULL,
      last_customer_message_at DATETIME DEFAULT NULL COMMENT 'start of the 24-hour window for replies',
      unread_count INT NOT NULL DEFAULT 0,
      customer_id BIGINT UNSIGNED DEFAULT NULL,
      vehicle_id BIGINT UNSIGNED DEFAULT NULL,
      created_at DATETIME DEFAULT NULL,
      UNIQUE KEY uq_fb_conversations_page_psid (page_id, psid),
      KEY idx_fb_conversations_shop_last (shop_id, last_message_at),
      CONSTRAINT fk_fb_conversations_shop FOREIGN KEY (shop_id) REFERENCES shops(id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  await conn.query(`
    CREATE TABLE IF NOT EXISTS fb_messages (
      id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      shop_id INT NOT NULL DEFAULT 1,
      conversation_id BIGINT UNSIGNED NOT NULL,
      mid VARCHAR(191) NOT NULL,
      direction ENUM('in','out') NOT NULL,
      text TEXT DEFAULT NULL,
      attachments JSON DEFAULT NULL,
      sent_at DATETIME NOT NULL,
      sent_by_user_id INT DEFAULT NULL COMMENT 'set when the reply was sent from our system',
      UNIQUE KEY uq_fb_messages_mid (mid),
      KEY idx_fb_messages_conversation (conversation_id, sent_at),
      KEY idx_fb_messages_shop (shop_id),
      CONSTRAINT fk_fb_messages_shop FOREIGN KEY (shop_id) REFERENCES shops(id),
      CONSTRAINT fk_fb_messages_conversation FOREIGN KEY (conversation_id) REFERENCES fb_conversations(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  await conn.query(`
    CREATE TABLE IF NOT EXISTS fb_booking_drafts (
      id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      shop_id INT NOT NULL DEFAULT 1,
      conversation_id BIGINT UNSIGNED NOT NULL,
      customer_name VARCHAR(100) DEFAULT NULL,
      vehicle_brand VARCHAR(60) DEFAULT NULL,
      vehicle_model VARCHAR(100) DEFAULT NULL,
      plate VARCHAR(20) DEFAULT NULL,
      plate_province VARCHAR(50) DEFAULT NULL,
      appointment_date DATE DEFAULT NULL,
      appointment_time VARCHAR(5) DEFAULT NULL,
      missing_fields JSON DEFAULT NULL,
      source_message_ids JSON DEFAULT NULL,
      status ENUM('pending','confirmed','dismissed') NOT NULL DEFAULT 'pending',
      quotation_id BIGINT UNSIGNED DEFAULT NULL,
      confirmed_by INT DEFAULT NULL,
      confirmed_at DATETIME DEFAULT NULL,
      created_at DATETIME DEFAULT NULL,
      updated_at DATETIME DEFAULT NULL,
      KEY idx_fb_drafts_conversation (conversation_id, status),
      KEY idx_fb_drafts_shop_status (shop_id, status),
      CONSTRAINT fk_fb_booking_drafts_shop FOREIGN KEY (shop_id) REFERENCES shops(id),
      CONSTRAINT fk_fb_drafts_conversation FOREIGN KEY (conversation_id) REFERENCES fb_conversations(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  // phone read from the chat ("โอ๋ 0953692992") — added after the first deploy, so ALTER only when missing
  const [phoneCol] = await conn.query(
    `SELECT 1 FROM information_schema.columns
      WHERE table_schema = DATABASE() AND table_name = 'fb_booking_drafts' AND column_name = 'phone' LIMIT 1`
  );
  if (phoneCol.length === 0) {
    await conn.query('ALTER TABLE fb_booking_drafts ADD COLUMN phone VARCHAR(20) DEFAULT NULL AFTER customer_name');
  }
}

module.exports = { migrateFbInbox };
