// The daily report (รายงานผลประจำวัน) the shop sends to the owner every evening: the cars of the day and what came of
// each (done / not done and why / appointment / still deciding), the day's sales, the cars of that day not delivered
// yet, the stock paid out and received that day, and the last 14 days for the trend charts. One request returns
// everything so the page, its picture and its PDF always show the same numbers.
const express = require('express');
const pool = require('../db/pool');
const { authenticate, requireManager } = require('../middleware/auth');
const { MAIN_PATH } = require('../utils/jobStatusFlow');
const { loadReceiptsByDate, methodBreakdown } = require('../utils/receiptsByDate');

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

async function loadDeductions(shopId, date) {
  const [fromUtc, toUtc] = utcRangeOfThaiDay(date);
  // moved_at is set only when the deduction was dated by hand; its date part is the day picked on the page
  const [moves] = await pool.execute(
    `SELECT m.id, COALESCE(m.moved_at, m.created_at) AS at, (m.moved_at IS NOT NULL) AS backdated,
            m.vehicle_model, m.position, (m.qty_before - m.qty_after) AS qty, m.note,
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
     ORDER BY at`,
    [shopId, fromUtc, toUtc, `${date} 00:00:00`, `${addDays(date, 1)} 00:00:00`]
  );
  const rows = moves.map((m) => ({
    id: `m${m.id}`,
    at: m.backdated ? null : m.at,
    vehicle_model: m.vehicle_model,
    qty: Number(m.qty),
    part_code: m.part_code,
    part_name: m.part_name,
    position: m.position,
    category_name: m.category_name,
    user_name: m.user_name,
    note: m.note,
  }));
  // the old rack / wing-arm stock (shop 1 only, stopped in 2026-10); rows already copied into stock_item_movements
  // are not counted twice
  if (shopId === 1) {
    // tenant-ok: the legacy rack / wing-arm tables belong to shop 1 only
    const [legacy] = await pool.execute(
      `SELECT t.id, t.created_at AS at, t.vehicle_model, t.qty, t.note,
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
      rows.push({ id: `t${t.id}`, at: t.at, vehicle_model: t.vehicle_model, qty: Number(t.qty), part_code: t.part_code, part_name: t.part_name, position: null, category_name: t.category_name, user_name: t.user_name, note: t.note });
    }
  }
  return rows;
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
      loadDeductions(req.shopId, date),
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
        trend,
      },
    });
  } catch (err) {
    console.error('Error loading daily report:', err);
    res.status(500).json({ error: 'โหลดรายงานประจำวันไม่สำเร็จ' });
  }
});

module.exports = router;
module.exports.outcomeOf = outcomeOf;
