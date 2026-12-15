// Everything the owner asked to take out to Excel (dashboard button "Export Excel", 2026-12-08), for one branch:
// customers, cars, sales by day / month / year, every bill, every bill line and quotation line, and the prices of
// each item overall and per car brand / model (sold on bills and offered on quotations), plus the standard prices.
//
// Returns sheets as { name, columns, rows } (rows are arrays in column order), so the browser only lays them out.
// Every query is limited to the branch (shop_id); lines are reached through their bill / quotation of that branch.
const pool = require('../db/pool');
const { groupIdOf } = require('./modelPrices');
const { TRANSMISSION_TEXT } = require('./vehicleSpec');

const INVISIBLE_CHARS = /[​‌‍﻿]/g;
// the item name as shown, with stray characters and doubled spaces removed (also the grouping key for prices)
const cleanName = (name) => String(name ?? '').replace(INVISIBLE_CHARS, '').replace(/\s+/g, ' ').trim();
const num = (v) => (v === null || v === undefined || v === '' ? null : Number(v));
const round2 = (n) => Math.round(n * 100) / 100;
const STATUS_TH = {
  pending: 'รอลูกค้าตอบ', approved: 'อนุมัติ', scheduled: 'นัดวันทำ', no_date: 'ยังไม่นัดวัน', declined: 'ลูกค้าไม่ทำ', parts_ready: 'อะไหล่พร้อม',
};

async function loadCustomers(shopId) {
  const [rows] = await pool.query(
    `SELECT c.customer_code, c.customer_name, c.phone, c.line_id, c.found_via, c.found_via_note, DATE(c.created_at) AS created,
            (SELECT COUNT(*) FROM vehicles v WHERE v.customer_id = c.id AND v.shop_id = c.shop_id) AS cars,
            (SELECT COUNT(*) FROM receipts r WHERE r.customer_id = c.id AND r.shop_id = c.shop_id) AS bills,
            (SELECT COALESCE(SUM(r.total_amount), 0) FROM receipts r WHERE r.customer_id = c.id AND r.shop_id = c.shop_id) AS total,
            (SELECT MAX(r.receipt_date) FROM receipts r WHERE r.customer_id = c.id AND r.shop_id = c.shop_id) AS last_bill
     FROM customers c
     WHERE c.shop_id = ?
     ORDER BY c.customer_name`,
    [shopId]
  );
  return {
    name: 'ลูกค้า',
    columns: ['รหัสลูกค้า', 'ชื่อลูกค้า', 'เบอร์โทร', 'LINE', 'รู้จักร้านจาก', 'หมายเหตุที่มา', 'วันที่เพิ่ม', 'จำนวนรถ', 'จำนวนบิล', 'ยอดซื้อรวม (บาท)', 'มาล่าสุด'],
    rows: rows.map((r) => [r.customer_code, r.customer_name, r.phone, r.line_id, r.found_via, r.found_via_note, r.created,
      Number(r.cars), Number(r.bills), num(r.total), r.last_bill]),
  };
}

async function loadCars(shopId) {
  const [rows] = await pool.query(
    `SELECT v.license_plate, v.province, v.brand, v.model, v.year, v.color, v.engine_size, v.transmission, v.mileage,
            vm.brand AS gen_brand, vm.model AS gen_model, vm.year_range AS gen_years,
            c.customer_name, c.phone,
            (SELECT COUNT(*) FROM receipts r WHERE r.vehicle_id = v.id AND r.shop_id = v.shop_id) AS bills,
            (SELECT COALESCE(SUM(r.total_amount), 0) FROM receipts r WHERE r.vehicle_id = v.id AND r.shop_id = v.shop_id) AS total,
            (SELECT MAX(r.receipt_date) FROM receipts r WHERE r.vehicle_id = v.id AND r.shop_id = v.shop_id) AS last_bill
     FROM vehicles v
     LEFT JOIN customers c ON c.id = v.customer_id AND c.shop_id = v.shop_id
     LEFT JOIN vehicle_models vm ON vm.id = v.vehicle_model_id
     WHERE v.shop_id = ?
     ORDER BY v.brand, v.model, v.license_plate`,
    [shopId]
  );
  return {
    name: 'รถ',
    columns: ['ทะเบียน', 'จังหวัด', 'ยี่ห้อ', 'รุ่น', 'ปีรถ', 'สี', 'เครื่อง', 'เกียร์', 'เลขไมล์', 'รุ่นตามระบบ', 'ปีของรุ่น', 'ชื่อลูกค้า', 'เบอร์โทร',
      'จำนวนบิล', 'ยอดซื้อรวมของคันนี้ (บาท)', 'มาล่าสุด'],
    rows: rows.map((r) => [r.license_plate, r.province, r.brand, r.model, r.year, r.color, r.engine_size, TRANSMISSION_TEXT[r.transmission] || null, num(r.mileage),
      r.gen_model ? `${r.gen_brand} ${r.gen_model}` : null, r.gen_years, r.customer_name, r.phone,
      Number(r.bills), num(r.total), r.last_bill]),
  };
}

// sales per day / month / year: bills, cars and money of that period
async function loadSalesBy(shopId, period) {
  const key = { day: 'r.receipt_date', month: "DATE_FORMAT(r.receipt_date, '%Y-%m')", year: 'YEAR(r.receipt_date)' }[period];
  const [rows] = await pool.query(
    `SELECT ${key} AS period, COUNT(*) AS bills, COUNT(DISTINCT r.vehicle_id) AS cars, COALESCE(SUM(r.total_amount), 0) AS total
     FROM receipts r
     WHERE r.shop_id = ?
     GROUP BY period
     ORDER BY period`,
    [shopId]
  );
  const label = { day: 'วันที่', month: 'เดือน (ปี-เดือน)', year: 'ปี (ค.ศ.)' }[period];
  return {
    name: { day: 'ยอดขายรายวัน', month: 'ยอดขายรายเดือน', year: 'ยอดขายรายปี' }[period],
    columns: [label, 'จำนวนบิล', 'จำนวนรถ', 'ยอดขาย (บาท)', 'เฉลี่ยต่อบิล (บาท)'],
    rows: rows.map((r) => [String(r.period), Number(r.bills), Number(r.cars), num(r.total),
      Number(r.bills) ? round2(Number(r.total) / Number(r.bills)) : null]),
  };
}

async function loadBills(shopId) {
  const [rows] = await pool.query(
    `SELECT r.receipt_no, r.receipt_date, v.license_plate, v.brand, v.model, v.year, c.customer_name, c.phone,
            r.mileage, r.total_amount, r.deposit_amount, r.payment_method, r.technician_name,
            (SELECT COUNT(*) FROM receipt_items ri WHERE ri.receipt_id = r.id) AS line_count
     FROM receipts r
     LEFT JOIN customers c ON c.id = r.customer_id AND c.shop_id = r.shop_id
     LEFT JOIN vehicles v ON v.id = r.vehicle_id AND v.shop_id = r.shop_id
     WHERE r.shop_id = ?
     ORDER BY r.receipt_date, r.id`,
    [shopId]
  );
  return {
    name: 'ยอดขายต่อคัน (ต่อบิล)',
    columns: ['เลขที่บิล', 'วันที่', 'ทะเบียน', 'ยี่ห้อ', 'รุ่น', 'ปีรถ', 'ชื่อลูกค้า', 'เบอร์โทร', 'เลขไมล์', 'ยอดบิล (บาท)', 'มัดจำ (บาท)',
      'วิธีชำระ', 'ช่าง', 'จำนวนรายการ'],
    rows: rows.map((r) => [r.receipt_no, r.receipt_date, r.license_plate, r.brand, r.model, r.year, r.customer_name, r.phone,
      num(r.mileage), num(r.total_amount), num(r.deposit_amount), r.payment_method, r.technician_name, Number(r.line_count)]),
  };
}

// every bill line and every quotation line, with the car it was for (the raw material of the price sheets)
async function loadLines(shopId) {
  const [bill] = await pool.query(
    `SELECT r.receipt_date AS date, r.receipt_no AS doc_no, v.license_plate, v.brand, v.model, v.year,
            ri.product_name_snapshot AS name, ri.qty, ri.price, ri.amount
     FROM receipt_items ri
     JOIN receipts r ON r.id = ri.receipt_id AND r.shop_id = ?
     LEFT JOIN vehicles v ON v.id = r.vehicle_id AND v.shop_id = r.shop_id
     ORDER BY r.receipt_date, r.id, ri.id`,
    [shopId]
  );
  // a quotation keeps its own copy of the car when it has no linked car (older and LINE quotations)
  const [quote] = await pool.query(
    `SELECT q.quotation_date AS date, q.quotation_no AS doc_no, q.status,
            COALESCE(v.license_plate, q.license_plate) AS license_plate,
            COALESCE(v.brand, q.car_brand) AS brand, COALESCE(v.model, q.car_model) AS model, v.year,
            qi.product_name AS name, qi.quantity AS qty, qi.unit_price AS price
     FROM quotation_items qi
     JOIN quotations q ON q.id = qi.quotation_id AND q.shop_id = ?
     LEFT JOIN vehicles v ON v.id = q.vehicle_id AND v.shop_id = q.shop_id
     ORDER BY q.quotation_date, q.id, qi.id`,
    [shopId]
  );
  return { bill, quote };
}

async function loadCategories(shopId) {
  const [rows] = await pool.query('SELECT product_name, category FROM service_items WHERE shop_id = ?', [shopId]);
  const byName = new Map();
  rows.forEach((r) => { if (!byName.has(cleanName(r.product_name))) byName.set(cleanName(r.product_name), r.category); });
  return byName;
}

function newStats() {
  return { times: 0, qty: 0, sum: 0, min: null, max: null, last: null, lastDate: null };
}
// one priced line into the running numbers (price 0 = a line inside a promo set: not a price, so left out)
function addPrice(stats, date, qty, price) {
  if (!price) return;
  stats.times += 1;
  stats.qty += qty;
  stats.sum += price;
  stats.min = stats.min === null ? price : Math.min(stats.min, price);
  stats.max = stats.max === null ? price : Math.max(stats.max, price);
  if (stats.lastDate === null || String(date) >= String(stats.lastDate)) {
    stats.last = price;
    stats.lastDate = date;
  }
}
const statsCells = (s) => [s.times || 0, s.times ? s.qty : 0, s.min, s.times ? round2(s.sum / s.times) : null, s.max, s.last, s.lastDate];

// prices of each item, grouped by keyFn (item alone, or item + brand + model), from bills and from quotations
function priceTable(lines, keyFn) {
  const groups = new Map();
  const touch = (line) => {
    const key = keyFn(line);
    if (!groups.has(key.id)) groups.set(key.id, { cells: key.cells, bill: newStats(), quote: newStats() });
    return groups.get(key.id);
  };
  lines.bill.forEach((l) => addPrice(touch(l).bill, l.date, Number(l.qty) || 0, Number(l.price) || 0));
  lines.quote.forEach((l) => addPrice(touch(l).quote, l.date, Number(l.qty) || 0, Number(l.price) || 0));
  return [...groups.values()].filter((g) => g.bill.times || g.quote.times);
}

const STATS_COLUMNS = (who) => [`${who}: กี่ครั้ง`, `${who}: กี่ชิ้น`, `${who}: ต่ำสุด`, `${who}: เฉลี่ย`, `${who}: สูงสุด`, `${who}: ล่าสุด`, `${who}: วันที่ล่าสุด`];

function buildPriceSheets(lines, categories) {
  const category = (name) => categories.get(name) || null;
  const byItem = priceTable(lines, (l) => {
    const name = cleanName(l.name);
    return { id: name, cells: [name, category(name)] };
  }).sort((a, b) => b.bill.times - a.bill.times || a.cells[0].localeCompare(b.cells[0], 'th'));

  const byCar = priceTable(lines, (l) => {
    const name = cleanName(l.name);
    const brand = cleanName(l.brand) || '(ไม่ระบุ)';
    const model = cleanName(l.model) || '(ไม่ระบุ)';
    return { id: `${name}|${brand.toLowerCase()}|${model.toLowerCase()}`, cells: [name, category(name), brand, model] };
  }).sort((a, b) => a.cells[0].localeCompare(b.cells[0], 'th') || a.cells[2].localeCompare(b.cells[2]) || a.cells[3].localeCompare(b.cells[3]));

  return [
    {
      name: 'ราคาอะไหล่ (รวมทุกรถ)',
      columns: ['รายการ', 'หมวด', ...STATS_COLUMNS('ขายจริง (บิล)'), ...STATS_COLUMNS('ใบเสนอราคา')],
      rows: byItem.map((g) => [...g.cells, ...statsCells(g.bill), ...statsCells(g.quote)]),
    },
    {
      name: 'ราคาอะไหล่ ตามยี่ห้อ-รุ่น',
      columns: ['รายการ', 'หมวด', 'ยี่ห้อ', 'รุ่น', ...STATS_COLUMNS('ขายจริง (บิล)'), ...STATS_COLUMNS('ใบเสนอราคา')],
      rows: byCar.map((g) => [...g.cells, ...statsCells(g.bill), ...statsCells(g.quote)]),
    },
  ];
}

function lineSheets(lines, categories) {
  const category = (name) => categories.get(cleanName(name)) || null;
  return [
    {
      name: 'รายการขายทุกบรรทัด (บิล)',
      columns: ['วันที่', 'เลขที่บิล', 'ทะเบียน', 'ยี่ห้อ', 'รุ่น', 'ปีรถ', 'รายการ', 'หมวด', 'จำนวน', 'ราคาต่อหน่วย', 'รวม (บาท)'],
      rows: lines.bill.map((l) => [l.date, l.doc_no, l.license_plate, l.brand, l.model, l.year, cleanName(l.name), category(l.name),
        num(l.qty), num(l.price), num(l.amount)]),
    },
    {
      name: 'รายการในใบเสนอราคา',
      columns: ['วันที่', 'เลขที่ใบเสนอราคา', 'สถานะ', 'ทะเบียน', 'ยี่ห้อ', 'รุ่น', 'ปีรถ', 'รายการ', 'หมวด', 'จำนวน', 'ราคาต่อหน่วย', 'รวม (บาท)'],
      rows: lines.quote.map((l) => [l.date, l.doc_no, STATUS_TH[l.status] || l.status, l.license_plate, l.brand, l.model, l.year,
        cleanName(l.name), category(l.name), num(l.qty), num(l.price), round2((Number(l.qty) || 0) * (Number(l.price) || 0))]),
    },
  ];
}

async function loadStandardPrices(shopId) {
  const groupId = await groupIdOf(shopId);
  const columns = ['ยี่ห้อ', 'รุ่น', 'ปีของรุ่น', 'รายการ', 'ราคา (บาท)', 'ค่าแรงแยก (บาท)', 'เป็นชุดโปร', 'แก้ล่าสุด'];
  if (!groupId) return { name: 'ราคามาตรฐานตามรุ่นรถ', columns, rows: [] };
  const [rows] = await pool.query(
    `SELECT vm.brand, vm.model, vm.year_range, p.item_name, p.part_price, p.labor_price, p.is_set, DATE(p.updated_at) AS updated
     FROM model_item_prices p
     JOIN vehicle_models vm ON vm.id = p.vehicle_model_id
     WHERE p.group_id = ? AND p.is_active = 1
     ORDER BY vm.brand, vm.model, vm.year_range, p.item_name`,
    [groupId]
  );
  return {
    name: 'ราคามาตรฐานตามรุ่นรถ',
    columns,
    rows: rows.map((r) => [r.brand, r.model, r.year_range, r.item_name, num(r.part_price), num(r.labor_price), r.is_set ? 'ใช่' : '', r.updated]),
  };
}

async function buildExport(shopId) {
  const [customers, cars, daily, monthly, yearly, bills, lines, categories, standard] = await Promise.all([
    loadCustomers(shopId), loadCars(shopId), loadSalesBy(shopId, 'day'), loadSalesBy(shopId, 'month'), loadSalesBy(shopId, 'year'),
    loadBills(shopId), loadLines(shopId), loadCategories(shopId), loadStandardPrices(shopId),
  ]);
  return [customers, cars, daily, monthly, yearly, bills, ...buildPriceSheets(lines, categories), ...lineSheets(lines, categories), standard];
}

module.exports = { buildExport, cleanName };
