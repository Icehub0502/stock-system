// Gather job photos taken before a date into folders, to copy them off the server before their files are removed.
//
//   node scripts/export-old-photos.js --before=2026-09-26 --out=/home/ubuntu/old-photos            lists, writes nothing
//   node scripts/export-old-photos.js --before=2026-09-26 --out=/home/ubuntu/old-photos --write    makes the folders
//   node scripts/export-old-photos.js --before=2026-09-26 --purge                                  removes their files
//
// Layout (owner's request): <month the photo was taken, Thai time>/<car plate>/<job no>_<รับรถ|อะไหล่>_<n>.<ext>
// Files are hard links (no extra disk space), so the folder can be packed and downloaded, then deleted.
// --purge removes the files of exactly the same photos (purged_at set), like the nightly clean-up does.
const fs = require('fs');
const path = require('path');
const pool = require('../src/db/pool');
const { uploadedFilePath, purgePhotosBefore } = require('../src/utils/photoRetention');

const arg = (name) => (process.argv.find((a) => a.startsWith(`--${name}=`)) || '').split('=').slice(1).join('=');
const flag = (name) => process.argv.includes(`--${name}`);

// A folder name Windows accepts
const folderName = (text, fallback) => String(text || '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '').replace(/\s+/g, ' ').trim().replace(/[. ]+$/, '') || fallback;

async function listPhotos(before) {
  const [rows] = await pool.query(
    `SELECT p.id, p.job_id, p.photo_data, p.photo_type, p.sort_order,
            DATE_FORMAT(p.created_at + INTERVAL 7 HOUR, '%Y-%m') AS month,
            j.job_no, v.license_plate
     FROM job_photos p
     JOIN jobs j ON j.id = p.job_id
     LEFT JOIN vehicles v ON v.id = j.vehicle_id AND v.shop_id = j.shop_id
     WHERE p.purged_at IS NULL AND p.created_at < ?
     ORDER BY p.job_id, p.photo_type, p.sort_order, p.id`,
    [before]
  );
  const counter = new Map();
  return rows.map((r) => {
    const type = r.photo_type === 'part' ? 'อะไหล่' : 'รับรถ';
    const key = `${r.job_id}:${type}`;
    const n = (counter.get(key) || 0) + 1;
    counter.set(key, n);
    const file = uploadedFilePath(r.photo_data);
    const ext = file ? path.extname(file) : '';
    return {
      id: r.id,
      file,
      target: path.join(r.month, folderName(r.license_plate, 'ไม่มีทะเบียน'), `${r.job_no}_${type}_${n}${ext}`),
    };
  });
}

async function main() {
  const beforeText = arg('before');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(beforeText)) throw new Error('--before=YYYY-MM-DD is required');
  const before = new Date(`${beforeText}T00:00:00+07:00`);

  if (flag('purge')) {
    console.log(JSON.stringify({ before: beforeText, purged: await purgePhotosBefore(before) }));
    return;
  }

  const photos = await listPhotos(before);
  const present = photos.filter((p) => p.file && fs.existsSync(p.file));
  const report = { before: beforeText, photos: photos.length, files: present.length, missing: photos.length - present.length };
  const out = arg('out');
  if (flag('write')) {
    if (!out) throw new Error('--out=DIR is required with --write');
    for (const p of present) {
      const target = path.join(out, p.target);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      if (!fs.existsSync(target)) fs.linkSync(p.file, target);
    }
    report.written = out;
  }
  const months = {};
  present.forEach((p) => { const m = p.target.split(path.sep)[0]; months[m] = (months[m] || 0) + 1; });
  report.months = months;
  report.cars = new Set(present.map((p) => path.dirname(p.target))).size;
  console.log(JSON.stringify(report));
}

main()
  .catch((err) => { console.error(err.message); process.exitCode = 1; })
  .finally(() => pool.end());
