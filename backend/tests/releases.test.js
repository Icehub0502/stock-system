// Release notes after a deploy: who is asked to read what, acknowledging, and the manager's report.
const fs = require('fs');
const os = require('os');
const path = require('path');
const request = require('supertest');
const jwt = require('jsonwebtoken');

// the tests use their own notes, not the real src/data/releases.json (set before the app is loaded)
const TAG = `RelT${Date.now().toString(36)}`;
const notesFile = path.join(os.tmpdir(), `${TAG}.json`);
const NOTES = [
  { id: '2099-01-03-1', date: '2099-01-03', title: 'managers only', audience: ['manager', 'owner'], whats_new: ['c'] },
  { id: '2020-01-01-1', date: '2020-01-01', title: 'old note', audience: 'all', whats_new: ['old'] },
  { id: '2099-01-01-1', date: '2099-01-01', title: 'everyone', audience: 'all', whats_new: ['a', { text: 'with picture', image: '/releases/2099-01-01-1/a.png' }], how_to: ['step 1'] },
  { id: '2099-01-02-1', date: '2099-01-02', title: 'stockman only', audience: ['stockman'], whats_new: ['b'] },
];
fs.writeFileSync(notesFile, JSON.stringify(NOTES), 'utf8');
process.env.RELEASES_FILE = notesFile;

const { createApp } = require('../src/app');
const pool = require('../src/db/pool');
const { createShop, dropShop } = require('./helpers');
const { validateReleases, missingImages, readReleasesFile, DEFAULT_FILE } = require('../src/utils/releases');
const { roleRefusal } = require('../src/middleware/rolePolicy');

const app = createApp();
const users = {};
const tokens = {};
let shopB;

const sign = (id, role, shopId = 1) => jwt.sign({ id, username: `${TAG}${role}`, role, shop_id: shopId }, process.env.JWT_SECRET, { expiresIn: '1h' });

async function addUser(key, role, createdAt = null) {
  const [r] = await pool.query(
    `INSERT INTO users (shop_id, username, password_hash, full_name, role${createdAt ? ', created_at' : ''})
     VALUES (1, ?, 'x', ?, ?${createdAt ? ', ?' : ''})`,
    [`${TAG}${key}`, `${TAG} ${key}`, role, ...(createdAt ? [createdAt] : [])]
  );
  users[key] = r.insertId;
  tokens[key] = sign(r.insertId, role);
}

const pending = async (key) => {
  const res = await request(app).get('/api/releases/pending').set('Authorization', `Bearer ${tokens[key]}`);
  expect(res.status).toBe(200);
  return res.body.releases.map((r) => r.id);
};
const ack = (key, id) => request(app).post(`/api/releases/${id}/acknowledge`).set('Authorization', `Bearer ${tokens[key]}`);
const report = (token) => request(app).get('/api/releases/report').set('Authorization', `Bearer ${token}`);

beforeAll(async () => {
  await addUser('office', 'office');
  await addUser('stockman', 'stockman');
  await addUser('accountant', 'accountant');
  await addUser('sales', 'sales');
  await addUser('manager', 'manager');
  await addUser('dev', 'dev');
  await addUser('veteran', 'office', '2019-06-01 08:00:00');
  shopB = await createShop();
});

afterAll(async () => {
  await pool.query('DELETE FROM release_acknowledgements WHERE user_id IN (?)', [[...Object.values(users), shopB.userId]]);
  await pool.query('DELETE FROM users WHERE id IN (?) AND shop_id = 1', [Object.values(users)]);
  await dropShop(shopB.shopId);
  fs.rmSync(notesFile, { force: true });
  delete process.env.RELEASES_FILE;
  await pool.end();
});

describe('the notes file', () => {
  test('the real releases.json is valid and every picture it names exists', () => {
    const { releases, errors } = readReleasesFile(DEFAULT_FILE);
    expect(errors).toEqual([]);
    expect(releases.length).toBeGreaterThan(0);
    expect(missingImages(releases)).toEqual([]);
  });

  test('a wrong note is reported: duplicate id, date not matching the id, unknown role, picture outside /releases', () => {
    const { errors } = validateReleases([
      { id: '2026-12-10-1', date: '2026-12-10', title: 'a', audience: 'all', whats_new: ['x'] },
      { id: '2026-12-10-1', date: '2026-12-11', title: 'b', audience: ['boss'], whats_new: [{ text: 'y', image: '/../secret.png' }] },
      { id: 'next week', date: '2026-12-12', title: 'c', audience: 'all', whats_new: ['z'] },
      { id: '2026-12-13-1', date: '2026-12-13', title: '', audience: 'all', whats_new: [] },
    ]);
    expect(errors.join('\n')).toMatch(/id ซ้ำ/);
    expect(errors.join('\n')).toMatch(/date ต้อง/);
    expect(errors.join('\n')).toMatch(/audience/);
    expect(errors.join('\n')).toMatch(/รูปต้องอยู่ใต้/);
    expect(errors.join('\n')).toMatch(/YYYY-MM-DD-N/);
    expect(errors.join('\n')).toMatch(/title/);
    expect(errors.join('\n')).toMatch(/whats_new/);
  });

  test('a picture that is not in frontend/public is reported', () => {
    const { releases } = validateReleases(NOTES);
    expect(missingImages(releases)).toEqual(['2099-01-01-1: /releases/2099-01-01-1/a.png']);
  });
});

describe('pending notes', () => {
  test('only the notes for the person\'s role, oldest first, with items as { text, image }', async () => {
    const res = await request(app).get('/api/releases/pending').set('Authorization', `Bearer ${tokens.office}`);
    expect(res.body.releases.map((r) => r.id)).toEqual(['2099-01-01-1']);
    expect(res.body.releases[0].whats_new).toEqual([
      { text: 'a', image: null }, { text: 'with picture', image: '/releases/2099-01-01-1/a.png' },
    ]);
    expect(res.body.releases[0].how_to).toEqual([{ text: 'step 1', image: null }]);
    expect(await pending('stockman')).toEqual(['2099-01-01-1', '2099-01-02-1']);
    expect(await pending('manager')).toEqual(['2099-01-01-1', '2099-01-03-1']);
  });

  test('a new account is not asked about notes from before it was made; an older account is', async () => {
    expect(await pending('office')).not.toContain('2020-01-01-1');
    expect(await pending('veteran')).toEqual(['2020-01-01-1', '2099-01-01-1']);
  });

  test('the platform administrator is never asked', async () => {
    expect(await pending('dev')).toEqual([]);
  });
});

describe('acknowledging', () => {
  test('acknowledging removes the note from pending; pressing again is not an error and keeps the first time', async () => {
    const first = await ack('office', '2099-01-01-1');
    expect(first.status).toBe(200);
    expect(first.body.release_id).toBe('2099-01-01-1');
    const again = await ack('office', '2099-01-01-1');
    expect(again.status).toBe(200);
    expect(again.body.acknowledged_at).toBe(first.body.acknowledged_at);
    expect(await pending('office')).toEqual([]);
    const [[row]] = await pool.query('SELECT COUNT(*) AS n, MIN(shop_id) AS shop FROM release_acknowledgements WHERE user_id = ?', [users.office]);
    expect({ n: Number(row.n), shop: Number(row.shop) }).toEqual({ n: 1, shop: 1 });
  });

  test('accountant, stockman and sales may acknowledge (they cannot write anything else by default)', async () => {
    expect((await ack('accountant', '2099-01-01-1')).status).toBe(200);
    expect((await ack('stockman', '2099-01-02-1')).status).toBe(200);
    expect((await ack('sales', '2099-01-01-1')).status).toBe(200);
    expect(await pending('stockman')).toEqual(['2099-01-01-1']);
    expect(roleRefusal('accountant', 'POST', '/api/releases/2099-01-01-1/acknowledge')).toBeNull();
    expect(roleRefusal('stockman', 'POST', '/api/releases/2099-01-01-1/acknowledge')).toBeNull();
    // the exception is only for acknowledging
    expect(roleRefusal('accountant', 'POST', '/api/releases/2099-01-01-1')).toMatch(/บัญชี/);
    expect(roleRefusal('stockman', 'POST', '/api/releases/x/acknowledge/more')).toMatch(/สต๊อก/);
  });

  test('a note that does not exist, is not for the role, or a malformed id is refused', async () => {
    expect((await ack('office', '2099-01-02-1')).status).toBe(404);
    expect((await ack('office', '2098-05-05-1')).status).toBe(404);
    expect((await ack('dev', '2099-01-01-1')).status).toBe(404);
    expect((await ack('office', 'drop-table')).status).toBe(400);
    expect((await request(app).post('/api/releases/2099-01-01-1/acknowledge')).status).toBe(401);
  });
});

describe('report and branches', () => {
  test('only manager and above see the report', async () => {
    expect((await report(tokens.office)).status).toBe(403);
    expect((await report(tokens.stockman)).status).toBe(403);
  });

  test('who has read each note and who has not, newest note first', async () => {
    const res = await report(tokens.manager);
    expect(res.status).toBe(200);
    expect(res.body.releases.map((r) => r.id)).toEqual(['2099-01-03-1', '2099-01-02-1', '2099-01-01-1', '2020-01-01-1']);
    const everyone = res.body.releases.find((r) => r.id === '2099-01-01-1');
    const readIds = everyone.read.map((p) => p.id);
    const unreadIds = everyone.unread.map((p) => p.id);
    expect(readIds).toEqual(expect.arrayContaining([users.office, users.accountant, users.sales]));
    expect(everyone.read.find((p) => p.id === users.office).acknowledged_at).toBeTruthy();
    expect(unreadIds).toEqual(expect.arrayContaining([users.stockman, users.manager, users.veteran]));
    expect([...readIds, ...unreadIds]).not.toContain(users.dev);
    // a note for stockmen only lists stockmen; a person who joined after a note is not chased for it
    const stockOnly = res.body.releases.find((r) => r.id === '2099-01-02-1');
    expect(stockOnly.read.map((p) => p.id)).toContain(users.stockman);
    expect([...stockOnly.read, ...stockOnly.unread].every((p) => p.role === 'stockman')).toBe(true);
    const old = res.body.releases.find((r) => r.id === '2020-01-01-1');
    expect(old.unread.map((p) => p.id)).toContain(users.veteran);
    expect(old.unread.map((p) => p.id)).not.toContain(users.office);
  });

  test('each branch sees only its own staff; an acknowledgement is stored with the person\'s own shop', async () => {
    const res = await request(app).post('/api/releases/2099-01-01-1/acknowledge').set('Authorization', `Bearer ${shopB.token}`);
    expect(res.status).toBe(200);
    const [[row]] = await pool.query('SELECT shop_id FROM release_acknowledgements WHERE user_id = ? AND release_id = ?', [shopB.userId, '2099-01-01-1']);
    expect(Number(row.shop_id)).toBe(shopB.shopId);

    const reportB = (await report(shopB.managerToken)).body.releases.find((r) => r.id === '2099-01-01-1');
    const idsB = [...reportB.read, ...reportB.unread].map((p) => p.id);
    expect(reportB.read.map((p) => p.id)).toContain(shopB.userId);
    expect(idsB).not.toContain(users.office);

    const report1 = (await report(tokens.manager)).body.releases.find((r) => r.id === '2099-01-01-1');
    expect([...report1.read, ...report1.unread].map((p) => p.id)).not.toContain(shopB.userId);
  });

  test('a person working inside another branch is asked once: the acknowledgement follows the person', async () => {
    // the shop-1 manager switched into shop B (token carries shop B), acknowledges there
    const inB = sign(users.manager, 'manager', shopB.shopId);
    expect((await request(app).post('/api/releases/2099-01-03-1/acknowledge').set('Authorization', `Bearer ${inB}`)).status).toBe(200);
    const [[row]] = await pool.query('SELECT shop_id FROM release_acknowledgements WHERE user_id = ? AND release_id = ?', [users.manager, '2099-01-03-1']);
    expect(Number(row.shop_id)).toBe(1);
    expect(await pending('manager')).toEqual(['2099-01-01-1']);
  });
});
