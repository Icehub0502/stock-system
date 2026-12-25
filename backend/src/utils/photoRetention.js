// Job photos (รูปรถตอนรับเข้า / รูปอะไหล่ใหม่) are kept for a set number of days, then their files are removed.
// The job_photos row stays with purged_at set, so a job still shows how many photos it had (owner: keep data for stats).
// Platform setting job_photo_keep_days: 0 (the default) keeps photos forever; the owner chose 90 on 2026-12-25.
// Before turning it on for old photos, they were saved to the owner's computer with scripts/export-old-photos.js.
const fs = require('fs');
const path = require('path');
const pool = require('../db/pool');
const { UPLOADS_DIR } = require('./photoStorage');

const BATCH = 500;

async function getPhotoKeepDays() {
  const [[row]] = await pool.query("SELECT value FROM platform_settings WHERE `key` = 'job_photo_keep_days'");
  const days = Number(row?.value || 0);
  return Number.isInteger(days) && days > 0 ? days : 0;
}

// The file behind an /uploads/... path, or null for anything else (old data URIs, other folders)
function uploadedFilePath(urlPath) {
  if (typeof urlPath !== 'string' || !urlPath.startsWith('/uploads/')) return null;
  const resolved = path.join(UPLOADS_DIR, urlPath.slice('/uploads/'.length));
  return resolved.startsWith(UPLOADS_DIR + path.sep) ? resolved : null;
}

async function removeFile(file) {
  try {
    await fs.promises.unlink(file);
    return true;
  } catch (err) {
    if (err.code !== 'ENOENT') console.error('[photos] could not remove a file:', err.code);
    return false;
  }
}

// Remove the files of photos taken before `before` (a Date). Returns { photos, files }.
async function purgePhotosBefore(before) {
  let photos = 0;
  let files = 0;
  for (;;) {
    const [rows] = await pool.query(
      `SELECT id, photo_data, photo_thumb_data FROM job_photos
       WHERE purged_at IS NULL AND created_at < ?
       ORDER BY id LIMIT ?`,
      [before, BATCH]
    );
    if (rows.length === 0) break;
    for (const r of rows) {
      for (const file of [uploadedFilePath(r.photo_data), uploadedFilePath(r.photo_thumb_data)]) {
        if (file && (await removeFile(file))) files += 1;
      }
    }
    await pool.query('UPDATE job_photos SET purged_at = NOW() WHERE id IN (?)', [rows.map((r) => r.id)]);
    photos += rows.length;
  }
  return { photos, files };
}

// One pass of the timer: a no-op while the setting is 0.
async function runPhotoRetention() {
  const days = await getPhotoKeepDays();
  if (!days) return { skipped: true };
  const result = await purgePhotosBefore(new Date(Date.now() - days * 24 * 60 * 60 * 1000));
  if (result.photos) console.log(`[photos] removed the files of ${result.photos} photo(s) older than ${days} days`);
  return result;
}

// Checked once an hour; cheap (indexed on created_at) and a no-op while the setting is off.
function startPhotoRetentionTimer() {
  const timer = setInterval(() => {
    runPhotoRetention().catch((err) => console.error('[photos] clean-up failed:', err.message));
  }, 60 * 60 * 1000);
  timer.unref();
  return timer;
}

module.exports = { getPhotoKeepDays, uploadedFilePath, purgePhotosBefore, runPhotoRetention, startPhotoRetentionTimer };
