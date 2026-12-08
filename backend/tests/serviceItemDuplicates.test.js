// scripts/service_item_duplicates.js: proposes and switches off duplicate sale / service items (never deletes).
const fs = require('fs');
const os = require('os');
const path = require('path');
const pool = require('../src/db/pool');
const { decideGroup, buildPlan, planToCsv, applyFile } = require('../scripts/service_item_duplicates');
const { createShop, dropShop } = require('./helpers');

const TAG = `DupT${Date.now().toString(36)}`;
let shopB;
let branches;
let csvPath;
let warrantyA;
let warrantyB;
const ids = {};

const insertItem = async (shopId, name, extra = {}) => {
  const [r] = await pool.query(
    'INSERT INTO service_items (shop_id, category, product_name, warranty_id, is_active, is_set) VALUES (?, ?, ?, ?, ?, ?)',
    [shopId, extra.category ?? 'ช่วงล่างหน้า', name, extra.warranty_id ?? null, extra.is_active ?? 1, extra.is_set ?? 0]
  );
  return r.insertId;
};
const activeOf = async (id) => Number((await pool.query('SELECT is_active FROM service_items WHERE id = ?', [id]))[0][0].is_active);
const run = (mode) => applyFile(pool, csvPath, mode, branches);
const item = (id, extra = {}) => ({
  id, product_name: `x${id}`, category: 'ล้อ', warranty_id: null, is_set: 0, components: 0, bill_lines: 0, ...extra,
});

beforeAll(async () => {
  csvPath = path.join(os.tmpdir(), `${TAG}.csv`);
  shopB = await createShop();
  branches = { TST: shopB.shopId };
  const [wa] = await pool.query('INSERT INTO warranties (shop_id, warranty_name, warranty_year) VALUES (?, ?, 1)', [shopB.shopId, `${TAG} A`]);
  const [wb] = await pool.query('INSERT INTO warranties (shop_id, warranty_name, warranty_year) VALUES (?, ?, 2)', [shopB.shopId, `${TAG} B`]);
  warrantyA = wa.insertId;
  warrantyB = wb.insertId;
  // group 1: the row with a warranty is kept; "- name" and the double-spaced copy go
  ids.keep = await insertItem(shopB.shopId, `${TAG} ลูกหมากปลาย`, { warranty_id: warrantyA });
  ids.dash = await insertItem(shopB.shopId, `- ${TAG} ลูกหมากปลาย`);
  ids.spaced = await insertItem(shopB.shopId, `${TAG}  ลูกหมาก\u200Bปลาย`);
  // group 2: two warranties -> decide
  ids.wA = await insertItem(shopB.shopId, `${TAG} แร็คมือสอง`, { warranty_id: warrantyA });
  ids.wB = await insertItem(shopB.shopId, `${TAG} แร็คมือสอง`, { warranty_id: warrantyB });
  // not a duplicate: inactive copy, and the same name in another shop
  ids.inactive = await insertItem(shopB.shopId, `${TAG} โช๊คหน้า`, { is_active: 0 });
  ids.single = await insertItem(shopB.shopId, `${TAG} โช๊คหน้า`);
  ids.otherShop = await insertItem(1, `${TAG} ลูกหมากปลาย`);
});

afterAll(async () => {
  await pool.query('DELETE FROM service_items WHERE id IN (?)', [Object.values(ids)]);
  await pool.query('DELETE FROM warranties WHERE id IN (?, ?)', [warrantyA, warrantyB]);
  await pool.query("DELETE FROM dev_audit_log WHERE action LIKE 'service_item_duplicates_%' AND detail LIKE ?", [`%${TAG}%`]);
  fs.rmSync(csvPath, { force: true });
  await dropShop(shopB.shopId);
  await pool.end();
});

describe('which row of a group is kept', () => {
  test('a warranty beats bill lines, a promo set beats a plain copy of itself, a tidy name beats "- name"', () => {
    expect(decideGroup([item(1, { bill_lines: 9 }), item(2, { warranty_id: 5 })]).find((r) => r.action === 'keep').id).toBe(2);
    expect(decideGroup([item(1, { is_set: 1, components: 0 }), item(2, { is_set: 1, components: 7 })]).find((r) => r.action === 'keep').id).toBe(2);
    expect(decideGroup([item(1, { product_name: '- ลูกปืน' }), item(2, { product_name: 'ลูกปืน' })]).find((r) => r.action === 'keep').id).toBe(2);
    expect(decideGroup([item(3), item(2)]).find((r) => r.action === 'keep').id).toBe(2);
  });

  test('different warranties, categories, or a set next to a plain item are left to a person', () => {
    expect(decideGroup([item(1, { warranty_id: 1 }), item(2, { warranty_id: 2 })]).every((r) => r.action === 'decide')).toBe(true);
    expect(decideGroup([item(1), item(2, { category: 'ระบบเบรก' })]).every((r) => r.action === 'decide')).toBe(true);
    expect(decideGroup([item(1), item(2, { is_set: 1 })]).every((r) => r.action === 'decide')).toBe(true);
  });
});

describe('plan, dry run, apply, revert', () => {
  let plan;
  beforeAll(async () => {
    plan = (await buildPlan(pool, branches)).filter((r) => r.product_name.includes(TAG));
    fs.writeFileSync(csvPath, planToCsv(plan), 'utf8');
  });

  test('the plan lists only active duplicates of this shop', () => {
    const byId = Object.fromEntries(plan.map((r) => [r.id, r.action]));
    expect(byId).toEqual({
      [ids.keep]: 'keep', [ids.dash]: 'deactivate', [ids.spaced]: 'deactivate', [ids.wA]: 'decide', [ids.wB]: 'decide',
    });
  });

  test('a dry run writes nothing', async () => {
    const { report } = await run('dry-run');
    expect(report.TST.changed.map((r) => r.id).sort()).toEqual([ids.dash, ids.spaced].sort());
    expect(await activeOf(ids.dash)).toBe(1);
  });

  test('apply switches off only the "deactivate" rows; the kept row, the decide group and the other shop stay on', async () => {
    const { report } = await run('apply');
    expect(report.TST.changed).toHaveLength(2);
    expect(await activeOf(ids.dash)).toBe(0);
    expect(await activeOf(ids.spaced)).toBe(0);
    for (const id of [ids.keep, ids.wA, ids.wB, ids.single, ids.otherShop]) expect(await activeOf(id)).toBe(1);
    const [[log]] = await pool.query("SELECT COUNT(*) AS n FROM dev_audit_log WHERE action = 'service_item_duplicates_apply' AND detail LIKE ?", [`%${TAG}%`]);
    expect(log.n).toBe(1);
    // a second run changes nothing
    expect((await run('apply')).report.TST.changed).toHaveLength(0);
  });

  test('revert switches them back on', async () => {
    const { report } = await run('revert');
    expect(report.TST.changed).toHaveLength(2);
    expect(await activeOf(ids.dash)).toBe(1);
    expect(await activeOf(ids.spaced)).toBe(1);
  });

  test('a renamed row, a row of another shop and a group whose kept row is off are skipped', async () => {
    const lines = [
      'branch,group,id,product_name,category,warranty_id,is_set,bill_lines,action,reason',
      `TST,1,${ids.keep},${TAG} ลูกหมากปลาย,ช่วงล่างหน้า,,0,0,keep,`,
      `TST,1,${ids.dash},${TAG} ชื่ออื่น,ช่วงล่างหน้า,,0,0,deactivate,`,
      `TST,1,${ids.otherShop},${TAG} ลูกหมากปลาย,ช่วงล่างหน้า,,0,0,deactivate,`,
      `TST,2,${ids.inactive},${TAG} โช๊คหน้า,ช่วงล่างหน้า,,0,0,keep,`,
      `TST,2,${ids.single},${TAG} โช๊คหน้า,ช่วงล่างหน้า,,0,0,deactivate,`,
    ];
    fs.writeFileSync(csvPath, `${lines.join('\n')}\n`, 'utf8');
    const { report } = await run('apply');
    expect(report.TST.changed).toHaveLength(0);
    expect(report.TST.skipped.map((s) => s.id).sort()).toEqual([ids.dash, ids.otherShop, ids.single].sort());
    for (const id of [ids.dash, ids.otherShop, ids.single]) expect(await activeOf(id)).toBe(1);
  });

  test('an error part-way rolls every row back', async () => {
    fs.writeFileSync(csvPath, planToCsv(plan), 'utf8');
    let updates = 0;
    const failing = {
      getConnection: async () => {
        const conn = await pool.getConnection();
        return new Proxy(conn, {
          get(target, prop) {
            if (prop === 'execute') {
              return async (sql, params) => {
                if (/^UPDATE/.test(sql) && ++updates === 2) throw new Error('boom');
                return target.execute(sql, params);
              };
            }
            const value = target[prop];
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      },
    };
    await expect(applyFile(failing, csvPath, 'apply', branches)).rejects.toThrow('boom');
    expect(await activeOf(ids.dash)).toBe(1);
    expect(await activeOf(ids.spaced)).toBe(1);
  });
});
