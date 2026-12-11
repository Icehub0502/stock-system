// Valuables sign-off at car intake, per job (tables: db/jobValuablesSchema.js).
//   GET /api/jobs/:id/valuables   status + signatures of one job
//   PUT /api/jobs/:id/valuables   both signatures at once (staff member who received the car, then the customer):
//                                 signs a job that has none yet, or signs it again — the sign-off it replaces is
//                                 copied to the history table first, so no signature is ever lost
// The usual place to sign is the add-queue form (AddJobModal): POST /api/jobs takes the same fields as `valuables`
// and saves them in the job's own transaction (writeSignoff below). The job page is for jobs that missed it
// (LINE bot, older jobs) and for signing again. Nothing here blocks the job's status.
// Who: office, sales, manager, owner. accountant: read only (middleware/rolePolicy.js). stockman: not shown at all.
const express = require('express');
const pool = require('../db/pool');
const { authenticate } = require('../middleware/auth');

const router = express.Router();
router.use(authenticate);

const PNG_PREFIX = 'data:image/png;base64,';
// a signature from SignaturePad is a few tens of KB; this leaves room and still refuses anything that is not a signature
const MAX_SIGNATURE_LENGTH = 300 * 1024;
const MAX_NAME = 100;
const MAX_NOTE = 255;
const SIGNOFF_FIELDS = `staff_user_id, staff_name, staff_signature, staff_signed_at,
  customer_signature, customer_signed_at, customer_recorded_by, note`;

// the stockman sees nothing of customers (same rule as rolePolicy.js STOCKMAN_MAY_NOT_READ)
router.use('/:id/valuables', (req, res, next) => {
  if (req.user.role === 'stockman') return res.status(403).json({ error: 'สต๊อกแมนไม่มีสิทธิ์ดูการเซ็นนำของออก' });
  next();
});

function signatureError(signature, who) {
  if (typeof signature !== 'string' || !signature.startsWith(PNG_PREFIX)) return `ลายเซ็น${who}ต้องเป็นรูปภาพ PNG`;
  if (signature.length > MAX_SIGNATURE_LENGTH) return `ลายเซ็น${who}มีขนาดใหญ่เกินไป`;
  const data = signature.slice(PNG_PREFIX.length);
  if (data.length < 20 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return `ลายเซ็น${who}ต้องเป็นรูปภาพ PNG`;
  return null;
}

// Checks a full sign-off sent by the page. Returns { error } or { value } ready for writeSignoff.
// The staff name defaults to the signed-in user's name.
function parseSignoff(body, user) {
  const input = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const staffError = signatureError(input.staff_signature, 'พนักงานรับรถ');
  if (staffError) return { error: staffError };
  const customerError = signatureError(input.customer_signature, 'ลูกค้า');
  if (customerError) return { error: customerError };
  const rawName = typeof input.staff_name === 'string' ? input.staff_name.trim() : '';
  const staffName = rawName || user.full_name || user.username || '';
  if (!staffName || staffName.length > MAX_NAME) return { error: `กรุณากรอกชื่อพนักงานรับรถ (ไม่เกิน ${MAX_NAME} ตัวอักษร)` };
  if (input.note != null && typeof input.note !== 'string') return { error: 'หมายเหตุไม่ถูกต้อง' };
  const note = (input.note || '').trim();
  if (note.length > MAX_NOTE) return { error: `หมายเหตุยาวได้ไม่เกิน ${MAX_NOTE} ตัวอักษร` };
  return {
    value: {
      staffName, staffSignature: input.staff_signature, customerSignature: input.customer_signature, note: note || null,
    },
  };
}

const isRealId = (value) => /^\d+$/.test(String(value));

function view(row) {
  const status = !row || !row.staff_signed_at ? 'none' : (row.customer_signed_at ? 'done' : 'staff');
  return {
    status,
    staff_name: row?.staff_name || null,
    staff_signature: row?.staff_signature || null,
    staff_signed_at: row?.staff_signed_at || null,
    customer_signature: row?.customer_signature || null,
    customer_signed_at: row?.customer_signed_at || null,
    note: row?.note || null,
  };
}

async function loadSignoff(conn, jobId, shopId, lock = false) {
  const [rows] = await conn.execute(
    `SELECT ${SIGNOFF_FIELDS} FROM job_valuables_signoffs WHERE job_id = ? AND shop_id = ?${lock ? ' FOR UPDATE' : ''}`,
    [jobId, shopId]
  );
  return rows[0] || null;
}

// Saves a full sign-off on a job of this shop, inside the caller's transaction (the caller has locked or just created
// the job row). A sign-off already there is copied to the history table, then replaced.
async function writeSignoff(conn, { shopId, jobId, userId, value }) {
  const current = await loadSignoff(conn, jobId, shopId, true);
  if (current) {
    await conn.execute(
      `INSERT INTO job_valuables_signoff_history (shop_id, job_id, ${SIGNOFF_FIELDS}, reset_by)
       SELECT shop_id, job_id, ${SIGNOFF_FIELDS}, ? FROM job_valuables_signoffs WHERE job_id = ? AND shop_id = ?`,
      [userId, jobId, shopId]
    );
    await conn.execute('DELETE FROM job_valuables_signoffs WHERE job_id = ? AND shop_id = ?', [jobId, shopId]);
  }
  await conn.execute(
    `INSERT INTO job_valuables_signoffs
       (shop_id, job_id, staff_user_id, staff_name, staff_signature, staff_signed_at,
        customer_signature, customer_signed_at, customer_recorded_by, note, updated_by)
     VALUES (?, ?, ?, ?, ?, NOW(), ?, NOW(), ?, ?, ?)`,
    [shopId, jobId, userId, value.staffName, value.staffSignature, value.customerSignature, userId, value.note, userId]
  );
}

router.get('/:id/valuables', async (req, res) => {
  if (!isRealId(req.params.id)) return res.status(400).json({ error: 'รหัสคิวไม่ถูกต้อง' });
  const id = Number(req.params.id);
  try {
    const [jobs] = await pool.execute('SELECT id FROM jobs WHERE id = ? AND shop_id = ?', [id, req.shopId]);
    if (jobs.length === 0) return res.status(404).json({ error: 'ไม่พบคิวนี้' });
    res.json({ success: true, data: view(await loadSignoff(pool, id, req.shopId)) });
  } catch (err) {
    console.error('[job-valuables] get', err.message);
    res.status(500).json({ error: 'โหลดการเซ็นนำของออกไม่สำเร็จ' });
  }
});

router.put('/:id/valuables', async (req, res) => {
  if (!isRealId(req.params.id)) return res.status(400).json({ error: 'รหัสคิวไม่ถูกต้อง' });
  const id = Number(req.params.id);
  const parsed = parseSignoff(req.body, req.user);
  if (parsed.error) return res.status(400).json({ error: parsed.error });

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    // locking the job row makes two saves for one job (a double tap) wait for each other
    const [jobs] = await conn.execute('SELECT id FROM jobs WHERE id = ? AND shop_id = ? FOR UPDATE', [id, req.shopId]);
    if (jobs.length === 0) {
      await conn.rollback();
      return res.status(404).json({ error: 'ไม่พบคิวนี้' });
    }
    await writeSignoff(conn, { shopId: req.shopId, jobId: id, userId: req.user.id, value: parsed.value });
    const saved = await loadSignoff(conn, id, req.shopId);
    await conn.commit();
    res.json({ success: true, data: view(saved) });
  } catch (err) {
    await conn.rollback().catch(() => {});
    console.error('[job-valuables] save', err.message);
    res.status(500).json({ error: 'บันทึกการเซ็นไม่สำเร็จ กรุณาลองใหม่' });
  } finally {
    conn.release();
  }
});

module.exports = router;
module.exports.parseSignoff = parseSignoff;
module.exports.writeSignoff = writeSignoff;
