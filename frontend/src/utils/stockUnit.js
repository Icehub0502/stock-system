// What one unit of a stock item is, read from its name: a piece (ชิ้น) or a pair (คู่). Only for an item being typed in,
// until staff choose with the buttons; for items in stock the server says the unit.
// Must match backend/src/utils/stockUnit.js (backend/tests/stockUnit.test.js compares the two).
const BOTH_SIDES_RE = /(^|[^a-z])LH?\s*[+&/]\s*RH?(?![a-z])|ซ้าย\s*[+&/-]?\s*ขวา/i;
const PAIR_WORD_RE = /(^|[\s(,])(นับเป็น)?คู่(?=$|[\s),])/;

// split: true for an item kept left / right, or the position of the row ('left', 'front_right'); those count in pieces
export function unitOf(description, split = false) {
  const sided = typeof split === 'string' ? /left|right/.test(split) : Boolean(split);
  const name = String(description || '');
  return !sided && (BOTH_SIDES_RE.test(name) || PAIR_WORD_RE.test(name)) ? 'คู่' : 'ชิ้น';
}

// the unit as the server stores it (stock_items.count_unit)
export const UNIT_KEY = { 'ชิ้น': 'piece', 'คู่': 'pair' };
export const UNIT_LABEL = { piece: 'ชิ้น', pair: 'คู่' };
