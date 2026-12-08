// service_items.part_type: the part picture on the repair worksheet, chosen by managers on the sale / service items page.
const request = require('supertest');
const pool = require('../src/db/pool');
const { createApp } = require('../src/app');
const { getOfficeToken, getManagerToken, createShop, dropShop } = require('./helpers');

const app = createApp();
const as = (token) => ({ Authorization: `Bearer ${token}` });
const TAG = `PtT${Date.now().toString(36)}`;

let officeToken;
let managerToken;
let shopB;
const ids = {};

const insertItem = async (shopId, name, partType = null) => {
  const [r] = await pool.query(
    'INSERT INTO service_items (shop_id, category, product_name, part_type) VALUES (?, ?, ?, ?)',
    [shopId, 'ช่วงล่างหน้า', name, partType]
  );
  return r.insertId;
};
const partTypeOf = async (id) => (await pool.query('SELECT part_type FROM service_items WHERE id = ?', [id]))[0][0].part_type;
const body = (extra = {}) => ({ category: 'ช่วงล่างหน้า', product_name: `${TAG} ลูกหมากปีกนกล่าง`, is_active: true, ...extra });

beforeAll(async () => {
  officeToken = await getOfficeToken();
  managerToken = await getManagerToken();
  shopB = await createShop();
  ids.a = await insertItem(1, `${TAG} ลูกหมากปีกนกล่าง`);
  ids.b = await insertItem(1, `${TAG} โช๊คหน้า`, 'โช้คอัพหน้า');
  ids.c = await insertItem(1, `${TAG} แป้นไขว้`);
  ids.other = await insertItem(shopB.shopId, `${TAG} สาขาอื่น`);
});

afterAll(async () => {
  await pool.query('DELETE FROM service_items WHERE id IN (?) OR (shop_id = 1 AND product_name LIKE ?)', [Object.values(ids), `${TAG}%`]);
  await dropShop(shopB.shopId);
  await pool.end();
});

describe('one item', () => {
  test('a manager sets the picture, clears it, or marks "none"; the list returns it', async () => {
    let res = await request(app).put(`/api/service-items/${ids.a}`).set(as(managerToken)).send(body({ part_type: 'ลูกหมากปีกนกล่าง' }));
    expect(res.status).toBe(200);
    expect(await partTypeOf(ids.a)).toBe('ลูกหมากปีกนกล่าง');
    const list = await request(app).get('/api/service-items').set(as(officeToken));
    expect(list.body.data.find((r) => r.id === ids.a).part_type).toBe('ลูกหมากปีกนกล่าง');

    res = await request(app).put(`/api/service-items/${ids.a}`).set(as(managerToken)).send(body({ part_type: 'none' }));
    expect(await partTypeOf(ids.a)).toBe('none');
    res = await request(app).put(`/api/service-items/${ids.a}`).set(as(managerToken)).send(body({ part_type: '' }));
    expect(await partTypeOf(ids.a)).toBeNull();
  });

  test('saving without the field, or as office staff, leaves the picture as it is', async () => {
    await request(app).put(`/api/service-items/${ids.b}`).set(as(managerToken)).send(body({ product_name: `${TAG} โช๊คหน้า` }));
    expect(await partTypeOf(ids.b)).toBe('โช้คอัพหน้า');
    const res = await request(app).put(`/api/service-items/${ids.b}`).set(as(officeToken)).send(body({ product_name: `${TAG} โช๊คหน้า`, part_type: 'none' }));
    expect(res.status).toBe(200);
    expect(await partTypeOf(ids.b)).toBe('โช้คอัพหน้า');
  });

  test('a picture key that is not a plain name is refused', async () => {
    for (const bad of ['../../etc/passwd', 'x'.repeat(51), '<img>', 12]) {
      const res = await request(app).put(`/api/service-items/${ids.a}`).set(as(managerToken)).send(body({ part_type: bad }));
      expect(res.status).toBe(400);
    }
  });

  test('a manager can give a new item its picture', async () => {
    const res = await request(app).post('/api/service-items').set(as(managerToken))
      .send({ category: 'ช่วงล่างหน้า', product_name: `${TAG} ใหม่`, part_type: 'ปีกนกล่างหน้า' });
    expect(res.status).toBe(201);
    ids.created = res.body.data.id;
    expect(await partTypeOf(ids.created)).toBe('ปีกนกล่างหน้า');
  });
});

describe('PATCH /api/service-items/part-types (guess all)', () => {
  test('office staff are refused', async () => {
    const res = await request(app).patch('/api/service-items/part-types').set(as(officeToken))
      .send({ items: [{ id: ids.c, part_type: 'none' }] });
    expect(res.status).toBe(403);
  });

  test('only_empty fills empty rows only and never another shop\'s rows', async () => {
    const res = await request(app).patch('/api/service-items/part-types').set(as(managerToken)).send({
      only_empty: true,
      items: [
        { id: ids.b, part_type: 'โช้คอัพหลัง' }, // already set: kept
        { id: ids.c, part_type: 'none' },
        { id: ids.other, part_type: 'none' }, // shop B
      ],
    });
    expect(res.status).toBe(200);
    expect(res.body.data.updated).toBe(1);
    expect(await partTypeOf(ids.b)).toBe('โช้คอัพหน้า');
    expect(await partTypeOf(ids.c)).toBe('none');
    expect(await partTypeOf(ids.other)).toBeNull();
  });

  test('a bad row refuses the whole request', async () => {
    const res = await request(app).patch('/api/service-items/part-types').set(as(managerToken))
      .send({ items: [{ id: ids.a, part_type: 'โช้คอัพหน้า' }, { id: 'x', part_type: 'none' }] });
    expect(res.status).toBe(400);
    expect(await partTypeOf(ids.a)).toBeNull();
  });
});
