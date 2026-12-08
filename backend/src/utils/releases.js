// Release notes shown to staff after a deploy (see routes/releases.routes.js and frontend ReleaseNotice.jsx).
// The notes live in src/data/releases.json, written together with the code of each deploy, so a note can never
// describe a feature that is not on the server yet. Pictures go in frontend/public/releases/ (served with the app).
//
// One note:
//   { "id": "2026-12-10-1", "date": "2026-12-10", "title": "...",
//     "audience": "all" | ["office", "sales", ...],
//     "whats_new": ["text" | { "text": "...", "image": "/releases/2026-12-10-1/a.png" }],
//     "how_to":    [ same as whats_new ] }
// "all" = every staff role below. The platform administrator (dev) is never asked to read notes.
const fs = require('fs');
const path = require('path');

const AUDIENCE_ROLES = ['office', 'sales', 'stockman', 'accountant', 'manager', 'owner'];
const DEFAULT_FILE = path.join(__dirname, '..', 'data', 'releases.json');
const FRONTEND_PUBLIC = path.join(__dirname, '..', '..', '..', 'frontend', 'public');

const ID_RE = /^(\d{4}-\d{2}-\d{2})-(\d{1,2})$/;
const IMAGE_RE = /^\/releases\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_.-]+)+\.(?:png|jpe?g|webp|svg)$/;
const MAX_TEXT = 1000;

const isValidDate = (s) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
};

// "text" or { text, image } → { text, image }; returns an error message instead when the item is wrong
function normalizeItem(item, where) {
  const obj = typeof item === 'string' ? { text: item } : item;
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return `${where}: ต้องเป็นข้อความ หรือ { text, image }`;
  const text = typeof obj.text === 'string' ? obj.text.trim() : '';
  if (!text || text.length > MAX_TEXT) return `${where}: ข้อความว่างหรือยาวเกิน ${MAX_TEXT} ตัวอักษร`;
  if (obj.image !== undefined && obj.image !== null) {
    if (typeof obj.image !== 'string' || !IMAGE_RE.test(obj.image) || obj.image.includes('..')) {
      return `${where}: รูปต้องอยู่ใต้ /releases/<id>/ และเป็น png, jpg, webp หรือ svg`;
    }
  }
  return { text, image: obj.image || null };
}

// Checks every note and returns { releases, errors }. Releases come back sorted oldest first.
function validateReleases(list) {
  const errors = [];
  if (!Array.isArray(list)) return { releases: [], errors: ['ไฟล์ประกาศต้องเป็น array'] };
  const seen = new Set();
  const releases = [];
  list.forEach((r, i) => {
    const at = `ประกาศลำดับที่ ${i + 1}${r && r.id ? ` (${r.id})` : ''}`;
    if (!r || typeof r !== 'object') { errors.push(`${at}: ไม่ใช่ object`); return; }
    const m = typeof r.id === 'string' ? ID_RE.exec(r.id) : null;
    if (!m) { errors.push(`${at}: id ต้องเป็นรูปแบบ YYYY-MM-DD-N`); return; }
    if (seen.has(r.id)) errors.push(`${at}: id ซ้ำ`);
    seen.add(r.id);
    if (!isValidDate(r.date) || r.date !== m[1]) errors.push(`${at}: date ต้องเป็นวันที่จริง และตรงกับต้น id`);
    const title = typeof r.title === 'string' ? r.title.trim() : '';
    if (!title || title.length > 200) errors.push(`${at}: title ว่างหรือยาวเกิน 200 ตัวอักษร`);
    let audience = r.audience;
    if (audience !== 'all') {
      if (!Array.isArray(audience) || audience.length === 0 || audience.some((role) => !AUDIENCE_ROLES.includes(role))) {
        errors.push(`${at}: audience ต้องเป็น "all" หรือรายการตำแหน่งจาก ${AUDIENCE_ROLES.join(', ')}`);
        audience = [];
      } else audience = [...new Set(audience)];
    }
    const lists = {};
    for (const key of ['whats_new', 'how_to']) {
      const items = r[key] === undefined && key === 'how_to' ? [] : r[key];
      if (!Array.isArray(items) || (key === 'whats_new' && items.length === 0)) {
        errors.push(`${at}: ${key} ต้องเป็น array${key === 'whats_new' ? ' และมีอย่างน้อย 1 ข้อ' : ''}`);
        lists[key] = [];
        continue;
      }
      lists[key] = items.map((item, j) => normalizeItem(item, `${at} ${key}[${j + 1}]`))
        .filter((item) => (typeof item === 'string' ? (errors.push(item), false) : true));
    }
    releases.push({ id: r.id, date: r.date, title, audience, whats_new: lists.whats_new, how_to: lists.how_to });
  });
  releases.sort((a, b) => (a.date === b.date
    ? Number(ID_RE.exec(a.id)[2]) - Number(ID_RE.exec(b.id)[2])
    : a.date.localeCompare(b.date)));
  return { releases, errors };
}

// every picture a note points to must be in frontend/public (checked by the tests, so a missing one stops a deploy)
function missingImages(releases, publicDir = FRONTEND_PUBLIC) {
  const missing = [];
  for (const r of releases) {
    for (const item of [...r.whats_new, ...r.how_to]) {
      if (item.image && !fs.existsSync(path.join(publicDir, ...item.image.split('/').filter(Boolean)))) {
        missing.push(`${r.id}: ${item.image}`);
      }
    }
  }
  return missing;
}

function readReleasesFile(file) {
  return validateReleases(JSON.parse(fs.readFileSync(file, 'utf8')));
}

// The file only changes with a deploy (which restarts the server), so it is read once.
// RELEASES_FILE points the tests at their own notes.
let cache = null;
function getReleases() {
  if (!cache) {
    const { releases, errors } = readReleasesFile(process.env.RELEASES_FILE || DEFAULT_FILE);
    if (errors.length > 0) throw new Error(`releases.json is invalid: ${errors.join('; ')}`);
    cache = releases;
  }
  return cache;
}

const isForRole = (release, role) => AUDIENCE_ROLES.includes(role) && (release.audience === 'all' || release.audience.includes(role));

module.exports = {
  AUDIENCE_ROLES, DEFAULT_FILE, ID_RE, validateReleases, missingImages, readReleasesFile, getReleases, isForRole,
};
