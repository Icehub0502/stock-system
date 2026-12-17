// Car photos sent one by one (POST /api/jobs/photos) and attached to a job afterwards, with the new job or later on.
const fs = require('fs');
const path = require('path');
const request = require('supertest');
const sharp = require('sharp');
const { createApp } = require('../src/app');
const pool = require('../src/db/pool');
const { UPLOADS_DIR } = require('../src/utils/photoStorage');
const { purgeOldUploads } = require('../src/utils/jobPhotoUploads');
const { getOfficeToken, createShop, dropShop, createCustomerWithVehicle, cleanupCustomer } = require('./helpers');

const app = createApp();
const today = new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10);

let office;
let shopB;
let fixture;
let jpeg;
const jobIds = [];
const files = new Set();

const as = (token) => ({ Authorization: `Bearer ${token}` });
const diskPath = (url) => path.join(UPLOADS_DIR, url.slice('/uploads/'.length));
const send = (body = jpeg, type = 'image/jpeg', token = office) => request(app)
  .post('/api/jobs/photos').set(as(token)).set('Content-Type', type).send(body);

async function upload(token = office) {
  const res = await send(jpeg, 'image/jpeg', token);
  expect(res.status).toBe(201);
  const [[row]] = await pool.query('SELECT photo_url, thumb_url FROM job_photo_uploads WHERE id = ?', [res.body.upload_id]);
  files.add(row.photo_url).add(row.thumb_url);
  return { id: res.body.upload_id, ...row };
}

async function createJob(photos) {
  const res = await request(app).post('/api/jobs').set(as(office))
    .send({ vehicle_id: fixture.vehicleId, customer_id: fixture.customerId, job_date: today, photos });
  expect(res.status).toBe(201);
  jobIds.push(res.body.id);
  return res.body;
}

const attach = (jobId, photos, token = office) => request(app).post(`/api/jobs/${jobId}/photos`).set(as(token)).send({ photos });
const photosOf = async (jobId) => (await pool.query(
  "SELECT photo_data, photo_thumb_data, sort_order, photo_type FROM job_photos WHERE job_id = ? ORDER BY sort_order", [jobId]
))[0];

beforeAll(async () => {
  office = await getOfficeToken();
  shopB = await createShop();
  fixture = await createCustomerWithVehicle({ namePrefix: 'Photo Upload Test Customer' });
  jpeg = await sharp({ create: { width: 1280, height: 960, channels: 3, background: '#336699' } }).jpeg().toBuffer();
});

afterAll(async () => {
  if (jobIds.length) await pool.query('DELETE FROM jobs WHERE id IN (?)', [jobIds]);
  await cleanupCustomer(fixture.customerId);
  await pool.query('DELETE FROM job_photo_uploads WHERE photo_url IN (?)', [[...files]]);
  files.forEach((url) => fs.rmSync(diskPath(url), { force: true }));
  await dropShop(shopB.shopId);
  await pool.end();
});

describe('POST /api/jobs/photos', () => {
  test('keeps the photo as sent and makes a small thumbnail', async () => {
    const up = await upload();
    expect(fs.readFileSync(diskPath(up.photo_url)).equals(jpeg)).toBe(true);
    const thumb = await sharp(diskPath(up.thumb_url)).metadata();
    expect([thumb.width, thumb.height]).toEqual([200, 150]);
  });

  test('refuses a file that is not a photo, a half-sent photo, an empty body and no login', async () => {
    const before = (await pool.query('SELECT COUNT(*) AS n FROM job_photo_uploads'))[0][0].n;
    expect((await send(Buffer.from('<script>alert(1)</script>'))).status).toBe(400);
    expect((await send(jpeg.subarray(0, 900))).status).toBe(400);
    expect((await send(Buffer.alloc(0))).status).toBe(400);
    expect((await send(jpeg, 'application/pdf')).status).toBe(400);
    const tooBig = await send(Buffer.alloc(10 * 1024 * 1024 + 1));
    expect(tooBig.status).toBe(413);
    expect(tooBig.body.error).toMatch(/10 MB/);
    expect((await request(app).post('/api/jobs/photos').set('Content-Type', 'image/jpeg').send(jpeg)).status).toBe(401);
    expect((await pool.query('SELECT COUNT(*) AS n FROM job_photo_uploads'))[0][0].n).toBe(before);
  });
});

describe('attaching uploaded photos to a job', () => {
  test('with the new job, then the late ones keep their own place', async () => {
    const [a, b, c] = [await upload(), await upload(), await upload()];
    // photo 0 was still on its way when the form was saved
    const job = await createJob([{ upload_id: b.id, sort_order: 1 }, { upload_id: c.id, sort_order: 2 }]);
    expect(job.missing_photos).toEqual([]);

    const late = await attach(job.id, [{ upload_id: a.id, sort_order: 0 }]);
    expect(late.status).toBe(201);
    expect(late.body.missing).toEqual([]);
    const photos = await photosOf(job.id);
    expect(photos.map((p) => p.photo_data)).toEqual([a.photo_url, b.photo_url, c.photo_url]);
    expect(photos.map((p) => p.photo_thumb_data)).toEqual([a.thumb_url, b.thumb_url, c.thumb_url]);
  });

  test('sending the same attach again does not add the photo twice', async () => {
    const a = await upload();
    const job = await createJob([]);
    await attach(job.id, [{ upload_id: a.id, sort_order: 0 }]);
    const again = await attach(job.id, [{ upload_id: a.id, sort_order: 0 }]);
    expect(again.status).toBe(201);
    expect(again.body).toMatchObject({ ids: [], missing: [] });
    expect(await photosOf(job.id)).toHaveLength(1);
  });

  test('a place already taken: the photo goes last', async () => {
    const [a, b] = [await upload(), await upload()];
    const job = await createJob([{ upload_id: a.id, sort_order: 0 }]);
    await attach(job.id, [{ upload_id: b.id, sort_order: 0 }]);
    expect((await photosOf(job.id)).map((p) => [p.photo_data, p.sort_order])).toEqual([[a.photo_url, 0], [b.photo_url, 1]]);
  });

  test('attached at the same moment: no photo is lost and no place is shared', async () => {
    const ups = [];
    for (let i = 0; i < 6; i += 1) ups.push(await upload());
    const job = await createJob([]);
    const results = await Promise.all(ups.map((u) => attach(job.id, [{ upload_id: u.id }])));
    results.forEach((r) => expect(r.status).toBe(201));
    expect((await photosOf(job.id)).map((p) => p.sort_order)).toEqual([0, 1, 2, 3, 4, 5]);
  });

  test('an unknown id, or a photo of another job, is reported and the job is still made', async () => {
    const a = await upload();
    await createJob([{ upload_id: a.id, sort_order: 0 }]);
    const unknown = '00000000-0000-4000-8000-000000000000';
    const job = await createJob([{ upload_id: unknown, sort_order: 0 }, { upload_id: a.id, sort_order: 1 }, { upload_id: 'x' }]);
    expect(job.missing_photos).toEqual([unknown, a.id, 'x']);
    expect(await photosOf(job.id)).toHaveLength(0);
  });

  test('a photo of another shop cannot be used', async () => {
    const foreign = await upload(shopB.token);
    const job = await createJob([{ upload_id: foreign.id, sort_order: 0 }]);
    expect(job.missing_photos).toEqual([foreign.id]);
    expect((await attach(job.id, [{ upload_id: foreign.id }], shopB.token)).status).toBe(404);
    expect(await photosOf(job.id)).toHaveLength(0);
  });

  test('a job that could not be saved leaves the photo free for the next try', async () => {
    const a = await upload();
    const failed = await request(app).post('/api/jobs').set(as(office))
      .send({ vehicle_id: 999999999, job_date: today, photos: [{ upload_id: a.id, sort_order: 0 }] });
    expect(failed.status).toBe(404);
    const job = await createJob([{ upload_id: a.id, sort_order: 0 }]);
    expect(job.missing_photos).toEqual([]);
    expect(fs.existsSync(diskPath(a.photo_url))).toBe(true);
  });
});

test('clean-up after a day: files of unused photos go, photos of a job stay', async () => {
  const [unused, usedPhoto, fresh] = [await upload(), await upload(), await upload()];
  const job = await createJob([{ upload_id: usedPhoto.id, sort_order: 0 }]);
  await pool.query('UPDATE job_photo_uploads SET created_at = DATE_SUB(NOW(), INTERVAL 25 HOUR) WHERE id IN (?)', [[unused.id, usedPhoto.id]]);

  await purgeOldUploads();
  await new Promise((resolve) => { setTimeout(resolve, 200); }); // files are removed in the background

  const [left] = await pool.query('SELECT id FROM job_photo_uploads WHERE id IN (?)', [[unused.id, usedPhoto.id, fresh.id]]);
  expect(left.map((r) => r.id)).toEqual([fresh.id]);
  expect(fs.existsSync(diskPath(unused.photo_url))).toBe(false);
  expect(fs.existsSync(diskPath(unused.thumb_url))).toBe(false);
  expect(fs.existsSync(diskPath(usedPhoto.photo_url))).toBe(true);
  expect(fs.existsSync(diskPath(fresh.photo_url))).toBe(true);
  expect(await photosOf(job.id)).toHaveLength(1);
});
