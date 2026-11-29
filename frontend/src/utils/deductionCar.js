// The car a stock deduction is for (the owner's rule, 2026-11-29: every deduction names its car). Shared by the
// stock deduction page and the pay-out mode of the scan page, with components/DeductionCarPicker.jsx.
//   { type: 'job', job }          a car picked from the job board (job = a row of GET /stock-deductions/cars)
//   { type: 'plate', plate }      a plate typed by hand, the car is not on the board
//   { type: 'none', reason }      not for a car (shop use); the reason is saved as the note

export function carLabel(car) {
  if (!car) return '';
  if (car.type === 'job') {
    const { job } = car;
    return [job.queue_no ? `คิว ${job.queue_no}` : null, job.plate || 'ไม่มีทะเบียน', job.vehicle || null]
      .filter(Boolean).join(' · ');
  }
  if (car.type === 'plate') return `ทะเบียน ${car.plate}`;
  return `ไม่ใช่ของรถ — ${car.reason}`;
}

// The fields of POST /stock-deductions that name the car. note: the note typed on the form, if any.
export function carPayload(car, note = '') {
  if (!car) return {};
  if (car.type === 'job') return { job_id: car.job.job_id };
  if (car.type === 'plate') return { vehicle_plate: car.plate };
  return { no_vehicle: true, note: [car.reason, note].map((s) => String(s || '').trim()).filter(Boolean).join(' / ') };
}

export function isPlateLike(text) {
  const plate = String(text || '').trim();
  return plate.length > 0 && plate.length <= 30 && /\d/.test(plate);
}
