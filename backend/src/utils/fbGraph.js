// Meta Graph API calls for the Facebook page inbox (Beta). The page token never goes to a log: errors carry only
// Meta's error code and a short message.
const GRAPH_TIMEOUT_MS = 10_000;

function graphBase() {
  return `https://graph.facebook.com/${process.env.FB_GRAPH_VERSION || 'v24.0'}`;
}

class GraphError extends Error {
  constructor(message, { status = null, code = null, subcode = null } = {}) {
    super(message);
    this.name = 'GraphError';
    this.status = status;
    this.code = code;
    this.subcode = subcode;
  }
}

async function graphFetch(path, { method = 'GET', query = {}, body } = {}) {
  const token = process.env.FB_PAGE_ACCESS_TOKEN;
  if (!token) throw new GraphError('ยังไม่ได้เชื่อมต่อเพจ Facebook กับระบบ แจ้งผู้ดูแลระบบ', { code: 'NO_PAGE_TOKEN' });
  const params = new URLSearchParams({ ...query, access_token: token });
  let res;
  try {
    res = await fetch(`${graphBase()}${path}?${params}`, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(GRAPH_TIMEOUT_MS),
    });
  } catch (err) {
    throw new GraphError(err.name === 'TimeoutError' ? 'Facebook ไม่ตอบกลับ (หมดเวลา)' : 'ติดต่อ Facebook ไม่ได้');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) {
    const e = data.error || {};
    throw new GraphError(e.message ? String(e.message).slice(0, 200) : `Facebook ตอบกลับ ${res.status}`, {
      status: res.status, code: e.code ?? null, subcode: e.error_subcode ?? null,
    });
  }
  return data;
}

// Reply inside the 24-hour window. Returns Meta's message id (mid), which the echo webhook will carry too.
async function sendText(psid, text) {
  const data = await graphFetch('/me/messages', {
    method: 'POST',
    body: { recipient: { id: psid }, messaging_type: 'RESPONSE', message: { text } },
  });
  return data.message_id || null;
}

// The customer's name on Facebook, or null — a missing name must never stop a message from being saved
async function fetchProfileName(psid) {
  try {
    const data = await graphFetch(`/${encodeURIComponent(psid)}`, { query: { fields: 'first_name,last_name,name' } });
    const name = data.name || [data.first_name, data.last_name].filter(Boolean).join(' ');
    return name ? String(name).slice(0, 150) : null;
  } catch (err) {
    return null;
  }
}

module.exports = { sendText, fetchProfileName, GraphError };
