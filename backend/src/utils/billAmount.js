// What a customer must pay when bot 3 closes a bill (the owner's rule, 2026-11-29). The amount is locked to the order:
// staff no longer decide it by what they type.
//
//   still owed  = order total − deposit already paid (the deposit carries no VAT)
//   JPM         = the money that goes into the JPM account carries 7% VAT on top, only that part
//   other banks, cash, credit card = the order amount, nothing added (no card fee)
//
// A VAT paid apart is written as a split: "JPM 20000 + เงินสด 1400" (the order into JPM, its VAT in cash). So a JPM
// amount in a split is read either way: with its VAT in it (what reached the account), or without it when the other
// methods carry that VAT. Amounts that touch VAT may be off by up to 1 baht (satang rounding); others must be exact.
//
// No amount typed: the locked amount is used. An amount that does not match: the bill is not closed and the bot says
// what it should be (lineWebhookBot3.routes.js).

const VAT_RATE = 0.07;
const VAT_METHODS = ['JPM'];
const VAT_TOLERANCE = 1;
const EXACT_TOLERANCE = 0.01;

function money(n) {
  return Math.round(Number(n) * 100) / 100;
}

function isVatMethod(method) {
  return VAT_METHODS.includes(String(method || '').trim().toUpperCase());
}

function withVat(base) {
  return money(base * (1 + VAT_RATE));
}

function close(a, b, tolerance) {
  return Math.abs(money(a) - money(b)) <= tolerance;
}

// orderTotal: the bill (quotation or claim receipt) total; deposit: paid before; method: the payment method text;
// splits: [{ method, amount|null }] when two or more methods (parseSplitsFromText); paidAmount: "ลูกค้าชำระเงิน" or null.
// Returns { ok: true, paidNow, vat, splits } — splits with every amount filled, null for one method — or
// { ok: false, expected, typed, remaining, vat, deposit } for the bot to say what the amount should be.
function resolveLockedPayment({ orderTotal, deposit = 0, method, splits = [], paidAmount = null }) {
  const depositPaid = money(deposit || 0);
  const remaining = Math.max(money(Number(orderTotal || 0) - depositPaid), 0);
  const typedPaid = paidAmount == null || paidAmount === '' ? null : money(paidAmount);

  if (!splits || splits.length < 2) {
    const vat = isVatMethod(method) ? money(withVat(remaining) - remaining) : 0;
    const expected = money(remaining + vat);
    if (typedPaid == null) return { ok: true, paidNow: expected, vat, splits: null };
    if (close(typedPaid, expected, vat > 0 ? VAT_TOLERANCE : EXACT_TOLERANCE)) {
      // what reached the account counts when it is only satang off the computed VAT
      return { ok: true, paidNow: vat > 0 ? typedPaid : expected, vat, splits: null };
    }
    return { ok: false, expected, typed: typedPaid, remaining, vat, deposit: depositPaid };
  }

  const vatSplits = splits.filter((s) => isVatMethod(s.method));
  const blanks = splits.filter((s) => s.amount == null);
  const knownOther = money(splits.filter((s) => !isVatMethod(s.method) && s.amount != null).reduce((sum, s) => sum + Number(s.amount), 0));
  const vatTyped = vatSplits.find((s) => s.amount != null);
  const jpmTyped = vatTyped ? money(vatTyped.amount) : 0;
  // what the bot asks for when it has to say the amount: everything not paid by the others goes into JPM with its VAT
  const expectedFor = (otherPaid) => {
    if (vatSplits.length === 0) return { expected: remaining, vat: 0 };
    const base = Math.max(money(remaining - otherPaid), 0);
    const vat = vatSplits.length > 0 ? money(withVat(base) - base) : 0;
    return { expected: money(otherPaid + base + vat), vat };
  };
  const refuse = (typed) => {
    const { expected, vat } = expectedFor(knownOther);
    return { ok: false, expected, typed: money(typed), remaining, vat, deposit: depositPaid };
  };

  if (blanks.length > 1 || vatSplits.length > 1) return refuse(knownOther + jpmTyped);

  let filled;
  let vat = 0;
  if (blanks.length === 1) {
    const blank = blanks[0];
    let blankAmount;
    if (isVatMethod(blank.method)) {
      // the rest of the order goes into JPM, with its VAT
      const base = money(remaining - knownOther);
      if (!(base > 0)) return refuse(knownOther);
      blankAmount = withVat(base);
      vat = money(blankAmount - base);
    } else if (vatSplits.length > 0) {
      if (close(knownOther + jpmTyped, remaining, VAT_TOLERANCE)) {
        // JPM carries the order amount, the blank method pays its VAT
        vat = money(jpmTyped * VAT_RATE);
        blankAmount = vat;
      } else {
        // JPM carries its own VAT, the blank method pays the rest of the order
        const jpmBase = money(jpmTyped / (1 + VAT_RATE));
        vat = money(jpmTyped - jpmBase);
        blankAmount = money(remaining - knownOther - jpmBase);
      }
    } else {
      blankAmount = money(remaining - knownOther);
    }
    if (!(blankAmount > 0)) return refuse(knownOther + jpmTyped);
    filled = splits.map((s) => (s.amount == null ? { method: s.method, amount: blankAmount } : { method: s.method, amount: money(s.amount) }));
  } else {
    filled = splits.map((s) => ({ method: s.method, amount: money(s.amount) }));
    const other = knownOther;
    if (vatSplits.length === 0) {
      if (!close(other, remaining, EXACT_TOLERANCE)) return refuse(other);
    } else if (close(other + jpmTyped / (1 + VAT_RATE), remaining, VAT_TOLERANCE)) {
      vat = money(jpmTyped - jpmTyped / (1 + VAT_RATE)); // VAT inside the JPM amount
    } else if (close(other + jpmTyped, remaining + jpmTyped * VAT_RATE, VAT_TOLERANCE)) {
      vat = money(jpmTyped * VAT_RATE); // VAT paid apart by the other methods
    } else {
      return refuse(other + jpmTyped);
    }
  }

  const paidNow = money(filled.reduce((sum, s) => sum + s.amount, 0));
  if (typedPaid != null && !close(typedPaid, paidNow, vat > 0 ? VAT_TOLERANCE : EXACT_TOLERANCE)) {
    return { ...refuse(paidNow), typed: typedPaid };
  }
  return { ok: true, paidNow, vat, splits: filled };
}

module.exports = { resolveLockedPayment, isVatMethod, VAT_RATE };
