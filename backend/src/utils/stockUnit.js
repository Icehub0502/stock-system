// What one unit of a stock item is: a piece (ชิ้น) or a pair (คู่). Staff choose it when they add the item
// (stock_items.count_unit); an item without a choice (older ones, Excel imports) is read from its name.
// A pair by name: no left / right stock of its own, and a name that says it is both sides ("… L/R", "LH/RH", "ซ้าย-ขวา") or
// counted in pairs ("… คู่", "นับเป็นคู่"). An item split left / right is always counted in pieces, side by side.
// The name rule must match frontend/src/utils/stockUnit.js (tests/stockUnit.test.js compares the two).
const BOTH_SIDES_RE = /(^|[^a-z])LH?\s*[+&/]\s*RH?(?![a-z])|ซ้าย\s*[+&/-]?\s*ขวา/i;
// the word on its own: not "คู่กับ", "คู่หน้า", "คู่มือ"
const PAIR_WORD_RE = /(^|[\s(,])(นับเป็น)?คู่(?=$|[\s),])/;

// item: { has_sides, count_unit, description }; every query feeding this must select all three
function isPairItem(item) {
  if (!item || Number(item.has_sides)) return false;
  if (item.count_unit) return item.count_unit === 'pair';
  const name = String(item.description || '');
  return BOTH_SIDES_RE.test(name) || PAIR_WORD_RE.test(name);
}

const unitLabel = (item) => (isPairItem(item) ? 'คู่' : 'ชิ้น');

// a unit sent by the browser: 'piece', 'pair', or null for anything else
const parseCountUnit = (value) => (['piece', 'pair'].includes(value) ? value : null);

module.exports = { isPairItem, unitLabel, parseCountUnit };
