// Quotation and receipt numbers of one shop are handed out one transaction at a time (utils/documentNumberLock.js).
//   document_number_locks   one row per (shop, kind of document). The row holds no data: a transaction that numbers a
//                           document locks it first, so a second one waits on this single row instead of meeting the
//                           first one inside the number index.
// Per shop and not per day (unlike job_day_locks): the numbers are always of today, and the car sequence number of a
// receipt (receipts.car_sequence_no) goes on across days.
async function migrateDocumentNumberLocks(conn) {
  await conn.query(`
    CREATE TABLE IF NOT EXISTS document_number_locks (
      shop_id INT NOT NULL,
      doc_type VARCHAR(20) NOT NULL,
      locked_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (shop_id, doc_type),
      CONSTRAINT fk_document_number_locks_shop FOREIGN KEY (shop_id) REFERENCES shops(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
}

module.exports = { migrateDocumentNumberLocks };
