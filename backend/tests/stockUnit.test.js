// Piece or pair, read from the name of a stock item; the website has its own copy of the rule.
const fs = require('fs');
const path = require('path');
const { isPairItem } = require('../src/utils/stockUnit');

const pair = (description, has_sides = 0) => isPairItem({ description, has_sides });

test('a pair: both sides in the name, or the word คู่ on its own', () => {
  for (const name of ['ลูกหมากคันชักนอก CITY L/R', 'ปีกนก LH/RH', 'ลูกหมาก ซ้าย-ขวา', 'บูชคานหลัง VIOS 03 คู่',
    'ลูกหมากกันโคลงหน้า Revo นับเป็นคู่', 'คู่ ลูกหมาก', 'บูชคานหลัง (คู่)', 'ลูกหมาก vios L+R คู่']) {
    expect([name, pair(name)]).toEqual([name, true]);
  }
});

test('a piece: one side, no side, the word as part of another, or an item kept left / right', () => {
  for (const name of ['ลูกหมากคันชักนอก ซ้าย', 'แร็ค TOYOTA VIGO', 'OIL/RING', 'ใช้คู่กับ 3E-100', 'โช๊คคู่หน้า', 'คู่มือ', '', null]) {
    expect([name, pair(name)]).toEqual([name, false]);
  }
  expect(pair('บูชคานหลัง คู่', 1)).toBe(false);
  expect(isPairItem(null)).toBe(false);
});

test('the unit staff chose wins over the name, except for an item kept left / right', () => {
  expect(isPairItem({ description: 'ลูกหมาก VIOS', count_unit: 'pair', has_sides: 0 })).toBe(true);
  expect(isPairItem({ description: 'ลูกหมาก VIOS คู่', count_unit: 'piece', has_sides: 0 })).toBe(false);
  expect(isPairItem({ description: 'ลูกหมาก VIOS', count_unit: 'pair', has_sides: 1 })).toBe(false);
});

test('the website uses the same rule', () => {
  const rules = (file) => fs.readFileSync(path.join(__dirname, file), 'utf8').match(/^const \w+_RE = .*;$/gm);
  expect(rules('../../frontend/src/utils/stockUnit.js')).toEqual(rules('../src/utils/stockUnit.js'));
  expect(rules('../src/utils/stockUnit.js')).toHaveLength(2);
});
