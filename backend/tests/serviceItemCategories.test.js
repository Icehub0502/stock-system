// scripts/apply_service_item_categories.js: moves sale / service items to the approved categories from a CSV.
const fs = require('fs');
const os = require('os');
const path = require('path');
const pool = require('../src/db/pool');
const { applyFile, parseCsv } = require('../scripts/apply_service_item_categories');
const { createShop, dropShop } = require('./helpers');

const TAG = `CatT${Date.now().toString(36)}`;
const ids = {};
let warrantyId;
let csvPath;
let shopB;
let branches;

const insertItem = async (shopId, name, category, extra = {}) => {
  const [r] = await pool.query(
    'INSERT INTO service_items (shop_id, category, product_name, warranty_id, is_active, is_set, set_price) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [shopId, category, name, extra.warranty_id ?? null, extra.is_active ?? 1, extra.is_set ?? 0, extra.set_price ?? null]
  );
  return r.insertId;
};
const rowOf = async (id) => (await pool.query(
  'SELECT shop_id, category, product_name, warranty_id, is_active, is_set, set_price FROM service_items WHERE id = ?', [id]
))[0][0];
const componentsOf = async (id) => (await pool.query(
  'SELECT component_name, default_qty, sort_order FROM service_item_components WHERE service_item_id = ? ORDER BY id', [id]
))[0];
const writeCsv = (lines) => {
  fs.writeFileSync(csvPath, `﻿branch,id,product_name,old_category,new_category,status\n${lines.join('\n')}\n`, 'utf8');
};
const run = (mode) => applyFile(pool, csvPath, mode, branches);

beforeAll(async () => {
  csvPath = path.join(os.tmpdir(), `${TAG}.csv`);
  shopB = await createShop();
  branches = { SPK: 1, PKS: shopB.shopId };
  const [w] = await pool.query("INSERT INTO warranties (shop_id, warranty_name, warranty_year) VALUES (1, ?, 1)", [`${TAG} ประกัน`]);
  warrantyId = w.insertId;
  ids.plain = await insertItem(1, `${TAG} ลูกหมากปีกนกล่าง`, 'ช่วงล่าง', { warranty_id: warrantyId });
  ids.set = await insertItem(1, `${TAG} ชุดโปรเก๋ง`, 'ชุดโปร', { is_set: 1, set_price: 5900 });
  await pool.query(
    "INSERT INTO service_item_components (service_item_id, component_name, default_qty, sort_order) VALUES (?, 'ลูกหมากล่าง', 2, 0), (?, 'ค่าแรง', 1, 1)",
    [ids.set, ids.set]
  );
  ids.inactive = await insertItem(1, `${TAG} โช๊คเก่า`, 'โช๊ค', { is_active: 0 });
  ids.moved = await insertItem(1, `${TAG} แร็คแท้`, 'อื่นๆ'); // someone already changed it: the file says เครื่องยนตร์
  ids.dirty = await insertItem(1, `​${TAG} กรองอากาศ﻿ `, ' อื่นๆ​');
  ids.spaced = await insertItem(1, `${TAG} ลูกปืนเบ้าโช๊ค  NSK`, 'โช๊ค');
  ids.same = await insertItem(1, `${TAG} ค่าแรงตั้งศูนย์`, 'ค่าใช้จ่าย');
  ids.otherShop = await insertItem(shopB.shopId, `${TAG} ผ้าเบรกหน้า`, 'ผ้าเบรก');
});

afterAll(async () => {
  const all = Object.values(ids);
  await pool.query('DELETE FROM service_item_components WHERE service_item_id IN (?)', [all]);
  await pool.query('DELETE FROM service_items WHERE id IN (?)', [all]);
  await pool.query('DELETE FROM warranties WHERE id = ?', [warrantyId]);
  await pool.query("DELETE FROM dev_audit_log WHERE action LIKE 'service_item_categories_%' AND detail LIKE ?", [`%${TAG}%`]);
  fs.rmSync(csvPath, { force: true });
  await dropShop(shopB.shopId);
  await pool.end();
});

const planLines = () => [
  `SPK,${ids.plain},${TAG} ลูกหมากปีกนกล่าง,ช่วงล่าง,ช่วงล่างหน้า,จัดใหม่`,
  `SPK,${ids.set},${TAG} ชุดโปรเก๋ง,ชุดโปร,ชุดโปรช่วงล่าง,แก้ชื่อหมวด`,
  `SPK,${ids.inactive},${TAG} โช๊คเก่า,โช๊ค,โช๊คอัพ,แก้ชื่อหมวด`,
  `SPK,${ids.moved},${TAG} แร็คแท้,เครื่องยนตร์,แร็คพวงมาลัย,จัดใหม่`,
  `SPK,${ids.dirty},${TAG} กรองอากาศ,อื่นๆ,กรอง,จัดใหม่`,
  `SPK,${ids.spaced},${TAG} ลูกปืนเบ้าโช๊ค NSK,โช๊ค,โช๊คอัพ,แก้ชื่อหมวด`,
  `SPK,${ids.same},${TAG} ค่าแรงตั้งศูนย์,ค่าใช้จ่าย,ค่าใช้จ่าย,คงเดิม`,
  // the id is a PKS item, listed under SPK: must not be touched
  `SPK,${ids.otherShop},${TAG} ผ้าเบรกหน้า,ผ้าเบรก,ระบบเบรก,จัดใหม่`,
  `PKS,${ids.otherShop},${TAG} ผ้าเบรกหน้า,ผ้าเบรก,ระบบเบรก,จัดใหม่`,
];

describe('parseCsv', () => {
  test('reads the BOM file, quoted commas, and strips zero-width characters from names and categories', () => {
    const rows = parseCsv('﻿branch,id,product_name,old_category,new_category,status\r\nSPK,5,"ชุด A, B​ ",อื่นๆ‌,ล้อ,จัดใหม่\r\n');
    expect(rows).toEqual([{ line: 2, branch: 'SPK', id: 5, product_name: 'ชุด A, B', old_category: 'อื่นๆ', new_category: 'ล้อ', status: 'จัดใหม่' }]);
  });

  test('refuses a file with other columns', () => {
    expect(() => parseCsv('id,name\n1,x\n')).toThrow(/header/);
  });
});

describe('apply_service_item_categories', () => {
  beforeAll(() => writeCsv(planLines()));

  test('dry run writes nothing but reports what would change', async () => {
    const before = await Promise.all(Object.values(ids).map(rowOf));
    const { report, text } = await run('dry-run');
    const after = await Promise.all(Object.values(ids).map(rowOf));
    expect(after).toEqual(before);
    expect(report.SPK.changed.map((c) => c.id).sort()).toEqual([ids.plain, ids.set, ids.inactive, ids.dirty, ids.spaced].sort());
    expect(text).toContain('DRY RUN');
  });

  test('--apply changes only the category column; set components stay as they were', async () => {
    const plainBefore = await rowOf(ids.plain);
    const setBefore = await rowOf(ids.set);
    const componentsBefore = await componentsOf(ids.set);
    const { report } = await run('apply');

    expect(await rowOf(ids.plain)).toEqual({ ...plainBefore, category: 'ช่วงล่างหน้า' });
    expect(await rowOf(ids.set)).toEqual({ ...setBefore, category: 'ชุดโปรช่วงล่าง' });
    expect(await componentsOf(ids.set)).toEqual(componentsBefore);
    expect((await rowOf(ids.inactive)).is_active).toBe(0);
    expect((await rowOf(ids.inactive)).category).toBe('โช๊คอัพ');
    expect(report.SPK.unchanged.map((r) => r.id)).toEqual([ids.same]);
  });

  test('a name with zero-width characters still matches; only its category is rewritten', async () => {
    const row = await rowOf(ids.dirty);
    expect(row.category).toBe('กรอง');
    expect(row.product_name).toBe(`​${TAG} กรองอากาศ﻿ `);
  });

  test('two spaces inside a name in the database still match one space in the file; the name is not touched', async () => {
    const row = await rowOf(ids.spaced);
    expect(row.category).toBe('โช๊คอัพ');
    expect(row.product_name).toBe(`${TAG} ลูกปืนเบ้าโช๊ค  NSK`);
  });

  test('a row whose category in the database differs from the file is skipped and listed', async () => {
    expect((await rowOf(ids.moved)).category).toBe('อื่นๆ');
    const { report } = await run('dry-run');
    // after the apply, the moved row is still reported (its category is not the file's old one)
    expect(report.SPK.skipped.find((s) => s.id === ids.moved).reason).toMatch(/หมวดใน DB ไม่ตรง/);
  });

  test('an id of the other branch is skipped and the item keeps its category until its own branch line', async () => {
    const { report } = await run('dry-run');
    expect(report.SPK.skipped.find((s) => s.id === ids.otherShop).reason).toMatch(/ไม่พบ id/);
    const row = await rowOf(ids.otherShop);
    expect(row.shop_id).toBe(shopB.shopId);
    expect(row.category).toBe('ระบบเบรก'); // changed once, by the PKS line
  });

  test('--revert puts the old categories back', async () => {
    const { report } = await run('revert');
    expect(report.SPK.changed).toHaveLength(5);
    expect((await rowOf(ids.spaced)).category).toBe('โช๊ค');
    expect((await rowOf(ids.plain)).category).toBe('ช่วงล่าง');
    expect((await rowOf(ids.set)).category).toBe('ชุดโปร');
    expect((await rowOf(ids.inactive)).category).toBe('โช๊ค');
    expect((await rowOf(ids.dirty)).category).toBe('อื่นๆ');
    expect((await rowOf(ids.otherShop)).category).toBe('ผ้าเบรก');
    expect((await rowOf(ids.moved)).category).toBe('อื่นๆ');
  });

  test('an error in the middle rolls back every row of the run', async () => {
    let updates = 0;
    const failingDb = {
      getConnection: async () => {
        const conn = await pool.getConnection();
        return new Proxy(conn, {
          get(target, prop) {
            if (prop === 'execute') {
              return async (sql, params) => {
                if (/^UPDATE service_items/.test(sql) && ++updates === 2) throw new Error('boom');
                return target.execute(sql, params);
              };
            }
            const value = target[prop];
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      },
    };
    await expect(applyFile(failingDb, csvPath, 'apply', branches)).rejects.toThrow('boom');
    expect(updates).toBe(2);
    expect((await rowOf(ids.plain)).category).toBe('ช่วงล่าง');
    expect((await rowOf(ids.set)).category).toBe('ชุดโปร');
  });
});
