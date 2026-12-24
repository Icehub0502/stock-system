// Numbers for planning promotions, shown on the staff dashboard (routes/dashboard.routes.js) to roles that may see money.
// All of them are read from what the shop already records: bills (receipts / receipt_items), quotations, queue jobs and
// the appointment history. Nothing here writes.
const pool = require('../db/pool');
const { isOpenWeekday, isOpenDay } = require('./shopDays');
const { FALLBACK_SERVICE_CATEGORY, cleanCategoryText } = require('./serviceCategories');

const PROMO_CATEGORY = 'ชุดโปรช่วงล่าง';
const LABOUR_CATEGORY = 'ค่าแรง';
const THAI_WEEKDAYS = ['อาทิตย์', 'จันทร์', 'อังคาร', 'พุธ', 'พฤหัสบดี', 'ศุกร์', 'เสาร์']; // MySQL DAYOFWEEK 1..7

// A bill line that is a part of a promo set ("- ปีกนกล่าง L+R"): the set's header line already carries the set
const SET_PART_SQL = "TRIM(ri.product_name_snapshot) LIKE '-%'";

// Names of the shop's promo sets and the header line each one puts on a bill (its first part, see
// frontend ReceiptFormModal / QuotationFormModal expandSetIntoItems), with the set's category
async function loadPromoSets(shopId) {
  const [sets] = await pool.execute(
    `SELECT si.product_name, si.category,
            (SELECT c.component_name FROM service_item_components c WHERE c.service_item_id = si.id ORDER BY c.id LIMIT 1) AS header
       FROM service_items si WHERE si.shop_id = ? AND si.is_set = 1`,
    [shopId]
  );
  const byName = new Map();
  for (const s of sets) {
    const category = cleanCategoryText(s.category) || PROMO_CATEGORY;
    for (const n of [s.product_name, s.header]) if (n) byName.set(String(n).trim(), category);
  }
  return byName;
}

function isPromoName(name, promoSets) {
  return promoSets.has(name) || name.startsWith('ชุดโปร');
}

// 1. revenue per category of item, against the previous period. A bill line is put in the category of the sale / service
//    item with the same name (bill lines are typed or picked by name, they keep no link to the item); a promo set header
//    in the set's category; labour lines under ค่าแรง; anything else under อื่นๆ. Discount lines are left out.
async function salesByCategory(shopId, from, to, prevFrom, prevTo) {
  const [items] = await pool.execute(
    'SELECT product_name, category FROM service_items WHERE shop_id = ? ORDER BY is_active DESC, id',
    [shopId]
  );
  const categoryOf = new Map();
  for (const it of items) {
    const name = String(it.product_name || '').trim();
    if (name && !categoryOf.has(name)) categoryOf.set(name, cleanCategoryText(it.category) || FALLBACK_SERVICE_CATEGORY);
  }
  const promoSets = await loadPromoSets(shopId);
  const pick = (name) => {
    if (promoSets.has(name)) return promoSets.get(name);
    if (name.startsWith('ชุดโปร')) return PROMO_CATEGORY;
    if (name.includes('ค่าแรง')) return LABOUR_CATEGORY;
    return categoryOf.get(name) || FALLBACK_SERVICE_CATEGORY;
  };
  const load = async (a, b) => {
    const [rows] = await pool.execute(
      `SELECT TRIM(ri.product_name_snapshot) AS name, COALESCE(SUM(ri.amount), 0) AS revenue, COUNT(DISTINCT ri.receipt_id) AS bills
         FROM receipt_items ri JOIN receipts r ON r.id = ri.receipt_id
        WHERE r.shop_id = ? AND r.receipt_date BETWEEN ? AND ?
          AND ri.product_name_snapshot IS NOT NULL AND TRIM(ri.product_name_snapshot) <> '' AND NOT (${SET_PART_SQL})
          AND ri.product_name_snapshot NOT LIKE '%ส่วนลด%' AND ri.amount > 0
        GROUP BY name`,
      [shopId, a, b]
    );
    const out = new Map();
    for (const r of rows) {
      const cat = pick(r.name);
      out.set(cat, (out.get(cat) || 0) + Number(r.revenue));
    }
    return out;
  };
  const [cur, prev] = await Promise.all([load(from, to), load(prevFrom, prevTo)]);
  const cats = new Set([...cur.keys(), ...prev.keys()]);
  return [...cats].map((category) => {
    const revenue = Math.round(cur.get(category) || 0);
    const prevRevenue = Math.round(prev.get(category) || 0);
    return {
      category,
      revenue,
      prev_revenue: prevRevenue,
      change_pct: prevRevenue > 0 ? Math.round(((revenue - prevRevenue) / prevRevenue) * 1000) / 10 : null,
    };
  }).filter((c) => c.revenue > 0 || c.prev_revenue > 0)
    .sort((a, b) => b.revenue - a.revenue || b.prev_revenue - a.prev_revenue);
}

// 2. quotations of the period: how many were approved, how many declined, and why (the reasons staff pick)
async function closeRate(shopId, from, to) {
  const [[t]] = await pool.execute(
    `SELECT COUNT(*) AS offered, COALESCE(SUM(status = 'approved'), 0) AS approved, COALESCE(SUM(status = 'declined'), 0) AS declined,
            COALESCE(SUM(CASE WHEN status = 'approved' THEN total_amount ELSE 0 END), 0) AS approved_value,
            COALESCE(SUM(CASE WHEN status = 'declined' THEN total_amount ELSE 0 END), 0) AS declined_value
       FROM quotations WHERE shop_id = ? AND quotation_date BETWEEN ? AND ? AND status <> 'transferred'`,
    [shopId, from, to]
  );
  const [reasons] = await pool.execute(
    `SELECT COALESCE(CASE WHEN q.decline_reason = 'other' THEN 'อื่น ๆ' ELSE dr.label END, 'ไม่ระบุเหตุผล') AS reason,
            COUNT(*) AS cnt, COALESCE(SUM(q.total_amount), 0) AS value
       FROM quotations q LEFT JOIN decline_reasons dr ON dr.id = q.decline_reason
      WHERE q.shop_id = ? AND q.status = 'declined' AND q.quotation_date BETWEEN ? AND ?
      GROUP BY reason ORDER BY cnt DESC, value DESC`,
    [shopId, from, to]
  );
  const approved = Number(t.approved);
  const declined = Number(t.declined);
  return {
    offered: Number(t.offered),
    approved,
    declined,
    open: Number(t.offered) - approved - declined,
    approved_value: Math.round(Number(t.approved_value)),
    declined_value: Math.round(Number(t.declined_value)),
    // of the quotations the customer has answered
    close_rate: approved + declined > 0 ? Math.round((approved / (approved + declined)) * 100) : null,
    decline_reasons: reasons.map((r) => ({ reason: r.reason, count: Number(r.cnt), value: Math.round(Number(r.value)) })),
  };
}

// 3. revenue per day of the week the shop is open: the average of each weekday over the period (days with no sale
//    count as 0)
async function salesByWeekday(shopId, from, to, holidays) {
  const [rows] = await pool.execute(
    `SELECT DAYOFWEEK(receipt_date) AS dow, COALESCE(SUM(total_amount), 0) AS revenue, COUNT(*) AS bills
       FROM receipts WHERE shop_id = ? AND receipt_date BETWEEN ? AND ? GROUP BY dow`,
    [shopId, from, to]
  );
  const [jobs] = await pool.execute(
    'SELECT DAYOFWEEK(job_date) AS dow, COUNT(*) AS cars FROM jobs WHERE shop_id = ? AND job_date BETWEEN ? AND ? GROUP BY dow',
    [shopId, from, to]
  );
  // how many times the shop was open on each weekday in the period
  const occurs = new Array(7).fill(0);
  const start = Date.parse(`${from}T00:00:00Z`);
  const end = Date.parse(`${to}T00:00:00Z`);
  for (let t = start; t <= end; t += 86400000) {
    if (isOpenDay(new Date(t).toISOString().slice(0, 10), holidays)) occurs[new Date(t).getUTCDay()] += 1;
  }
  const byDow = new Map(rows.map((r) => [Number(r.dow), r]));
  const carsByDow = new Map(jobs.map((r) => [Number(r.dow), Number(r.cars)]));
  // Monday first, like a shop week
  return [2, 3, 4, 5, 6, 7, 1].filter((dow) => isOpenWeekday(dow - 1)).map((dow) => {
    const r = byDow.get(dow);
    const n = occurs[dow - 1];
    const revenue = r ? Number(r.revenue) : 0;
    return {
      weekday: THAI_WEEKDAYS[dow - 1],
      days: n,
      avg_revenue: n > 0 ? Math.round(revenue / n) : 0,
      avg_bills: n > 0 ? Math.round(((r ? Number(r.bills) : 0) / n) * 10) / 10 : 0,
      avg_cars: n > 0 ? Math.round(((carsByDow.get(dow) || 0) / n) * 10) / 10 : 0,
    };
  });
}

// 4. car models that came in during the period, and how many of those cars have never bought a promo set (ever)
async function modelsWithoutPromo(shopId, from, to, limit) {
  const promoSets = await loadPromoSets(shopId);
  const names = [...promoSets.keys()];
  const [rows] = await pool.query(
    `SELECT g.brand, g.model, g.cars, g.with_promo
       FROM (SELECT t.brand, t.model, COUNT(*) AS cars, COALESCE(SUM(t.has_promo), 0) AS with_promo
       FROM (SELECT v.id, v.brand, v.model,
                    EXISTS (SELECT 1 FROM receipts r JOIN receipt_items ri ON ri.receipt_id = r.id
                             WHERE r.shop_id = j.shop_id AND r.vehicle_id = v.id
                               AND (TRIM(ri.product_name_snapshot) LIKE 'ชุดโปร%'
                                    OR TRIM(ri.product_name_snapshot) IN (?))) AS has_promo
               FROM jobs j JOIN vehicles v ON v.id = j.vehicle_id
              WHERE j.shop_id = ? AND j.job_date BETWEEN ? AND ?
              GROUP BY v.id, v.brand, v.model, j.shop_id) t
      GROUP BY t.brand, t.model) g
      WHERE g.cars > g.with_promo
      ORDER BY (g.cars - g.with_promo) DESC, g.cars DESC
      LIMIT ${Number(limit)}`,
    [names.length ? names : [''], shopId, from, to]
  );
  return rows.map((r) => ({
    brand: r.brand, model: r.model, cars: Number(r.cars), with_promo: Number(r.with_promo),
    without_promo: Number(r.cars) - Number(r.with_promo),
  }));
}

// 6. paying customers of the period: first bill ever in this period (new) or came back (returning)
async function customerMix(shopId, from, to) {
  const [[t]] = await pool.execute(
    `SELECT COUNT(*) AS customers, COALESCE(SUM(x.first_date >= ?), 0) AS new_customers,
            COALESCE(SUM(CASE WHEN x.first_date >= ? THEN x.revenue ELSE 0 END), 0) AS new_revenue,
            COALESCE(SUM(x.revenue), 0) AS revenue
       FROM (SELECT r.customer_id, SUM(r.total_amount) AS revenue,
                    (SELECT MIN(r2.receipt_date) FROM receipts r2 WHERE r2.shop_id = r.shop_id AND r2.customer_id = r.customer_id) AS first_date
               FROM receipts r
              WHERE r.shop_id = ? AND r.receipt_date BETWEEN ? AND ?
              GROUP BY r.customer_id, r.shop_id) x`,
    [from, from, shopId, from, to]
  );
  const customers = Number(t.customers);
  const fresh = Number(t.new_customers);
  return {
    customers,
    new_customers: fresh,
    returning_customers: customers - fresh,
    new_revenue: Math.round(Number(t.new_revenue)),
    returning_revenue: Math.round(Number(t.revenue) - Number(t.new_revenue)),
  };
}

// 7. per booking channel: appointments of the period, how many came, how many bought (quotation approved), and the bills
async function channelResults(shopId, from, to) {
  const [rows] = await pool.execute(
    `SELECT COALESCE(t.channel, 'unknown') AS channel, COUNT(*) AS booked, COALESCE(SUM(t.came), 0) AS came,
            COALESCE(SUM(q.status = 'approved'), 0) AS closed, COALESCE(SUM(r.total_amount), 0) AS revenue
       FROM (SELECT l.quotation_id, l.shop_id, MAX(l.booking_channel) AS channel,
                    MAX(EXISTS (SELECT 1 FROM jobs j WHERE j.shop_id = l.shop_id AND j.quotation_id = l.quotation_id
                                  AND j.created_at >= l.set_at)) AS came
               FROM appointment_log l
              WHERE l.shop_id = ? AND l.appointment_date BETWEEN ? AND ? AND l.end_reason IS NULL
              GROUP BY l.quotation_id, l.shop_id) t
       LEFT JOIN quotations q ON q.id = t.quotation_id AND q.shop_id = t.shop_id
       LEFT JOIN receipts r ON r.id = q.converted_receipt_id AND r.shop_id = t.shop_id
      GROUP BY channel ORDER BY booked DESC`,
    [shopId, from, to]
  );
  return rows.map((r) => ({
    channel: r.channel,
    booked: Number(r.booked),
    came: Number(r.came),
    closed: Number(r.closed),
    revenue: Math.round(Number(r.revenue)),
  }));
}

module.exports = {
  loadPromoSets, isPromoName, salesByCategory, closeRate, salesByWeekday, modelsWithoutPromo, customerMix, channelResults,
};
