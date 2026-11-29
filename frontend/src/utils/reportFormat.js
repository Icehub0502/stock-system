// Date and money formats shared by the report pages (รายงานผลประจำวัน, สรุปสินค้าออก)

export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function shiftDate(date, days) {
  const d = new Date(`${date}T00:00:00`);
  d.setDate(d.getDate() + days);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function thaiLongDate(date) {
  return new Date(`${date}T00:00:00`).toLocaleDateString('th-TH', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
}

export const baht = (v) => `฿${Number(v || 0).toLocaleString('en-US', { maximumFractionDigits: 0 })}`;

export function printedAt() {
  return new Date().toLocaleString('th-TH', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}

// The car of a part paid out, from a row of the deduction reports (GET /reports/daily, /reports/stock-out)
export function deductionCarText(row) {
  if (row.car) {
    return [row.car.queue_no ? `คิว ${row.car.queue_no}` : null, row.car.plate || 'ไม่มีทะเบียน', row.car.vehicle || null]
      .filter(Boolean).join(' · ');
  }
  if (row.vehicle_plate) return row.vehicle_plate;
  if (row.no_vehicle) return 'ไม่ใช่ของรถ';
  return row.vehicle_model ? `${row.vehicle_model} (ไม่ระบุทะเบียน)` : 'ไม่ระบุรถ';
}
