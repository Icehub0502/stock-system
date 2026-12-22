import React, { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import client from '../api/client';
import { useAuth } from '../context/AuthContext';
import { canChange } from '../utils/roles';
import { formatDateTh } from '../utils/dateGroups';
import { formatDbDateTime } from '../utils/format';

const FILTERS = [
  { key: '', label: 'ทั้งหมด' },
  { key: 'used', label: 'ออกใบเสร็จแล้ว' },
  { key: 'waiting', label: 'รอออกใบเสร็จ' },
  { key: 'sheet', label: 'จากไฟล์ Excel เดิม' },
  { key: 'unused', label: 'ไม่ได้ผูกกับงาน' },
  { key: 'void', label: 'ยกเลิกแล้ว' },
];

const STATUS = {
  used: { label: 'ออกใบเสร็จแล้ว', className: 'wr-status-active' },
  waiting: { label: 'รอออกใบเสร็จ', className: 'wr-status-soon' },
  sheet: { label: 'จากไฟล์ Excel เดิม', className: 'wr-status-none' },
  unused: { label: 'ไม่ได้ผูกกับงาน', className: 'wr-status-none' },
  void: { label: 'ยกเลิกแล้ว', className: 'wr-status-expired' },
};

// เลขประกันแร็ค (SPK 123 / PKS 1): every number of the branch, which car and bill it is on; managers change a number
// written wrongly or void one given by mistake.
export default function WarrantyNumbersPage() {
  const { user } = useAuth();
  const isManager = canChange(user, 'manager');
  const [data, setData] = useState(null);
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await client.get('/warranty-register/numbers', { params: { q: search.trim() || undefined, status: status || undefined } });
      setData(res.data.data);
      setError('');
    } catch (err) {
      setError(err.response?.data?.error || 'โหลดเลขประกันไม่สำเร็จ');
    } finally {
      setLoading(false);
    }
  }, [search, status]);

  useEffect(() => {
    const timer = setTimeout(load, 300);
    return () => clearTimeout(timer);
  }, [load]);

  const act = async (request, okText) => {
    setBusy(true);
    setNotice('');
    setError('');
    try {
      await request();
      setNotice(okText);
      await load();
    } catch (err) {
      setError(err.response?.data?.error || 'บันทึกไม่สำเร็จ');
    } finally {
      setBusy(false);
    }
  };

  const changeNumber = (row) => {
    const typed = window.prompt(`แก้เลข ${row.warranty_label} เป็นเลขอะไร (ใส่แค่ตัวเลข)`, String(row.warranty_no));
    if (typed === null || typed.trim() === '' || Number(typed) === row.warranty_no) return;
    const warrantyNo = Number(typed.trim());
    if (!Number.isInteger(warrantyNo) || warrantyNo < 1) {
      setError('เลขประกันต้องเป็นเลขจำนวนเต็มตั้งแต่ 1 ขึ้นไป');
      return;
    }
    act(() => client.put(`/warranty-register/numbers/${row.id}`, { warranty_no: warrantyNo }),
      `แก้ ${row.warranty_label} เป็น ${data.branch_code} ${warrantyNo} แล้ว`);
  };

  const voidNumber = (row) => {
    const plate = row.license_plate || row.customer_text;
    const car = plate ? ` (รถ ${plate})` : '';
    if (!window.confirm(`ยกเลิกเลข ${row.warranty_label}${car}?\nเลขที่ยกเลิกแล้วจะใช้ซ้ำไม่ได้ และแก้กลับไม่ได้`)) return;
    act(() => client.post(`/warranty-register/numbers/${row.id}/void`), `ยกเลิกเลข ${row.warranty_label} แล้ว`);
  };

  const counts = data?.counts || {};
  const all = Object.values(counts).reduce((sum, n) => sum + n, 0);
  return (
    <div className="quotation-page">
      <div className="quotation-header">
        <div>
          <h1>เลขประกันแร็ค{data?.branch_code ? ` (${data.branch_code})` : ''}</h1>
          <p className="subtitle">ทุกเลขของสาขา ใช้กับรถคันไหน บิลไหน{isManager ? ' — แก้เลขหรือยกเลิกเลขได้ที่ปุ่มท้ายแถว' : ''}</p>
        </div>
        <div className="quotation-actions">
          <input
            type="text"
            className="search-input"
            placeholder="ค้นหาเลขประกัน รหัสแร็ค รุ่นรถ ทะเบียน ชื่อ เบอร์ เลขบิล"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
      </div>

      {data && (
        <div className="wr-numbering">
          {data.next_no
            ? <p>เลขถัดไปของสาขา: <b>{data.branch_code} {data.next_no}</b> · ตั้งเลขเริ่มต้นได้ที่หน้า <Link to="/warranty-register">ทะเบียนประกัน</Link></p>
            : <p className="wr-numbering-warn">สาขานี้ยังไม่ได้ตั้งเลขเริ่มต้น — ตั้งได้ที่หน้า <Link to="/warranty-register">ทะเบียนประกัน</Link></p>}
          {notice && <p className="wr-numbering-ok">{notice}</p>}
        </div>
      )}

      <div className="wr-filters" role="group" aria-label="กรองตามสถานะ">
        {FILTERS.map((f) => (
          <button type="button" key={f.key} className={status === f.key ? 'is-on' : ''} aria-pressed={status === f.key} onClick={() => setStatus(f.key)}>
            {f.label} ({(f.key ? counts[f.key] || 0 : all).toLocaleString()})
          </button>
        ))}
      </div>

      {error && <div className="error-message">{error}</div>}
      {loading && !data ? (
        <div className="loading">กำลังโหลด...</div>
      ) : data && data.rows.length === 0 ? (
        <div className="empty-message">{search.trim() || status ? 'ไม่พบเลขที่ค้นหา' : 'ยังไม่มีเลขประกันแร็ค'}</div>
      ) : data && (
        <div className="quotation-table-wrap">
          <table className="quotation-table">
            <thead>
              <tr>
                <th>เลขประกัน</th>
                <th>รหัสแร็ค / รายการ</th>
                <th>รถ</th>
                <th>ลูกค้า</th>
                <th>ใบงาน / ใบเสร็จ</th>
                <th>สถานะ</th>
                {isManager && <th>จัดการ</th>}
              </tr>
            </thead>
            <tbody>
              {data.rows.map((row) => (
                <tr key={row.id}>
                  <td data-label="เลขประกัน">
                    <b>{row.warranty_label}</b>
                    {row.created_by && <small className="wr-sub">ออกโดย {row.created_by}</small>}
                    {row.shared && <small className="wr-sub wr-shared">เลขนี้ใช้กับรถ 2 คัน</small>}
                  </td>
                  <td data-label="รหัสแร็ค / รายการ">
                    {row.rack_code || '-'}
                    {row.item_text && <small className="wr-sub">{row.item_text}</small>}
                    {row.note && <small className="wr-sub">หมายเหตุ: {row.note}</small>}
                  </td>
                  <td data-label="รถ">{row.license_plate || row.customer_text || '-'}<small className="wr-sub">{[row.brand, row.model].filter(Boolean).join(' ')}</small></td>
                  <td data-label="ลูกค้า">{row.customer_name || '-'}<small className="wr-sub">{row.phone || ''}</small></td>
                  <td data-label="ใบงาน / ใบเสร็จ">
                    {row.job_id ? <Link to={`/jobs/${row.job_id}`}>{row.job_no || 'ดูงาน'}</Link> : '-'}
                    {row.receipt_no && <small className="wr-sub">ใบเสร็จ {row.receipt_no}</small>}
                    <small className="wr-sub">{row.date ? formatDateTh(row.date) : ''}</small>
                  </td>
                  <td data-label="สถานะ">
                    <span className={STATUS[row.status].className}>{STATUS[row.status].label}</span>
                    {row.status === 'void' && <small className="wr-sub">โดย {row.voided_by || '-'}{row.voided_at ? ` · ${formatDbDateTime(row.voided_at)}` : ''}</small>}
                  </td>
                  {isManager && (
                    <td data-label="จัดการ">
                      {row.status === 'void' ? '-' : (
                        <div className="wr-number-actions">
                          <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => changeNumber(row)}>แก้เลข</button>
                          <button type="button" className="btn btn-danger" disabled={busy} onClick={() => voidNumber(row)}>ยกเลิกเลข</button>
                        </div>
                      )}
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
          {data.total > data.rows.length && <p className="wr-more">แสดง {data.rows.length} จาก {data.total.toLocaleString()} เลข ค้นหาเพื่อดูเลขอื่น</p>}
        </div>
      )}
    </div>
  );
}
