// Webhook ของบอท 4 "สั่งของใช้ในร้าน" — บอทตัวเดียวใช้ได้ทุกสาขา กลุ่มที่ข้อความเข้ามาเป็นตัวบอกว่าเป็นสาขาไหน
// (utils/lineBot4Groups.js) ใครอยู่ในกลุ่มก็สั่งได้ ไม่จำกัดตำแหน่ง ตอบกลับด้วย reply token อย่างเดียว ไม่มี push เลย
// (ไม่ใช้โควต้าข้อความของ LINE) หน้าที่:
//
// 1) ผูกกลุ่ม — ผู้จัดการสร้างรหัสที่หน้าตั้งค่า แล้วพิมพ์ "ผูกกลุ่มสั่งของ <รหัส>" ในกลุ่มของสาขานั้น
// 2) สั่งของ — บรรทัดแรก "สั่งของ" / "สั่งของใช้" แล้วบรรทัดละรายการ "<ชื่อ> <จำนวน> [หน่วย] <ราคาต่อหน่วย>"
//    รายการเข้า PO ของวันนี้ที่ยังไม่มีใครเซ็น (ไม่มีก็เปิดใบใหม่ — utils/supplyOrders.js) บรรทัดไหนอ่านไม่ออก
//    จะไม่บันทึกทั้งข้อความ แล้วบอกให้ส่งใหม่ (กันสั่งไปครึ่งเดียวโดยไม่รู้ตัว)
// 3) "สถานะ PO" — ตอบว่าใบไหนรออนุมัติ / อนุมัติแล้ว / สั่งแล้ว (อ่านอย่างเดียว)
//
// .env ที่ต้องมี: LINE_BOT4_CHANNEL_SECRET, LINE_BOT4_CHANNEL_ACCESS_TOKEN (LINE Official Account ของตัวเอง แยกจาก
// บอท 1-3) เว้นว่าง = ปิดฟีเจอร์ (webhook ตอบ 503)
const express = require('express');
const { verifySignature, isProcessed, markProcessed, replyWithToken } = require('./lineWebhook.routes');
const { shopOfGroup, bindGroup } = require('../utils/lineBot4Groups');
const {
  parseOrderMessage, addItemsToOpenOrder, loadOrder, lineTotal, baht, qtyText, REQUIRED_APPROVALS, STATUS_LABEL,
} = require('../utils/supplyOrders');
const pool = require('../db/pool');

const router = express.Router();

const SECRET_ENV = 'LINE_BOT4_CHANNEL_SECRET';
const TOKEN_ENV = 'LINE_BOT4_CHANNEL_ACCESS_TOKEN';
const BIND_COMMAND_RE = /^ผูกกลุ่มสั่งของ\s*(\d{6})$/;
const STATUS_COMMAND_RE = /^(?:สถานะ|สรุป)\s*(?:PO|ใบสั่ง(?:ของ|ซื้อ)?)$/i;
const PROFILE_TIMEOUT_MS = 3000;

const FORMAT_HELP = [
  'พิมพ์แบบนี้ (บรรทัดละรายการ: ชื่อ จำนวน หน่วย ราคาต่อหน่วย)',
  'สั่งของ',
  'กระดาษชำระ 2 แพ็ค 120',
  'น้ำยาล้างจาน 1 แกลลอน 250',
].join('\n');

// The name of whoever typed the order, as the group shows it. Reading a profile sends no message (no quota); when it
// fails the order still goes in, marked "LINE".
async function requesterName(token, groupId, userId) {
  if (!token || !groupId || !userId) return 'LINE';
  try {
    const res = await fetch(`https://api.line.me/v2/bot/group/${encodeURIComponent(groupId)}/member/${encodeURIComponent(userId)}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(PROFILE_TIMEOUT_MS),
    });
    if (!res.ok) return 'LINE';
    const profile = await res.json();
    return profile?.displayName ? String(profile.displayName).slice(0, 100) : 'LINE';
  } catch (err) {
    console.error('LINE bot4 profile lookup failed:', err.message);
    return 'LINE';
  }
}

async function handleBind(token, event, code) {
  try {
    const bound = await bindGroup(event.source.groupId, code);
    await replyWithToken(token, event.replyToken, bound
      ? `ผูกกลุ่มนี้กับสาขา ${bound.shopName} แล้ว ✅\nต่อไปสั่งของใช้ในกลุ่มนี้ได้เลย\n\n${FORMAT_HELP}`
      : 'รหัสไม่ถูกต้องหรือหมดอายุแล้ว — สร้างรหัสใหม่ที่หน้าตั้งค่า (บอท 4) แล้วพิมพ์อีกครั้ง');
  } catch (err) {
    console.error('Error binding bot4 group:', err);
    await replyWithToken(token, event.replyToken, 'ผูกกลุ่มไม่สำเร็จ ลองใหม่อีกครั้ง');
  }
}

async function handleOrder(token, event, parsed, shopId) {
  if (parsed.badLines.length > 0 || parsed.items.length === 0) {
    const bad = parsed.badLines.length > 0
      ? `อ่านบรรทัดนี้ไม่ออก (ต้องมีจำนวนและราคาต่อหน่วย):\n${parsed.badLines.map((l) => `• ${l}`).join('\n')}\n\nยังไม่ได้บันทึกรายการไหนเลย แก้แล้วส่งใหม่ทั้งข้อความ\n\n`
      : 'ยังไม่มีรายการที่จะสั่ง\n\n';
    await replyWithToken(token, event.replyToken, `${bad}${FORMAT_HELP}`);
    return;
  }

  const name = await requesterName(token, event.source.groupId, event.source.userId);
  let conn;
  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();
    const result = await addItemsToOpenOrder(conn, shopId, parsed.items, { name, source: 'line' });
    await conn.commit();
    const order = await loadOrder(pool, shopId, result.orderId);
    const added = parsed.items.map((it) => `+ ${it.name} ${qtyText(it)} × ${baht(it.unit_price)} = ${baht(lineTotal(it))}`).join('\n');
    const opened = result.created ? ' (เปิดใบใหม่)' : '';
    await replyWithToken(token, event.replyToken, [
      `รับรายการแล้ว ✅ ${result.poNo}${opened}`,
      added,
      '',
      `ใบนี้มี ${order.items.length} รายการ ยอดรวม ${baht(order.total)} บาท`,
      `สถานะ: ${STATUS_LABEL[order.status]} (เซ็นแล้ว ${order.approvals.length}/${REQUIRED_APPROVALS})`,
    ].join('\n'));
  } catch (err) {
    if (conn) await conn.rollback().catch(() => {});
    console.error('Error adding supply order from LINE:', err);
    await replyWithToken(token, event.replyToken, 'บันทึกรายการไม่สำเร็จ ลองส่งใหม่อีกครั้ง');
  } finally {
    if (conn) conn.release();
  }
}

// POs still waiting for something, plus what was received in the last 7 days
async function handleStatus(token, event, shopId) {
  try {
    const [rows] = await pool.query(
      `SELECT o.po_no, o.status,
              (SELECT COUNT(*) FROM supply_order_approvals a WHERE a.order_id = o.id) AS signed,
              (SELECT COALESCE(SUM(i.qty * i.unit_price), 0) FROM supply_order_items i WHERE i.order_id = o.id) AS total
       FROM supply_orders o
       WHERE o.shop_id = ? AND (o.status IN ('pending', 'approved', 'ordered')
              OR (o.status = 'received' AND o.received_at >= NOW() - INTERVAL 7 DAY))
       ORDER BY o.id DESC LIMIT 15`,
      [shopId]
    );
    if (rows.length === 0) {
      await replyWithToken(token, event.replyToken, 'ไม่มีใบสั่งของที่ค้างอยู่');
      return;
    }
    const lines = rows.map((r) => {
      const signed = r.status === 'pending' ? ` (เซ็นแล้ว ${r.signed}/${REQUIRED_APPROVALS})` : '';
      return `• ${r.po_no} ${STATUS_LABEL[r.status]}${signed} — ${baht(r.total)} บาท`;
    });
    await replyWithToken(token, event.replyToken, `สถานะใบสั่งของ\n${lines.join('\n')}`);
  } catch (err) {
    console.error('Error reading supply order status (bot4):', err);
    await replyWithToken(token, event.replyToken, 'ดูสถานะไม่สำเร็จ ลองใหม่อีกครั้ง');
  }
}

router.post('/webhook', async (req, res) => {
  const secret = process.env[SECRET_ENV];
  if (!secret) return res.status(503).json({ error: 'LINE Bot4 webhook not configured' });
  if (!verifySignature(req.rawBody, req.get('x-line-signature'), secret)) {
    return res.status(401).json({ error: 'invalid signature' });
  }

  const events = Array.isArray(req.body?.events) ? req.body.events : [];
  const token = process.env[TOKEN_ENV];

  for (const event of events) {
    if (event.type !== 'message' || event.message?.type !== 'text') continue;
    // LINE may send the same webhook again — an order must not go in twice
    const messageId = event.message.id;
    if (messageId && (await isProcessed(messageId))) continue;

    const text = String(event.message.text || '').trim();
    const groupId = event.source?.groupId;

    const bind = BIND_COMMAND_RE.exec(text);
    if (bind) {
      if (!groupId) continue;
      if (messageId) await markProcessed(messageId);
      await handleBind(token, event, bind[1]);
      continue;
    }

    const parsed = parseOrderMessage(text);
    const wantsStatus = STATUS_COMMAND_RE.test(text);
    if (!parsed && !wantsStatus) continue; // ordinary chat in the group
    if (messageId) await markProcessed(messageId);

    const shopId = await shopOfGroup(groupId);
    if (!shopId) {
      await replyWithToken(token, event.replyToken,
        'กลุ่มนี้ยังไม่ได้ผูกกับสาขา — ให้ผู้จัดการสร้างรหัสที่หน้าตั้งค่า (บอท 4) แล้วพิมพ์ "ผูกกลุ่มสั่งของ <รหัส>" ในกลุ่มนี้');
      continue;
    }

    if (wantsStatus) await handleStatus(token, event, shopId);
    else await handleOrder(token, event, parsed, shopId);
  }

  res.json({ success: true });
});

module.exports = router;
