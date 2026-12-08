// CSV for the data-fix scripts: files are written here, reviewed (often in Excel) and read back by the same script.

// RFC 4180-style parser: quoted fields, doubled quotes, commas and newlines inside quotes. Returns the records
// (arrays of strings), header included; blank lines are dropped.
function parseCsvRecords(text) {
  const src = String(text).replace(/^\uFEFF/, '');
  const records = [];
  let field = '';
  let record = [];
  let inQuotes = false;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"' && src[i + 1] === '"') { field += '"'; i += 1; } else if (ch === '"') inQuotes = false;
      else field += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === ',') { record.push(field); field = ''; } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i += 1;
      record.push(field); field = '';
      if (record.some((f) => f !== '')) records.push(record);
      record = [];
    } else field += ch;
  }
  record.push(field);
  if (record.some((f) => f !== '')) records.push(record);
  return records;
}

// records (arrays) -> CSV text with a BOM, so Excel opens Thai text as UTF-8
function toCsv(records) {
  const cell = (v) => {
    const s = v === null || v === undefined ? '' : String(v);
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return `\uFEFF${records.map((r) => r.map(cell).join(',')).join('\r\n')}\r\n`;
}

module.exports = { parseCsvRecords, toCsv };
