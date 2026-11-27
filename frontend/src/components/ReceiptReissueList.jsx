import React, { useCallback, useEffect, useState } from 'react';
import client from '../api/client';
import ReceiptPrintModal from './ReceiptPrintModal';
import { formatDateTh } from '../utils/dateGroups';
import { formatMoney } from '../utils/format';

// The replacement bills (ออกบิลแทนบิลเดิม) on the receipts page: bills for old-system work whose bill was lost. They
// are not sales, so they are listed apart from the receipts. search: the page's search box. reloadKey: changes when a
// new one was issued. printId: a bill to open for printing right away (the one just issued).
export default function ReceiptReissueList({ search, reloadKey, canDelete, printId: initialPrintId, onPrintDone }) {
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [printId, setPrintId] = useState(null);

  const load = useCallback(async (q) => {
    try {
      const res = await client.get('/receipt-reissues', { params: { q: q || undefined } });
      setRows(res.data.data || []);
      setError('');
    } catch (err) {
      setError(err.response?.data?.error || 'โหลดบิลออกแทนไม่สำเร็จ');
    } finally {
      setLoading(false);
    }
  }, []);

  // typing in the search box waits 400ms, like the receipts list
  useEffect(() => {
    const timer = setTimeout(() => load(search), 400);
    return () => clearTimeout(timer);
  }, [search, reloadKey, load]);

  useEffect(() => {
    if (initialPrintId) setPrintId(initialPrintId);
  }, [initialPrintId]);

  const closePrint = () => {
    setPrintId(null);
    if (onPrintDone) onPrintDone();
  };

  const handlePrinted = (id) => {
    setRows((prev) => prev.map((r) => (r.id === id ? { ...r, printed_at: new Date().toISOString() } : r)));
    closePrint();
  };

  const handleDelete = async (row) => {
    if (!window.confirm(`ลบบิลออกแทน ${row.reissue_no}? (ผู้ดูแลระบบกู้คืนจากถังขยะได้)`)) return;
    try {
      await client.delete(`/receipt-reissues/${row.id}`);
      setRows((prev) => prev.filter((r) => r.id !== row.id));
    } catch (err) {
      alert(`ลบบิลไม่สำเร็จ: ${err.response?.data?.error || err.message}`);
    }
  };

  return (
    <>
      <p className="reissue-note">
        บิลที่ออกแทนบิลจากระบบเก่าที่หาย ลูกค้าจ่ายเงินไปแล้ว บิลพวกนี้จึงไม่ขึ้นในสรุปยอดและไม่นับเป็นยอดขาย
      </p>
      {error && <div className="error-message">{error}</div>}
      {loading ? (
        <div className="loading">กำลังโหลด...</div>
      ) : rows.length === 0 ? (
        <div className="empty-message">ยังไม่มีบิลออกแทน</div>
      ) : (
        <div className="quotation-table-wrap">
          <table className="quotation-table">
            <thead>
              <tr>
                <th>เลขที่บิล</th>
                <th>วันที่ออก</th>
                <th>ชื่อลูกค้า</th>
                <th>รถ</th>
                <th>จำนวนเงิน</th>
                <th>ออกแทนบิล</th>
                <th>จัดการ</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id}>
                  <td data-label="เลขที่บิล">
                    <strong>{r.reissue_no}</strong>
                    <div><span className="status-badge status-badge-reissue">ออกแทนบิลเดิม</span></div>
                  </td>
                  <td data-label="วันที่ออก">{formatDateTh(String(r.issue_date).slice(0, 10))}</td>
                  <td className="col-customer-name" data-label="ชื่อลูกค้า">{r.customer_name}</td>
                  <td className="car-info" data-label="รถ">{r.brand} {r.model} / {r.license_plate}</td>
                  <td className="amount" data-label="จำนวนเงิน">฿{formatMoney(r.total_amount)}</td>
                  <td data-label="ออกแทนบิล">{r.original_ref}</td>
                  <td className="actions" data-label="จัดการ">
                    <button
                      type="button"
                      className={`btn-icon-small ${r.printed_at ? 'btn-printed' : ''}`}
                      onClick={() => setPrintId(r.id)}
                    >
                      {r.printed_at ? '🖨️ พิมพ์ซ้ำ' : '🖨️ พิมพ์'}
                    </button>
                    {canDelete && (
                      <button type="button" className="btn-icon-small btn-danger" onClick={() => handleDelete(r)}>ลบ</button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {printId && <ReceiptPrintModal reissueId={printId} onClose={closePrint} onPrinted={handlePrinted} />}
    </>
  );
}
