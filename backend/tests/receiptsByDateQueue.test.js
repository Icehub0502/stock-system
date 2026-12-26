// The daily summary sorts bills by the number on the queue card (owner 2026-12-26): loadReceiptsByDate gives each bill
// the number of its card on the bill's day, else its latest card, else the number on the bill itself.
const pool = require('../src/db/pool');
const { loadReceiptsByDate } = require('../src/utils/receiptsByDate');
const { createCustomerWithVehicle, cleanupCustomer } = require('./helpers');

const DAY = '2026-06-18';
const DEPOSIT_DAY = '2026-06-16';
const fixtures = [];

async function billWithReceipt(queueNo) {
  const f = await createCustomerWithVehicle({ namePrefix: 'Queue Sort' });
  fixtures.push(f);
  const suffix = `${f.customerId}`;
  const [receipt] = await pool.query(
    `INSERT INTO receipts (shop_id, receipt_no, receipt_date, customer_id, vehicle_id, mileage, total_amount, car_sequence_no)
     VALUES (1, ?, ?, ?, ?, 0, 1000, ?)`,
    [`RCQ-${suffix}`, DAY, f.customerId, f.vehicleId, 9000 + (f.customerId % 1000)]
  );
  const [quotation] = await pool.query(
    `INSERT INTO quotations (shop_id, quotation_no, quotation_date, customer_id, vehicle_id, mileage, product_summary, total_amount,
       queue_no, status, converted_receipt_id)
     VALUES (1, ?, ?, ?, ?, 0, 'Part', 1000, ?, 'approved', ?)`,
    [`IVQ-${suffix}`, DEPOSIT_DAY, f.customerId, f.vehicleId, queueNo, receipt.insertId]
  );
  return { ...f, receiptId: receipt.insertId, quotationId: quotation.insertId };
}

async function card(bill, date, queueNo) {
  await pool.query(
    `INSERT INTO jobs (shop_id, job_no, queue_no, job_date, customer_id, vehicle_id, quotation_id, status)
     VALUES (1, ?, ?, ?, ?, ?, ?, 'carout')`,
    [`JBQ-${bill.quotationId}-${queueNo}`, queueNo, date, bill.customerId, bill.vehicleId, bill.quotationId]
  );
}

afterAll(async () => {
  for (const f of fixtures) {
    await pool.query('DELETE FROM jobs WHERE customer_id = ?', [f.customerId]);
    await pool.query('UPDATE quotations SET converted_receipt_id = NULL WHERE customer_id = ?', [f.customerId]);
    await cleanupCustomer(f.customerId);
  }
  await pool.end();
});

test('each bill carries the number on its queue card of that day, else its latest card, else the bill number', async () => {
  // deposited on another day as 21, back on the bill's day as 6: the card of the bill's day wins
  const back = await billWithReceipt('21');
  await card(back, DEPOSIT_DAY, '21');
  await card(back, DAY, '6');
  // only a card of another day
  const moved = await billWithReceipt('30');
  await card(moved, DEPOSIT_DAY, '12');
  // no card at all
  const noCard = await billWithReceipt('40');

  const rows = await loadReceiptsByDate(1, DAY);
  const queueOf = (bill) => rows.find((r) => r.id === bill.receiptId).queue_no;
  expect(queueOf(back)).toBe('6');
  expect(queueOf(moved)).toBe('12');
  expect(queueOf(noCard)).toBe('40');
});
