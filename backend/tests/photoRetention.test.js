const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const request = require('supertest');
const { createApp } = require('../src/app');
const pool = require('../src/db/pool');
const { UPLOADS_DIR } = require('../src/utils/photoStorage');
const { purgePhotosBefore, runPhotoRetention } = require('../src/utils/photoRetention');
const { getOfficeToken } = require('./helpers');

const app = createApp();

describe('job photos past the keep period', () => {
  const suffix = Date.now().toString(36).toUpperCase();
  let token;
  let customerId;
  let vehicleId;
  let jobId;
  let savedSetting;
  const files = [];

  // a real file under uploads/job-photos, and its /uploads/ path
  const makeFile = () => {
    const name = `test-${crypto.randomUUID()}.jpg`;
    const dir = path.join(UPLOADS_DIR, 'job-photos');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, name), 'x');
    files.push(path.join(dir, name));
    return { url: `/uploads/job-photos/${name}`, file: path.join(dir, name) };
  };
  const addPhoto = async (type, sort, daysAgo) => {
    const photo = makeFile();
    const thumb = makeFile();
    await pool.query(
      `INSERT INTO job_photos (job_id, photo_data, photo_thumb_data, sort_order, photo_type, created_at)
       VALUES (?, ?, ?, ?, ?, NOW() - INTERVAL ? DAY)`,
      [jobId, photo.url, thumb.url, sort, type, daysAgo]
    );
    return { photo: photo.file, thumb: thumb.file };
  };

  beforeAll(async () => {
    token = await getOfficeToken();
    const [[s]] = await pool.query("SELECT value FROM platform_settings WHERE `key` = 'job_photo_keep_days'");
    savedSetting = s ? s.value : null;
    const [c] = await pool.query("INSERT INTO customers (shop_id, customer_code, customer_name, phone) VALUES (1, ?, 'ทดสอบรูปเก่า', '0800000001')", [`PR${suffix}`]);
    customerId = c.insertId;
    const [v] = await pool.query("INSERT INTO vehicles (shop_id, customer_id, brand, model, license_plate) VALUES (1, ?, 'TOYOTA', 'VIOS', ?)", [customerId, `PR-${suffix}`]);
    vehicleId = v.insertId;
    const [j] = await pool.query(
      "INSERT INTO jobs (shop_id, job_no, queue_no, job_date, customer_id, vehicle_id, status) VALUES (1, ?, 1, CURDATE(), ?, ?, 'inspecting')",
      [`PR-${suffix}`, customerId, vehicleId]
    );
    jobId = j.insertId;
  });

  afterAll(async () => {
    if (savedSetting === null) await pool.query("DELETE FROM platform_settings WHERE `key` = 'job_photo_keep_days'");
    else await pool.query("UPDATE platform_settings SET value = ? WHERE `key` = 'job_photo_keep_days'", [savedSetting]);
    await pool.query('DELETE FROM jobs WHERE id = ?', [jobId]);
    await pool.query('DELETE FROM vehicles WHERE id = ?', [vehicleId]);
    await pool.query('DELETE FROM customers WHERE id = ?', [customerId]);
    files.forEach((f) => fs.rmSync(f, { force: true }));
    await pool.end();
  });

  test('old photos lose their files, keep their row, and the job says how many were removed', async () => {
    const oldIntake = await addPhoto('intake', 1, 100);
    const oldPart = await addPhoto('part', 1, 95);
    const fresh = await addPhoto('intake', 2, 10);

    // off (0) by default: nothing happens
    await pool.query("INSERT INTO platform_settings (`key`, value) VALUES ('job_photo_keep_days', '0') ON DUPLICATE KEY UPDATE value = '0'");
    expect(await runPhotoRetention()).toEqual({ skipped: true });
    expect(fs.existsSync(oldIntake.photo)).toBe(true);

    await pool.query("UPDATE platform_settings SET value = '90' WHERE `key` = 'job_photo_keep_days'");
    const result = await runPhotoRetention();
    expect(result.photos).toBeGreaterThanOrEqual(2);
    for (const f of [oldIntake.photo, oldIntake.thumb, oldPart.photo, oldPart.thumb]) expect(fs.existsSync(f)).toBe(false);
    expect(fs.existsSync(fresh.photo)).toBe(true);

    const [rows] = await pool.query('SELECT photo_type, purged_at IS NOT NULL AS purged FROM job_photos WHERE job_id = ? ORDER BY id', [jobId]);
    expect(rows.map((r) => [r.photo_type, Boolean(r.purged)])).toEqual([['intake', true], ['part', true], ['intake', false]]);

    const res = await request(app).get(`/api/jobs/${jobId}`).set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body.data.photos).toHaveLength(1);
    expect(res.body.data.photos[0]).not.toHaveProperty('purged_at');
    expect(res.body.data.photos_purged).toEqual({ intake: 1, part: 1 });

    // a second pass finds nothing new for this job
    await purgePhotosBefore(new Date(Date.now() - 90 * 24 * 60 * 60 * 1000));
    expect(fs.existsSync(fresh.photo)).toBe(true);
  });
});
