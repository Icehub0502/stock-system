// Compare vehicle names ignoring case, spaces and punctuation, so "Camry", "camry " and "CAM-RY" count as the same.
// Zero-width characters pasted in from LINE / Word (U+200B-U+200D, BOM) are ignored too: MySQL's utf8mb4_unicode_ci
// already treats "แท่นเครื่อง\u200B 3 ตัว" and "แท่นเครื่อง 3 ตัว" as equal, so keys made here must as well
// (scripts/clean_invisible_item_names.js rewrote the stored keys that still had them, 2026-12-08).
function normalizeName(value) {
  return String(value || '').toLowerCase().replace(/[\s\u200B-\u200D\uFEFF\-_./()'’]+/g, '');
}

module.exports = { normalizeName };
