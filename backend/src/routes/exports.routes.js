// GET /api/exports/all: everything of the branch for the dashboard's "Export Excel" button (utils/exportAllData.js).
// The file holds every customer's phone number, so only the owner and managers may take it (the owner's choice,
// 2026-12-08); the accountant, who ranks with managers, may not. Every export is written to the audit log.
const express = require('express');
const { authenticate, roleRank } = require('../middleware/auth');
const { buildExport } = require('../utils/exportAllData');
const { logAudit } = require('../utils/audit');

const router = express.Router();
router.use(authenticate);

function canExportAll(user) {
  return Boolean(user) && user.role !== 'accountant' && roleRank(user.role) >= roleRank('manager');
}

router.get('/all', async (req, res) => {
  if (!canExportAll(req.user)) {
    return res.status(403).json({ error: 'เฉพาะเจ้าของร้านและผู้จัดการเท่านั้นที่ export ข้อมูลทั้งหมดได้' });
  }
  try {
    const sheets = await buildExport(req.shopId);
    await logAudit(req, 'export_all_excel', {
      shopId: req.shopId,
      detail: Object.fromEntries(sheets.map((s) => [s.name, s.rows.length])),
    });
    res.json({ success: true, data: { generated_at: new Date().toISOString(), sheets } });
  } catch (err) {
    console.error('Error exporting all data:', err);
    res.status(500).json({ error: 'export ข้อมูลไม่สำเร็จ' });
  }
});

module.exports = router;
module.exports.canExportAll = canExportAll;
