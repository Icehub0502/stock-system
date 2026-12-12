// Meta webhook for the Facebook page inbox (Beta). Public on purpose — Meta calls it, so no login:
//   GET  /api/webhooks/facebook   subscription check (hub.verify_token must equal FB_VERIFY_TOKEN)
//   POST /api/webhooks/facebook   page messages; X-Hub-Signature-256 = HMAC-SHA256 of the raw body with FB_APP_SECRET
// POST answers 200 as soon as the signature is checked and saves the messages afterwards: Meta retries slow answers,
// and a retried message is stored once (fb_messages.mid is unique). With the fb_inbox_beta switch off nothing is saved.
const express = require('express');
const crypto = require('crypto');
const { recordMessagingEvent } = require('../utils/fbInbox');

const router = express.Router();

function verifySignature(rawBody, header, secret) {
  if (!rawBody || typeof header !== 'string' || !header.startsWith('sha256=')) return false;
  const expected = Buffer.from(crypto.createHmac('sha256', secret).update(rawBody).digest('hex'));
  const given = Buffer.from(header.slice('sha256='.length));
  return expected.length === given.length && crypto.timingSafeEqual(expected, given);
}

router.get('/', (req, res) => {
  const verifyToken = process.env.FB_VERIFY_TOKEN;
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  if (!verifyToken || mode !== 'subscribe' || typeof token !== 'string' || typeof challenge !== 'string') {
    return res.status(403).json({ error: 'forbidden' });
  }
  const a = Buffer.from(token);
  const b = Buffer.from(verifyToken);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(403).json({ error: 'forbidden' });
  return res.status(200).type('text/plain').send(challenge);
});

// Saves every messaging event in the body; one bad event does not stop the others. Exported for tests.
async function processBody(body, options) {
  if (body?.object !== 'page' || !Array.isArray(body.entry)) return [];
  const results = [];
  for (const entry of body.entry) {
    for (const event of Array.isArray(entry?.messaging) ? entry.messaging : []) {
      try {
        results.push(await recordMessagingEvent(event, options));
      } catch (err) {
        console.error(`[fb-webhook] message not saved: ${err.code || err.name}`);
        results.push('error');
      }
    }
  }
  return results;
}

router.post('/', (req, res) => {
  const secret = process.env.FB_APP_SECRET;
  if (!secret) return res.status(503).json({ error: 'Facebook webhook not configured' });
  if (!verifySignature(req.rawBody, req.get('x-hub-signature-256'), secret)) {
    return res.status(401).json({ error: 'invalid signature' });
  }
  res.status(200).json({ ok: true });
  processBody(req.body).catch((err) => console.error(`[fb-webhook] ${err.code || err.name}`));
});

module.exports = router;
module.exports.processBody = processBody;
module.exports.verifySignature = verifySignature;
