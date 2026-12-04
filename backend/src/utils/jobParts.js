// The parts a car's approved bill needs (อะไหล่ของรถ) and what has to be ordered for them (รายการสั่งอะไหล่).
//
// Bill lines are free text ("- ปีกนกล่าง L+R / ลูกหมากปีกนกล่าง L+R"), so parseBillLines turns each bill into the
// parts it names: labour, discounts and package headers are left out, "A / B" and "A+B" are two parts, "L+R" is a
// left row and a right row ("ปีกนกล่าง ซ้าย" 1 + "ปีกนกล่าง ขวา" 1), "4 ต้น" is four. A part is matched to a stock
// category by name and the system fills in the code that fits the car; the office changes only a wrong one. A part
// the shop does not keep (no category holding items: oil, filters...) and a wing arm's bushing are left out.
// The office prints a pick slip for the stockman, who pays the parts out by scanning them (routes/pickSlips.routes.js).
//
// Rows (job_parts) store only what people decided: the item and positions picked, the supplier, and the ordering steps.
// Everything else is worked out when read (loadPartStates):
//   used      parts of this item already paid out to this car (deductions with this job)
//   covered   the stock still on the shelf is shared out to the cars that need it, those whose ordered part has arrived
//             first, then the oldest; a covered part is kept for that car (a deduction for another car is refused)
//   short     what the stock cannot cover: to order (ต้องสั่ง), or ordered and waiting (สั่งแล้ว)
// The feature is switched on per branch in app_settings ('parts_tracking' = '1').
const { positionsFor, positionLabel } = require('./stockPositions');

const OPEN_JOB_STATUSES = ['received', 'inspecting', 'quoted', 'approved', 'repairing', 'aligning', 'ready'];
// a car still "open" after this many days has been forgotten on the board; it no longer holds stock
const OPEN_JOB_DAYS = 45;
const LABOUR_RE = /^(ค่าแรง|ค่าบริการ|ค่าตรวจ|ส่วนลด|ตั้งศูนย์|ตั้งแคม|ติดตั้ง|ประกอบ|ถอด|ซ่อม|เจียร|ตรวจ|ล้าง|บริการ|ชุดโปร|โปร|ฟรี|แถม|รวม)/;
const COUNT_RE = /(\d{1,2})\s*(ต้น|ตัว|ชิ้น|เส้น|ลูก|หัว|อัน)/;
// a bill line naming both sides: "L+R", "ซ้าย+ขวา", "ซ้าย-ขวา", "ซ้ายขวา" ("คู่" is left alone: brake pads come in pairs)
const PAIR_RE = /L\s*[+&/]\s*R|ซ้าย\s*[+&/-]\s*ขวา|ซ้ายขวา/i;
// a stock item whose name says it is both sides ("… L/R", "LH/RH", "ซ้าย-ขวา"): one piece in the stock is a pair
const PAIR_ITEM_RE = /(^|[^a-z])LH?\s*[+&/]\s*RH?(?![a-z])|ซ้าย\s*[+&/-]?\s*ขวา/i;
// a wing arm on a bill ("ปีกนกล่าง L+R" is the whole arm), and the lines naming what comes with it
const ARM_RE = /^ปีกนก/;
const ARM_PART_RE = /^(ลูกหมาก|(ยาง)?บู[๊็่]?[ชซสท])ปีกนก/;
// A wing arm's bushing is never paid out of the stock (owner 2026-12-04): with the arm on the bill it comes with the
// arm, and on its own it is pressed into the old arm (อัดบูช)
const ARM_BUSHING_RE = /^(ยาง)?บู[๊็่]?[ชซสท]ปีกนก/;

const STATE_LABEL = {
  pick_code: 'ยังไม่เลือกรหัส',
  in_stock: 'มีในสต๊อก (กันไว้ให้คันนี้)',
  to_order: 'ต้องสั่ง',
  ordered: 'สั่งแล้ว รอของ',
  arrived: 'ของมาแล้ว รอหยิบ',
  used: 'ตัดสต๊อกแล้ว',
  not_used: 'ไม่ได้ตัด (ส่งรถแล้ว)',
  not_needed: 'ไม่ต้องใช้',
  cancelled: 'ยกเลิก',
};
// a ball joint / bushing line that comes with the wing arm on the same bill
const WITH_ARM_LABEL = 'มากับปีกนก (ไม่ต้องตัด/สั่ง)';

// Compare part names ignoring case, spaces, punctuation and the ways shock / rack are spelt
function normPart(text) {
  return String(text || '').toLowerCase()
    .replace(/โช[๊็้่]?[คก]/g, 'โช้ค')
    .replace(/แร[๊็]?ค/g, 'แร็ค')
    .replace(/[\s\-_./()[\]'’,:]+/g, '')
    // the bills say "ยางรัดกันโคลง", the stock "ยางกันโคลง": one part
    .replace(/ยางรัดกันโคลง/g, 'ยางกันโคลง');
}

function cleanLine(text) {
  return String(text || '').replace(/^[\s\-–•*·]+/, '').replace(/\s+/g, ' ').trim();
}

// Which side / axle / level a bill line names
function hintsOf(text) {
  const t = String(text || '');
  const both = /L\s*[+&/]\s*R|ซ้าย\s*[+&/-]\s*ขวา|ซ้ายขวา|\bคู่\b/i.test(t);
  let side = null;
  if (both) side = 'both';
  else if (/\b(L|LH)\b|ซ้าย/i.test(t)) side = 'left';
  else if (/\b(R|RH)\b|ขวา/i.test(t)) side = 'right';
  const axle = /หน้า/.test(t) ? 'front' : /หลัง/.test(t) ? 'rear' : null;
  const level = /บน/.test(t) ? 'upper' : /ล่าง/.test(t) ? 'lower' : null;
  return { side, axle, level };
}

// How many pieces a bill line stands for
function piecesOf(text, billQty) {
  const qty = Math.max(1, Number(billQty) || 1);
  const counted = String(text || '').match(COUNT_RE);
  if (counted) return Math.max(1, Number(counted[1])) * (qty > 1 && Number(counted[1]) !== qty ? qty : 1);
  // "L+R" quantity 1 or 2 both mean a pair
  if (hintsOf(text).side === 'both') return qty >= 2 ? Math.ceil(qty / 2) * 2 : 2;
  return qty;
}

// The category whose name the part names (the longest one, so "ลูกหมากคันชักนอก" wins over "คันชักนอก"). A wing
// arm's ball joint is not the arm: "ลูกหมากปีกนกล่าง" never takes the "ปีกนก" category.
function categoryOf(text, categories) {
  const n = normPart(text);
  const armPart = ARM_PART_RE.test(n);
  let best = null;
  for (const c of categories) {
    const cn = normPart(c.name);
    if (armPart && ARM_RE.test(cn)) continue;
    if (cn.length >= 2 && n.includes(cn) && (!best || cn.length > normPart(best.name).length)) best = c;
  }
  return best;
}

// The categories a bill line can be paid out of: the branch's active categories that hold at least one active item.
// A part the shop does not keep (oil, filters, a category left empty) is not on the car's list at all.
async function loadPartCategories(db, shopId) {
  const [rows] = await db.query(
    `SELECT c.id, c.name FROM stock_categories c
     WHERE c.shop_id = ? AND c.is_active = 1
       AND EXISTS (SELECT 1 FROM stock_items i WHERE i.category_id = c.id AND i.shop_id = c.shop_id AND i.is_active = 1)`,
    [shopId]
  );
  return rows;
}

// The parts an approved bill names. items: quotation_items rows ({ product_name, quantity, unit_price }) in bill order.
// Returns [{ key, name, category_id, qty }]; key = normalised name + occurrence, stable when a bill is saved again.
function parseBillLines(items, categories) {
  const parts = [];
  const seen = new Map();
  items.forEach((item, idx) => {
    const raw = String(item.product_name || '');
    const line = cleanLine(raw);
    if (!line || Number(item.unit_price) < 0 || LABOUR_RE.test(line)) return;
    const isChild = /^\s*[-–•*·]/.test(raw);
    const next = items[idx + 1];
    // a package header ("ชุดโปรช่วงล่าง" followed by "- ..." lines) is the price of the lines under it
    if (!isChild && next && /^\s*[-–•*·]/.test(String(next.product_name || '')) && !categoryOf(line, categories)) return;
    // "ปีกนกบน L+R / ลูกหมากปีกนกบน L+R" and "ลูกหมากกันโคลงหลัง+ยางรัดกันโคลงหลัง" are two parts each
    const pieces = line.replace(/L\s*\+\s*R/gi, 'L&R').replace(/ซ้าย\s*\+\s*ขวา/g, 'ซ้าย&ขวา')
      .split(/\s\/\s|\s*\+\s*/).map((p) => p.replace(/L&R/g, 'L+R').replace(/ซ้าย&ขวา/g, 'ซ้าย+ขวา').trim())
      .filter((p) => p.length >= 2 && !LABOUR_RE.test(p));
    for (const piece of pieces) {
      if (ARM_BUSHING_RE.test(normPart(piece))) continue;
      const category = categoryOf(piece, categories);
      // only what the shop keeps in its stock is paid out to the car
      if (!category) continue;
      const qty = piecesOf(piece, item.quantity);
      // "ปีกนกล่าง L+R" is a left and a right part: a shop that keeps them under two codes picks each on its own row
      const sides = PAIR_RE.test(piece) && qty % 2 === 0
        ? [['ซ้าย', qty / 2], ['ขวา', qty / 2]].map(([side, q]) => [piece.replace(PAIR_RE, side).replace(/\s+/g, ' ').trim(), q])
        : [[piece, qty]];
      for (const [name, q] of sides) {
        const base = normPart(name).slice(0, 250);
        const n = (seen.get(base) || 0) + 1;
        seen.set(base, n);
        parts.push({ key: `${base}#${n}`, name: name.slice(0, 255), category_id: category ? category.id : null, qty: q });
      }
    }
  });
  return parts;
}

// Positions of an item a bill line points at, and how many of each, for `qty` pieces
function suggestPositions(item, text, qty) {
  const all = positionsFor(item.has_sides, item.has_axles, item.has_levels);
  if (all.length === 0) return null;
  const h = hintsOf(text);
  let chosen = all.filter((p) => {
    const parts = p.split('_');
    if (h.side && h.side !== 'both' && item.has_sides && !parts.includes(h.side)) return false;
    if (h.axle && item.has_axles && !parts.includes(h.axle)) return false;
    if (h.level && item.has_levels && !parts.includes(h.level)) return false;
    return true;
  });
  if (chosen.length === 0) chosen = all;
  const each = Math.max(1, Math.floor(qty / chosen.length));
  const result = {};
  chosen.forEach((p) => { result[p] = each; });
  return result;
}

function words(text) {
  return String(text || '').toLowerCase().split(/[\s/,()]+/).map((w) => w.replace(/[-_.]/g, '')).filter((w) => w.length >= 2);
}

// Items of the part's category, best first: the car's model / brand in the name or fitments, the side / axle /
// level the bill names, and what is on the shelf
function rankCandidates(items, { brand, model, year, text }) {
  const modelWords = words(model).filter((w) => w.length >= 3 || /\d/.test(w));
  const brandWord = words(brand)[0];
  const h = hintsOf(text);
  return items.map((item) => {
    const desc = normPart(item.description);
    let score = 0;
    if (modelWords.some((w) => desc.includes(w))) score += 5;
    if (brandWord && desc.includes(brandWord)) score += 2;
    for (const f of item.fitments || []) {
      if (normPart(f.model) && normPart(model).includes(normPart(f.model))) {
        score += 6;
        if (year && (!f.year_from || year >= f.year_from) && (!f.year_to || year <= f.year_to)) score += 2;
        break;
      }
    }
    if (h.level === 'upper') score += /บน/.test(item.description) ? 3 : /ล่าง/.test(item.description) ? -3 : 0;
    if (h.level === 'lower') score += /ล่าง/.test(item.description) ? 3 : /บน/.test(item.description) ? -3 : 0;
    if (h.axle === 'front') score += /หน้า/.test(item.description) ? 2 : /หลัง/.test(item.description) ? -2 : 0;
    if (h.axle === 'rear') score += /หลัง/.test(item.description) ? 2 : /หน้า/.test(item.description) ? -2 : 0;
    // a shop that keeps left and right under two codes: the row's own side first
    if (h.side === 'left' && !item.has_sides) score += /ซ้าย/.test(item.description) ? 3 : /ขวา/.test(item.description) ? -3 : 0;
    if (h.side === 'right' && !item.has_sides) score += /ขวา/.test(item.description) ? 3 : /ซ้าย/.test(item.description) ? -3 : 0;
    if (item.stock_qty > 0) score += 1;
    return { ...item, score };
  }).sort((a, b) => b.score - a.score || b.stock_qty - a.stock_qty || String(a.oem_code).localeCompare(String(b.oem_code)));
}

// ---- The code of a part from the stock's fitments (รุ่นรถที่ใช้ได้) ----
// A car's model reads "Camry ASV50 (ปี 2012-2018)" or "CRV G4 (ปี 2012-2016)"; a fitment reads "CAMRY ACV50" or
// "CR-V GEN 5" with its own years. The chassis codes rarely agree, so a car fits when the first word of the model
// agrees, the generation agrees when both name one, and the years overlap.

// { base, gen, from, to, open, name, brand } of a vehicle ({ brand, model, year }); base '' = model unknown
function carOf(v) {
  const now = new Date().getFullYear();
  const text = String(v.model || '');
  const name = text.split('(')[0].replace(/\s+/g, ' ').trim();
  const tokens = name.split(' ').filter(Boolean);
  const first = normPart(tokens[0] || '');
  // "CR V" / "D MAX": a short first word belongs with the next one
  const base = first.length >= 3 || tokens.length < 2 ? first : normPart(tokens.slice(0, 2).join(''));
  const range = text.match(/ปี\s*(\d{4})\s*(?:-\s*(\d{4}|ปัจจุบัน))?/);
  let from = null;
  let to = null;
  let open = false;
  if (range) {
    from = Number(range[1]);
    open = range[2] === 'ปัจจุบัน';
    to = range[2] ? (open ? now : Number(range[2])) : from;
  } else if (v.year) {
    from = Number(v.year);
    to = from;
  }
  const gen = name.match(/\b(?:G|GEN)\s*-?\s*(\d)\b/i);
  return { base, gen: gen ? gen[1] : null, from, to, open, name, brand: normPart(v.brand), brandText: String(v.brand || '').trim() };
}

// "Camry ASV50 (2012-2018)": the car as the learn-a-fitment question names it
function carLabel(car) {
  if (!car.name) return '';
  if (!car.from) return car.name;
  return `${car.name} (${car.from === car.to ? car.from : `${car.from}-${car.open ? 'ปัจจุบัน' : car.to}`})`;
}

function fits(f, car) {
  const now = new Date().getFullYear();
  const fm = normPart(f.model).replace(/^allnew/, '');
  if (!car.base || !fm || !(fm.startsWith(car.base) || car.base.startsWith(fm))) return false;
  // a fitment's brand typed in Thai is left out of the check (old data)
  if (car.brand && normPart(f.brand) && !/^[ก-๙]/.test(f.brand) && normPart(f.brand) !== car.brand) return false;
  const fg = String(f.model).match(/(?:^|[\s-])(?:G|GEN)\s*-?\s*(\d)\b/i);
  if (car.gen && fg && fg[1] !== car.gen) return false;
  if (car.from) {
    const a = Math.max(car.from, f.year_from || 0);
    const b = Math.min(car.to, f.year_to || now);
    // sharing only a boundary year ("2012-2018" and "2018-2024") is the next generation
    if (a > b || (a === b && car.from !== car.to && (f.year_from || 0) !== (f.year_to || now))) return false;
  }
  return true;
}

// The item is not for the level / axle / side the bill line names (a two-sided item covers both sides)
function sideOk(item, h) {
  const d = item.description || '';
  if (h.level === 'upper' && /ล่าง/.test(d) && !/บน/.test(d)) return false;
  if (h.level === 'lower' && /บน/.test(d) && !/ล่าง/.test(d)) return false;
  if (h.axle === 'front' && /หลัง/.test(d) && !/หน้า/.test(d)) return false;
  if (h.axle === 'rear' && /หน้า/.test(d) && !/หลัง/.test(d)) return false;
  if (!item.has_sides && h.side === 'left' && /ขวา/.test(d) && !/ซ้าย/.test(d)) return false;
  if (!item.has_sides && h.side === 'right' && /ซ้าย/.test(d) && !/ขวา/.test(d)) return false;
  return true;
}

// Stock items of the rows' categories with their positions and fitments
async function loadCategoryItems(db, shopId, categoryIds) {
  if (categoryIds.length === 0) return [];
  const [items] = await db.query(
    `SELECT id, category_id, oem_code, description, stock_qty, has_sides, has_axles, has_levels
     FROM stock_items WHERE shop_id = ? AND is_active = 1 AND category_id IN (?)`,
    [shopId, categoryIds]
  );
  if (items.length === 0) return [];
  const ids = items.map((i) => i.id);
  // tenant-ok: item ids come from the shop's own rows above
  const [positions] = await db.query('SELECT item_id, position, qty, oem_code FROM stock_item_positions WHERE item_id IN (?)', [ids]);
  // tenant-ok: item ids come from the shop's own rows above
  const [fitments] = await db.query('SELECT item_id, brand, model, year_from, year_to FROM stock_item_fitments WHERE item_id IN (?)', [ids]);
  return items.map((i) => ({
    ...i,
    positions: positions.filter((p) => p.item_id === i.id),
    fitments: fitments.filter((f) => f.item_id === i.id),
  }));
}

// What a pick of `item` for `row` takes: [[position, qty]], or null when the bill line does not say which positions
function pickOf(item, row) {
  const slots = positionsFor(item.has_sides, item.has_axles, item.has_levels);
  if (slots.length === 0) return [[null, row.qty]];
  const suggested = suggestPositions(item, row.line_name, row.qty) || {};
  const take = Object.entries(suggested).filter(([, q]) => q > 0);
  return take.reduce((s, [, q]) => s + q, 0) === row.qty ? take : null;
}

// The items each row may take, for rows of { id, line_name, category_id, qty, brand, model, year }:
// Map row id → { car, fit: items whose fitments name the car, named: items without fitments whose name names it }
function matchRows(rows, items) {
  const out = new Map();
  for (const row of rows) {
    const car = carOf(row);
    const h = hintsOf(row.line_name);
    const own = items.filter((i) => i.category_id === row.category_id && sideOk(i, h));
    const fit = car.base ? own.filter((i) => i.fitments.some((f) => fits(f, car))) : [];
    const named = car.base.length >= 3 && fit.length === 0
      ? own.filter((i) => i.fitments.length === 0 && normPart(i.description).includes(car.base)) : [];
    out.set(row.id, { car, fit, named });
  }
  return out;
}

// One-tap choices for a row still to pick: the code, what is on the shelf for the row's side, and the pick to send
function choicesOf(row, match) {
  const list = match.fit.length > 0 ? match.fit : match.named;
  return rankCandidates(list, { brand: row.brand, model: row.model, year: row.year, text: row.line_name }).slice(0, 6)
    .map((i) => {
      const take = pickOf(i, row);
      const one = take && take.length === 1 && take[0][0] ? i.positions.find((p) => p.position === take[0][0]) : null;
      return {
        item_id: i.id,
        code: one?.oem_code || i.oem_code,
        description: i.description,
        stock: one ? one.qty : i.stock_qty,
        fits: match.fit.length > 0,
        // one piece is the left and the right
        pair: isPairItem(i),
        pick: take ? (take[0][0] ? { positions: Object.fromEntries(take) } : { qty: take[0][1] }) : null,
      };
    });
}

// A pair item: one code with no left / right stock of its own whose name says "L/R" — one piece is the left and the right
function isPairItem(item) {
  return Boolean(item) && !Number(item.has_sides) && PAIR_ITEM_RE.test(String(item.description || ''));
}

// The source_key of the other side's bill line ("…ซ้าย#1" ↔ "…ขวา#1"); null when the row names no single side
function otherSideKey(key) {
  const k = String(key || '');
  if (k.includes('ซ้าย') && !k.includes('ขวา')) return k.replace('ซ้าย', 'ขวา');
  if (k.includes('ขวา') && !k.includes('ซ้าย')) return k.replace('ขวา', 'ซ้าย');
  return null;
}

// "ลูกหมากคันชักนอก ขวา" → "ลูกหมากคันชักนอก ซ้าย+ขวา", the name of a row holding a pair item for both sides
function pairName(name) {
  return String(name || '').replace(/ซ้าย\+ขวา|ซ้าย|ขวา/, 'ซ้าย+ขวา').slice(0, 255);
}

// The name of one side of a pair row, for the side its key names
function sideName(pairLine, key) {
  return String(pairLine || '').replace('ซ้าย+ขวา', String(key).includes('ซ้าย') ? 'ซ้าย' : 'ขวา');
}

// When `item` is a pair item, the other side's row of the same bill: { holder } already holds the item (it covers this
// side too), or { open } is still to pick for as many pieces (one pick covers both). null otherwise.
async function pairPartner(conn, shopId, row, item, [position, qty]) {
  const key = otherSideKey(row.source_key);
  if (!key || !isPairItem(item)) return null;
  const [rows] = await conn.query(
    `SELECT id, source_key, line_name, item_id, position, qty, order_status, order_without_code, auto_picked, checked_at
     FROM job_parts WHERE shop_id = ? AND job_id = ? AND source_key = ? AND covers_key IS NULL AND off_bill = 0 AND qty = ?
     FOR UPDATE`,
    [shopId, row.job_id, key, qty]
  );
  const holder = rows.find((r) => r.item_id === item.id && (r.position || null) === (position || null)
    && !['cancelled', 'not_needed'].includes(r.order_status));
  if (holder) return { holder };
  const open = rows.find((r) => !r.item_id && !r.order_status && (!r.order_without_code || (r.auto_picked && !r.checked_at)));
  return open ? { open } : null;
}

// Puts a code on a row: one row per position taken, what is left of the bill line stays to pick. row: a job_parts
// row ({ id, job_id, source_key, line_name, qty, supplier_id, sort_order }), item: { id, category_id, has_sides,
// description }. A pair item picked for one side covers the other side's row as well: the two become one row
// ("… ซ้าย+ขวา") that takes one piece per pair. Returns the id of the other side's row it took in, if any.
async function pickRow(conn, shopId, row, item, take, { auto = false } = {}) {
  const total = take.reduce((s, [, q]) => s + q, 0);
  const pair = take.length === 1 ? await pairPartner(conn, shopId, row, item, take[0]) : null;
  if (pair?.holder) {
    await conn.execute('UPDATE job_parts SET covers_key = ?, line_name = ? WHERE id = ? AND shop_id = ?',
      [row.source_key, pairName(pair.holder.line_name), pair.holder.id, shopId]);
  } else {
    for (const [position, qty] of take) {
      await conn.execute(
        `INSERT INTO job_parts (shop_id, job_id, source_key, line_name, category_id, item_id, position, qty, supplier_id, sort_order,
                                auto_tried, auto_picked, covers_key)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        [shopId, row.job_id, row.source_key, pair ? pairName(row.line_name) : row.line_name, item.category_id, item.id, position, qty,
          row.supplier_id ?? null, row.sort_order, auto ? 1 : 0, pair ? pair.open.source_key : null]
      );
    }
    if (pair) await conn.execute('DELETE FROM job_parts WHERE id = ? AND shop_id = ?', [pair.open.id, shopId]);
  }
  if (total < row.qty) await conn.execute('UPDATE job_parts SET qty = ?, auto_tried = 1 WHERE id = ? AND shop_id = ?', [row.qty - total, row.id, shopId]);
  else await conn.execute('DELETE FROM job_parts WHERE id = ? AND shop_id = ?', [row.id, shopId]);
  return pair?.open ? pair.open.id : null;
}

// Rows still to pick whose other side already holds a pair item (picked before pair items were known, or by hand):
// that one piece covers them, so the two become one row
async function pairUp(conn, shopId, jobIds) {
  const [rows] = await conn.query(
    `SELECT jp.id, jp.job_id, jp.source_key, jp.line_name, jp.item_id, jp.qty, jp.order_status, jp.order_without_code,
            jp.auto_picked, jp.checked_at, jp.covers_key, i.has_sides, i.description
     FROM job_parts jp LEFT JOIN stock_items i ON i.id = jp.item_id AND i.shop_id = jp.shop_id
     WHERE jp.shop_id = ? AND jp.job_id IN (?) AND jp.off_bill = 0`,
    [shopId, jobIds]
  );
  const gone = new Set();
  for (const open of rows) {
    if (open.item_id || open.order_status || open.covers_key) continue;
    // a Pre-Order staff chose themselves is left alone; the system's own, not checked yet, is not
    if (open.order_without_code && !(open.auto_picked && !open.checked_at)) continue;
    const key = otherSideKey(open.source_key);
    const holder = key && rows.find((h) => !gone.has(h.id) && h.job_id === open.job_id && h.source_key === key && h.item_id
      && !h.covers_key && h.qty === open.qty && !['cancelled', 'not_needed'].includes(h.order_status) && isPairItem(h));
    if (!holder) continue;
    await conn.execute('UPDATE job_parts SET covers_key = ?, line_name = ? WHERE id = ? AND shop_id = ?',
      [open.source_key, pairName(holder.line_name), holder.id, shopId]);
    await conn.execute('DELETE FROM job_parts WHERE id = ? AND shop_id = ?', [open.id, shopId]);
    holder.covers_key = open.source_key;
    gone.add(open.id);
  }
}

// Bill lines naming the same level / axle / side (a line with none, or "ซ้าย+ขวา", matches either)
function sameSpot(a, b) {
  const ha = hintsOf(a);
  const hb = hintsOf(b);
  const ok = (x, y) => !x || !y || x === y;
  return ok(ha.level, hb.level) && ok(ha.axle, hb.axle) && (ha.side === 'both' || hb.side === 'both' || ok(ha.side, hb.side));
}

// A wing arm in the stock comes with its ball joint and bushings: "ปีกนกล่าง L+R" on a bill is the whole arm, and the
// "ลูกหมากปีกนกล่าง L+R" / "บูชปีกนกล่าง L+R" lines with it tell the customer what it includes. Such a line, of the same
// spot as an arm on the bill, is marked with_arm (not_needed: nothing to pick or order). A ball joint or bushing with
// no arm on the bill is changed on its own and stays a part. with_arm = 2: staff took it back to order it on its own.
async function markWithArm(conn, shopId, jobIds) {
  const [rows] = await conn.query(
    `SELECT id, job_id, line_name, item_id, order_status, order_without_code, auto_picked, checked_at, with_arm
     FROM job_parts WHERE shop_id = ? AND job_id IN (?) AND off_bill = 0`,
    [shopId, jobIds]
  );
  const arms = rows.filter((a) => a.order_status !== 'cancelled' && ARM_RE.test(normPart(a.line_name)));
  for (const r of rows) {
    if (r.with_arm || r.item_id || r.order_status || !ARM_PART_RE.test(normPart(r.line_name))) continue;
    if (r.order_without_code && !(r.auto_picked && !r.checked_at)) continue;
    if (!arms.some((a) => a.job_id === r.job_id && sameSpot(a.line_name, r.line_name))) continue;
    await conn.execute(
      `UPDATE job_parts SET order_status = 'not_needed', with_arm = 1, auto_tried = 1, auto_picked = 0, order_without_code = 0
       WHERE id = ? AND shop_id = ?`,
      [r.id, shopId]
    );
  }
}

// The system's own pass over the rows nobody has looked at yet (inside the caller's transaction): one item fits the
// car → its code is picked (auto_picked, staff check it); nothing in the stock is for the car → Pre-Order; several →
// left for staff, who get them as one-tap choices. jobs: [{ id, brand, model, year }].
async function autoFill(conn, shopId, jobs) {
  const cars = new Map(jobs.filter((j) => j.model).map((j) => [j.id, j]));
  if (cars.size === 0) return;
  const [rows] = await conn.query(
    `SELECT id, job_id, source_key, line_name, category_id, qty, supplier_id, sort_order FROM job_parts
     WHERE shop_id = ? AND job_id IN (?) AND auto_tried = 0 AND item_id IS NULL AND order_status IS NULL
       AND order_without_code = 0 AND off_bill = 0 AND category_id IS NOT NULL`,
    [shopId, [...cars.keys()]]
  );
  const todo = rows.map((r) => ({ ...r, ...pickVehicle(cars.get(r.job_id)) })).filter((r) => carOf(r).base);
  if (todo.length === 0) return;
  const items = await loadCategoryItems(conn, shopId, [...new Set(todo.map((r) => r.category_id))]);
  const matches = matchRows(todo, items);
  // the other side's rows a pair item already covered
  const gone = new Set();
  for (const row of todo) {
    if (gone.has(row.id)) continue;
    const { fit, named } = matches.get(row.id);
    const take = fit.length === 1 ? pickOf(fit[0], row) : null;
    if (take) gone.add(await pickRow(conn, shopId, row, fit[0], take, { auto: true }));
    else if (fit.length === 0 && named.length === 0) {
      await conn.execute('UPDATE job_parts SET order_without_code = 1, auto_tried = 1, auto_picked = 1 WHERE id = ? AND shop_id = ?', [row.id, shopId]);
    } else await conn.execute('UPDATE job_parts SET auto_tried = 1 WHERE id = ? AND shop_id = ?', [row.id, shopId]);
  }
}

// Parts already paid out to a car with another code than its row holds (or before the row had a code) are that row's
// part: the code paid out takes the row, so the car is not asked to pay the same part out twice (owner 2026-12-04:
// "ถ้าคันไหนตัดไปแล้วก็ไม่เป็นไร ในระบบไม่ต้องตัดซ้ำ"). A deduction belongs to a row when the item's category is the row's,
// or the row's line names that category ("ลูกหมากคันชักนอก ซ้าย" names "ลูกหมากคันชัก"), and the item is not for another
// level / axle / side than the line. Rows ordered or arrived for the car keep their code.
async function adoptPaidOut(conn, shopId, jobIds) {
  const [moves] = await conn.query(
    `SELECT m.job_id, m.item_id, m.position, SUM(m.qty_before - m.qty_after) AS qty,
            i.category_id, i.description, i.has_sides, c.name AS category_name
     FROM stock_item_movements m
     JOIN stock_items i ON i.id = m.item_id AND i.shop_id = ?
     LEFT JOIN stock_categories c ON c.id = i.category_id
     WHERE m.reason = 'deduct' AND m.voided_at IS NULL AND m.job_id IN (?)
     GROUP BY m.job_id, m.item_id, m.position, i.category_id, i.description, i.has_sides, c.name
     ORDER BY MIN(m.id)`,
    [shopId, jobIds]
  );
  if (moves.length === 0) return;
  const [rows] = await conn.query(
    `SELECT id, job_id, source_key, line_name, category_id, item_id, position, qty, order_status
     FROM job_parts WHERE shop_id = ? AND job_id IN (?) AND off_bill = 0 AND covers_key IS NULL
       AND (order_status IS NULL OR order_status NOT IN ('cancelled', 'not_needed'))
     ORDER BY job_id, sort_order, id FOR UPDATE`,
    [shopId, jobIds]
  );
  const slot = (itemId, position) => `${itemId}|${position || ''}`;
  for (const jobId of jobIds) {
    const own = rows.filter((r) => r.job_id === jobId);
    const left = new Map();
    for (const m of moves.filter((x) => x.job_id === jobId)) left.set(slot(m.item_id, m.position), { ...m, qty: Number(m.qty) });
    // what rows already holding the code paid out take of it
    for (const r of own) {
      const m = r.item_id ? left.get(slot(r.item_id, r.position)) : null;
      if (m && m.qty > 0) {
        r.paid = Math.min(r.qty, m.qty);
        m.qty -= r.paid;
      }
    }
    // what is left of each code paid out goes to the car's unpaid rows of that part, in bill order
    for (const m of left.values()) {
      if (m.qty <= 0) continue;
      const cat = normPart(m.category_name);
      // the left of a two-sided item pays out the left row, not the right one
      const posSide = /left/.test(m.position || '') ? 'left' : /right/.test(m.position || '') ? 'right' : null;
      const candidates = own.filter((r) => {
        if (r.paid || ['ordered', 'arrived'].includes(r.order_status)) return false;
        if (r.category_id !== m.category_id && !(cat.length >= 2 && normPart(r.line_name).includes(cat))) return false;
        const h = hintsOf(r.line_name);
        if (posSide && ['left', 'right'].includes(h.side) && h.side !== posSide) return false;
        return sideOk(m, h);
      });
      for (const r of candidates) {
        if (m.qty <= 0) break;
        await conn.execute(
          `UPDATE job_parts SET item_id = ?, position = ?, category_id = ?, order_without_code = 0, auto_tried = 1, auto_picked = 0
           WHERE id = ? AND shop_id = ?`,
          [m.item_id, m.position, m.category_id, r.id, shopId]
        );
        r.item_id = m.item_id;
        r.paid = Math.min(r.qty, m.qty);
        m.qty -= r.paid;
        // one pair item (one piece = the left and the right) pays out the other side's row as well: the two become
        // one row, as when the pair item is picked by hand
        const otherKey = isPairItem(m) ? otherSideKey(r.source_key) : null;
        const other = otherKey && own.find((o) => o.source_key === otherKey && !o.paid && o.qty === r.qty
          && !['ordered', 'arrived'].includes(o.order_status));
        if (other) {
          await conn.execute('UPDATE job_parts SET covers_key = ?, line_name = ? WHERE id = ? AND shop_id = ?',
            [other.source_key, pairName(r.line_name), r.id, shopId]);
          await conn.execute('DELETE FROM job_parts WHERE id = ? AND shop_id = ?', [other.id, shopId]);
          other.paid = other.qty;
        }
      }
    }
  }
}

function pickVehicle(j) {
  return { brand: j.brand, model: j.model, year: j.year };
}

const BRANDS = ['toyota', 'honda', 'isuzu', 'nissan', 'mazda', 'mitsubishi', 'ford', 'chevrolet', 'suzuki', 'mg', 'hyundai', 'kia',
  'bmw', 'benz', 'mercedes', 'subaru', 'proton', 'volvo', 'tata', 'volkswagen', 'audi', 'lexus', 'byd', 'gwm', 'haval'];

// What says an item is for another car: the cars its fitments list (none of them this one), or another brand in its
// name. null when nothing does. Shown when staff pick it, so a wrong pick is not remembered for the car.
function otherCarOf(item, car) {
  if (!car.base || (item.fitments || []).some((f) => fits(f, car))) return null;
  if ((item.fitments || []).length > 0) {
    return [...new Set(item.fitments.map((f) => [f.brand, f.model].filter((x) => x && !/^[ก-๙]/.test(x)).join(' ')).filter(Boolean))].slice(0, 3).join(', ') || 'รถรุ่นอื่น';
  }
  const desc = String(item.description || '').toLowerCase();
  const brand = BRANDS.find((b) => b !== car.brand && new RegExp(`(^|[^a-z])${b}([^a-z]|$)`).test(desc));
  // a name with both brands ('HONDA / TOYOTA') is not another car's
  return brand && !(car.brand && desc.includes(car.brand)) ? brand.toUpperCase() : null;
}

// The fitment to remember when staff pick a code the stock does not yet list for this car; null when it already fits
// or the car's model is unknown
function fitmentToLearn(item, vehicle) {
  const car = carOf(vehicle);
  if (!car.base || (item.fitments || []).some((f) => fits(f, car))) return null;
  return {
    brand: (car.brandText || '-').slice(0, 100),
    model: car.name.slice(0, 100),
    year_from: car.from,
    year_to: car.open ? null : car.to,
  };
}

// PARTS_FLOW_PAUSED=1 in the environment switches อะไหล่ของรถ off for every branch at once (it was paused that way
// while it was redesigned, 2026-12-04): every part of the flow asks getPartsSettings, so with it off the job page shows
// no parts box, no codes are filled in, no slip can be issued and a car is delivered without the parts question.
const partsFlowPaused = () => process.env.PARTS_FLOW_PAUSED === '1';

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

// since: the first job day the branch tracks (set when it is switched on); older cars are left as they were
async function getPartsSettings(db, shopId) {
  const [rows] = await db.query(
    "SELECT `key`, value FROM app_settings WHERE shop_id = ? AND `key` IN ('parts_tracking', 'parts_buyer_name', 'parts_since')",
    [shopId]
  );
  const map = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  return {
    enabled: !partsFlowPaused() && map.parts_tracking === '1',
    buyer_name: map.parts_buyer_name || '',
    since: DAY_RE.test(String(map.parts_since || '')) ? map.parts_since : null,
  };
}

// A car of the board that still needs its parts: open, not forgotten, and from the branch's start day on
function openJobSql(alias = 'j') {
  return `(${alias}.status IN (${OPEN_JOB_STATUSES.map(() => '?').join(',')}) AND ${alias}.job_date >= CURDATE() - INTERVAL ${OPEN_JOB_DAYS} DAY
    AND ${alias}.job_date >= COALESCE((SELECT ps.value FROM app_settings ps WHERE ps.shop_id = ${alias}.shop_id AND ps.\`key\` = 'parts_since'), '2000-01-01'))`;
}

// The car is from before the branch started tracking its parts
function beforeStart(settings, jobDate) {
  return Boolean(settings.since) && String(jobDate || '').slice(0, 10) < settings.since;
}

// Brings the rows of these jobs in line with their approved bills, inside the caller's transaction.
// jobs: [{ id, customer_id, vehicle_id, job_date, quotation_id, claim_id, brand, model, year }]. billsByJob: Map job id → bills
// (utils/stockOutReport.js loadBillsForJobs). A part taken off the bill disappears when nobody touched it, and is
// kept with off_bill = 1 when a code was picked or it was ordered.
async function syncJobParts(conn, shopId, jobs, billsByJob, categories) {
  if (jobs.length === 0) return;
  const [existing] = await conn.query(
    'SELECT id, job_id, source_key, covers_key, item_id, qty, order_status, off_bill, sort_order FROM job_parts WHERE shop_id = ? AND job_id IN (?)',
    [shopId, jobs.map((j) => j.id)]
  );
  for (const job of jobs) {
    const items = (billsByJob.get(job.id) || []).filter((b) => b.kind === 'quotation')
      .flatMap((b) => b.items.map((i) => ({ product_name: i.name, quantity: i.qty, unit_price: i.unit_price })));
    const wanted = parseBillLines(items, categories);
    const rows = existing.filter((r) => r.job_id === job.id);
    const keys = new Set(wanted.map((w) => w.key));
    for (const [order, w] of wanted.entries()) {
      const group = rows.filter((r) => r.source_key === w.key);
      // a pair row of the other side's line (still on the bill) stands for this line's pieces too
      const pairs = rows.filter((r) => r.covers_key === w.key && keys.has(r.source_key));
      if (group.length === 0 && pairs.length === 0) {
        await conn.execute(
          'INSERT INTO job_parts (shop_id, job_id, source_key, line_name, category_id, qty, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?)',
          [shopId, job.id, w.key, w.name, w.category_id, w.qty, order]
        );
        continue;
      }
      // back on the bill, or the bill's lines moved: the rows follow the bill's order
      if (group.some((r) => r.off_bill || r.sort_order !== order)) {
        await conn.query('UPDATE job_parts SET off_bill = 0, sort_order = ? WHERE shop_id = ? AND id IN (?)', [order, shopId, group.map((r) => r.id)]);
      }
      // the bill now asks for more or fewer pieces: the part not picked yet takes the difference
      const have = [...group, ...pairs].filter((r) => r.order_status !== 'cancelled').reduce((s, r) => s + r.qty, 0);
      if (have !== w.qty) {
        const open = group.find((r) => !r.item_id && !r.order_status);
        const nextQty = (open ? open.qty : 0) + (w.qty - have);
        if (open && nextQty > 0) await conn.execute('UPDATE job_parts SET qty = ? WHERE id = ? AND shop_id = ?', [nextQty, open.id, shopId]);
        else if (open) await conn.execute('DELETE FROM job_parts WHERE id = ? AND shop_id = ?', [open.id, shopId]);
        else if (w.qty > have) {
          await conn.execute(
            'INSERT INTO job_parts (shop_id, job_id, source_key, line_name, category_id, qty, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?)',
            [shopId, job.id, w.key, w.name, w.category_id, w.qty - have, order]
          );
        }
      }
    }
    // the other side's line left the bill: the pair row stands for its own line only
    const lost = rows.filter((r) => r.covers_key && !keys.has(r.covers_key)).map((r) => r.id);
    if (lost.length > 0) await conn.query('UPDATE job_parts SET covers_key = NULL WHERE shop_id = ? AND id IN (?)', [shopId, lost]);
    for (const r of rows.filter((x) => !keys.has(x.source_key))) {
      if (!r.item_id && !r.order_status) await conn.execute('DELETE FROM job_parts WHERE id = ? AND shop_id = ?', [r.id, shopId]);
      else if (!r.off_bill) await conn.execute('UPDATE job_parts SET off_bill = 1 WHERE id = ? AND shop_id = ?', [r.id, shopId]);
    }
  }
  const jobIds = jobs.map((j) => j.id);
  await markWithArm(conn, shopId, jobIds);
  await autoFill(conn, shopId, jobs);
  await adoptPaidOut(conn, shopId, jobIds);
  await pairUp(conn, shopId, jobIds);
}

const slotKey = (itemId, position) => `${itemId}|${position || ''}`;

// Shares the stock of the given slots out to every car that needs it. Returns Map row id → { used, covered, short }
// for every competing row, and the slots' stock.
async function allocate(db, shopId, itemIds) {
  const result = { byRow: new Map(), stock: new Map(), rows: [] };
  if (itemIds.length === 0) return result;
  const [rows] = await db.query(
    `SELECT jp.id, jp.job_id, jp.item_id, jp.position, jp.qty, jp.order_status, ${openJobSql()} AS open_job,
            j.queue_no, v.license_plate, v.province
     FROM job_parts jp
     JOIN jobs j ON j.id = jp.job_id AND j.shop_id = jp.shop_id
     LEFT JOIN vehicles v ON v.id = j.vehicle_id
     WHERE jp.shop_id = ? AND jp.item_id IN (?) AND (jp.order_status IS NULL OR jp.order_status IN ('ordered', 'arrived'))
     ORDER BY jp.order_status = 'arrived' DESC, jp.id`,
    [...OPEN_JOB_STATUSES, shopId, itemIds]
  );
  result.rows = rows;
  const jobIds = [...new Set(rows.map((r) => r.job_id))];
  const used = new Map();
  if (jobIds.length > 0) {
    const [moves] = await db.query(
      `SELECT m.job_id, m.item_id, m.position, SUM(m.qty_before - m.qty_after) AS qty
       FROM stock_item_movements m JOIN stock_items i ON i.id = m.item_id
       WHERE i.shop_id = ? AND m.reason = 'deduct' AND m.voided_at IS NULL AND m.job_id IN (?) AND m.item_id IN (?)
       GROUP BY m.job_id, m.item_id, m.position`,
      [shopId, jobIds, itemIds]
    );
    moves.forEach((m) => used.set(`${m.job_id}|${slotKey(m.item_id, m.position)}`, Number(m.qty)));
  }
  const [items] = await db.query('SELECT id, stock_qty FROM stock_items WHERE shop_id = ? AND id IN (?)', [shopId, itemIds]);
  const [positions] = await db.query(
    // tenant-ok: item ids come from the shop's own rows above
    'SELECT item_id, position, qty FROM stock_item_positions WHERE item_id IN (?)',
    [itemIds]
  );
  items.forEach((i) => result.stock.set(slotKey(i.id, null), i.stock_qty));
  positions.forEach((p) => result.stock.set(slotKey(p.item_id, p.position), p.qty));
  const left = new Map(result.stock);
  for (const r of rows) {
    const key = slotKey(r.item_id, r.position);
    const usedKey = `${r.job_id}|${key}`;
    const jobUsed = used.get(usedKey) || 0;
    const u = Math.min(r.qty, jobUsed);
    used.set(usedKey, jobUsed - u);
    const need = r.qty - u;
    let covered = 0;
    if (Number(r.open_job) === 1 && need > 0) {
      covered = Math.min(need, Math.max(0, left.get(key) || 0));
      left.set(key, (left.get(key) || 0) - covered);
    }
    result.byRow.set(r.id, { used: u, covered, short: need - covered, open: Number(r.open_job) === 1 });
  }
  return result;
}

function stateOf(row, alloc) {
  if (row.order_status === 'cancelled') return 'cancelled';
  if (row.order_status === 'not_needed') return 'not_needed';
  if (!row.item_id) {
    if (row.category_id && !row.order_without_code) return 'pick_code';
    if (row.order_status === 'arrived') return 'arrived';
    return row.order_status === 'ordered' ? 'ordered' : 'to_order';
  }
  const a = alloc || { used: 0, covered: 0, short: row.qty, open: true };
  if (a.used >= row.qty) return 'used';
  if (!a.open) return 'not_used';
  if (a.short === 0) return row.order_status === 'arrived' ? 'arrived' : 'in_stock';
  return row.order_status === 'ordered' ? 'ordered' : 'to_order';
}

// The rows of these jobs (or every row of the branch's open jobs), each with its state
async function loadPartStates(db, shopId, { jobIds = null } = {}) {
  if (jobIds && jobIds.length === 0) return [];
  const [rows] = await db.query(
    `SELECT jp.id, jp.job_id, jp.source_key, jp.line_name, jp.category_id, jp.item_id, jp.position, jp.qty,
            jp.supplier_id, jp.order_status, jp.order_without_code, jp.off_bill, jp.ordered_at, jp.arrived_at, jp.note,
            jp.auto_picked, jp.checked_at, jp.covers_key, jp.with_arm,
            s.name AS supplier_name, uo.full_name AS ordered_by_name,
            j.queue_no, j.job_date, j.status AS job_status, v.license_plate, v.province, v.brand, v.model, v.year,
            i.description AS item_description, i.location AS shelf, i.has_sides, i.has_axles, i.has_levels,
            COALESCE(p.oem_code, i.oem_code) AS code, c.name AS category_name
     FROM job_parts jp
     JOIN jobs j ON j.id = jp.job_id AND j.shop_id = jp.shop_id
     LEFT JOIN vehicles v ON v.id = j.vehicle_id
     LEFT JOIN suppliers s ON s.id = jp.supplier_id AND s.shop_id = jp.shop_id
     LEFT JOIN users uo ON uo.id = jp.ordered_by
     LEFT JOIN stock_items i ON i.id = jp.item_id AND i.shop_id = jp.shop_id
     LEFT JOIN stock_item_positions p ON p.item_id = jp.item_id AND p.position = jp.position
     LEFT JOIN stock_categories c ON c.id = COALESCE(i.category_id, jp.category_id) AND c.shop_id = jp.shop_id
     WHERE jp.shop_id = ? AND ${jobIds ? 'jp.job_id IN (?)' : openJobSql()}
     ORDER BY j.job_date, j.queue_no + 0, jp.job_id, jp.sort_order, jp.id`,
    jobIds ? [shopId, jobIds] : [shopId, ...OPEN_JOB_STATUSES]
  );
  const alloc = await allocate(db, shopId, [...new Set(rows.filter((r) => r.item_id).map((r) => r.item_id))]);
  return rows.map((r) => {
    const a = r.item_id ? alloc.byRow.get(r.id) : null;
    const state = stateOf(r, a);
    return {
      ...r,
      year: r.year || null,
      position_label: positionLabel(r.position),
      state,
      state_label: state === 'not_needed' && Number(r.with_arm) === 1 ? WITH_ARM_LABEL : STATE_LABEL[state],
      used: a ? a.used : 0,
      covered: a ? a.covered : 0,
      short: a ? a.short : (['to_order', 'ordered'].includes(state) ? r.qty : 0),
      stock_now: r.item_id ? alloc.stock.get(slotKey(r.item_id, r.position)) ?? 0 : null,
    };
  });
}

// What a new pick slip of a car would list: its rows on the shelf and kept for it (states in_stock / arrived), less
// what its open slips still have to hand out. rows: the car's rows of loadPartStates. Returns [{ row, qty }].
async function slipReadyLines(db, shopId, jobId, rows) {
  const [onSlips] = await db.execute(
    `SELECT l.job_part_id, SUM(l.qty - l.picked_qty) AS left_qty
     FROM pick_slip_lines l JOIN pick_slips s ON s.id = l.slip_id AND s.shop_id = ?
     WHERE s.job_id = ? AND s.status IN ('open', 'partial') AND l.job_part_id IS NOT NULL
     GROUP BY l.job_part_id`,
    [shopId, jobId]
  );
  const listed = new Map(onSlips.map((r) => [r.job_part_id, Number(r.left_qty)]));
  return rows
    .filter((r) => r.item_id && ['in_stock', 'arrived'].includes(r.state) && r.covered > 0)
    .map((r) => ({ row: r, qty: r.covered - (listed.get(r.id) || 0) }))
    .filter((l) => l.qty > 0);
}

// What other cars hold of these slots, for a deduction of `lines` from `itemId` for `jobId` (null: no car on the
// board). Returns null when the stock left after their share covers it, else { free, cars } of the first slot short.
async function reservationConflict(db, shopId, { itemId, lines, jobId }) {
  const alloc = await allocate(db, shopId, [itemId]);
  for (const line of lines) {
    const key = slotKey(itemId, line.position);
    const held = alloc.rows.filter((r) => slotKey(r.item_id, r.position) === key && r.job_id !== jobId)
      .map((r) => ({ r, covered: alloc.byRow.get(r.id)?.covered || 0 })).filter((x) => x.covered > 0);
    const reserved = held.reduce((s, x) => s + x.covered, 0);
    const free = (alloc.stock.get(key) || 0) - reserved;
    if (reserved > 0 && free < line.qty) {
      const cars = [...new Set(held.map(({ r }) => [r.queue_no ? `คิว ${r.queue_no}` : null, [r.license_plate, r.province].filter(Boolean).join(' ')]
        .filter(Boolean).join(' · ')))];
      return { free: Math.max(0, free), cars, position_label: positionLabel(line.position) };
    }
  }
  return null;
}

// Parts just received for cars that ordered them: the oldest orders of each slot become "arrived" (kept for that car).
// received: [{ itemId, position, qty }]. Returns what each car got, for the receive screen.
async function markArrived(conn, shopId, received) {
  const out = [];
  for (const rec of received) {
    let left = rec.qty;
    const [rows] = await conn.execute(
      `SELECT jp.id, jp.qty, j.queue_no, v.license_plate, v.province, COALESCE(p.oem_code, i.oem_code) AS code, i.description
       FROM job_parts jp
       JOIN jobs j ON j.id = jp.job_id AND j.shop_id = jp.shop_id
       LEFT JOIN vehicles v ON v.id = j.vehicle_id
       JOIN stock_items i ON i.id = jp.item_id AND i.shop_id = jp.shop_id
       LEFT JOIN stock_item_positions p ON p.item_id = jp.item_id AND p.position = jp.position
       WHERE jp.shop_id = ? AND jp.item_id = ? AND jp.position <=> ? AND jp.order_status = 'ordered' AND ${openJobSql()}
       ORDER BY jp.ordered_at, jp.id FOR UPDATE`,
      [shopId, rec.itemId, rec.position, ...OPEN_JOB_STATUSES]
    );
    for (const r of rows) {
      if (left < r.qty) break;
      left -= r.qty;
      await conn.execute("UPDATE job_parts SET order_status = 'arrived', arrived_at = NOW() WHERE id = ? AND shop_id = ?", [r.id, shopId]);
      const car = [r.queue_no ? `คิว ${r.queue_no}` : null, [r.license_plate, r.province].filter(Boolean).join(' ')].filter(Boolean).join(' · ');
      // one car's rows of the same code (its left row and right row of a two-sided code) read as one line
      const same = out.find((o) => o.car === car && o.code === r.code && o.position_label === positionLabel(rec.position));
      if (same) same.qty += r.qty;
      else out.push({ car, code: r.code, description: r.description, position_label: positionLabel(rec.position), qty: r.qty });
    }
  }
  return out;
}

// Supplier to order each row from: the one picked, else the one the item was last bought from (with its price),
// else the first supplier whose usual categories name the part. null = nobody knows yet.
async function suggestSuppliers(db, shopId, rows) {
  const itemIds = [...new Set(rows.filter((r) => r.item_id).map((r) => r.item_id))];
  const last = new Map();
  if (itemIds.length > 0) {
    const [bought] = await db.query(
      `SELECT l.item_id, rs.supplier_id, s.name AS supplier_name, l.unit_cost, rs.bill_date
       FROM stock_receive_lines l
       JOIN receipt_sessions rs ON rs.id = l.receipt_session_id AND rs.shop_id = ?
       JOIN suppliers s ON s.id = rs.supplier_id AND s.shop_id = rs.shop_id
       WHERE l.item_id IN (?) AND l.voided_at IS NULL
       ORDER BY l.id DESC`,
      [shopId, itemIds]
    );
    bought.forEach((b) => { if (!last.has(b.item_id)) last.set(b.item_id, b); });
  }
  const [suppliers] = await db.query(
    'SELECT id, name, guide_categories FROM suppliers WHERE shop_id = ? AND is_active = 1 ORDER BY id',
    [shopId]
  );
  const guides = suppliers.map((s) => ({ ...s, tokens: String(s.guide_categories || '').split(',').map(normPart).filter((t) => t.length >= 2) }));
  return rows.map((r) => {
    const history = r.item_id ? last.get(r.item_id) : null;
    const lastBuy = history ? {
      supplier_name: history.supplier_name,
      unit_cost: history.unit_cost === null ? null : Number(history.unit_cost),
      bill_date: history.bill_date ? String(history.bill_date instanceof Date ? history.bill_date.toISOString() : history.bill_date).slice(0, 10) : null,
    } : null;
    if (r.supplier_id) return { supplier_id: r.supplier_id, supplier_name: r.supplier_name, supplier_source: 'chosen', last_buy: lastBuy };
    if (history) return { supplier_id: history.supplier_id, supplier_name: history.supplier_name, supplier_source: 'history', last_buy: lastBuy };
    const text = normPart(`${r.category_name || ''} ${r.line_name}`);
    const guide = guides.find((g) => g.tokens.some((t) => text.includes(t)));
    if (guide) return { supplier_id: guide.id, supplier_name: guide.name, supplier_source: 'category', last_buy: null };
    return { supplier_id: null, supplier_name: null, supplier_source: null, last_buy: null };
  });
}

function vehicleText(r) {
  if (r.car) return r.car.vehicle || 'ไม่ระบุรุ่นรถ';
  return [r.brand, r.model, r.year ? `ปี ${r.year}` : null].filter(Boolean).join(' ') || 'ไม่ระบุรุ่นรถ';
}

// The order message for one supplier: one line per part, a left and a right of the same item side by side, the same
// part for several cars added up. rows: rows of loadPartStates with state to_order.
function buildOrderMessage({ shopName, supplierName, rows }) {
  const entries = new Map();
  for (const r of rows) {
    const key = r.item_id ? `i${r.item_id}` : `t${normPart(r.line_name)}`;
    if (!entries.has(key)) {
      entries.set(key, {
        name: r.item_id ? (r.item_description || r.category_name || r.line_name) : r.line_name,
        codes: new Set(),
        positions: new Map(),
        qty: 0,
        cars: new Set(),
      });
    }
    const e = entries.get(key);
    const qty = r.short || r.qty;
    e.qty += qty;
    if (r.code) e.codes.add(r.code);
    if (r.position) e.positions.set(r.position_label, (e.positions.get(r.position_label) || 0) + qty);
    e.cars.add(vehicleText(r));
  }
  const list = [...entries.values()];
  const lines = [
    `เรียน ${supplierName || 'ร้านอะไหล่'}`,
    `${shopName} ขอสั่งอะไหล่ ดังรายการต่อไปนี้`,
    '',
  ];
  list.forEach((e, i) => {
    const where = e.positions.size > 0 ? ` (${[...e.positions].map(([label, q]) => `${label} ${q}`).join(', ')})` : '';
    lines.push(`${i + 1}) ${e.name}${where} จำนวน ${e.qty} ชิ้น`);
    lines.push(`   รหัสสินค้า: ${e.codes.size > 0 ? [...e.codes].join(' / ') : 'ไม่มีรหัส (โปรดตรวจสอบจากรุ่นรถ)'}`);
    lines.push(`   สำหรับรถ: ${[...e.cars].join(', ')}`);
  });
  lines.push('');
  lines.push(`รวม ${list.length} รายการ ${list.reduce((s, e) => s + e.qty, 0)} ชิ้น`);
  lines.push('รบกวนแจ้งราคาและกำหนดส่งสินค้ากลับมาด้วย ขอขอบคุณ');
  return lines.join('\n');
}

function noSupplierNotice(buyerName) {
  return `ยังไม่ได้กำหนดร้านสำหรับอะไหล่รายการนี้ กรุณาสอบถามผู้รับผิดชอบการสั่งซื้ออะไหล่${buyerName ? ` (${buyerName})` : ''} ก่อนสั่ง`;
}

// Parts of a car's approved bill that never left the stock, checked when the car is delivered: a part the bill names
// from a stock category, and no deduction made for this car at all (or, where the branch tracks the parts of each car,
// the parts still to pay out). Returns their names; empty when the car is fine. job: { id, customer_id, vehicle_id,
// job_date (YYYY-MM-DD), quotation_id, claim_id }.
async function unpaidPartsOfJob(db, shopId, job) {
  // a branch that has not switched อะไหล่ของรถ on (or switched it off) delivers its cars without the question, and so
  // do its cars from before it was switched on
  const settings = await getPartsSettings(db, shopId);
  if (!settings.enabled || beforeStart(settings, job.job_date)) return [];
  const { loadBillsForJobs } = require('./stockOutReport');
  const bills = (await loadBillsForJobs(shopId, [job])).get(job.id) || [];
  const items = bills.filter((b) => b.kind === 'quotation')
    .flatMap((b) => b.items.map((i) => ({ product_name: i.name, quantity: i.qty, unit_price: i.unit_price })));
  if (items.length === 0) return [];
  const categories = await loadPartCategories(db, shopId);
  if (parseBillLines(items, categories).length === 0) return [];
  // the car's rows brought in line with its bill and with what was paid out to it (inside the caller's transaction)
  const [[vehicle]] = await db.query(
    'SELECT v.brand, v.model, v.year FROM jobs j JOIN vehicles v ON v.id = j.vehicle_id WHERE j.id = ? AND j.shop_id = ?',
    [job.id, shopId]
  );
  await syncJobParts(db, shopId, [{ ...job, ...(vehicle || {}) }], new Map([[job.id, bills]]), categories);
  const rows = await loadPartStates(db, shopId, { jobIds: [job.id] });
  return [...new Set(rows.filter((r) => ['pick_code', 'in_stock', 'arrived', 'to_order', 'ordered'].includes(r.state))
    .map((r) => `${r.line_name}${r.position_label ? ` (${r.position_label})` : ''}`))];
}

module.exports = {
  unpaidPartsOfJob,
  OPEN_JOB_STATUSES,
  STATE_LABEL,
  normPart,
  hintsOf,
  piecesOf,
  categoryOf,
  parseBillLines,
  suggestPositions,
  rankCandidates,
  carOf,
  carLabel,
  fits,
  loadCategoryItems,
  matchRows,
  choicesOf,
  pickRow,
  isPairItem,
  otherSideKey,
  sideName,
  fitmentToLearn,
  otherCarOf,
  getPartsSettings,
  beforeStart,
  loadPartCategories,
  syncJobParts,
  loadPartStates,
  slipReadyLines,
  reservationConflict,
  markArrived,
  suggestSuppliers,
  buildOrderMessage,
  noSupplierNotice,
  openJobSql,
};
