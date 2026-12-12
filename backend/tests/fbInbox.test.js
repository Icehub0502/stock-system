// Facebook page inbox (Beta, dev only): Meta's webhook, the inbox routes, appointment drafts and confirming them.
// No real call leaves the machine: Graph API is a mocked fetch, Claude is a mock function (and its key is removed).
delete process.env.ANTHROPIC_API_KEY;
const crypto = require('crypto');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { createApp } = require('../src/app');
const pool = require('../src/db/pool');
const { processBody } = require('../src/routes/fbWebhook.routes');
const { refreshDraft, utcString } = require('../src/utils/fbInbox');
const { bkkDate, addDays } = require('../src/utils/fbBookingExtract');
const { getDevToken, getOfficeToken, getManagerToken, createShop, dropShop, cleanupCustomer } = require('./helpers');

const TAG = Date.now().toString(36).slice(-6);
const PAGE = `PAGE${TAG}`;
const SECRET = 'test-app-secret';
process.env.FB_APP_SECRET = SECRET;
process.env.FB_VERIFY_TOKEN = 'verify-token-123';
process.env.FB_PAGE_ID = PAGE;
process.env.FB_PAGE_SHOP_ID = '1';
process.env.FB_PAGE_ACCESS_TOKEN = 'test-page-token';

const app = createApp();
const as = (token) => ({ Authorization: `Bearer ${token}` });
const sign = (raw) => `sha256=${crypto.createHmac('sha256', SECRET).update(raw).digest('hex')}`;
const noDraft = () => {};
const TODAY = bkkDate();
const IN3 = addDays(TODAY, 3);
const IN3_SLASH = `${Number(IN3.slice(8, 10))}/${Number(IN3.slice(5, 7))}/${IN3.slice(0, 4)}`;
// a plate no other test uses: 9 + two rare letters + 4 random digits
const PLATE = `9ฮฬ${1000 + Math.floor(Math.random() * 8999)}`;

let seq = 0;
function inbound(psid, text, extra = {}) {
  seq += 1;
  return {
    sender: { id: psid }, recipient: { id: PAGE }, timestamp: Date.now(),
    message: { mid: `m_${TAG}_${seq}`, text, ...extra },
  };
}
function echo(psid, text, mid) {
  return { sender: { id: PAGE }, recipient: { id: psid }, timestamp: Date.now(), message: { mid, text, is_echo: true } };
}
const body = (...events) => ({ object: 'page', entry: [{ id: PAGE, time: Date.now(), messaging: events }] });

let dev;
let office;
let manager;
let devB;
let shopB;
let oldFlag;
let fixture; // a car the shop already knows, with PLATE
const customerIds = [];

async function flag(value) {
  await pool.query("INSERT INTO app_settings (shop_id, `key`, value) VALUES (1, 'fb_inbox_beta', ?) ON DUPLICATE KEY UPDATE value = VALUES(value)", [value]);
}
async function conv(psid) {
  const [rows] = await pool.query('SELECT * FROM fb_conversations WHERE shop_id = 1 AND page_id = ? AND psid = ?', [PAGE, psid]);
  return rows[0];
}
async function pendingDraft(convId) {
  const [rows] = await pool.query("SELECT * FROM fb_booking_drafts WHERE shop_id = 1 AND conversation_id = ? AND status = 'pending'", [convId]);
  return rows[0];
}

let fetchSpy;
beforeAll(async () => {
  dev = await getDevToken();
  office = await getOfficeToken();
  manager = await getManagerToken();
  shopB = await createShop();
  const [[devUser]] = await pool.query("SELECT id FROM users WHERE username = 'devtest' LIMIT 1");
  devB = jwt.sign({ id: devUser.id, username: 'devtest', role: 'dev', shop_id: shopB.shopId }, process.env.JWT_SECRET, { expiresIn: '1h' });
  const [[f]] = await pool.query("SELECT value FROM app_settings WHERE shop_id = 1 AND `key` = 'fb_inbox_beta'").then(([r]) => [r]).catch(() => [[]]);
  oldFlag = f ? f.value : null;
  const [c] = await pool.query("INSERT INTO customers (shop_id, customer_code, customer_name) VALUES (1, ?, 'ลูกค้าเก่า FB')", [`FB${TAG}`]);
  const [v] = await pool.query("INSERT INTO vehicles (shop_id, customer_id, brand, model, license_plate, mileage) VALUES (1, ?, 'Toyota', 'Vios', ?, 0)", [c.insertId, PLATE]);
  fixture = { customerId: c.insertId, vehicleId: v.insertId };
  customerIds.push(c.insertId);
  fetchSpy = jest.spyOn(global, 'fetch');
});

afterEach(() => fetchSpy.mockReset());

afterAll(async () => {
  fetchSpy.mockRestore();
  const [convs] = await pool.query('SELECT id FROM fb_conversations WHERE page_id = ?', [PAGE]);
  const ids = convs.map((r) => r.id);
  if (ids.length > 0) {
    const [qs] = await pool.query('SELECT DISTINCT quotation_id FROM fb_booking_drafts WHERE conversation_id IN (?) AND quotation_id IS NOT NULL', [ids]);
    const [cs] = await pool.query('SELECT DISTINCT customer_id FROM quotations WHERE id IN (?)', [qs.length ? qs.map((q) => q.quotation_id) : [0]]);
    cs.forEach((r) => { if (!customerIds.includes(r.customer_id)) customerIds.push(r.customer_id); });
    await pool.query('DELETE FROM fb_booking_drafts WHERE conversation_id IN (?)', [ids]);
    await pool.query('DELETE FROM fb_messages WHERE conversation_id IN (?)', [ids]);
    await pool.query('DELETE FROM fb_conversations WHERE id IN (?)', [ids]);
  }
  await pool.query('DELETE FROM fb_pages WHERE page_id = ?', [PAGE]);
  for (const id of customerIds) await cleanupCustomer(id);
  if (oldFlag === null) await pool.query("DELETE FROM app_settings WHERE shop_id = 1 AND `key` = 'fb_inbox_beta'");
  else await flag(oldFlag);
  await dropShop(shopB.shopId);
  await pool.end();
});

describe('webhook', () => {
  test('GET: Meta subscription check', async () => {
    const ok = await request(app).get('/api/webhooks/facebook')
      .query({ 'hub.mode': 'subscribe', 'hub.verify_token': 'verify-token-123', 'hub.challenge': 'CH123' });
    expect(ok.status).toBe(200);
    expect(ok.text).toBe('CH123');
    const bad = await request(app).get('/api/webhooks/facebook')
      .query({ 'hub.mode': 'subscribe', 'hub.verify_token': 'wrong', 'hub.challenge': 'CH123' });
    expect(bad.status).toBe(403);
  });

  test('POST: wrong or missing signature → 401, nothing saved', async () => {
    const raw = JSON.stringify(body(inbound(`psid-sig-${TAG}`, 'สวัสดี')));
    const noSig = await request(app).post('/api/webhooks/facebook').set('Content-Type', 'application/json').send(raw);
    expect(noSig.status).toBe(401);
    const badSig = await request(app).post('/api/webhooks/facebook').set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', 'sha256=deadbeef').send(raw);
    expect(badSig.status).toBe(401);
    expect(await conv(`psid-sig-${TAG}`)).toBeUndefined();
  });

  test('switch off: 200 but nothing is saved', async () => {
    await flag('0');
    const raw = JSON.stringify(body(inbound(`psid-off-${TAG}`, 'สวัสดี')));
    const res = await request(app).post('/api/webhooks/facebook').set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', sign(raw)).send(raw);
    expect(res.status).toBe(200);
    await new Promise((r) => setTimeout(r, 300));
    expect(await conv(`psid-off-${TAG}`)).toBeUndefined();
    const [pages] = await pool.query('SELECT page_id FROM fb_pages WHERE page_id = ?', [PAGE]);
    expect(pages).toHaveLength(0);
  });

  test('switch on: signed POST answers 200 and saves the message', async () => {
    await flag('1');
    fetchSpy.mockResolvedValue(new Response(JSON.stringify({ name: 'Somchai FB' }), { status: 200 }));
    const raw = JSON.stringify(body(inbound(`psid-http-${TAG}`, 'สวัสดีครับ')));
    const res = await request(app).post('/api/webhooks/facebook').set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', sign(raw)).send(raw);
    expect(res.status).toBe(200);
    let c;
    for (let i = 0; i < 20 && !c?.display_name; i += 1) {
      await new Promise((r) => setTimeout(r, 100));
      c = await conv(`psid-http-${TAG}`);
    }
    expect(c).toMatchObject({ unread_count: 1, display_name: 'Somchai FB', last_message_text: 'สวัสดีครับ' });
    // the page token goes to Graph, never anywhere else
    expect(String(fetchSpy.mock.calls[0][0])).toMatch(/^https:\/\/graph\.facebook\.com\//);
  });

  test('a retried message is stored once; echoes are the shop side; attachments kept as type + url', async () => {
    await flag('1');
    const psid = `psid-dup-${TAG}`;
    const draftCalls = [];
    const first = inbound(psid, 'ขอนัดหน่อยครับ');
    expect(await processBody(body(first), { scheduleDraft: (s, c) => draftCalls.push(c) })).toEqual(['saved']);
    expect(await processBody(body(first), { scheduleDraft: noDraft })).toEqual(['duplicate']);
    expect(await processBody(body(echo(psid, 'ได้ครับ', `m_${TAG}_echo1`)), { scheduleDraft: noDraft })).toEqual(['saved']);
    const pic = inbound(psid, undefined, { attachments: [{ type: 'image', payload: { url: 'https://example.invalid/p.jpg' } }] });
    expect(await processBody(body(pic), { scheduleDraft: noDraft })).toEqual(['saved']);
    const c = await conv(psid);
    const [msgs] = await pool.query('SELECT direction, text, attachments FROM fb_messages WHERE shop_id = 1 AND conversation_id = ? ORDER BY id', [c.id]);
    expect(msgs.map((m) => m.direction)).toEqual(['in', 'out', 'in']);
    const att = typeof msgs[2].attachments === 'string' ? JSON.parse(msgs[2].attachments) : msgs[2].attachments;
    expect(att).toEqual([{ type: 'image', url: 'https://example.invalid/p.jpg' }]);
    expect(c.unread_count).toBe(2);
    expect(c.last_message_text).toBe('[รูปภาพ]');
    expect(draftCalls).toEqual([c.id]); // only a customer text message asks for a draft
  });

  test('other pages and other objects are ignored', async () => {
    const other = { sender: { id: 'x' }, recipient: { id: 'NOT_OUR_PAGE' }, timestamp: Date.now(), message: { mid: `m_${TAG}_other`, text: 'hi' } };
    expect(await processBody(body(other), { scheduleDraft: noDraft })).toEqual(['ignored']);
    expect(await processBody({ object: 'instagram', entry: [] })).toEqual([]);
  });
});

describe('appointment drafts', () => {
  test('a booking chat makes a pending draft; a known plate links the old customer', async () => {
    await flag('1');
    const psid = `psid-book-${TAG}`;
    await processBody(body(
      inbound(psid, `จะเข้าไปเปลี่ยนโช๊ค ${IN3_SLASH} รถ vios ทะเบียน ${PLATE.slice(0, 3)} ${PLATE.slice(3)}`),
      inbound(psid, 'ชื่อสมชายครับ'),
    ), { scheduleDraft: noDraft });
    const c = await conv(psid);
    const ai = jest.fn(async () => null);
    const draftId = await refreshDraft(1, c.id, { ai });
    expect(draftId).toBeTruthy();
    const d = await pendingDraft(c.id);
    expect(d).toMatchObject({ customer_name: 'สมชาย', vehicle_model: 'vios', plate: PLATE, appointment_date: IN3 });
    const after = await conv(psid);
    expect(after).toMatchObject({ customer_id: fixture.customerId, vehicle_id: fixture.vehicleId });
    // a second pass updates the same draft, it does not add another one
    await processBody(body(inbound(psid, 'ขอเป็นบ่ายสองนะครับ')), { scheduleDraft: noDraft });
    expect(await refreshDraft(1, c.id, { ai })).toBe(draftId);
    expect((await pendingDraft(c.id)).appointment_time).toBe('14:00');
  });

  test('a price question makes no draft', async () => {
    const psid = `psid-price-${TAG}`;
    await processBody(body(inbound(psid, 'ราคาเปลี่ยนลูกหมากเท่าไหร่ครับ')), { scheduleDraft: noDraft });
    const c = await conv(psid);
    const ai = async () => ({ customer_name: null, vehicle_brand: null, vehicle_model: null, plate: null, plate_province: null, appointment_date: null, appointment_time: null, confidence: 'low' });
    expect(await refreshDraft(1, c.id, { ai })).toBeNull();
    expect(await pendingDraft(c.id)).toBeUndefined();
  });
});

describe('inbox routes (dev only)', () => {
  test('other roles get 403', async () => {
    for (const token of [office, manager]) {
      const res = await request(app).get('/api/dev/fb-inbox/conversations').set(as(token));
      expect(res.status).toBe(403);
    }
    expect((await request(app).get('/api/dev/fb-inbox/conversations')).status).toBe(401);
  });

  test('list + detail: draft badge, messages, matched car', async () => {
    const c = await conv(`psid-book-${TAG}`);
    const list = await request(app).get('/api/dev/fb-inbox/conversations').set(as(dev));
    expect(list.status).toBe(200);
    const row = list.body.data.find((r) => r.id === c.id);
    expect(row).toMatchObject({ has_pending_draft: true, is_existing_customer: true });
    expect(row.reply_window.open).toBe(true);
    const detail = await request(app).get(`/api/dev/fb-inbox/conversations/${c.id}`).set(as(dev));
    expect(detail.status).toBe(200);
    expect(detail.body.messages.length).toBe(3);
    expect(detail.body.draft).toMatchObject({ plate: PLATE, appointment_date: IN3 });
    expect(detail.body.matched_vehicle).toMatchObject({ id: fixture.vehicleId, customer_name: 'ลูกค้าเก่า FB' });
    const read = await request(app).post(`/api/dev/fb-inbox/conversations/${c.id}/read`).set(as(dev));
    expect(read.status).toBe(200);
    expect((await conv(`psid-book-${TAG}`)).unread_count).toBe(0);
  });

  test('another shop cannot see this shop\'s chats', async () => {
    const c = await conv(`psid-book-${TAG}`);
    const res = await request(app).get(`/api/dev/fb-inbox/conversations/${c.id}`).set(as(devB));
    expect(res.status).toBe(404);
    const list = await request(app).get('/api/dev/fb-inbox/conversations').set(as(devB));
    expect(list.body.data.find((r) => r.id === c.id)).toBeUndefined();
  });

  test('settings switch', async () => {
    const off = await request(app).put('/api/dev/fb-inbox/settings').set(as(dev)).send({ enabled: false });
    expect(off.body).toEqual({ enabled: false });
    expect((await request(app).get('/api/dev/fb-inbox/settings').set(as(dev))).body).toEqual({ enabled: false });
    expect((await request(app).put('/api/dev/fb-inbox/settings').set(as(dev)).send({ enabled: 'yes' })).status).toBe(400);
    await request(app).put('/api/dev/fb-inbox/settings').set(as(dev)).send({ enabled: true });
  });
});

describe('reply', () => {
  test('input checks', async () => {
    const c = await conv(`psid-book-${TAG}`);
    const url = `/api/dev/fb-inbox/conversations/${c.id}/reply`;
    expect((await request(app).post(url).set(as(dev)).send({ text: '   ' })).status).toBe(400);
    expect((await request(app).post(url).set(as(dev)).send({ text: 'ก'.repeat(2001) })).status).toBe(400);
    expect((await request(app).post(url).set(as(dev)).send({})).status).toBe(400);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test('sends with RESPONSE, saves who sent it, and the echo does not make a second row', async () => {
    const psid = `psid-book-${TAG}`;
    const c = await conv(psid);
    fetchSpy.mockResolvedValue(new Response(JSON.stringify({ recipient_id: psid, message_id: `m_${TAG}_out1` }), { status: 200 }));
    const res = await request(app).post(`/api/dev/fb-inbox/conversations/${c.id}/reply`).set(as(dev)).send({ text: 'ยืนยันนัดครับ' });
    expect(res.status).toBe(200);
    const [url, init] = fetchSpy.mock.calls[0];
    expect(String(url)).toMatch(/\/me\/messages\?/);
    expect(JSON.parse(init.body)).toEqual({ recipient: { id: psid }, messaging_type: 'RESPONSE', message: { text: 'ยืนยันนัดครับ' } });
    expect(await processBody(body(echo(psid, 'ยืนยันนัดครับ', `m_${TAG}_out1`)), { scheduleDraft: noDraft })).toEqual(['duplicate']);
    const [rows] = await pool.query('SELECT sent_by_user_id FROM fb_messages WHERE shop_id = 1 AND mid = ?', [`m_${TAG}_out1`]);
    expect(rows).toHaveLength(1);
    expect(rows[0].sent_by_user_id).toBeTruthy();
  });

  test('Facebook error → 502 with a readable message', async () => {
    const c = await conv(`psid-book-${TAG}`);
    fetchSpy.mockResolvedValue(new Response(JSON.stringify({ error: { message: 'Invalid OAuth access token.', code: 190 } }), { status: 400 }));
    const res = await request(app).post(`/api/dev/fb-inbox/conversations/${c.id}/reply`).set(as(dev)).send({ text: 'ทดสอบ' });
    expect(res.status).toBe(502);
    expect(res.body.error).toMatch(/ส่งข้อความไม่สำเร็จ/);
    expect(JSON.stringify(res.body)).not.toMatch(/test-page-token/);
  });

  test('more than 24 hours after the customer\'s last message → refused in Thai', async () => {
    const c = await conv(`psid-book-${TAG}`);
    const old = utcString(Date.now() - 25 * 3600 * 1000);
    await pool.query('UPDATE fb_conversations SET last_customer_message_at = ? WHERE id = ? AND shop_id = 1', [old, c.id]);
    const res = await request(app).post(`/api/dev/fb-inbox/conversations/${c.id}/reply`).set(as(dev)).send({ text: 'สวัสดีครับ' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/24 ชั่วโมง/);
    expect(fetchSpy).not.toHaveBeenCalled();
    await pool.query('UPDATE fb_conversations SET last_customer_message_at = ? WHERE id = ? AND shop_id = 1', [utcString(), c.id]);
  });
});

describe('confirm / dismiss', () => {
  test('field checks', async () => {
    const c = await conv(`psid-book-${TAG}`);
    const d = await pendingDraft(c.id);
    const url = `/api/dev/fb-inbox/drafts/${d.id}/confirm`;
    const base = { customer_name: 'สมชาย', vehicle_brand: 'Toyota', vehicle_model: 'Vios', plate: PLATE, appointment_date: IN3 };
    expect((await request(app).post(url).set(as(dev)).send({ ...base, appointment_date: addDays(TODAY, -1) })).status).toBe(400);
    expect((await request(app).post(url).set(as(dev)).send({ ...base, appointment_date: '2026-02-30' })).status).toBe(400);
    expect((await request(app).post(url).set(as(dev)).send({ ...base, plate: '0812345678' })).status).toBe(400);
    expect((await request(app).post(url).set(as(dev)).send({ ...base, appointment_time: '25:00' })).status).toBe(400);
    expect((await request(app).post(url).set(as(dev)).send({ ...base, plate_province: 'ไม่มีจังหวัดนี้' })).status).toBe(400);
    expect((await request(app).post(url).set(as(dev)).send({ ...base, phone: '12345' })).status).toBe(400);
    expect((await request(app).post(url).set(as(office)).send(base)).status).toBe(403);
    expect((await pendingDraft(c.id)).id).toBe(d.id);
  });

  test('known plate: the appointment goes to the old customer and car; a double tap confirms once', async () => {
    const c = await conv(`psid-book-${TAG}`);
    const d = await pendingDraft(c.id);
    const url = `/api/dev/fb-inbox/drafts/${d.id}/confirm`;
    const payload = { customer_name: 'สมชาย', vehicle_brand: 'Toyota', vehicle_model: 'Vios', plate: PLATE, appointment_date: IN3, appointment_time: '14:00' };
    const [a, b] = await Promise.all([
      request(app).post(url).set(as(dev)).send(payload),
      request(app).post(url).set(as(dev)).send(payload),
    ]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    const ok = a.status === 201 ? a : b;
    expect(ok.body).toMatchObject({ customer_id: fixture.customerId, vehicle_id: fixture.vehicleId, is_existing_customer: true });
    const [[q]] = await pool.query('SELECT status, scheduled_date, remark, customer_id, vehicle_id FROM quotations WHERE id = ? AND shop_id = 1', [ok.body.quotation_id]);
    expect(q).toMatchObject({ status: 'scheduled', scheduled_date: IN3, remark: 'นัดจาก Facebook เวลา 14:00 น.' });
    const [[draft]] = await pool.query('SELECT status, quotation_id, confirmed_by FROM fb_booking_drafts WHERE id = ? AND shop_id = 1', [d.id]);
    expect(draft).toMatchObject({ status: 'confirmed', quotation_id: ok.body.quotation_id });
    // the chat now shows the booking it made, so a second admin does not book it again
    const detail = await request(app).get(`/api/dev/fb-inbox/conversations/${c.id}`).set(as(dev));
    expect(detail.body.draft).toBeNull();
    expect(detail.body.last_booking).toMatchObject({
      quotation_id: ok.body.quotation_id, quotation_no: ok.body.quotation_no, appointment_date: IN3, appointment_time: '14:00',
    });
    const list = await request(app).get('/api/dev/fb-inbox/conversations').set(as(dev));
    expect(list.body.data.find((r) => r.id === c.id)).toMatchObject({ has_pending_draft: false, has_booking: true });
    // the same messages do not bring the booking back after it is confirmed
    await processBody(body(inbound(`psid-book-${TAG}`, 'ขอบคุณครับ')), { scheduleDraft: noDraft });
    expect(await refreshDraft(1, c.id, { ai: async () => null })).toBeNull();
  });

  test('new customer: customer (found via Facebook) + car + appointment in one go', async () => {
    const psid = `psid-new-${TAG}`;
    await processBody(body(inbound(psid, `ชื่อ: นิด รุ่น: ฟอร์จูนเนอร์ วันที่: ${IN3_SLASH}`), inbound(psid, 'เบอร์ 081 234 5678')), { scheduleDraft: noDraft });
    const c = await conv(psid);
    const draftId = await refreshDraft(1, c.id, { ai: async () => null });
    const detail = await request(app).get(`/api/dev/fb-inbox/conversations/${c.id}`).set(as(dev));
    expect(detail.body.draft.phone).toBe('081-234-5678');
    const res = await request(app).post(`/api/dev/fb-inbox/drafts/${draftId}/confirm`).set(as(dev)).send({
      customer_name: 'นิด', phone: '0812345678', vehicle_brand: 'Toyota', vehicle_model: 'Fortuner', plate: '', appointment_date: IN3,
    });
    expect(res.status).toBe(201);
    customerIds.push(res.body.customer_id);
    expect(res.body.is_existing_customer).toBe(false);
    const [[cust]] = await pool.query('SELECT customer_name, phone, found_via FROM customers WHERE id = ? AND shop_id = 1', [res.body.customer_id]);
    expect(cust).toEqual({ customer_name: 'นิด', phone: '081-234-5678', found_via: 'facebook' });
    const [[veh]] = await pool.query('SELECT brand, model, license_plate FROM vehicles WHERE id = ? AND shop_id = 1', [res.body.vehicle_id]);
    expect(veh).toEqual({ brand: 'Toyota', model: 'Fortuner', license_plate: null });
  });

  test('a new customer needs a name and a car', async () => {
    const psid = `psid-noname-${TAG}`;
    await processBody(body(inbound(psid, `นัด ${IN3_SLASH} ครับ`)), { scheduleDraft: noDraft });
    const c = await conv(psid);
    const draftId = await refreshDraft(1, c.id, { ai: async () => null });
    const url = `/api/dev/fb-inbox/drafts/${draftId}/confirm`;
    const noName = await request(app).post(url).set(as(dev)).send({ vehicle_brand: 'Honda', vehicle_model: 'Jazz', appointment_date: IN3 });
    expect(noName.status).toBe(400);
    expect(noName.body.error).toMatch(/ชื่อลูกค้า/);
    const noCar = await request(app).post(url).set(as(dev)).send({ customer_name: 'เอ', appointment_date: IN3 });
    expect(noCar.status).toBe(400);
    // dismiss, then dismissing again is refused
    expect((await request(app).post(`/api/dev/fb-inbox/drafts/${draftId}/dismiss`).set(as(dev))).status).toBe(200);
    expect((await request(app).post(`/api/dev/fb-inbox/drafts/${draftId}/dismiss`).set(as(dev))).status).toBe(409);
    // a new message alone does not bring a dismissed booking back; pressing "read again" does
    expect(await refreshDraft(1, c.id, { ai: async () => null })).toBeNull();
    const again = await request(app).post(`/api/dev/fb-inbox/conversations/${c.id}/extract`).set(as(dev));
    expect(again.status).toBe(200);
    expect(again.body.draft_id).toBeTruthy();
    expect((await pendingDraft(c.id)).appointment_date).toBe(IN3);
    await request(app).post(`/api/dev/fb-inbox/drafts/${again.body.draft_id}/dismiss`).set(as(dev));
    expect((await request(app).post(url).set(as(dev)).send({ customer_name: 'เอ', vehicle_brand: 'Honda', vehicle_model: 'Jazz', appointment_date: IN3 })).status).toBe(409);
  });
});
