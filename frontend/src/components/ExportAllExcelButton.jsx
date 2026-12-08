import { useState } from 'react';
import client from '../api/client';
import { todayStr } from '../utils/format';

// Dashboard "Export Excel": every customer, car, sale and price of this branch in one workbook, one sheet per
// table (GET /api/exports/all builds the sheets; this only lays them out). Shown to the owner and managers only.
export default function ExportAllExcelButton() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function exportAll() {
    setBusy(true);
    setError('');
    try {
      const [res, XLSX] = await Promise.all([client.get('/exports/all'), import('xlsx')]);
      const workbook = XLSX.utils.book_new();
      res.data.data.sheets.forEach((sheet) => {
        const ws = XLSX.utils.aoa_to_sheet([sheet.columns, ...sheet.rows]);
        // column width from the longest cell (capped), so the file opens readable
        ws['!cols'] = sheet.columns.map((title, i) => {
          const longest = sheet.rows.reduce((max, row) => Math.max(max, String(row[i] ?? '').length), String(title).length);
          return { wch: Math.min(Math.max(longest + 2, 8), 50) };
        });
        ws['!autofilter'] = { ref: XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: sheet.rows.length, c: sheet.columns.length - 1 } }) };
        XLSX.utils.book_append_sheet(workbook, ws, sheet.name.slice(0, 31));
      });
      // compressed: about a third of the size (≈4 MB instead of ≈11 MB for a branch with a year of bills)
      XLSX.writeFile(workbook, `ข้อมูลทั้งหมด-${todayStr()}.xlsx`, { compression: true });
    } catch (err) {
      setError(err.response?.data?.error || 'export ไม่สำเร็จ ลองใหม่อีกครั้ง');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="dash-export">
      <button type="button" className="btn btn-primary" onClick={exportAll} disabled={busy}>
        {busy ? 'กำลังเตรียมไฟล์...' : '⬇ Export Excel (ข้อมูลทั้งหมด)'}
      </button>
      {error && <p className="error-text">{error}</p>}
    </div>
  );
}
