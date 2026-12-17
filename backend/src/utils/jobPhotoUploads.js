// Intake photos of a car: each photo is sent on its own (POST /jobs/photos) as soon as it is picked, and attached to
// the job later by its upload id. Photos inside the request as data URLs (older app versions still open on a phone)
// are still accepted.
const crypto = require('crypto');
const sharp = require('sharp');
const pool = require('../db/pool');
const { saveDataUrlToFile, saveBufferToFile, deleteUploadedFile } = require('./photoStorage');

const PHOTO_DIR = 'job-photos';
const THUMB_SIZE = 200;
const FORMAT_EXT = { jpeg: 'jpg', png: 'png', webp: 'webp' };
const MAX_PIXELS = 50 * 1000 * 1000;
const MAX_SORT_ORDER = 10000;
const KEEP_HOURS = 24;
const PURGE_EVERY_MS = 60 * 60 * 1000;
const UPLOAD_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// Saves one photo and its thumbnail. Returns { id } or { error } when the file is not a readable photo.
async function storeUpload({ shopId, userId, buffer }) {
  let ext;
  let thumb;
  try {
    const image = sharp(buffer, { limitInputPixels: MAX_PIXELS });
    ext = FORMAT_EXT[(await image.metadata()).format];
    if (!ext) return { error: 'รองรับเฉพาะรูป JPEG, PNG หรือ WebP' };
    thumb = await image.rotate()
      .resize(THUMB_SIZE, THUMB_SIZE, { fit: 'inside', withoutEnlargement: true })
      .flatten({ background: '#ffffff' })
      .jpeg({ quality: 50 })
      .toBuffer();
  } catch {
    return { error: 'ไฟล์รูปเปิดไม่ได้ (ไฟล์เสียหรือส่งมาไม่ครบ)' };
  }

  const saved = [];
  try {
    const photoUrl = await saveBufferToFile(buffer, ext, PHOTO_DIR);
    saved.push(photoUrl);
    const thumbUrl = await saveBufferToFile(thumb, 'jpg', PHOTO_DIR);
    saved.push(thumbUrl);
    const id = crypto.randomUUID();
    await pool.execute(
      'INSERT INTO job_photo_uploads (id, shop_id, user_id, photo_url, thumb_url) VALUES (?, ?, ?, ?, ?)',
      [id, shopId, userId, photoUrl, thumbUrl]
    );
    return { id };
  } catch (err) {
    saved.forEach(deleteUploadedFile);
    throw err;
  }
}

// Takes an upload for this job. Returns the row to insert, 'done' when it already belongs to this job (a repeated
// request), or null when it is unknown, expired or belongs to another job.
async function claimUpload(conn, { shopId, jobId, uploadId }) {
  if (typeof uploadId !== 'string' || !UPLOAD_ID_RE.test(uploadId)) return null;
  const [[row]] = await conn.execute(
    'SELECT photo_url, thumb_url, job_id FROM job_photo_uploads WHERE id = ? AND shop_id = ? FOR UPDATE',
    [uploadId, shopId]
  );
  if (!row) return null;
  if (row.job_id !== null) return Number(row.job_id) === Number(jobId) ? 'done' : null;
  await conn.execute('UPDATE job_photo_uploads SET job_id = ? WHERE id = ? AND shop_id = ?', [jobId, uploadId, shopId]);
  return row;
}

// Adds intake photos to a job inside the caller's transaction (the job row is new or locked by the caller).
// A photo is { upload_id, sort_order } or a data URL ('data:...' or { full, thumb }). The wanted sort_order is used when
// it is free, so photos that arrive late keep their place; otherwise the photo goes last.
// savedFiles collects the files written here: the caller removes them if its transaction fails.
// Returns { ids, missing }: missing = upload ids that could not be used.
async function addIntakePhotos(conn, { shopId, jobId, photos, savedFiles }) {
  const [existing] = await conn.execute(
    "SELECT sort_order FROM job_photos WHERE job_id = ? AND photo_type = 'intake'",
    [jobId]
  );
  const used = new Set(existing.map((r) => r.sort_order));
  const ids = [];
  const missing = [];
  for (const photo of photos) {
    let photoUrl;
    let thumbUrl = null;
    if (photo && photo.upload_id !== undefined) {
      const claimed = await claimUpload(conn, { shopId, jobId, uploadId: photo.upload_id });
      if (claimed === 'done') continue;
      if (!claimed) { missing.push(photo.upload_id); continue; }
      photoUrl = claimed.photo_url;
      thumbUrl = claimed.thumb_url;
    } else {
      const dataUrl = typeof photo === 'string' ? photo : photo?.full;
      const thumbDataUrl = typeof photo === 'string' ? null : photo?.thumb;
      if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) continue;
      photoUrl = saveDataUrlToFile(dataUrl, PHOTO_DIR);
      savedFiles.push(photoUrl);
      if (typeof thumbDataUrl === 'string') {
        thumbUrl = saveDataUrlToFile(thumbDataUrl, PHOTO_DIR);
        savedFiles.push(thumbUrl);
      }
    }
    const wanted = photo?.sort_order;
    const wantedIsFree = Number.isInteger(wanted) && wanted >= 0 && wanted <= MAX_SORT_ORDER && !used.has(wanted);
    const sortOrder = wantedIsFree ? wanted : Math.max(-1, ...used) + 1;
    used.add(sortOrder);
    const [result] = await conn.execute(
      "INSERT INTO job_photos (job_id, photo_data, photo_thumb_data, sort_order, photo_type) VALUES (?, ?, ?, ?, 'intake')",
      [jobId, photoUrl, thumbUrl, sortOrder]
    );
    ids.push(result.insertId);
  }
  return { ids, missing };
}

// Removes uploads older than KEEP_HOURS: the files too when the photo was never attached to a job.
async function purgeOldUploads() {
  const conn = await pool.getConnection();
  let files = [];
  try {
    await conn.beginTransaction();
    // tenant-ok: clean-up of every shop's expired uploads
    const [rows] = await conn.query(
      `SELECT id, photo_url, thumb_url, job_id FROM job_photo_uploads
       WHERE created_at < DATE_SUB(NOW(), INTERVAL ? HOUR) ORDER BY created_at LIMIT 500 FOR UPDATE`,
      [KEEP_HOURS]
    );
    if (rows.length > 0) {
      // tenant-ok: the rows selected above
      await conn.query('DELETE FROM job_photo_uploads WHERE id IN (?)', [rows.map((r) => r.id)]);
    }
    await conn.commit();
    files = rows.filter((r) => r.job_id === null).flatMap((r) => [r.photo_url, r.thumb_url]);
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
  files.forEach(deleteUploadedFile);
  return files.length;
}

let lastPurge = 0;
function purgeOldUploadsNowAndThen() {
  if (Date.now() - lastPurge < PURGE_EVERY_MS) return;
  lastPurge = Date.now();
  purgeOldUploads().catch((err) => console.error('photo upload clean-up failed:', err.message));
}

module.exports = { storeUpload, addIntakePhotos, purgeOldUploads, purgeOldUploadsNowAndThen };
