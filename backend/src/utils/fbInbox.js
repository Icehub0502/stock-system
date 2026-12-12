// Facebook page inbox (Beta, dev only): saving webhook messages, reading appointment drafts out of the chat, the
// on/off switch. Tables: db/fbInboxSchema.js. Routes: routes/fbWebhook.routes.js, routes/fbInbox.routes.js.
// Nothing here logs a token, a secret or the text of a chat.
const pool = require('../db/pool');
const { extractBooking } = require('./fbBookingExtract');
const { fetchProfileName } = require('./fbGraph');
const { emitFbInboxEvent } = require('../realtime');

const FLAG_KEY = 'fb_inbox_beta';
const REPLY_WINDOW_MS = 24 * 3600 * 1000;
const DRAFT_LOOKBACK_MS = 48 * 3600 * 1000;

// 'YYYY-MM-DD HH:MM:SS' in UTC — every fb_* time is written this way (see fbInboxSchema.js)
function utcString(ms = Date.now()) {
  return new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
}

function utcMs(dbValue) {
  if (!dbValue) return null;
  return Date.parse(`${String(dbValue).replace(' ', 'T')}Z`);
}

// MySQL returns JSON columns parsed, MariaDB as text
function parseJson(value, fallback = null) {
  if (value === null || value === undefined) return fallback;
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch (err) { return fallback; }
}

function replyWindow(lastCustomerMessageAt, now = Date.now()) {
  const last = utcMs(lastCustomerMessageAt);
  if (!last) return { open: false, remaining_seconds: 0 };
  const remaining = Math.floor((last + REPLY_WINDOW_MS - now) / 1000);
  return { open: remaining > 0, remaining_seconds: Math.max(0, remaining) };
}

function emitInbox(event, shopId, payload) {
  emitFbInboxEvent(event, shopId, payload);
}

async function isEnabled(shopId) {
  const [rows] = await pool.query('SELECT value FROM app_settings WHERE shop_id = ? AND `key` = ? LIMIT 1', [shopId, FLAG_KEY]);
  return rows[0]?.value === '1';
}

async function setEnabled(shopId, enabled) {
  await pool.query(
    'INSERT INTO app_settings (shop_id, `key`, value) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE value = VALUES(value)',
    [shopId, FLAG_KEY, enabled ? '1' : '0']
  );
}

// Which shop a page belongs to. Beta: one page, set in .env (FB_PAGE_ID → FB_PAGE_SHOP_ID); it is written to
// fb_pages the first time a message arrives while the switch is on, so more pages can be added later as rows.
async function resolvePageShop(pageId) {
  if (!pageId) return null;
  const [rows] = await pool.query('SELECT shop_id, is_active FROM fb_pages WHERE page_id = ? LIMIT 1', [String(pageId)]);
  if (rows.length > 0) return rows[0].is_active ? rows[0].shop_id : null;
  if (!process.env.FB_PAGE_ID || String(pageId) !== String(process.env.FB_PAGE_ID)) return null;
  const shopId = Number(process.env.FB_PAGE_SHOP_ID) || 1;
  if (!(await isEnabled(shopId))) return shopId; // the caller checks the switch again and stops; nothing is written
  await pool.query('INSERT IGNORE INTO fb_pages (page_id, shop_id, is_active) VALUES (?, ?, 1)', [String(pageId), shopId]);
  return shopId;
}

function attachmentList(message) {
  if (!Array.isArray(message.attachments)) return null;
  const list = message.attachments.map((a) => ({ type: String(a.type || 'file').slice(0, 20), url: a.payload?.url || null }));
  return list.length > 0 ? list : null;
}

const ATTACHMENT_LABELS = { image: '[รูปภาพ]', video: '[วิดีโอ]', audio: '[เสียง]', file: '[ไฟล์]', sticker: '[สติกเกอร์]', location: '[ตำแหน่ง]' };

function previewText(text, attachments) {
  if (text) return text.replace(/\s+/g, ' ').slice(0, 200);
  const first = attachments?.[0]?.type;
  return ATTACHMENT_LABELS[first] || '[ไฟล์แนบ]';
}

// Find or create the conversation row; returns its id
async function conversationId(conn, { shopId, pageId, psid, now }) {
  const [r] = await conn.query(
    `INSERT INTO fb_conversations (shop_id, page_id, psid, created_at) VALUES (?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE id = LAST_INSERT_ID(id)`,
    [shopId, pageId, psid, utcString(now)]
  );
  return r.insertId;
}

const draftTimers = new Map();

// The customer often sends several short messages in a row: read the chat once it has been quiet for a while
function scheduleDraftRefresh(shopId, convId) {
  const delay = Number(process.env.FB_DRAFT_DEBOUNCE_MS) || 30_000;
  clearTimeout(draftTimers.get(convId));
  const timer = setTimeout(() => {
    draftTimers.delete(convId);
    refreshDraft(shopId, convId).catch((err) => console.error(`[fb-inbox] draft refresh failed: ${err.code || err.name}`));
  }, delay);
  if (timer.unref) timer.unref();
  draftTimers.set(convId, timer);
}

// One messaging event from the webhook. Returns what happened (for tests): 'saved' | 'duplicate' | 'ignored' | 'off'.
async function recordMessagingEvent(event, { scheduleDraft = scheduleDraftRefresh, now = Date.now() } = {}) {
  const message = event?.message;
  if (!message || !message.mid || message.is_deleted) return 'ignored';
  const isEcho = Boolean(message.is_echo);
  const pageId = String(isEcho ? event.sender?.id : event.recipient?.id || '');
  const psid = String(isEcho ? event.recipient?.id : event.sender?.id || '');
  if (!pageId || !psid) return 'ignored';

  const shopId = await resolvePageShop(pageId);
  if (!shopId) return 'ignored';
  if (!(await isEnabled(shopId))) return 'off';

  const text = typeof message.text === 'string' ? message.text.slice(0, 5000) : null;
  const attachments = attachmentList(message);
  const sentAt = utcString(Number(event.timestamp) || now);
  const direction = isEcho ? 'out' : 'in';

  const conn = await pool.getConnection();
  let convId;
  try {
    await conn.beginTransaction();
    convId = await conversationId(conn, { shopId, pageId, psid, now });
    const [ins] = await conn.query(
      `INSERT IGNORE INTO fb_messages (shop_id, conversation_id, mid, direction, text, attachments, sent_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [shopId, convId, String(message.mid).slice(0, 191), direction, text, attachments ? JSON.stringify(attachments) : null, sentAt]
    );
    if (ins.affectedRows === 0) {
      await conn.commit();
      return 'duplicate'; // Meta retried, or this is the echo of a reply we sent and saved already
    }
    await conn.query(
      `UPDATE fb_conversations
         SET last_message_at = ?, last_message_text = ?${direction === 'in' ? ', last_customer_message_at = ?, unread_count = unread_count + 1' : ''}
       WHERE id = ? AND shop_id = ?`,
      direction === 'in'
        ? [sentAt, previewText(text, attachments), sentAt, convId, shopId]
        : [sentAt, previewText(text, attachments), convId, shopId]
    );
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }

  emitInbox('fbinbox:message', shopId, { conversationId: convId });
  if (direction === 'in') {
    fillDisplayName(shopId, convId, psid).catch(() => {});
    if (text) scheduleDraft(shopId, convId);
  }
  return 'saved';
}

async function fillDisplayName(shopId, convId, psid) {
  const [rows] = await pool.query('SELECT display_name FROM fb_conversations WHERE id = ? AND shop_id = ?', [convId, shopId]);
  if (!rows[0] || rows[0].display_name) return;
  const name = await fetchProfileName(psid);
  if (!name) return;
  await pool.query('UPDATE fb_conversations SET display_name = ? WHERE id = ? AND shop_id = ? AND display_name IS NULL', [name, convId, shopId]);
  emitInbox('fbinbox:message', shopId, { conversationId: convId });
}

// Read the customer's recent messages again and create / update the conversation's pending draft.
// Messages already used by a confirmed or dismissed draft are skipped, so "ขอบคุณครับ" after a booking does not
// bring the same booking back. Returns the draft id, or null when the chat holds nothing about a booking.
// reuseDismissed: a person asked to read the chat again, so messages of a draft they dismissed count again;
// messages that already made an appointment never do (no double booking)
async function refreshDraft(shopId, convId, { ai, now = Date.now(), reuseDismissed = false } = {}) {
  const [closed] = await pool.query(
    `SELECT source_message_ids FROM fb_booking_drafts
     WHERE shop_id = ? AND conversation_id = ? AND status ${reuseDismissed ? "= 'confirmed'" : "<> 'pending'"}
     ORDER BY id DESC LIMIT 1`,
    [shopId, convId]
  );
  const usedIds = parseJson(closed[0]?.source_message_ids, []);
  const afterId = Array.isArray(usedIds) && usedIds.length > 0 ? Math.max(...usedIds.map(Number)) : 0;

  const [rows] = await pool.query(
    `SELECT id, text, sent_at FROM fb_messages
     WHERE shop_id = ? AND conversation_id = ? AND direction = 'in' AND text IS NOT NULL AND id > ? AND sent_at >= ?
     ORDER BY id`,
    [shopId, convId, afterId, utcString(now - DRAFT_LOOKBACK_MS)]
  );
  if (rows.length === 0) return null;

  const messages = rows.map((r) => ({ text: r.text, sentAtMs: utcMs(r.sent_at) }));
  const found = await extractBooking(messages, ai ? { ai } : {});
  if (!found.hasAny) return null;

  let vehicle = null;
  if (found.plate) {
    const [v] = await pool.query(
      'SELECT id, customer_id FROM vehicles WHERE shop_id = ? AND license_plate = ? ORDER BY id DESC LIMIT 1',
      [shopId, found.plate]
    );
    vehicle = v[0] || null;
  }

  const values = [
    found.customer_name, found.phone, found.vehicle_brand, found.vehicle_model, found.plate, found.plate_province,
    found.appointment_date, found.appointment_time, JSON.stringify(found.missing_fields),
    JSON.stringify(rows.map((r) => Number(r.id))), utcString(now),
  ];
  const conn = await pool.getConnection();
  let draftId;
  try {
    await conn.beginTransaction();
    const [pending] = await conn.query(
      "SELECT id FROM fb_booking_drafts WHERE shop_id = ? AND conversation_id = ? AND status = 'pending' ORDER BY id DESC LIMIT 1 FOR UPDATE",
      [shopId, convId]
    );
    if (pending.length > 0) {
      draftId = pending[0].id;
      await conn.query(
        `UPDATE fb_booking_drafts SET customer_name = ?, phone = ?, vehicle_brand = ?, vehicle_model = ?, plate = ?, plate_province = ?,
           appointment_date = ?, appointment_time = ?, missing_fields = ?, source_message_ids = ?, updated_at = ?
         WHERE id = ? AND shop_id = ?`,
        [...values, draftId, shopId]
      );
    } else {
      const [ins] = await conn.query(
        `INSERT INTO fb_booking_drafts (customer_name, phone, vehicle_brand, vehicle_model, plate, plate_province, appointment_date,
           appointment_time, missing_fields, source_message_ids, updated_at, created_at, shop_id, conversation_id, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
        [...values, utcString(now), shopId, convId]
      );
      draftId = ins.insertId;
    }
    if (vehicle) {
      await conn.query('UPDATE fb_conversations SET customer_id = ?, vehicle_id = ? WHERE id = ? AND shop_id = ?', [vehicle.customer_id, vehicle.id, convId, shopId]);
    }
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
  emitInbox('fbinbox:draft', shopId, { conversationId: convId, draftId });
  return draftId;
}

module.exports = {
  FLAG_KEY, isEnabled, setEnabled, resolvePageShop, recordMessagingEvent, refreshDraft, scheduleDraftRefresh,
  replyWindow, utcString, utcMs, parseJson, emitInbox,
};
