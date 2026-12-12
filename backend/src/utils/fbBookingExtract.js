// Reads appointment details out of a Facebook chat (Beta inbox — see utils/fbInbox.js):
// customer name, phone, car model, plate (+ province), appointment date (+ time).
//   Layer 1: rules in code — Thai plates, dates, times and a few keywords ("ชื่อ", "รุ่น", "รถ vios"). Exact and free.
//   Layer 2: Claude (small model) for names / models and whatever the rules missed. Its answer is always checked here
//            again; a plate or a date the rules found wins over the model's. Without a key, or when the API fails,
//            only layer 1 is used — this never throws to the caller.
const Anthropic = require('@anthropic-ai/sdk');
const { THAI_PROVINCES } = require('./thaiProvinces');

const DAY_MS = 24 * 3600 * 1000;
const BKK_OFFSET_MS = 7 * 3600 * 1000;
const MAX_DAYS_AHEAD = 120;
const FIELDS = ['customer_name', 'vehicle_model', 'plate', 'appointment_date'];

// ---------- dates (all in Asia/Bangkok, as 'YYYY-MM-DD') ----------

function bkkDate(ms = Date.now()) {
  return new Date(ms + BKK_OFFSET_MS).toISOString().slice(0, 10);
}

function addDays(dateStr, days) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function weekdayOf(dateStr) {
  return new Date(`${dateStr}T00:00:00Z`).getUTCDay();
}

// 'YYYY-MM-DD' for a real calendar day, else null (31/02 is not a day)
function makeDate(year, month, day) {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null;
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return null;
  return d.toISOString().slice(0, 10);
}

// A written year: 4 digits (Thai Buddhist year when > 2400) or 2 digits (>= 50 read as Buddhist: "69" = 2569 = 2026)
function toGregorianYear(text) {
  const n = Number(text);
  if (text.length === 4) return n > 2400 ? n - 543 : n;
  return n >= 50 ? 2500 + n - 543 : 2000 + n;
}

// Day + month without a year: this year, or next year when that day has already passed
function resolveYearless(month, day, refDate) {
  const year = Number(refDate.slice(0, 4));
  const thisYear = makeDate(year, month, day);
  if (!thisYear) return makeDate(year + 1, month, day);
  return thisYear < refDate ? makeDate(year + 1, month, day) : thisYear;
}

// Only a day of the month ("วันที่ 20"): this month, or next month when it has passed
function resolveDayOnly(day, refDate) {
  const year = Number(refDate.slice(0, 4));
  const month = Number(refDate.slice(5, 7));
  const thisMonth = makeDate(year, month, day);
  if (thisMonth && thisMonth >= refDate) return thisMonth;
  const nextMonth = month === 12 ? makeDate(year + 1, 1, day) : makeDate(year, month + 1, day);
  return nextMonth;
}

const MONTHS = [
  [1, ['มกราคม', 'มกรา', 'ม.ค.', 'ม.ค', 'มค']],
  [2, ['กุมภาพันธ์', 'กุมภา', 'ก.พ.', 'ก.พ', 'กพ']],
  [3, ['มีนาคม', 'มีนา', 'มี.ค.', 'มี.ค', 'มีค']],
  [4, ['เมษายน', 'เมษา', 'เม.ย.', 'เม.ย', 'เมย']],
  [5, ['พฤษภาคม', 'พฤษภา', 'พ.ค.', 'พ.ค', 'พค']],
  [6, ['มิถุนายน', 'มิถุนา', 'มิ.ย.', 'มิ.ย', 'มิย']],
  [7, ['กรกฎาคม', 'กรกฎา', 'ก.ค.', 'ก.ค', 'กค']],
  [8, ['สิงหาคม', 'สิงหา', 'ส.ค.', 'ส.ค', 'สค']],
  [9, ['กันยายน', 'กันยา', 'ก.ย.', 'ก.ย', 'กย']],
  [10, ['ตุลาคม', 'ตุลา', 'ต.ค.', 'ต.ค', 'ตค']],
  [11, ['พฤศจิกายน', 'พฤศจิกา', 'พ.ย.', 'พ.ย', 'พย']],
  [12, ['ธันวาคม', 'ธันวา', 'ธ.ค.', 'ธ.ค', 'ธค']],
];
const MONTH_BY_NAME = new Map();
MONTHS.forEach(([n, names]) => names.forEach((name) => MONTH_BY_NAME.set(name, n)));
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const MONTH_ALT = [...MONTH_BY_NAME.keys()].sort((a, b) => b.length - a.length).map(escapeRe).join('|');
// "20 ธ.ค.", "5 ม.ค. 70", "20 ธันวา 2569" — a number right after the month is a year unless it is a time ("10 โมง")
const DAY_MONTH_RE = new RegExp(`(?<!\\d)(\\d{1,2})\\s*(${MONTH_ALT})(?:\\s*(\\d{4}|\\d{2})(?!\\d)(?!\\s*(?:โมง|:|น\\.|\\.\\d)))?`);
const SLASH_DATE_RE = /(?<![\d/])(\d{1,2})\/(\d{1,2})(?:\/(\d{4}|\d{2}))?(?![\d/])/;

const WEEKDAYS = [['อาทิตย์', 0], ['จันทร์', 1], ['อังคาร', 2], ['พุธ', 3], ['พฤหัสบดี', 4], ['พฤหัส', 4], ['ศุกร์', 5], ['เสาร์', 6]];
const WEEKDAY_RE = new RegExp(`(?:วัน)?(${WEEKDAYS.map(([w]) => w).join('|')})(?:\\s*ที่\\s*(\\d{1,2})(?!\\d))?\\s*(นี้|หน้า)?`);
const DAY_ONLY_RE = /วันที่\s*(\d{1,2})(?![\d/])(?!\s*(?:โมง|:))/;

function parseDate(text, refDate) {
  let m = text.match(SLASH_DATE_RE);
  if (m) {
    const day = Number(m[1]);
    const month = Number(m[2]);
    if (month >= 1 && month <= 12) {
      return m[3] ? makeDate(toGregorianYear(m[3]), month, day) : resolveYearless(month, day, refDate);
    }
  }
  m = text.match(DAY_MONTH_RE);
  if (m) {
    const day = Number(m[1]);
    const month = MONTH_BY_NAME.get(m[2]);
    return m[3] ? makeDate(toGregorianYear(m[3]), month, day) : resolveYearless(month, day, refDate);
  }
  m = text.match(WEEKDAY_RE);
  if (m) {
    if (m[2]) return resolveDayOnly(Number(m[2]), refDate); // "วันเสาร์ที่ 20 นี้" — the 20th is the date
    const target = WEEKDAYS.find(([w]) => w === m[1])[1];
    const ahead = (target - weekdayOf(refDate) + 7) % 7;
    return addDays(refDate, ahead + (m[3] === 'หน้า' ? 7 : 0));
  }
  m = text.match(DAY_ONLY_RE);
  if (m) return resolveDayOnly(Number(m[1]), refDate);
  if (/มะรืน/.test(text)) return addDays(refDate, 2);
  if (/พรุ่งนี้/.test(text)) return addDays(refDate, 1);
  if (/วันนี้/.test(text)) return refDate;
  return null;
}

// ---------- times ('HH:MM') ----------

const AFTERNOON_WORDS = { โมง: 13, สอง: 14, สาม: 15, สี่: 16, ห้า: 17 };

function hhmm(hour, minute = 0) {
  if (!(hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59)) return null;
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

function parseTime(text) {
  let m = text.match(/(?<![\d/])(\d{1,2})[:.](\d{2})\s*(?:น\.?|นาฬิกา)/) || text.match(/(?<![\d/.])(\d{1,2}):(\d{2})(?![\d/])/)
    // "ช่วง 10.00", "เวลา 9.30", "ตอน 13.00" — a dotted time only counts after a time word (10.00 alone could be a price)
    || text.match(/(?:ช่วง|เวลา|ตอน|ประมาณ|ราว\s*ๆ?)\s*(\d{1,2})[.:](\d{2})(?![\d/])/);
  if (m) return hhmm(Number(m[1]), Number(m[2]));
  m = text.match(/บ่าย\s*(\d{1,2}|โมง|สอง|สาม|สี่|ห้า)/);
  if (m) return /\d/.test(m[1]) ? hhmm(Number(m[1]) < 12 ? Number(m[1]) + 12 : Number(m[1])) : hhmm(AFTERNOON_WORDS[m[1]]);
  m = text.match(/(?<![\d/])(\d{1,2})\s*โมง\s*(เช้า|เย็น)?/);
  if (m) {
    const n = Number(m[1]);
    if (m[2] === 'เย็น') return hhmm(n < 12 ? n + 12 : n);
    if (m[2] === 'เช้า') return hhmm(n);
    return hhmm(n >= 1 && n <= 6 ? n + 12 : n); // "2 โมง" at a garage means 14:00
  }
  if (/เที่ยง(?!คืน)/.test(text)) return '12:00';
  return null;
}

// ---------- phone ----------

// Thai mobile (06/08/09 + 8 digits) or landline (02-07 + 7 digits), dashes/spaces allowed → '095-369-2992' / '02-123-4567'
// (the same shape customers.phone is stored in). Anything else → null.
function parsePhone(text) {
  const re = /(?<![\d/])0(?:[\s-]?\d){8,9}(?![\d/])/g;
  for (const m of String(text || '').matchAll(re)) {
    const d = m[0].replace(/\D/g, '');
    if (d.length === 10 && /^0[689]/.test(d)) return `${d.slice(0, 3)}-${d.slice(3, 6)}-${d.slice(6)}`;
    if (d.length === 9 && /^0[2-7]/.test(d)) return `${d.slice(0, 2)}-${d.slice(2, 5)}-${d.slice(5)}`;
  }
  return null;
}

// ---------- plates ----------

const PROVINCE_ALIASES = {
  กทม: 'กรุงเทพมหานคร', 'กทม.': 'กรุงเทพมหานคร', กรุงเทพฯ: 'กรุงเทพมหานคร', กรุงเทพ: 'กรุงเทพมหานคร',
  อยุธยา: 'พระนครศรีอยุธยา', โคราช: 'นครราชสีมา',
};
const PROVINCE_NAMES = [...THAI_PROVINCES, ...Object.keys(PROVINCE_ALIASES)].sort((a, b) => b.length - a.length);

function normalizeProvince(text) {
  const t = String(text || '').trim().replace(/^จังหวัด|^จ\./, '').trim();
  if (THAI_PROVINCES.includes(t)) return t;
  return PROVINCE_ALIASES[t] || null;
}

// "1กข 2345", "กท5678", "ขก 1234", "1กก-9999". The letters must not be the end of a Thai word ("นัด 22" is not a
// plate), the number has no leading zero and is not part of a longer number, a date or a time ("โทร 0812345678").
const PLATE_RE = /(?<![฀-๿\dA-Za-z])(?:([1-9])\s?([ก-ฮ]{1,3})|([ก-ฮ]{2}))\s*-?\s*([1-9]\d{0,3})(?![\d/:ก-ฮ]|\.\d)/;
// Plate written after a Thai word with no space ("ทะเบียน1กข2345"): only with the leading digit
const PLATE_AFTER_WORD_RE = /ทะเบียน\s*[:：]?\s*([1-9]?)([ก-ฮ]{1,3})\s*-?\s*([1-9]\d{0,3})(?![\d/:ก-ฮ]|\.\d)/;
const PLATE_FULL_RE = /^(?:[1-9][ก-ฮ]{1,3}|[ก-ฮ]{2})[1-9]\d{0,3}$/;

function normalizePlate(text) {
  return String(text || '').replace(/[\s\-.]/g, '');
}

function findProvinceAfter(rest) {
  const t = rest.replace(/^\s*(?:จังหวัด|จ\.)?\s*/, '');
  const hit = PROVINCE_NAMES.find((p) => t.startsWith(p));
  return hit ? normalizeProvince(hit) : null;
}

function parsePlate(text) {
  let m = text.match(PLATE_AFTER_WORD_RE);
  let plate = null;
  let end = 0;
  if (m && (m[1] || m[2].length >= 2)) {
    plate = `${m[1]}${m[2]}${m[3]}`;
    end = m.index + m[0].length;
  } else {
    m = text.match(PLATE_RE);
    if (m) {
      plate = m[1] ? `${m[1]}${m[2]}${m[4]}` : `${m[3]}${m[4]}`;
      end = m.index + m[0].length;
    }
  }
  if (!plate || !PLATE_FULL_RE.test(plate)) return null;
  return { plate, province: findProvinceAfter(text.slice(end)) };
}

// ---------- names / models (keywords only — layer 2 does the rest) ----------

const PARTICLES_RE = /(?:นะครับ|นะคะ|ครับผม|ครับ|ค่ะ|คะ|ค่า|จ้า|จ้ะ|นะ)+$/;
const KEYWORDS = /^(?:รุ่น|ทะเบียน|วันที่|นัด|รถ|เบอร์|โทร|คุณ)$/;

function cleanWord(s, maxLen) {
  const t = String(s || '').trim().replace(PARTICLES_RE, '').trim();
  if (!t || t.length > maxLen || KEYWORDS.test(t)) return null;
  return t;
}

function parseName(text) {
  let m = text.match(/ชื่อ\s*[:：]?\s*(?:คุณ\s*)?([^\s,:：]+)/);
  if (m) return cleanWord(m[1], 40);
  // "โอ๋ 0953692992" — one short word right before a phone number, answering "ขอชื่อ เบอร์โทร"
  m = text.trim().match(/^([ก-๙A-Za-z]{1,20})\s+0\d(?:[\s-]?\d){7,8}(?!\d)/);
  if (m) return cleanWord(m[1], 20);
  // a short message that is only "คุณเอ" (not "ขอบคุณครับ")
  m = text.trim().match(/^คุณ\s*([^\s]+)$/);
  if (m && text.trim().length <= 25) {
    const name = cleanWord(m[1], 30);
    return name ? `คุณ${name}` : null;
  }
  return null;
}

function parseModel(text) {
  let m = text.match(/รุ่น\s*[:：]?\s*(.+?)(?=\s+(?:ทะเบียน|วันที่|ชื่อ|นัด|เบอร์|โทร)|[,\n]|$)/);
  if (m) return cleanWord(m[1], 60);
  m = text.match(/รถ\s+([A-Za-z][A-Za-z0-9-]*(?:\s+[A-Za-z0-9][A-Za-z0-9-]*){0,2})/);
  if (m) return cleanWord(m[1], 60);
  return null;
}

// Thai digits → Arabic, so every rule only has to know 0-9
function normalizeText(text) {
  return String(text || '').replace(/[๐-๙]/g, (d) => String(d.charCodeAt(0) - 0x0E50)).replace(/\s+/g, ' ').trim();
}

// One message, read against the Bangkok day it was sent on (so "พรุ่งนี้" means the day after that message)
function parseMessageRules(rawText, refDate) {
  const text = normalizeText(rawText);
  const plate = parsePlate(text);
  return {
    customer_name: parseName(text),
    phone: parsePhone(text),
    vehicle_model: parseModel(text),
    plate: plate ? plate.plate : null,
    plate_province: plate ? plate.province : null,
    appointment_date: parseDate(text, refDate),
    appointment_time: parseTime(text),
  };
}

function inWindow(dateStr, today) {
  return Boolean(dateStr) && dateStr >= today && dateStr <= addDays(today, MAX_DAYS_AHEAD);
}

// Layer 1 over a whole conversation: a later message overrides what an earlier one said
function extractRules(messages, today = bkkDate()) {
  const out = {
    customer_name: null, phone: null, vehicle_model: null, plate: null, plate_province: null,
    appointment_date: null, appointment_time: null,
  };
  for (const msg of messages) {
    const r = parseMessageRules(msg.text, bkkDate(msg.sentAtMs ?? Date.now()));
    if (r.customer_name) out.customer_name = r.customer_name;
    if (r.phone) out.phone = r.phone;
    if (r.vehicle_model) out.vehicle_model = r.vehicle_model;
    if (r.plate) { out.plate = r.plate; out.plate_province = r.plate_province; }
    if (r.appointment_date && inWindow(r.appointment_date, today)) out.appointment_date = r.appointment_date;
    if (r.appointment_time) out.appointment_time = r.appointment_time;
  }
  return out;
}

// ---------- layer 2: Claude ----------

const nullable = (schema) => ({ anyOf: [schema, { type: 'null' }] });
const AI_SCHEMA = {
  type: 'object',
  properties: {
    customer_name: nullable({ type: 'string' }),
    phone: nullable({ type: 'string' }),
    vehicle_brand: nullable({ type: 'string' }),
    vehicle_model: nullable({ type: 'string' }),
    plate: nullable({ type: 'string' }),
    plate_province: nullable({ type: 'string' }),
    appointment_date: nullable({ type: 'string' }),
    appointment_time: nullable({ type: 'string' }),
    confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
  },
  required: ['customer_name', 'phone', 'vehicle_brand', 'vehicle_model', 'plate', 'plate_province', 'appointment_date', 'appointment_time', 'confidence'],
  additionalProperties: false,
};

const SYSTEM_PROMPT = `You read Facebook Messenger chats sent to a Thai car-suspension repair garage and pull out the details of a booking the customer wants.
Return only these fields:
- customer_name: the name the customer gives for themselves (keep "คุณ" if they wrote it). Not the shop's name, not a Facebook display name you were not told.
- phone: the customer's own Thai phone number as written (e.g. 0953692992), only if they gave it.
- vehicle_brand: the car maker in English (Toyota, Honda, Isuzu, ...) when the model makes it clear, e.g. "vios" → Toyota, "แจ๊ส" → Honda.
- vehicle_model: the model as the customer wrote it, plus generation or year if given (e.g. "Jazz ปี 15", "Civic FC").
- plate: Thai licence plate without spaces, e.g. "1กข2345". Phone numbers are never plates.
- plate_province: Thai province of the plate, full official name (e.g. กรุงเทพมหานคร), only if written.
- appointment_date: YYYY-MM-DD in the Gregorian calendar. Work out relative words (พรุ่งนี้, เสาร์นี้) from the time stamp of the message that said it. Thai Buddhist years minus 543.
- appointment_time: HH:MM 24-hour, only if a time was given.
Use null for anything the customer did not say. Never guess. Questions about prices or parts are not a booking.`;

let client = null;
function getClient() {
  if (!process.env.ANTHROPIC_API_KEY) return null;
  if (!client) client = new Anthropic({ timeout: 20_000, maxRetries: 1 });
  return client;
}

function formatForModel(messages) {
  return messages.slice(-30).map((m) => {
    const at = new Date((m.sentAtMs ?? Date.now()) + BKK_OFFSET_MS).toISOString().slice(0, 16).replace('T', ' ');
    return `[${at}] ${String(m.text || '').slice(0, 500)}`;
  }).join('\n');
}

// Customer messages → the model's raw JSON object, or null (no key, API error, refusal, bad JSON)
async function aiExtract(messages, today = bkkDate()) {
  const anthropic = getClient();
  if (!anthropic || messages.length === 0) return null;
  try {
    const response = await anthropic.messages.create({
      model: process.env.FB_EXTRACT_MODEL || 'claude-haiku-5-5',
      max_tokens: 2048,
      system: SYSTEM_PROMPT,
      output_config: { effort: 'low', format: { type: 'json_schema', schema: AI_SCHEMA } },
      messages: [{
        role: 'user',
        content: `Today in Thailand is ${today}. Customer messages (Bangkok time):\n${formatForModel(messages)}`,
      }],
    });
    if (response.stop_reason !== 'end_turn') return null;
    const textBlock = response.content.find((b) => b.type === 'text');
    return textBlock ? JSON.parse(textBlock.text) : null;
  } catch (err) {
    // never log the chat or the key — only what kind of failure it was
    const kind = err instanceof Anthropic.APIError ? `API ${err.status}` : err.name;
    console.error(`[fb-extract] model call failed: ${kind}`);
    return null;
  }
}

function shortText(value, maxLen) {
  if (typeof value !== 'string') return null;
  const t = value.replace(/\s+/g, ' ').trim();
  return t && t.length <= maxLen ? t : null;
}

// The model's answer, checked again in code: wrong shapes and anything outside the rules become null
function validateAi(raw, today = bkkDate()) {
  const out = {
    customer_name: null, phone: null, vehicle_brand: null, vehicle_model: null, plate: null, plate_province: null,
    appointment_date: null, appointment_time: null,
  };
  if (!raw || typeof raw !== 'object') return out;
  out.customer_name = shortText(raw.customer_name, 60);
  out.phone = typeof raw.phone === 'string' ? parsePhone(normalizeText(raw.phone)) : null;
  out.vehicle_brand = shortText(raw.vehicle_brand, 40);
  out.vehicle_model = shortText(raw.vehicle_model, 60);
  const plate = normalizePlate(normalizeText(raw.plate));
  if (PLATE_FULL_RE.test(plate)) {
    out.plate = plate;
    out.plate_province = normalizeProvince(raw.plate_province);
  }
  if (typeof raw.appointment_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.appointment_date)) {
    const [y, mo, d] = raw.appointment_date.split('-').map(Number);
    const date = makeDate(y, mo, d);
    if (inWindow(date, today)) out.appointment_date = date;
  }
  const t = typeof raw.appointment_time === 'string' ? raw.appointment_time.match(/^(\d{1,2}):(\d{2})$/) : null;
  if (t) out.appointment_time = hhmm(Number(t[1]), Number(t[2]));
  return out;
}

// Both layers together. messages: the customer's own messages, oldest first, [{ text, sentAtMs }].
// Returns the fields, missing_fields (of the 4 that matter) and hasAny (false = no draft).
async function extractBooking(messages, { today = bkkDate(), ai = aiExtract } = {}) {
  const rules = extractRules(messages, today);
  const needAi = !rules.customer_name || !rules.vehicle_model || !rules.plate || !rules.appointment_date;
  let model = validateAi(null, today);
  if (needAi) {
    try {
      model = validateAi(await ai(messages, today), today);
    } catch (err) {
      model = validateAi(null, today);
    }
  }
  const plateFromRules = Boolean(rules.plate);
  const result = {
    customer_name: model.customer_name || rules.customer_name,
    phone: rules.phone || model.phone,
    vehicle_brand: model.vehicle_brand,
    vehicle_model: model.vehicle_model || rules.vehicle_model,
    plate: plateFromRules ? rules.plate : model.plate,
    plate_province: plateFromRules ? (rules.plate_province || (model.plate === rules.plate ? model.plate_province : null)) : model.plate_province,
    appointment_date: rules.appointment_date || model.appointment_date,
    appointment_time: rules.appointment_time || model.appointment_time,
  };
  const missing = FIELDS.filter((f) => !result[f]);
  return { ...result, missing_fields: missing, hasAny: missing.length < FIELDS.length };
}

module.exports = {
  extractBooking, extractRules, parseMessageRules, validateAi, aiExtract,
  bkkDate, addDays, normalizePlate, parsePhone, normalizeProvince, PLATE_FULL_RE, FIELDS,
};
