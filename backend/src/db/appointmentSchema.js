// Appointment calendar (frontend AppointmentsPage → ตาราง view) and the history kept for statistics.
//   quotations.scheduled_time   TIME, optional — NULL = "ไม่ระบุเวลา"
//   quotations.booking_channel  'facebook' | 'line' | 'phone' | 'walk_in', optional — see BOOKING_CHANNELS
//   appointment_log             one row per appointment a quotation was given (utils/appointmentLog.js). The quotation
//                               itself only remembers its latest date, so a moved / cancelled / finished appointment
//                               would otherwise be lost: this table answers "how many cars were booked for day X".
//                               Cars that really came in are the queue jobs of that day (jobs.job_date).
const BOOKING_CHANNELS = ['facebook', 'line', 'phone', 'walk_in'];

async function columnExists(conn, table, column) {
  const [rows] = await conn.query(
    `SELECT 1 FROM information_schema.columns
      WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ? LIMIT 1`,
    [table, column]
  );
  return rows.length > 0;
}

async function migrateAppointments(conn) {
  if (!(await columnExists(conn, 'quotations', 'scheduled_time'))) {
    await conn.query('ALTER TABLE quotations ADD COLUMN scheduled_time TIME DEFAULT NULL AFTER scheduled_date');
  }
  if (!(await columnExists(conn, 'quotations', 'booking_channel'))) {
    await conn.query('ALTER TABLE quotations ADD COLUMN booking_channel VARCHAR(20) DEFAULT NULL AFTER scheduled_time');
  }

  await conn.query(`
    CREATE TABLE IF NOT EXISTS appointment_log (
      id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      shop_id INT NOT NULL DEFAULT 1,
      quotation_id BIGINT UNSIGNED NOT NULL,
      customer_id BIGINT UNSIGNED DEFAULT NULL,
      vehicle_id BIGINT UNSIGNED DEFAULT NULL,
      appointment_date DATE NOT NULL,
      appointment_time TIME DEFAULT NULL,
      booking_channel VARCHAR(20) DEFAULT NULL,
      deposit_amount DECIMAL(12,2) DEFAULT NULL COMMENT 'deposit on the quotation while this appointment was current',
      set_by INT DEFAULT NULL,
      set_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      ended_at DATETIME DEFAULT NULL COMMENT 'NULL = still the quotation''s appointment',
      end_reason VARCHAR(20) DEFAULT NULL COMMENT 'moved | no_date | declined | deleted | transferred',
      KEY idx_appointment_log_day (shop_id, appointment_date),
      KEY idx_appointment_log_quotation (shop_id, quotation_id),
      CONSTRAINT fk_appointment_log_shop FOREIGN KEY (shop_id) REFERENCES shops(id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  // Branch transfer (POST /quotations/:id/transfer): the old quotation stays in its shop with status 'transferred' and
  // points at the new one; the new quotation points back. No foreign keys: the two rows live in different shops.
  const [[statusInfo]] = await conn.query(
    `SELECT COLUMN_TYPE AS t FROM information_schema.columns
      WHERE table_schema = DATABASE() AND table_name = 'quotations' AND column_name = 'status'`
  );
  if (statusInfo && statusInfo.t.includes("'parts_ready'") && !statusInfo.t.includes("'transferred'")) {
    await conn.query(
      `ALTER TABLE quotations MODIFY COLUMN status
         ENUM('pending','approved','scheduled','no_date','declined','parts_ready','transferred') NOT NULL DEFAULT 'pending'`
    );
  }
  const transferColumns = [
    ['transferred_to_shop_id', 'INT DEFAULT NULL'],
    ['transferred_to_quotation_id', 'BIGINT UNSIGNED DEFAULT NULL'],
    ['transferred_from_shop_id', 'INT DEFAULT NULL'],
    ['transferred_from_quotation_id', 'BIGINT UNSIGNED DEFAULT NULL'],
    ['transferred_at', 'DATETIME DEFAULT NULL'],
    ['transferred_by', 'INT DEFAULT NULL'],
  ];
  for (const [column, type] of transferColumns) {
    if (!(await columnExists(conn, 'quotations', column))) {
      await conn.query(`ALTER TABLE quotations ADD COLUMN ${column} ${type}`);
    }
  }

  // Start the history with the appointments that are open today (only quotations with no log row yet)
  await conn.query(`
    INSERT INTO appointment_log (shop_id, quotation_id, customer_id, vehicle_id, appointment_date, appointment_time,
                                 booking_channel, deposit_amount, set_at)
    SELECT q.shop_id, q.id, q.customer_id, q.vehicle_id, q.scheduled_date, q.scheduled_time,
           q.booking_channel, q.deposit_amount, COALESCE(q.updated_at, q.created_at)
      FROM quotations q
     WHERE q.status = 'scheduled' AND q.scheduled_date IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM appointment_log l WHERE l.shop_id = q.shop_id AND l.quotation_id = q.id)
  `);
}

module.exports = { migrateAppointments, BOOKING_CHANNELS };
