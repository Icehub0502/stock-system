// The daily report (รายงานผลประจำวัน) the shop sends to the owner every evening: the cars of the day and what came of
// each (done / not done and why / appointment / still deciding), the day's sales, the cars of that day not delivered
// yet, the stock paid out and received that day, and the last 14 days for the trend charts. One request returns
// everything so the page, its picture and its PDF always show the same numbers.
const express = require('express');
const pool = require('../db/pool');
const { authenticate, requireManager } = require('../middleware/auth');
const { MAIN_PATH } = require('../utils/jobStatusFlow');
const { loadReceiptsByDate, methodBreakdown } = require('../utils/receiptsByDate');
const { loadDeductions, buildCarGroups } = require('../utils/stockOutReport');
const { parseBillLines } = require('../utils/jobParts');

const router = express.Router();
router.use(authenticate);

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TREND_DAYS = 14;
const THAI_OFFSET_HOURS = 7;

// statuses of a car that was approved and is not delivered yet (the "รถที่รอส่งมอบ" page uses the same range)
const PENDING_DELIVERY_STATUSES = MAIN_PATH.slice(MAIN_PATH.indexOf('approved'), MAIN_PATH.indexOf('delivered'));
const DONE_STATUSES = MAIN_PATH.slice(MAIN_PATH.indexOf('approved'));

function isRealDate(value) {
  if (!DATE_RE.test(String(value || ''))) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

function addDays(date, days) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function thaiToday() {
  return new Date(Date.now() + THAI_OFFSET_HOURS * 3600 * 1000).toISOString().slice(0, 10);
}

// Timestamps are stored in UTC (server and MySQL run on UTC): a Thai calendar day is [day-1 17:00, day 17:00) UTC
function utcRangeOfThaiDay(date) {
  return [`${addDays(date, -1)} 17:00:00`, `${date} 17:00:00`];
}

// What became of one car of the day. The job's own status wins where it records that day's decision (a car scheduled
// or declined that day keeps that outcome even when the quotation is approved later on a new queue); otherwise the
// quotation's status says it.
function outcomeOf(job, laterJobQuotationIds) {
  if (job.claim_id) return 'comeback';
  if (job.status === 'rejected') return 'declined';
  if (job.status === 'scheduled') return 'appointment';
  if (DONE_STATUSES.includes(job.status)) return 'done';
  const q = job.quotation_status;
  if (!job.quotation_id || !q) return 'not_quoted';
  if (q === 'declined') return 'declined';
  if (q === 'scheduled' || q === 'no_date') return 'appointment';
  if (q === 'approved') {
    // taken off the lift and the quotation approved on a later queue: that day it was an appointment
    return job.status === 'carout' && laterJobQuotationIds.has(`${job.quotation_id}:${job.id}`) ? 'appointment' : 'done';
  }
  return 'waiting';
}

function emptyCounts() {
  return { total: 0, quoted: 0, done: 0, declined: 0, appointment: 0, waiting: 0, comeback: 0, not_quoted: 0 };
}

function pct(part, whole) {
  return whole > 0 ? Math.round((part / whole) * 1000) / 10 : 0;
}

async function loadJobs(shopId, from, to) {
  const [jobs] = await pool.execute(
    `SELECT j.id, j.job_no, j.queue_no, j.job_date, j.status, j.quotation_id, j.claim_id, j.note,
            c.customer_name, c.phone,
            v.license_plate, v.province, v.brand, v.model,
            q.quotation_no, q.status AS quotation_status, q.total_amount, q.deposit_amount,
            q.scheduled_date, q.decline_reason, q.decline_note, q.product_summary
     FROM jobs j
     LEFT JOIN customers c ON c.id = j.customer_id
     LEFT JOIN vehicles v ON v.id = j.vehicle_id
     LEFT JOIN quotations q ON q.id = j.quotation_id AND q.shop_id = j.shop_id
     WHERE j.shop_id = ? AND j.job_date BETWEEN ? AND ?
     ORDER BY j.job_date, j.queue_no IS NULL, j.queue_no + 0, j.id`,
    [shopId, from, to]
  );
  // a carout car whose quotation sits on a later queue came back for an appointment
  const laterJobQuotationIds = new Set();
  const carout = jobs.filter((j) => j.status === 'carout' && j.quotation_id);
  if (carout.length > 0) {
    const [later] = await pool.query(
      `SELECT j.quotation_id, j.job_date, j.id FROM jobs j
       WHERE j.shop_id = ? AND j.quotation_id IN (?)`,
      [shopId, [...new Set(carout.map((j) => j.quotation_id))]]
    );
    for (const job of carout) {
      if (later.some((l) => l.quotation_id === job.quotation_id && l.id !== job.id && String(l.job_date) > String(job.job_date))) {
        laterJobQuotationIds.add(`${job.quotation_id}:${job.id}`);
      }
    }
  }
  // decline_reason holds a decline_reasons id, or 'other' (always with a note); a reason deleted since counts as other
  const [reasons] = await pool.execute('SELECT id, label FROM decline_reasons WHERE shop_id = ?', [shopId]);
  const reasonLabel = new Map(reasons.map((r) => [String(r.id), r.label]));
  return jobs.map((j) => {
    const outcome = outcomeOf(j, laterJobQuotationIds);
    return {
      ...j,
      job_date: String(j.job_date).slice(0, 10),
      total_amount: j.total_amount == null ? null : Number(j.total_amount),
      deposit_amount: j.deposit_amount == null ? null : Number(j.deposit_amount),
      decline_reason_label: j.decline_reason ? (reasonLabel.get(String(j.decline_reason)) || 'อื่นๆ') : null,
      outcome,
    };
  });
}

function countOutcomes(jobs) {
  const counts = emptyCounts();
  for (const j of jobs) {
    counts.total += 1;
    counts[j.outcome] += 1;
  }
  counts.quoted = counts.done + counts.declined + counts.appointment + counts.waiting;
  return counts;
}

async function loadReceived(shopId, date) {
  const [fromUtc, toUtc] = utcRangeOfThaiDay(date);
  const [moves] = await pool.execute(
    `SELECT m.id, m.created_at AS at, m.position, (m.qty_after - m.qty_before) AS qty,
            COALESCE(p.oem_code, i.oem_code) AS part_code, i.description AS part_name, c.name AS category_name,
            s.id AS session_id, s.invoice_no, s.bill_date, s.supplier_name, u.full_name AS user_name
     FROM stock_item_movements m
     JOIN stock_items i ON i.id = m.item_id
     JOIN stock_categories c ON c.id = i.category_id
     LEFT JOIN stock_item_positions p ON p.item_id = m.item_id AND p.position = m.position
     LEFT JOIN receipt_sessions s ON s.id = m.receipt_session_id AND s.shop_id = i.shop_id
     LEFT JOIN users u ON u.id = m.user_id
     WHERE i.shop_id = ? AND m.reason = 'receive' AND m.voided_at IS NULL
       AND m.created_at >= ? AND m.created_at < ?
     ORDER BY m.created_at`,
    [shopId, fromUtc, toUtc]
  );
  const rows = moves.map((m) => ({
    id: `m${m.id}`, at: m.at, qty: Number(m.qty), part_code: m.part_code, part_name: m.part_name, position: m.position,
    category_name: m.category_name, session_id: m.session_id, invoice_no: m.invoice_no,
    bill_date: m.bill_date ? String(m.bill_date).slice(0, 10) : null, supplier_name: m.supplier_name, user_name: m.user_name,
  }));
  if (shopId === 1) {
    // tenant-ok: the legacy rack / wing-arm tables belong to shop 1 only
    const [legacy] = await pool.execute(
      `SELECT t.id, t.created_at AS at, t.qty,
              COALESCE(r.model_code, w.sku) AS part_code, COALESCE(r.name, w.name) AS part_name,
              IF(t.rack_id IS NOT NULL, 'แร็ค (ระบบเก่า)', 'ปีกนก (ระบบเก่า)') AS category_name,
              s.id AS session_id, s.invoice_no, s.bill_date, s.supplier_name, u.full_name AS user_name
       FROM transactions t
       LEFT JOIN racks r ON r.id = t.rack_id
       LEFT JOIN wing_arms w ON w.id = t.wing_arm_id
       LEFT JOIN receipt_sessions s ON s.id = t.receipt_session_id AND s.shop_id = 1
       LEFT JOIN users u ON u.id = t.user_id
       WHERE t.type = 'IN' AND t.created_at >= ? AND t.created_at < ?`,
      [fromUtc, toUtc]
    );
    for (const t of legacy) {
      rows.push({
        id: `t${t.id}`, at: t.at, qty: Number(t.qty), part_code: t.part_code, part_name: t.part_name, position: null,
        category_name: t.category_name, session_id: t.session_id, invoice_no: t.invoice_no,
        bill_date: t.bill_date ? String(t.bill_date).slice(0, 10) : null, supplier_name: t.supplier_name, user_name: t.user_name,
      });
    }
  }
  return rows;
}

// สต๊อกผิดปกติ of a day, for the manager to clear the same evening:
//   edits        quantities changed by hand (and undone deductions / receipts)
//   counts       stock counts applied, with how much they moved
//   delivered    cars delivered with parts of their bill never paid out of the stock, and the reason given
//   no_bill      cars that took parts with no approved bill
//   no_stock     cars delivered that day whose bill has parts, with nothing paid out for them
async function loadStockAlerts(shopId, date, deductions, dayJobs) {
  const [fromUtc, toUtc] = utcRangeOfThaiDay(date);
  const [edits] = await pool.execute(
    `SELECT m.id, m.created_at AS at, m.position, m.qty_before, m.qty_after, m.note,
            COALESCE(p.oem_code, i.oem_code) AS part_code, i.description AS part_name, u.full_name AS user_name
     FROM stock_item_movements m
     JOIN stock_items i ON i.id = m.item_id
     LEFT JOIN stock_item_positions p ON p.item_id = m.item_id AND p.position = m.position
     LEFT JOIN users u ON u.id = m.user_id
     WHERE i.shop_id = ? AND m.reason IN ('set', 'adjust') AND m.created_at >= ? AND m.created_at < ?
     ORDER BY m.created_at`,
    [shopId, fromUtc, toUtc]
  );
  const [counts] = await pool.execute(
    `SELECT t.id, t.kind, c.name AS category_name, u.full_name AS user_name, t.closed_at AS at,
            SUM(l.applied_diff <> 0) AS changed,
            COALESCE(SUM(GREATEST(l.applied_diff, 0)), 0) AS plus, COALESCE(SUM(LEAST(l.applied_diff, 0)), 0) AS minus
     FROM stock_takes t
     LEFT JOIN stock_categories c ON c.id = t.category_id AND c.shop_id = t.shop_id
     LEFT JOIN users u ON u.id = t.closed_by
     LEFT JOIN stock_take_lines l ON l.count_id = t.id
     WHERE t.shop_id = ? AND t.status = 'applied' AND t.closed_at >= ? AND t.closed_at < ?
     GROUP BY t.id ORDER BY t.closed_at`,
    [shopId, fromUtc, toUtc]
  );
  const [delivered] = await pool.execute(
    `SELECT h.job_id, h.note, h.changed_at AS at, j.queue_no, v.license_plate, v.province, u.full_name AS user_name
     FROM job_status_history h
     JOIN jobs j ON j.id = h.job_id AND j.shop_id = ?
     LEFT JOIN vehicles v ON v.id = j.vehicle_id
     LEFT JOIN users u ON u.id = h.changed_by
     WHERE h.status = 'delivered' AND h.note IS NOT NULL AND h.changed_at >= ? AND h.changed_at < ?
     ORDER BY h.changed_at`,
    [shopId, fromUtc, toUtc]
  );
  // pick slips still not paid out in full (any day): the parts are on the shelf for a car and nobody handed them out
  const [openSlips] = await pool.execute(
    `SELECT s.id, s.slip_no, s.status, s.issued_at, j.queue_no, v.license_plate, v.province,
            (SELECT COALESCE(SUM(l.qty - l.picked_qty), 0) FROM pick_slip_lines l WHERE l.slip_id = s.id) AS left_qty
     FROM pick_slips s
     JOIN jobs j ON j.id = s.job_id AND j.shop_id = s.shop_id
     LEFT JOIN vehicles v ON v.id = j.vehicle_id
     WHERE s.shop_id = ? AND s.status IN ('open', 'partial') AND s.issued_at < ?
     ORDER BY s.issued_at`,
    [shopId, toUtc]
  );
  const deliveredIds = dayJobs.filter((j) => j.status === 'delivered').map((j) => j.id);
  const [categories] = await pool.execute('SELECT id, name FROM stock_categories WHERE shop_id = ? AND is_active = 1', [shopId]);
  const groups = await buildCarGroups(shopId, deductions, deliveredIds);
  const carText = (c) => [c.queue_no ? `คิว ${c.queue_no}` : null, c.plate].filter(Boolean).join(' · ');
  return {
    edits: edits.map((e) => ({
      id: e.id, at: e.at, part_code: e.part_code, part_name: e.part_name, position: e.position,
      qty_before: e.qty_before, qty_after: e.qty_after, note: e.note, user_name: e.user_name,
      kind: String(e.note || '').startsWith('ยกเลิก') ? 'undo' : 'edit',
    })),
    counts: counts.map((c) => ({
      id: c.id, title: c.kind === 'spot' ? 'สุ่มนับ' : `หมวด ${c.category_name || '-'}`, at: c.at, user_name: c.user_name,
      changed: Number(c.changed || 0), plus: Number(c.plus), minus: -Number(c.minus),
    })),
    delivered: delivered.map((d) => ({
      job_id: d.job_id, at: d.at, note: d.note, user_name: d.user_name,
      car: [d.queue_no ? `คิว ${d.queue_no}` : null, [d.license_plate, d.province].filter(Boolean).join(' ')].filter(Boolean).join(' · '),
    })),
    open_slips: openSlips.map((s) => ({
      id: s.id, slip_no: s.slip_no, status: s.status, issued_at: s.issued_at, left_qty: Number(s.left_qty),
      car: [s.queue_no ? `คิว ${s.queue_no}` : null, [s.license_plate, s.province].filter(Boolean).join(' ')].filter(Boolean).join(' · '),
    })),
    no_bill: groups.cars.filter((c) => c.flags.includes('no_bill')).map((c) => ({ job_id: c.job_id, car: carText(c), deducted_qty: c.deducted_qty })),
    // only bills that name parts of a stock category: a bill of labour or alignment pays nothing out
    no_stock: groups.cars.filter((c) => c.flags.includes('no_stock'))
      .map((c) => ({
        job_id: c.job_id,
        car: carText(c),
        parts: parseBillLines(c.bills.flatMap((b) => b.items.map((i) => ({ product_name: i.name, quantity: i.qty, unit_price: i.unit_price }))), categories)
          .filter((p) => p.category_id).map((p) => p.name),
      }))
      .filter((c) => c.parts.length > 0),
  };
}

async function loadSalesTrend(shopId, from, to) {
  const [rows] = await pool.execute(
    `SELECT DATE_FORMAT(receipt_date, '%Y-%m-%d') AS date, COUNT(*) AS bill_count, COALESCE(SUM(total_amount), 0) AS total
     FROM receipts WHERE shop_id = ? AND receipt_date BETWEEN ? AND ?
     GROUP BY receipt_date`,
    [shopId, from, to]
  );
  return new Map(rows.map((r) => [r.date, { bill_count: Number(r.bill_count), total: Number(r.total) }]));
}

router.get('/daily', requireManager, async (req, res) => {
  const date = req.query.date || thaiToday();
  if (!isRealDate(date)) return res.status(400).json({ error: 'รูปแบบวันที่ไม่ถูกต้อง' });
  const trendFrom = addDays(date, -(TREND_DAYS - 1));

  try {
    const [jobs, receipts, deductions, received, salesByDay] = await Promise.all([
      loadJobs(req.shopId, trendFrom, date),
      loadReceiptsByDate(req.shopId, date),
      loadDeductions(req.shopId, date, date),
      loadReceived(req.shopId, date),
      loadSalesTrend(req.shopId, trendFrom, date),
    ]);

    const dayJobs = jobs.filter((j) => j.job_date === date);
    const counts = countOutcomes(dayJobs);
    const rates = {
      done: pct(counts.done, counts.quoted),
      declined: pct(counts.declined, counts.quoted),
      appointment: pct(counts.appointment, counts.quoted),
      waiting: pct(counts.waiting, counts.quoted),
    };

    // why the declined cars were not done, most frequent first
    const reasonMap = new Map();
    for (const j of dayJobs.filter((x) => x.outcome === 'declined')) {
      const label = j.decline_reason_label || 'ไม่ระบุเหตุผล';
      reasonMap.set(label, (reasonMap.get(label) || 0) + 1);
    }
    const declineReasons = [...reasonMap.entries()]
      .map(([label, count]) => ({ label, count }))
      .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label, 'th'));

    const salesTotal = receipts.reduce((sum, r) => sum + Number(r.total_amount || 0), 0);
    const sales = {
      bill_count: receipts.length,
      customer_count: new Set(receipts.map((r) => r.customer_code || r.customer_name)).size,
      total: salesTotal,
      by_method: methodBreakdown(receipts),
      bills: receipts,
    };

    // the cars of this day that were approved and are not delivered yet (older ones are moved to a later day from
    // the "รถที่รอส่งมอบ" page)
    const pending = dayJobs.filter((j) => PENDING_DELIVERY_STATUSES.includes(j.status));
    const stockAlerts = await loadStockAlerts(req.shopId, date, deductions, dayJobs);

    const trend = [];
    for (let i = 0; i < TREND_DAYS; i += 1) {
      const d = addDays(trendFrom, i);
      const c = countOutcomes(jobs.filter((j) => j.job_date === d));
      const s = salesByDay.get(d) || { bill_count: 0, total: 0 };
      trend.push({ date: d, cars: c.total, quoted: c.quoted, done: c.done, declined: c.declined, appointment: c.appointment, sales_total: s.total, bill_count: s.bill_count });
    }

    res.json({
      success: true,
      data: {
        date,
        counts,
        rates,
        jobs: dayJobs,
        decline_reasons: declineReasons,
        sales,
        pending,
        deductions,
        received,
        stock_alerts: stockAlerts,
        trend,
      },
    });
  } catch (err) {
    console.error('Error loading daily report:', err);
    res.status(500).json({ error: 'โหลดรายงานประจำวันไม่สำเร็จ' });
  }
});

const STOCK_OUT_MAX_DAYS = 93;

// สรุปสินค้าออก: every part paid out over a period with its car, and the same grouped by car next to what the car's
// bills charged. from / to are Thai days, default today; at most STOCK_OUT_MAX_DAYS days.
router.get('/stock-out', requireManager, async (req, res) => {
  const from = req.query.from || thaiToday();
  const to = req.query.to || from;
  if (!isRealDate(from) || !isRealDate(to)) return res.status(400).json({ error: 'รูปแบบวันที่ไม่ถูกต้อง' });
  if (to < from) return res.status(400).json({ error: 'วันที่เริ่มต้องไม่หลังวันที่สิ้นสุด' });
  if (addDays(from, STOCK_OUT_MAX_DAYS - 1) < to) {
    return res.status(400).json({ error: `เลือกช่วงได้ไม่เกิน ${STOCK_OUT_MAX_DAYS} วัน` });
  }
  try {
    const [rows, jobs] = await Promise.all([loadDeductions(req.shopId, from, to), loadJobs(req.shopId, from, to)]);
    // the cars of the period whose bill was approved, or that came back for a claim: listed even with nothing paid out
    const billedJobIds = jobs.filter((j) => j.outcome === 'done' || j.outcome === 'comeback').map((j) => j.id);
    const groups = await buildCarGroups(req.shopId, rows, billedJobIds);
    res.json({
      success: true,
      data: {
        from,
        to,
        summary: {
          movements: rows.length,
          kinds: new Set(rows.map((r) => r.part_code || r.part_name)).size,
          qty: rows.reduce((s, r) => s + r.qty, 0),
          cars: groups.cars.filter((c) => c.deductions.length > 0).length + groups.typed.length,
          without_car: groups.unknown.length,
        },
        rows,
        ...groups,
      },
    });
  } catch (err) {
    console.error('Error loading the stock-out report:', err);
    res.status(500).json({ error: 'โหลดสรุปสินค้าออกไม่สำเร็จ' });
  }
});

module.exports = router;
module.exports.outcomeOf = outcomeOf;
