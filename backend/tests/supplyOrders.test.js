// Supply orders (POs) for things the shop uses: anyone orders, a day's orders share one PO until it is signed,
// 2 different managers sign, and LINE bot 4 takes orders from the branch's bound group.
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const request = require('supertest');

const TEST_SECRET = 'test-line-bot4-secret';
process.env.LINE_BOT4_CHANNEL_SECRET = TEST_SECRET;
process.env.LINE_BOT4_CHANNEL_ACCESS_TOKEN = 'test-bot4-token';

const { createApp } = require('../src/app');
const pool = require('../src/db/pool');
const { createShop, dropShop } = require('./helpers');
const { parseOrderMessage } = require('../src/utils/supplyOrders');

const app = createApp();
const as = (token) => ({ Authorization: `Bearer ${token}` });
const SIGNATURE = `data:image/png;base64,${Buffer.from('a fake but well-formed signature image').toString('base64')}`;

let shop;
let other;
let managerB; // a second manager of the shop (a different user from shop.managerToken)
let accountantToken;
let stockmanToken;
let replies;
let nextMessageId = Date.now();

async function userToken(shopId, role) {
  const [user] = await pool.query(
    'INSERT INTO users (shop_id, username, password_hash, full_name, role) VALUES (?, ?, ?, ?, ?)',
    [shopId, `${role}${crypto.randomUUID().slice(0, 6)}`, 'x', `Test ${role}`, role]
  );
  return jwt.sign({ id: user.insertId, username: `${role}`, role, full_name: `Test ${role}`, shop_id: shopId }, process.env.JWT_SECRET, { expiresIn: '1h' });
}

const addItems = (token, items) => request(app).post('/api/supply-orders/items').set(as(token)).send({ items });
const getOrder = (id, token = shop.managerToken) => request(app).get(`/api/supply-orders/${id}`).set(as(token));
const approve = (id, token) => request(app).post(`/api/supply-orders/${id}/approve`).set(as(token)).send({ signature: SIGNATURE });

async function clearOrders(shopId) {
  await pool.query('DELETE FROM supply_order_approvals WHERE shop_id = ?', [shopId]);
  await pool.query('DELETE FROM supply_order_items WHERE shop_id = ?', [shopId]);
  await pool.query('DELETE FROM supply_orders WHERE shop_id = ?', [shopId]);
}

function postEvents(events) {
  const rawBody = JSON.stringify({ events });
  return request(app)
    .post('/api/line/bot4/webhook')
    .set('Content-Type', 'application/json')
    .set('X-Line-Signature', crypto.createHmac('sha256', TEST_SECRET).update(rawBody).digest('base64'))
    .send(rawBody);
}

async function say(groupId, text, messageId) {
  replies.length = 0;
  nextMessageId += 1;
  const res = await postEvents([{
    type: 'message',
    replyToken: 'reply-token',
    source: { type: 'group', groupId, userId: 'Uorderer' },
    message: { type: 'text', id: String(messageId || nextMessageId), text },
  }]);
  expect(res.status).toBe(200);
  return replies[0];
}

beforeAll(async () => {
  shop = await createShop();
  other = await createShop();
  managerB = await userToken(shop.shopId, 'manager');
  accountantToken = await userToken(shop.shopId, 'accountant');
  stockmanToken = await userToken(shop.shopId, 'stockman');
});

beforeEach(async () => {
  await clearOrders(shop.shopId);
  await clearOrders(other.shopId);
  replies = [];
  jest.spyOn(global, 'fetch').mockImplementation(async (url, options) => {
    const target = String(url);
    if (target.includes('/member/')) return { ok: true, json: async () => ({ displayName: 'น้องเอ' }) };
    if (target.includes('api.line.me')) replies.push(JSON.parse(options.body).messages[0].text);
    return { ok: true, text: async () => '' };
  });
});

afterEach(() => { jest.restoreAllMocks(); });

afterAll(async () => {
  await clearOrders(shop.shopId);
  await clearOrders(other.shopId);
  await dropShop(shop.shopId);
  await dropShop(other.shopId);
  await pool.end();
});

describe('reading a LINE order', () => {
  test('name, quantity, unit and price per unit; sizes in the name; lines without a price are not read', () => {
    const parsed = parseOrderMessage('สั่งของใช้\n1. กระดาษชำระ 2 แพ็ค 120\nถุงขยะ 30x40 2 แพ็ค @45\nน้ำยา 1 แกลลอน 1,250\nถุงมือ 5 โหล');
    expect(parsed.items).toEqual([
      { name: 'กระดาษชำระ', qty: 2, unit: 'แพ็ค', unit_price: 120 },
      { name: 'ถุงขยะ 30x40', qty: 2, unit: 'แพ็ค', unit_price: 45 },
      { name: 'น้ำยา', qty: 1, unit: 'แกลลอน', unit_price: 1250 },
    ]);
    expect(parsed.badLines).toEqual(['ถุงมือ 5 โหล']);
    expect(parseOrderMessage('สวัสดีครับ')).toBeNull();
  });
});

describe('ordering on the web', () => {
  test('anyone orders; a day\'s orders go on one PO; every line needs a price', async () => {
    const first = await addItems(shop.token, [{ name: 'กระดาษชำระ', qty: 2, unit: 'แพ็ค', unit_price: 120 }]);
    expect(first.status).toBe(201);
    expect(first.body.data.created).toBe(true);
    expect(first.body.data.po_no).toMatch(/^PO\d{6}001$/);

    for (const token of [accountantToken, stockmanToken]) {
      const res = await addItems(token, [{ name: 'ปากกา', qty: 3, unit: 'ด้าม', unit_price: 15 }]);
      expect(res.status).toBe(201);
      expect(res.body.data.id).toBe(first.body.data.id);
    }

    const noPrice = await addItems(shop.token, [{ name: 'ถุงมือ', qty: 5, unit: 'โหล' }]);
    expect(noPrice.status).toBe(400);

    const order = await getOrder(first.body.data.id);
    expect(order.body.data.items).toHaveLength(3);
    expect(order.body.data.total).toBe(240 + 45 + 45);
    expect(order.body.data.status).toBe('pending');
  });

  test('another branch does not see the PO', async () => {
    const res = await addItems(shop.token, [{ name: 'กระดาษ', qty: 1, unit_price: 10 }]);
    expect((await getOrder(res.body.data.id, other.managerToken)).status).toBe(404);
    const list = await request(app).get('/api/supply-orders').set(as(other.managerToken));
    expect(list.body.data).toHaveLength(0);
  });
});

describe('signing', () => {
  test('only managers and up sign; 2 different people approve it', async () => {
    const { body } = await addItems(shop.token, [{ name: 'น้ำยาล้างจาน', qty: 1, unit: 'แกลลอน', unit_price: 250 }]);
    const id = body.data.id;

    expect((await approve(id, shop.token)).status).toBe(403); // office
    expect((await approve(id, accountantToken)).status).toBe(403);
    expect((await request(app).post(`/api/supply-orders/${id}/approve`).set(as(shop.managerToken)).send({})).status).toBe(400);

    const one = await approve(id, shop.managerToken);
    expect(one.status).toBe(200);
    expect(one.body.data).toEqual({ signed_count: 1, status: 'pending' });
    expect((await approve(id, shop.managerToken)).status).toBe(409); // the same person again

    const two = await approve(id, managerB);
    expect(two.body.data).toEqual({ signed_count: 2, status: 'approved' });
    const order = await getOrder(id);
    expect(order.body.data.approvals.map((a) => a.signature)).toEqual([SIGNATURE, SIGNATURE]);
  });

  test('an order after the first signature opens a new PO, and a signed PO cannot be changed until it is reopened', async () => {
    const first = await addItems(shop.token, [{ name: 'กระดาษชำระ', qty: 2, unit_price: 120 }]);
    const id = first.body.data.id;
    await approve(id, shop.managerToken);

    const later = await addItems(shop.token, [{ name: 'ปากกา', qty: 1, unit_price: 15 }]);
    expect(later.body.data.created).toBe(true);
    expect(later.body.data.id).not.toBe(id);
    expect(later.body.data.po_no).toMatch(/002$/);

    const order = await getOrder(id);
    const itemId = order.body.data.items[0].id;
    const edit = (token) => request(app).patch(`/api/supply-orders/${id}/items/${itemId}`).set(as(token))
      .send({ name: 'กระดาษชำระ', qty: 3, unit: 'แพ็ค', unit_price: 120 });
    expect((await edit(shop.managerToken)).status).toBe(409);

    expect((await request(app).post(`/api/supply-orders/${id}/reopen`).set(as(shop.managerToken))).status).toBe(200);
    expect((await edit(shop.token)).status).toBe(403); // office may order but not change a line
    expect((await edit(shop.managerToken)).status).toBe(200);
    const reopened = await getOrder(id);
    expect(reopened.body.data.approvals).toHaveLength(0);
    expect(reopened.body.data.total).toBe(360);
  });

  test('ordered only after approval, then received; rejecting needs a reason and keeps the PO', async () => {
    const { body } = await addItems(shop.token, [{ name: 'ถุงขยะ', qty: 2, unit_price: 45 }]);
    const id = body.data.id;
    const step = (name, payload) => request(app).post(`/api/supply-orders/${id}/${name}`).set(as(shop.managerToken)).send(payload || {});

    expect((await step('ordered')).status).toBe(409);
    await approve(id, shop.managerToken);
    await approve(id, managerB);
    expect((await step('received')).status).toBe(409);
    expect((await step('ordered')).status).toBe(200);
    expect((await step('received')).status).toBe(200);
    expect((await getOrder(id)).body.data.status).toBe('received');

    const next = await addItems(shop.token, [{ name: 'แชมพู', qty: 1, unit_price: 99 }]);
    const reject = (payload) => request(app).post(`/api/supply-orders/${next.body.data.id}/reject`).set(as(shop.managerToken)).send(payload);
    expect((await reject({})).status).toBe(400);
    expect((await reject({ reason: 'ยังมีของเหลือ' })).status).toBe(200);
    const rejected = await getOrder(next.body.data.id);
    expect(rejected.body.data.status).toBe('rejected');
    expect(rejected.body.data.reject_reason).toBe('ยังมีของเหลือ');
  });

  test('the menu count shows POs this manager has not signed yet', async () => {
    const { body } = await addItems(shop.token, [{ name: 'กระดาษ', qty: 1, unit_price: 10 }]);
    const count = async (token) => (await request(app).get('/api/supply-orders/pending-count').set(as(token))).body.data.count;
    expect(await count(shop.managerToken)).toBe(1);
    await approve(body.data.id, shop.managerToken);
    expect(await count(shop.managerToken)).toBe(0);
    expect(await count(managerB)).toBe(1);
    expect(await count(shop.token)).toBe(0);
  });
});

describe('LINE bot 4', () => {
  test('a group that is not bound is told so; a bound group orders, a bad line saves nothing', async () => {
    const groupId = `Cbot4${Date.now()}`;
    expect(await say(groupId, 'สั่งของ\nกระดาษชำระ 2 แพ็ค 120')).toContain('ยังไม่ได้ผูก');
    expect(await say(groupId, 'คุยกันเฉย ๆ')).toBeUndefined();

    const code = (await request(app).post('/api/settings/line/bot4-bind-code').set(as(shop.managerToken))).body.data.code;
    expect(await say(groupId, `ผูกกลุ่มสั่งของ ${code}`)).toContain('ผูกกลุ่มนี้กับสาขา');

    const bad = await say(groupId, 'สั่งของ\nกระดาษชำระ 2 แพ็ค 120\nถุงมือ 5 โหล');
    expect(bad).toContain('ถุงมือ 5 โหล');
    const [[none]] = await pool.query('SELECT COUNT(*) AS n FROM supply_order_items WHERE shop_id = ?', [shop.shopId]);
    expect(none.n).toBe(0);

    const dupId = `dup-${Date.now()}`;
    const ok = await say(groupId, 'สั่งของ\nกระดาษชำระ 2 แพ็ค 120\nปากกา 3 ด้าม 15', dupId);
    expect(ok).toContain('รับรายการแล้ว');
    expect(ok).toContain('285');
    expect(await say(groupId, 'สั่งของ\nกระดาษชำระ 2 แพ็ค 120\nปากกา 3 ด้าม 15', dupId)).toBeUndefined(); // LINE sent it again

    const [rows] = await pool.query('SELECT name, requested_by, source FROM supply_order_items WHERE shop_id = ? ORDER BY id', [shop.shopId]);
    expect(rows).toEqual([
      { name: 'กระดาษชำระ', requested_by: 'น้องเอ', source: 'line' },
      { name: 'ปากกา', requested_by: 'น้องเอ', source: 'line' },
    ]);
    expect(await say(groupId, 'สถานะ PO')).toContain('รออนุมัติ');

    await request(app).delete('/api/settings/line/bot4-group').set(as(shop.managerToken));
  });
});
