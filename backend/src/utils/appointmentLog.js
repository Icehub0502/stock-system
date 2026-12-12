// Keeps appointment_log (see db/appointmentSchema.js) in step with a quotation's appointment. Call it after any write
// that can change quotations.status / scheduled_date / scheduled_time / booking_channel / deposit_amount, inside the
// same transaction. It reads the quotation as it is now:
//   - scheduled with a date  → the open log row is kept (same date+time, details refreshed) or ended as 'moved'
//                              and a new row is opened for the new date/time
//   - no longer scheduled    → the open row is ended with the reason given (no_date / declined / deleted). A quotation
//                              that was approved or closed keeps its row open: the appointment happened as booked.
async function syncAppointmentLog(conn, { shopId, quotationId, userId = null, reason = null }) {
  const [qs] = await conn.query(
    `SELECT id, status, DATE_FORMAT(scheduled_date, '%Y-%m-%d') AS d, TIME_FORMAT(scheduled_time, '%H:%i:%s') AS t,
            booking_channel, deposit_amount, customer_id, vehicle_id
       FROM quotations WHERE id = ? AND shop_id = ?`,
    [quotationId, shopId]
  );
  const q = qs[0];
  const [open] = await conn.query(
    `SELECT id, DATE_FORMAT(appointment_date, '%Y-%m-%d') AS d, TIME_FORMAT(appointment_time, '%H:%i:%s') AS t
       FROM appointment_log WHERE shop_id = ? AND quotation_id = ? AND ended_at IS NULL
      ORDER BY id DESC`,
    [shopId, quotationId]
  );
  const current = open[0] || null;

  const endOpen = async (why) => {
    if (!open.length) return;
    await conn.query(
      `UPDATE appointment_log SET ended_at = NOW(), end_reason = ?
        WHERE shop_id = ? AND quotation_id = ? AND ended_at IS NULL`,
      [why, shopId, quotationId]
    );
  };

  if (!q) return endOpen('deleted');

  if (q.status === 'scheduled' && q.d) {
    if (current && open.length === 1 && current.d === q.d && (current.t || null) === (q.t || null)) {
      await conn.query(
        'UPDATE appointment_log SET booking_channel = ?, deposit_amount = ? WHERE id = ? AND shop_id = ?',
        [q.booking_channel, q.deposit_amount, current.id, shopId]
      );
      return;
    }
    await endOpen('moved');
    await conn.query(
      `INSERT INTO appointment_log (shop_id, quotation_id, customer_id, vehicle_id, appointment_date, appointment_time,
                                    booking_channel, deposit_amount, set_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [shopId, q.id, q.customer_id, q.vehicle_id, q.d, q.t, q.booking_channel, q.deposit_amount, userId]
    );
    return;
  }

  if (reason) await endOpen(reason);
}

module.exports = { syncAppointmentLog };
