// Valuables sign-off at car intake, per job (tables: db/jobValuablesSchema.js).
//   GET   /api/jobs/:id/valuables            status + signatures of one job
//   PATCH /api/jobs/:id/valuables/staff      step 1: the staff member who received the car signs
//   PATCH /api/jobs/:id/valuables/customer   step 2: the customer signs (only after step 1)
//   POST  /api/jobs/:id/valuables/reset      manager and above: start over; the old sign-off is kept in the history table
// Until both have signed, office staff may sign their step again. Once both have signed, it is fixed: only a manager
// can start it over. Nothing here blocks the job's status — cars from the LINE bot or without the customer present
// carry on as before. accountant: read only (middleware/rolePolicy.js). stockman: not shown at all.
const express = require('express');
const pool = require('../db/pool');
const { authenticate, requireRole, roleRank } = require('../middleware/auth');

const router = express.Router();
router.use(authenticate);

const PNG_PREFIX = 'data:image/png;base64,';
// a signature from SignaturePad is a few tens of KB; this leaves room and still refuses anything that is not a signature
const MAX_SIGNATURE_LENGTH = 300 * 1024;
const MAX_NAME = 100;
const MAX_NOTE = 255;
const SIGNOFF_FIELDS = `staff_user_id, staff_name, staff_signature, staff_signed_at,
  customer_signature, customer_signed_at, customer_recorded_by, note`;
const ALREADY_DONE = 'เซ็นครบทั้ง 2 ฝั่งแล้ว — ถ้าต้องเซ็นใหม่ ให้ผู้จัดการกด "เซ็นใหม่"';

// the stockman sees nothing of customers (same rule as rolePolicy.js STOCKMAN_MAY_NOT_READ)
router.use('/:id/valuables', (req, res, next) => {
  if (req.user.role === 'stockman') return res.status(403).json({ error: 'สต๊อกแมนไม่มีสิทธิ์ดูการเซ็นนำของออก' });
  next();
});

function signatureError(signature) {
  if (typeof signature !== 'string' || !signature.startsWith(PNG_PREFIX)) return 'ลายเซ็นต้องเป็นรูปภาพ PNG';
  if (signature.length > MAX_SIGNATURE_LENGTH) return 'ลายเซ็นมีขนาดใหญ่เกินไป';
  const data = signature.slice(PNG_PREFIX.length);
  if (data.length < 20 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return 'ลายเซ็นต้องเป็นรูปภาพ PNG';
  return null;
}

// undefined = not sent (keep what is stored); '' / null = clear; otherwise the trimmed text. false = too long / not text
function parseNote(value) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'string') return false;
  const note = value.trim();
  if (note.length > MAX_NOTE) return false;
  return note || null;
}

const jobId = (req) => (/^\d+$/.test(String(req.params.id)) ? Number(req.params.id) : null);
const mayReset = (user) => roleRank(user.role) >= roleRank('manager') && user.role !== 'accountant';
const isDone = (row) => Boolean(row && row.staff_signed_at && row.customer_signed_at);

function view(row, user) {
  const status = !row || !row.staff_signed_at ? 'none' : (row.customer_signed_at ? 'done' : 'staff');
  return {
    status,
    staff_name: row?.staff_name || null,
    staff_signature: row?.staff_signature || null,
    staff_signed_at: row?.staff_signed_at || null,
    customer_signature: row?.customer_signature || null,
    customer_signed_at: row?.customer_signed_at || null,
    note: row?.note || null,
    can_reset: Boolean(row) && mayReset(user),
  };
}

// lock = true inside a write: two first signatures for one job arriving together (a double tap) then wait for each
// other on the job row instead of both inserting a sign-off row and deadlocking on the gap lock
async function jobExists(conn, id, shopId, lock = false) {
  const [rows] = await conn.execute(`SELECT id FROM jobs WHERE id = ? AND shop_id = ?${lock ? ' FOR UPDATE' : ''}`, [id, shopId]);
  return rows.length > 0;
}

async function loadSignoff(conn, id, shopId, lock = false) {
  const [rows] = await conn.execute(
    `SELECT ${SIGNOFF_FIELDS} FROM job_valuables_signoffs WHERE job_id = ? AND shop_id = ?${lock ? ' FOR UPDATE' : ''}`,
    [id, shopId]
  );
  return rows[0] || null;
}

// runs fn(conn) in a transaction on a job of this shop; fn returns [status, body]
async function inJobTransaction(req, res, fn) {
  const id = jobId(req);
  if (!id) return res.status(400).json({ error: 'รหัสคิวไม่ถูกต้อง' });
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    if (!(await jobExists(conn, id, req.shopId, true))) {
      await conn.rollback();
      return res.status(404).json({ error: 'ไม่พบคิวนี้' });
    }
    const [status, body] = await fn(conn, id);
    if (status === 200) await conn.commit();
    else await conn.rollback();
    return res.status(status).json(body);
  } catch (err) {
    await conn.rollback().catch(() => {});
    console.error('[job-valuables]', err.message);
    return res.status(500).json({ error: 'บันทึกการเซ็นไม่สำเร็จ กรุณาลองใหม่' });
  } finally {
    conn.release();
  }
}

router.get('/:id/valuables', async (req, res) => {
  const id = jobId(req);
  if (!id) return res.status(400).json({ error: 'รหัสคิวไม่ถูกต้อง' });
  try {
    if (!(await jobExists(pool, id, req.shopId))) return res.status(404).json({ error: 'ไม่พบคิวนี้' });
    res.json({ success: true, data: view(await loadSignoff(pool, id, req.shopId), req.user) });
  } catch (err) {
    console.error('[job-valuables] get', err.message);
    res.status(500).json({ error: 'โหลดการเซ็นนำของออกไม่สำเร็จ' });
  }
});

router.patch('/:id/valuables/staff', async (req, res) => {
  const { signature, staff_name: rawName } = req.body || {};
  const sigError = signatureError(signature);
  if (sigError) return res.status(400).json({ error: sigError });
  const note = parseNote(req.body?.note);
  if (note === false) return res.status(400).json({ error: `หมายเหตุยาวได้ไม่เกิน ${MAX_NOTE} ตัวอักษร` });
  const staffName = (typeof rawName === 'string' && rawName.trim()) || req.user.full_name || req.user.username || '';
  if (!staffName || staffName.length > MAX_NAME) return res.status(400).json({ error: `กรุณากรอกชื่อพนักงานรับรถ (ไม่เกิน ${MAX_NAME} ตัวอักษร)` });

  return inJobTransaction(req, res, async (conn, id) => {
    const current = await loadSignoff(conn, id, req.shopId, true);
    if (isDone(current)) return [409, { error: ALREADY_DONE }];
    const keepNote = note === undefined;
    if (current) {
      await conn.execute(
        `UPDATE job_valuables_signoffs
         SET staff_user_id = ?, staff_name = ?, staff_signature = ?, staff_signed_at = NOW(),
             note = ${keepNote ? 'note' : '?'}, updated_by = ?
         WHERE job_id = ? AND shop_id = ?`,
        [req.user.id, staffName, signature, ...(keepNote ? [] : [note]), req.user.id, id, req.shopId]
      );
    } else {
      await conn.execute(
        `INSERT INTO job_valuables_signoffs
           (shop_id, job_id, staff_user_id, staff_name, staff_signature, staff_signed_at, note, updated_by)
         VALUES (?, ?, ?, ?, ?, NOW(), ?, ?)`,
        [req.shopId, id, req.user.id, staffName, signature, keepNote ? null : note, req.user.id]
      );
    }
    return [200, { success: true, data: view(await loadSignoff(conn, id, req.shopId), req.user) }];
  });
});

router.patch('/:id/valuables/customer', async (req, res) => {
  const sigError = signatureError(req.body?.signature);
  if (sigError) return res.status(400).json({ error: sigError });
  const note = parseNote(req.body?.note);
  if (note === false) return res.status(400).json({ error: `หมายเหตุยาวได้ไม่เกิน ${MAX_NOTE} ตัวอักษร` });

  return inJobTransaction(req, res, async (conn, id) => {
    const current = await loadSignoff(conn, id, req.shopId, true);
    if (!current || !current.staff_signed_at) return [400, { error: 'ให้พนักงานรับรถเซ็นก่อน แล้วจึงให้ลูกค้าเซ็น' }];
    if (isDone(current)) return [409, { error: ALREADY_DONE }];
    const keepNote = note === undefined;
    await conn.execute(
      `UPDATE job_valuables_signoffs
       SET customer_signature = ?, customer_signed_at = NOW(), customer_recorded_by = ?,
           note = ${keepNote ? 'note' : '?'}, updated_by = ?
       WHERE job_id = ? AND shop_id = ?`,
      [req.body.signature, req.user.id, ...(keepNote ? [] : [note]), req.user.id, id, req.shopId]
    );
    return [200, { success: true, data: view(await loadSignoff(conn, id, req.shopId), req.user) }];
  });
});

router.post('/:id/valuables/reset', requireRole('manager'), async (req, res) => inJobTransaction(req, res, async (conn, id) => {
  const current = await loadSignoff(conn, id, req.shopId, true);
  if (!current) return [404, { error: 'คิวนี้ยังไม่มีการเซ็น' }];
  await conn.execute(
    `INSERT INTO job_valuables_signoff_history (shop_id, job_id, ${SIGNOFF_FIELDS}, reset_by)
     SELECT shop_id, job_id, ${SIGNOFF_FIELDS}, ? FROM job_valuables_signoffs WHERE job_id = ? AND shop_id = ?`,
    [req.user.id, id, req.shopId]
  );
  await conn.execute('DELETE FROM job_valuables_signoffs WHERE job_id = ? AND shop_id = ?', [id, req.shopId]);
  return [200, { success: true, data: view(null, req.user) }];
}));

module.exports = router;
