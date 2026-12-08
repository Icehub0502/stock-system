// Release notes after a deploy (notes: src/data/releases.json, see utils/releases.js).
//   GET  /api/releases/pending           notes this person has not acknowledged yet, oldest first
//   POST /api/releases/:id/acknowledge   "I have read it" — every staff role may do this (see rolePolicy.js)
//   GET  /api/releases/report            manager and above: who in this branch has read each note, who has not
// A person is only asked about notes for their role, dated on or after the day their account was made
// (new staff do not get the whole history). Acknowledging is per person, whichever branch they work in.
const express = require('express');
const pool = require('../db/pool');
const { authenticate, requireManager } = require('../middleware/auth');
const { AUDIENCE_ROLES, ID_RE, getReleases, isForRole } = require('../utils/releases');

const router = express.Router();
router.use(authenticate);

// the report shows the newest notes only; older ones are history nobody chases any more
const REPORT_LIMIT = 30;

const publicRelease = (r) => ({
  id: r.id, date: r.date, title: r.title, audience: r.audience, whats_new: r.whats_new, how_to: r.how_to,
});

// the caller's own account: the day it was made and the shop it belongs to (null when it is gone / switched off)
async function ownAccount(userId) {
  // tenant-ok: the caller's own account by the id in their signed token; a note is read once per person
  const [rows] = await pool.query(
    "SELECT shop_id, DATE_FORMAT(created_at, '%Y-%m-%d') AS joined FROM users WHERE id = ? AND is_active = 1",
    [userId]
  );
  return rows[0] || null;
}

const isDue = (release, role, joined) => isForRole(release, role) && (!joined || release.date >= joined);

router.get('/pending', async (req, res) => {
  try {
    const { role } = req.user;
    if (!AUDIENCE_ROLES.includes(role)) return res.json({ releases: [] });
    const me = await ownAccount(req.user.id);
    if (!me) return res.json({ releases: [] });
    const due = getReleases().filter((r) => isDue(r, role, me.joined));
    if (due.length === 0) return res.json({ releases: [] });
    // tenant-ok: the caller's own acknowledgements, by the user id in their signed token
    const [acked] = await pool.query(
      'SELECT release_id FROM release_acknowledgements WHERE user_id = ? AND release_id IN (?)',
      [req.user.id, due.map((r) => r.id)]
    );
    const done = new Set(acked.map((a) => a.release_id));
    res.json({ releases: due.filter((r) => !done.has(r.id)).map(publicRelease) });
  } catch (err) {
    console.error('[releases] pending', err.message);
    res.status(500).json({ error: 'โหลดประกาศอัปเดตไม่สำเร็จ' });
  }
});

router.post('/:id/acknowledge', async (req, res) => {
  const id = String(req.params.id || '');
  if (!ID_RE.test(id)) return res.status(400).json({ error: 'รหัสประกาศไม่ถูกต้อง' });
  try {
    const release = getReleases().find((r) => r.id === id);
    if (!release || !isForRole(release, req.user.role)) return res.status(404).json({ error: 'ไม่พบประกาศนี้' });
    const me = await ownAccount(req.user.id);
    if (!me) return res.status(403).json({ error: 'ไม่พบบัญชีผู้ใช้ กรุณาเข้าสู่ระบบใหม่' });
    // pressing twice (double tap, two tabs) keeps the first time
    await pool.query(
      'INSERT IGNORE INTO release_acknowledgements (shop_id, user_id, release_id) VALUES (?, ?, ?)',
      [me.shop_id, req.user.id, id]
    );
    const [[row]] = await pool.query(
      'SELECT acknowledged_at FROM release_acknowledgements WHERE shop_id = ? AND user_id = ? AND release_id = ?',
      [me.shop_id, req.user.id, id]
    );
    res.json({ release_id: id, acknowledged_at: row ? row.acknowledged_at : null });
  } catch (err) {
    console.error('[releases] acknowledge', err.message);
    res.status(500).json({ error: 'บันทึกการรับทราบไม่สำเร็จ กรุณากดอีกครั้ง' });
  }
});

router.get('/report', requireManager, async (req, res) => {
  try {
    const releases = getReleases().slice(-REPORT_LIMIT).reverse();
    if (releases.length === 0) return res.json({ releases: [] });
    const [staff] = await pool.query(
      `SELECT id, username, full_name, role, DATE_FORMAT(created_at, '%Y-%m-%d') AS joined
       FROM users WHERE shop_id = ? AND is_active = 1 AND role IN (?)
       ORDER BY full_name, username`,
      [req.shopId, AUDIENCE_ROLES]
    );
    const [acks] = await pool.query(
      'SELECT user_id, release_id, acknowledged_at FROM release_acknowledgements WHERE shop_id = ? AND release_id IN (?)',
      [req.shopId, releases.map((r) => r.id)]
    );
    const ackAt = new Map(acks.map((a) => [`${a.user_id}:${a.release_id}`, a.acknowledged_at]));
    const person = (u) => ({ id: u.id, name: u.full_name || u.username, role: u.role });
    res.json({
      releases: releases.map((r) => {
        const read = [];
        const unread = [];
        for (const u of staff.filter((s) => isDue(r, s.role, s.joined))) {
          const at = ackAt.get(`${u.id}:${r.id}`);
          if (at) read.push({ ...person(u), acknowledged_at: at });
          else unread.push(person(u));
        }
        return { id: r.id, date: r.date, title: r.title, audience: r.audience, read, unread };
      }),
    });
  } catch (err) {
    console.error('[releases] report', err.message);
    res.status(500).json({ error: 'โหลดรายงานการอ่านประกาศไม่สำเร็จ' });
  }
});

module.exports = router;
