// Undoing an approval for real. "อนุมัติ" issues the full receipt at once, so stepping a job back before approval
// (the card's "← เสนอราคา"), or turning the quotation into an appointment / no date / declined afterwards, must take
// that receipt back too. Leaving it behind kept the whole price on the day's sales summary as an unpaid bill
// (RC691128013: approved, stepped back, then scheduled with a 7,000 deposit, 27,000 stayed on the summary), and bot 3
// issued a second receipt when the customer came back and paid.
//
// An unpaid receipt goes to the trash (restorable, the quotation's old state is kept with it) and the quotation goes
// back to pending. A paid one (bill closed, or a payment method on it) is money taken: it is refused, not deleted.
const { trashDelete } = require('./trash');

class ApprovalLockedError extends Error {
  constructor(message) {
    super(message);
    this.statusCode = 409;
  }
}

// conn must already be inside a transaction. Returns null when the quotation holds no approved receipt (nothing to
// undo), otherwise { receiptId, receiptNo }. Throws ApprovalLockedError when the receipt is paid.
async function undoApproval(conn, { shopId, quotationId, user }) {
  const [[quotation]] = await conn.query(
    'SELECT id, status, closed_at, converted_receipt_id FROM quotations WHERE id = ? AND shop_id = ? FOR UPDATE',
    [quotationId, shopId]
  );
  if (!quotation || !quotation.converted_receipt_id) return null;

  const receiptId = quotation.converted_receipt_id;
  const [[receipt]] = await conn.query(
    'SELECT id, receipt_no, payment_method FROM receipts WHERE id = ? AND shop_id = ? FOR UPDATE',
    [receiptId, shopId]
  );
  if (!receipt) return null;
  const [[split]] = await conn.query('SELECT COUNT(*) AS n FROM receipt_payments WHERE receipt_id = ?', [receiptId]);
  if (quotation.closed_at || receipt.payment_method || Number(split.n) > 0) {
    throw new ApprovalLockedError(`ใบเสร็จ ${receipt.receipt_no} ชำระเงินแล้ว ย้อนการอนุมัติไม่ได้`);
  }

  await conn.execute(
    "UPDATE quotations SET status = 'pending', converted_receipt_id = NULL WHERE id = ? AND shop_id = ?",
    [quotation.id, shopId]
  );
  await trashDelete(conn, {
    table: 'receipts',
    id: receiptId,
    shopId,
    user,
    extraEffects: [{
      table: 'quotations',
      id: quotation.id,
      set: { status: quotation.status, converted_receipt_id: receiptId },
      expect: { converted_receipt_id: null },
    }],
  });
  return { receiptId, receiptNo: receipt.receipt_no };
}

module.exports = { undoApproval, ApprovalLockedError };
