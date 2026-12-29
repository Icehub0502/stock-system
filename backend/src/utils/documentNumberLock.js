// One-at-a-time numbering of quotations and receipts per shop (see db/documentNumberLockSchema.js).
//
// Every transaction that creates a quotation (generateQuotationNo) or a receipt (generateReceiptNo +
// generateCarSequenceNo) calls lockDocumentNumbers() BEFORE ITS FIRST SELECT. The second caller then waits on this one
// row while holding nothing, and goes on once the first has committed. A transaction sees the data as of its first
// plain SELECT (REPEATABLE READ), so a read before the lock would hide the number the first caller has just used; the
// UNIQUE keys (shop_id + number) would then refuse the insert.
//
// Why: the generators used to read "MAX(number) ... FOR UPDATE". That also locks the next record of the index and the
// gap before it, which is where the new number goes. A second reader queued up on that same record, and the first
// one's INSERT then had to wait for the second one's request: ER_LOCK_DEADLOCK. It hit the first quotation or receipt
// of a day, any receipt through its car sequence number (always the end of the range), and two branches whose numbers
// touch in the index. The /next-no previews, which read the same range, could do it too.
//
// Lock order, the same everywhere, so these locks can never deadlock each other:
//   1. lockJobDay (utils/jobDayLock.js)   2. quotation numbers   3. receipt numbers   4. any other row
// A transaction that needs several takes them all at the top, in this order; 2 and 3 are ordered here.
const DOC_TYPES = ['quotation', 'receipt', 'supply_order']; // in lock order (supply_order: PO numbers, routes/supplyOrders)

async function lockDocumentNumbers(conn, shopId, ...types) {
  const unknown = types.filter((t) => !DOC_TYPES.includes(t));
  if (types.length === 0 || unknown.length > 0) throw new Error(`lockDocumentNumbers: bad document type "${unknown.join(',')}"`);
  for (const type of DOC_TYPES.filter((t) => types.includes(t))) {
    // INSERT ... ON DUPLICATE KEY UPDATE: an exclusive lock on the row straight away (see utils/jobDayLock.js)
    await conn.query(
      `INSERT INTO document_number_locks (shop_id, doc_type) VALUES (?, ?)
       ON DUPLICATE KEY UPDATE locked_at = CURRENT_TIMESTAMP`,
      [shopId, type]
    );
  }
}

module.exports = { lockDocumentNumbers };
