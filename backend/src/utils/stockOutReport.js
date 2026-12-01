// The stock paid out over a period, with the car each part went into (สรุปสินค้าออก, and the deductions of the daily
// report). Since 2026-11-29 every deduction names its car: a job card (job_id), a plate typed by hand (vehicle_plate),
// or not for a car (no_vehicle). A claim's parts reach their car through the come-back job (jobs.claim_id). Rows from
// before that rule have no car.
//
// buildCarGroups puts each car's deductions next to what its bills charged (approved quotations of the car that day,
// or the claim case), so the owner can see per car what was billed and what left the stock. Bill lines and stock
// parts are named differently (a bill line "เปลี่ยนปีกนกล่าง", the stock an OEM code), so they are laid side by side
// to read, not matched line by line.
const pool = require('../db/pool');
const { positionLabel } = require('./stockPositions');

const PLATE_MATCH_DAYS = 14;

function addDays(date, days) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function normalizePlate(text) {
  return String(text || '').replace(/[\s\-.]/g, '').toLowerCase();
}

function joinText(...parts) {
  return parts.map((s) => String(s || '').trim()).filter(Boolean).join(' ');
}

// from / to: Thai calendar days (YYYY-MM-DD). Timestamps are UTC: a Thai day is [day-1 17:00, day 17:00) UTC.
// moved_at is set only when the deduction was dated by hand; its date part is the day picked on the page.
async function loadDeductions(shopId, from, to) {
  const fromUtc = `${addDays(from, -1)} 17:00:00`;
  const toUtc = `${to} 17:00:00`;
  const [moves] = await pool.execute(
    `SELECT m.id, COALESCE(m.moved_at, m.created_at) AS at, (m.moved_at IS NOT NULL) AS backdated,
            DATE_FORMAT(IF(m.moved_at IS NULL, m.created_at + INTERVAL 7 HOUR, m.moved_at), '%Y-%m-%d') AS day,
            m.vehicle_model, m.position, (m.qty_before - m.qty_after) AS qty, m.note, m.user_id,
            m.job_id, m.vehicle_plate, m.no_vehicle, m.claim_id,
            COALESCE(p.oem_code, i.oem_code) AS part_code, i.description AS part_name,
            c.name AS category_name, u.full_name AS user_name
     FROM stock_item_movements m
     JOIN stock_items i ON i.id = m.item_id
     JOIN stock_categories c ON c.id = i.category_id
     LEFT JOIN stock_item_positions p ON p.item_id = m.item_id AND p.position = m.position
     LEFT JOIN users u ON u.id = m.user_id
     WHERE i.shop_id = ? AND m.reason = 'deduct' AND m.voided_at IS NULL
       AND ((m.moved_at IS NULL AND m.created_at >= ? AND m.created_at < ?)
         OR (m.moved_at >= ? AND m.moved_at < ?))
     ORDER BY at, m.id`,
    [shopId, fromUtc, toUtc, `${from} 00:00:00`, `${addDays(to, 1)} 00:00:00`]
  );
  const rows = moves.map((m) => ({
    id: `m${m.id}`,
    movement_id: m.id,
    source: 'stock_item',
    day: m.day,
    at: m.backdated ? null : m.at,
    vehicle_model: m.vehicle_model,
    qty: Number(m.qty),
    part_code: m.part_code,
    part_name: m.part_name,
    position: m.position,
    position_label: m.position ? positionLabel(m.position) : null,
    category_name: m.category_name,
    user_id: m.user_id,
    user_name: m.user_name,
    note: m.note,
    job_id: m.job_id,
    vehicle_plate: m.vehicle_plate,
    no_vehicle: Boolean(m.no_vehicle),
    claim_id: m.claim_id,
  }));
  // the old rack / wing-arm stock (shop 1 only, stopped in 2026-10); rows already copied into stock_item_movements
  // are not counted twice
  if (shopId === 1) {
    // tenant-ok: the legacy rack / wing-arm tables belong to shop 1 only
    const [legacy] = await pool.execute(
      `SELECT t.id, t.created_at AS at, DATE_FORMAT(t.created_at + INTERVAL 7 HOUR, '%Y-%m-%d') AS day,
              t.vehicle_model, t.qty, t.note, t.user_id,
              COALESCE(r.model_code, w.sku) AS part_code, COALESCE(r.name, w.name) AS part_name,
              IF(t.rack_id IS NOT NULL, 'แร็ค (ระบบเก่า)', 'ปีกนก (ระบบเก่า)') AS category_name, u.full_name AS user_name
       FROM transactions t
       LEFT JOIN racks r ON r.id = t.rack_id
       LEFT JOIN wing_arms w ON w.id = t.wing_arm_id
       LEFT JOIN users u ON u.id = t.user_id
       WHERE t.type = 'OUT' AND t.created_at >= ? AND t.created_at < ?
         AND NOT EXISTS (SELECT 1 FROM stock_item_movements sm WHERE sm.legacy_tx_id = t.id)`,
      [fromUtc, toUtc]
    );
    for (const t of legacy) {
      rows.push({
        id: `t${t.id}`, movement_id: t.id, source: 'legacy', day: t.day, at: t.at, vehicle_model: t.vehicle_model,
        qty: Number(t.qty), part_code: t.part_code, part_name: t.part_name, position: null, position_label: null,
        category_name: t.category_name, user_id: t.user_id, user_name: t.user_name, note: t.note,
        job_id: null, vehicle_plate: null, no_vehicle: false, claim_id: null,
      });
    }
    rows.sort((a, b) => String(a.at || `${a.day} 99`).localeCompare(String(b.at || `${b.day} 99`)));
  }
  return attachCars(shopId, rows);
}

async function loadJobsByIds(shopId, ids) {
  if (ids.length === 0) return [];
  const [jobs] = await pool.query(
    `SELECT j.id, j.queue_no, j.job_date, j.status, j.customer_id, j.vehicle_id, j.quotation_id, j.claim_id,
            c.customer_name, v.license_plate, v.province, v.brand, v.model,
            q.quotation_no, q.status AS quotation_status
     FROM jobs j
     LEFT JOIN customers c ON c.id = j.customer_id
     LEFT JOIN vehicles v ON v.id = j.vehicle_id
     LEFT JOIN quotations q ON q.id = j.quotation_id AND q.shop_id = j.shop_id
     WHERE j.shop_id = ? AND j.id IN (?)`,
    [shopId, ids]
  );
  return jobs.map((j) => ({ ...j, job_date: String(j.job_date).slice(0, 10) }));
}

function carOf(job) {
  return {
    job_id: job.id,
    queue_no: job.queue_no,
    job_date: job.job_date,
    status: job.status,
    customer_name: job.customer_name,
    plate: joinText(job.license_plate, job.province),
    vehicle: joinText(job.brand, job.model),
    quotation_no: job.quotation_no,
  };
}

// Gives each row its car: the job picked, the come-back job of a claim, or a job of the same plate a few days before
// for a plate typed by hand. `car` is null when the row names no job.
async function attachCars(shopId, rows) {
  const claimIds = [...new Set(rows.filter((r) => !r.job_id && r.claim_id).map((r) => r.claim_id))];
  const jobOfClaim = new Map();
  if (claimIds.length > 0) {
    const [claimJobs] = await pool.query(
      'SELECT claim_id, MIN(id) AS job_id FROM jobs WHERE shop_id = ? AND claim_id IN (?) GROUP BY claim_id',
      [shopId, claimIds]
    );
    for (const cj of claimJobs) jobOfClaim.set(cj.claim_id, cj.job_id);
  }
  for (const r of rows) {
    if (!r.job_id && r.claim_id && jobOfClaim.has(r.claim_id)) r.job_id = jobOfClaim.get(r.claim_id);
  }

  // a plate typed by hand: the car of that plate on the board that day or the days before, when there is one
  const typed = rows.filter((r) => !r.job_id && r.vehicle_plate);
  if (typed.length > 0) {
    const days = typed.map((r) => r.day).sort();
    const [candidates] = await pool.execute(
      `SELECT j.id, j.job_date, v.license_plate FROM jobs j JOIN vehicles v ON v.id = j.vehicle_id
       WHERE j.shop_id = ? AND j.job_date BETWEEN ? AND ? AND v.license_plate IS NOT NULL`,
      [shopId, addDays(days[0], -PLATE_MATCH_DAYS), days[days.length - 1]]
    );
    for (const r of typed) {
      const plate = normalizePlate(r.vehicle_plate);
      const match = candidates
        .map((c) => ({ ...c, job_date: String(c.job_date).slice(0, 10) }))
        .filter((c) => c.job_date <= r.day && c.job_date >= addDays(r.day, -PLATE_MATCH_DAYS))
        .filter((c) => {
          const p = normalizePlate(c.license_plate);
          return p.length > 0 && (plate === p || plate.startsWith(p));
        })
        .sort((a, b) => b.job_date.localeCompare(a.job_date) || b.id - a.id)[0];
      if (match) {
        r.job_id = match.id;
        r.matched_by_plate = true;
      }
    }
  }

  const jobs = await loadJobsByIds(shopId, [...new Set(rows.filter((r) => r.job_id).map((r) => r.job_id))]);
  const byId = new Map(jobs.map((j) => [j.id, j]));
  for (const r of rows) {
    const job = r.job_id ? byId.get(r.job_id) : null;
    r.car = job ? carOf(job) : null;
    if (r.job_id && !job) r.job_id = null; // a job deleted since
  }
  return rows;
}

// What each car's bills charged: the approved quotations of the car on its day (the main one and extra bills, the
// same rule as GET /jobs/:id/quotations), and the claim case of a come-back job.
async function loadBillsForJobs(shopId, jobs) {
  const bills = new Map(jobs.map((j) => [j.id, []]));
  if (jobs.length === 0) return bills;

  const keyed = jobs.filter((j) => j.customer_id && j.vehicle_id);
  const mainIds = jobs.map((j) => j.quotation_id).filter(Boolean);
  const conditions = [];
  const params = [shopId];
  if (mainIds.length > 0) {
    conditions.push('id IN (?)');
    params.push(mainIds);
  }
  if (keyed.length > 0) {
    conditions.push('(customer_id, vehicle_id, quotation_date) IN (?)');
    params.push(keyed.map((j) => [j.customer_id, j.vehicle_id, j.job_date]));
  }
  let quotations = [];
  if (conditions.length > 0) {
    [quotations] = await pool.query(
      `SELECT id, quotation_no, quotation_date, customer_id, vehicle_id, status, total_amount
       FROM quotations WHERE shop_id = ? AND status = 'approved' AND (${conditions.join(' OR ')})`,
      params
    );
  }
  let quotationItems = [];
  if (quotations.length > 0) {
    [quotationItems] = await pool.query(
      `SELECT quotation_id, product_name, quantity, unit_price FROM quotation_items
       WHERE quotation_id IN (?) ORDER BY quotation_id, id`,
      [quotations.map((q) => q.id)]
    );
  }
  const claimIds = jobs.map((j) => j.claim_id).filter(Boolean);
  let claims = [];
  let claimItems = [];
  if (claimIds.length > 0) {
    [claims] = await pool.query('SELECT id, claim_no FROM claims WHERE shop_id = ? AND id IN (?)', [shopId, claimIds]);
    if (claims.length > 0) {
      [claimItems] = await pool.query(
        'SELECT claim_id, product_name, quantity, unit_price FROM claim_items WHERE claim_id IN (?) ORDER BY claim_id, id',
        [claims.map((c) => c.id)]
      );
    }
  }

  const itemLine = (i) => ({ name: i.product_name, qty: Number(i.quantity), unit_price: Number(i.unit_price) });
  for (const job of jobs) {
    const list = bills.get(job.id);
    for (const q of quotations) {
      const qDate = String(q.quotation_date).slice(0, 10);
      const mine = q.id === job.quotation_id
        || (q.customer_id === job.customer_id && q.vehicle_id === job.vehicle_id && qDate === job.job_date);
      if (!mine) continue;
      list.push({
        kind: 'quotation',
        doc_no: q.quotation_no,
        total: Number(q.total_amount),
        items: quotationItems.filter((i) => i.quotation_id === q.id).map(itemLine),
      });
    }
    const claim = job.claim_id ? claims.find((c) => c.id === job.claim_id) : null;
    if (claim) {
      const items = claimItems.filter((i) => i.claim_id === claim.id).map(itemLine);
      list.push({ kind: 'claim', doc_no: claim.claim_no, total: items.reduce((s, i) => s + i.qty * i.unit_price, 0), items });
    }
  }
  return bills;
}

// rows: from loadDeductions. billedJobIds: the cars of the period that were done (their bill was approved) or came
// back for a claim, shown even when nothing was paid out for them. Returns { cars, typed, no_vehicle, unknown }.
async function buildCarGroups(shopId, rows, billedJobIds = []) {
  const jobIds = [...new Set([...rows.filter((r) => r.job_id).map((r) => r.job_id), ...billedJobIds])];
  const jobs = await loadJobsByIds(shopId, jobIds);
  const bills = await loadBillsForJobs(shopId, jobs);

  const cars = jobs.map((job) => {
    const deductions = rows.filter((r) => r.job_id === job.id);
    const jobBills = bills.get(job.id) || [];
    const flags = [];
    if (jobBills.length === 0 && deductions.length > 0) flags.push('no_bill');
    if (jobBills.length > 0 && deductions.length === 0) flags.push('no_stock');
    return {
      ...carOf(job),
      bills: jobBills,
      deductions,
      deducted_qty: deductions.reduce((s, r) => s + r.qty, 0),
      flags,
    };
  }).sort((a, b) => a.job_date.localeCompare(b.job_date)
    || (Number(a.queue_no) || 9999) - (Number(b.queue_no) || 9999) || a.job_id - b.job_id);

  // plates typed by hand that match no car on the board, one group per plate
  const typedMap = new Map();
  for (const r of rows.filter((x) => !x.job_id && x.vehicle_plate)) {
    const key = normalizePlate(r.vehicle_plate);
    if (!typedMap.has(key)) typedMap.set(key, { plate: r.vehicle_plate, deductions: [] });
    typedMap.get(key).deductions.push(r);
  }
  return {
    cars,
    typed: [...typedMap.values()],
    no_vehicle: rows.filter((r) => !r.job_id && !r.vehicle_plate && r.no_vehicle),
    unknown: rows.filter((r) => !r.job_id && !r.vehicle_plate && !r.no_vehicle),
  };
}

module.exports = { loadDeductions, buildCarGroups, normalizePlate, loadBillsForJobs };
