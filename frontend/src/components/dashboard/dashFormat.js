// Shared formatting + date helpers for the dashboard (plain 'YYYY-MM-DD' local dates, no time zones)
const pad = (n) => String(n).padStart(2, '0');
const THAI_MONTHS = ['ม.ค.', 'ก.พ.', 'มี.ค.', 'เม.ย.', 'พ.ค.', 'มิ.ย.', 'ก.ค.', 'ส.ค.', 'ก.ย.', 'ต.ค.', 'พ.ย.', 'ธ.ค.'];

export function ymd(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function todayYmd() {
  return ymd(new Date());
}

export function addDays(s, n) {
  const [y, m, d] = s.split('-').map(Number);
  return ymd(new Date(y, m - 1, d + n));
}

export function daysBetween(from, to) {
  const a = from.split('-').map(Number);
  const b = to.split('-').map(Number);
  return Math.round((Date.UTC(b[0], b[1] - 1, b[2]) - Date.UTC(a[0], a[1] - 1, a[2])) / 86400000) + 1;
}

// '2026-12-05' → '5 ธ.ค.'; withYear adds the Buddhist-era year ('5 ธ.ค. 69')
export function thaiDay(s, withYear = false) {
  const [y, m, d] = s.split('-').map(Number);
  return `${d} ${THAI_MONTHS[m - 1]}${withYear ? ` ${String(y + 543).slice(-2)}` : ''}`;
}

export function thaiRange(from, to) {
  if (from === to) return thaiDay(from, true);
  const sameYear = from.slice(0, 4) === to.slice(0, 4);
  return `${thaiDay(from, !sameYear)} – ${thaiDay(to, true)}`;
}

export function baht(n) {
  return `฿${Math.round(Number(n || 0)).toLocaleString('en-US')}`;
}

// Average per open day of a daily series, up to yesterday (today is not over yet); null before one open day has passed
export function averagePerOpenDay(rows, key, today = todayYmd()) {
  const past = rows.filter((r) => r.date < today);
  const open = past.filter((r) => !r.closed).length;
  return open > 0 ? past.reduce((sum, r) => sum + Number(r[key] || 0), 0) / open : null;
}

// a rough range: '฿3.47–4.03 ล้าน', under a million to the nearest thousand: '฿470,000–530,000'
export function bahtRange(low, high) {
  if (high >= 1000000) return `฿${(low / 1000000).toFixed(2)}–${(high / 1000000).toFixed(2)} ล้าน`;
  const round = (n) => (Math.round(n / 1000) * 1000).toLocaleString('en-US');
  return `฿${round(low)}–${round(high)}`;
}

export function shortBaht(n) {
  const v = Number(n || 0);
  if (v >= 1000000) return `${(v / 1000000).toLocaleString('en-US', { maximumFractionDigits: 1 })}M`;
  if (v >= 1000) return `${(v / 1000).toLocaleString('en-US', { maximumFractionDigits: 1 })}k`;
  return Math.round(v).toLocaleString('en-US');
}

export function count(n) {
  return Number(n || 0).toLocaleString('en-US');
}
