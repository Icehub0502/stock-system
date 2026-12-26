// scripts/apply_vehicle_model_notes.js: catalogue entries get their body code and what technicians call the car, missing
// generations are added, and the model list sends both as a hint so staff find the car by either name.
const request = require('supertest');
const pool = require('../src/db/pool');
const { createApp } = require('../src/app');
const { createShop, dropShop } = require('./helpers');
const { runPlan } = require('../scripts/apply_vehicle_model_notes');

const app = createApp();
const as = (token) => ({ Authorization: `Bearer ${token}` });
const BRAND = `NoteT${Date.now().toString(36)}`;

const plan = {
  notes: [
    { brand: BRAND, model: 'Civic FD', year_range: '2005-2011', code: 'FD', note: 'นางฟ้า' },
    { brand: BRAND, model: 'Not In Book', year_range: '2000-2005', code: 'X1', note: null },
  ],
  add: [
    { brand: BRAND, model: 'Civic EG', year_range: '1992-1995', code: 'EG', note: 'เตารีด' },
    { brand: BRAND, model: 'Civic EK', year_range: '1996-2000', code: 'EK', note: 'ตาโต' },
  ],
};

let shop;

async function execute(commit) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const result = await runPlan(conn, plan);
    if (commit) await conn.commit(); else await conn.rollback();
    return result;
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}
const list = async () => (await request(app).get('/api/vehicle-models/models').query({ brand: BRAND }).set(as(shop.token))).body.data;

beforeAll(async () => {
  shop = await createShop();
  await pool.query("INSERT INTO vehicle_models (brand, model, year_range, status) VALUES (?, 'Civic FD', '2005-2011', 'approved')", [BRAND]);
  // typed in by a shop and still under review: not duplicated, left for the administrator
  await pool.query(
    "INSERT INTO vehicle_models (brand, model, year_range, status, submitted_shop_id) VALUES (?, 'Civic EK', '1996-2000', 'pending', ?)",
    [BRAND, shop.shopId]
  );
});

afterAll(async () => {
  await pool.query('DELETE FROM vehicle_models WHERE brand = ?', [BRAND]);
  await dropShop(shop.shopId);
  await pool.end();
});

test('a dry run changes nothing', async () => {
  const { stats, notes } = await execute(false);
  expect(stats).toMatchObject({ noted: 1, missing: 1, added: 1, alreadyThere: 1 });
  expect(notes.join('\n')).toMatch(/Not In Book/);
  expect(notes.join('\n')).toMatch(/exists as pending.*Civic EK/);
  const rows = await list();
  expect(rows.map((r) => r.model).sort()).toEqual(['Civic EK', 'Civic FD']);
  expect(rows.find((r) => r.model === 'Civic FD').hint).toBeNull();
});

test('applied: the code and the technicians\' name come with the model, a missing generation is added once', async () => {
  await execute(true);
  const rows = await list();
  expect(rows.find((r) => r.model === 'Civic FD')).toMatchObject({ hint: 'FD · นางฟ้า', display_name: expect.stringContaining('Civic FD') });
  expect(rows.find((r) => r.model === 'Civic EG')).toMatchObject({ hint: 'EG · เตารีด', pending: false });
  // the pending entry keeps its own state
  expect(rows.find((r) => r.model === 'Civic EK')).toMatchObject({ hint: null, pending: true });

  const again = await execute(true);
  expect(again.stats).toMatchObject({ noted: 0, alreadyNoted: 1, added: 0, alreadyThere: 2 });
  const [[{ n }]] = await pool.query("SELECT COUNT(*) AS n FROM vehicle_models WHERE brand = ? AND model = 'Civic EG'", [BRAND]);
  expect(n).toBe(1);
});
