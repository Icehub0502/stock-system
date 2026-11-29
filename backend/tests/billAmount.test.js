const { resolveLockedPayment } = require('../src/utils/billAmount');

const splits = (...pairs) => pairs.map(([method, amount]) => ({ method, amount: amount ?? null }));

describe('the amount bot 3 locks a bill to', () => {
  test('one ordinary method: the order, typed or not; anything else is refused', () => {
    expect(resolveLockedPayment({ orderTotal: 20000, method: 'ออมสิน' })).toMatchObject({ ok: true, paidNow: 20000, vat: 0 });
    expect(resolveLockedPayment({ orderTotal: 20000, method: 'ออมสิน', paidAmount: 20000 })).toMatchObject({ ok: true, paidNow: 20000 });
    expect(resolveLockedPayment({ orderTotal: 20000, method: 'ออมสิน', paidAmount: 19000 }))
      .toMatchObject({ ok: false, expected: 20000, typed: 19000, vat: 0 });
  });

  test('a credit card pays the order, no fee on top', () => {
    expect(resolveLockedPayment({ orderTotal: 20000, method: 'บัตรเครดิต', paidAmount: 20600 }))
      .toMatchObject({ ok: false, expected: 20000, typed: 20600 });
    expect(resolveLockedPayment({ orderTotal: 20000, method: 'บัตรเครดิต' })).toMatchObject({ ok: true, paidNow: 20000 });
  });

  test('JPM adds 7% to what goes into it; satang rounding is accepted', () => {
    expect(resolveLockedPayment({ orderTotal: 20000, method: 'JPM' })).toMatchObject({ ok: true, paidNow: 21400, vat: 1400 });
    expect(resolveLockedPayment({ orderTotal: 12345, method: 'JPM', paidAmount: 13209 })).toMatchObject({ ok: true, paidNow: 13209 });
    expect(resolveLockedPayment({ orderTotal: 20000, method: 'JPM', paidAmount: 20000 }))
      .toMatchObject({ ok: false, expected: 21400, typed: 20000, vat: 1400 });
  });

  test('deposit paid by an ordinary transfer, the rest into JPM: VAT only on the rest (20,000 − 5,000 → 16,050)', () => {
    expect(resolveLockedPayment({ orderTotal: 20000, deposit: 5000, method: 'JPM' }))
      .toMatchObject({ ok: true, paidNow: 16050, vat: 1050 });
    expect(resolveLockedPayment({ orderTotal: 20000, deposit: 5000, method: 'JPM', paidAmount: 15000 }))
      .toMatchObject({ ok: false, expected: 16050, typed: 15000, remaining: 15000, vat: 1050, deposit: 5000 });
    expect(resolveLockedPayment({ orderTotal: 20000, deposit: 5000, method: 'ออมสิน', paidAmount: 15000 }))
      .toMatchObject({ ok: true, paidNow: 15000, vat: 0 });
  });

  test('split with JPM left blank: the rest of the order goes into JPM with its VAT', () => {
    const r = resolveLockedPayment({ orderTotal: 20000, method: 'ออมสิน 10000 + JPM', splits: splits(['ออมสิน', 10000], ['JPM']) });
    expect(r).toMatchObject({ ok: true, paidNow: 20700, vat: 700 });
    expect(r.splits).toEqual([{ method: 'ออมสิน', amount: 10000 }, { method: 'JPM', amount: 10700 }]);
  });

  test('split with the JPM amount including its VAT', () => {
    expect(resolveLockedPayment({ orderTotal: 20000, splits: splits(['ออมสิน', 10000], ['JPM', 10700]) }))
      .toMatchObject({ ok: true, paidNow: 20700, vat: 700 });
  });

  test('VAT paid apart: the order into JPM, its 7% in cash', () => {
    expect(resolveLockedPayment({ orderTotal: 20000, splits: splits(['JPM', 20000], ['เงินสด', 1400]) }))
      .toMatchObject({ ok: true, paidNow: 21400, vat: 1400 });
    const blankCash = resolveLockedPayment({ orderTotal: 20000, splits: splits(['JPM', 20000], ['เงินสด']) });
    expect(blankCash).toMatchObject({ ok: true, paidNow: 21400, vat: 1400 });
    expect(blankCash.splits).toEqual([{ method: 'JPM', amount: 20000 }, { method: 'เงินสด', amount: 1400 }]);
  });

  test('split without JPM must add up to the order exactly; the blank one gets the rest', () => {
    expect(resolveLockedPayment({ orderTotal: 20000, splits: splits(['เงินสด', 5000], ['ออมสิน', 15000]) })).toMatchObject({ ok: true, paidNow: 20000 });
    expect(resolveLockedPayment({ orderTotal: 20000, splits: splits(['เงินสด', 5000], ['ออมสิน']) }).splits)
      .toEqual([{ method: 'เงินสด', amount: 5000 }, { method: 'ออมสิน', amount: 15000 }]);
    expect(resolveLockedPayment({ orderTotal: 20000, splits: splits(['เงินสด', 5000], ['ออมสิน', 16000]) }))
      .toMatchObject({ ok: false, expected: 20000, typed: 21000 });
  });

  test('a JPM split that is neither with nor apart from its VAT is refused with the amount it should be', () => {
    expect(resolveLockedPayment({ orderTotal: 20000, splits: splits(['ออมสิน', 10000], ['JPM', 10000]) }))
      .toMatchObject({ ok: false, expected: 20700, typed: 20000, vat: 700 });
  });

  test('two blanks, or a typed total that disagrees with the split, are refused', () => {
    expect(resolveLockedPayment({ orderTotal: 20000, splits: splits(['เงินสด'], ['ออมสิน']) }).ok).toBe(false);
    expect(resolveLockedPayment({ orderTotal: 20000, paidAmount: 25000, splits: splits(['เงินสด', 5000], ['ออมสิน', 15000]) }))
      .toMatchObject({ ok: false, typed: 25000 });
  });
});
