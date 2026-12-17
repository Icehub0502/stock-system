import React, { useCallback, useEffect, useState } from 'react';
import client from '../../api/client';
import { thaiDay, todayYmd } from './dashFormat';

// Days the shop is closed besides Sundays (GET/POST/DELETE /api/dashboard/holidays). The averages per day, the days left
// and the forecasts leave them out. Managers and the owner only.
export default function ShopHolidays({ onClose, onChanged }) {
  const [list, setList] = useState(null);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(() => client.get('/dashboard/holidays')
    .then((res) => setList(res.data.data))
    .catch((err) => setError(err.response?.data?.error || 'โหลดวันหยุดร้านไม่สำเร็จ')), []);
  useEffect(() => { load(); }, [load]);

  const change = async (request, failText) => {
    setBusy(true);
    setError('');
    try {
      await request();
      await load();
      onChanged();
      return true;
    } catch (err) {
      setError(err.response?.data?.error || failText);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const add = async (e) => {
    e.preventDefault();
    if (!from) { setError('เลือกวันที่หยุดก่อน'); return; }
    if (to && to < from) { setError('วันสุดท้ายต้องไม่มาก่อนวันแรก'); return; }
    const ok = await change(() => client.post('/dashboard/holidays', { from, to: to || from, note }), 'บันทึกวันหยุดร้านไม่สำเร็จ');
    if (ok) { setFrom(''); setTo(''); setNote(''); }
  };

  return (
    <div className="modal-backdrop" onClick={busy ? undefined : onClose}>
      <div className="modal-card dsh-holidays" role="dialog" aria-modal="true" aria-label="วันหยุดร้าน" onClick={(e) => e.stopPropagation()}>
        <h3 className="modal-title">วันหยุดร้าน</h3>
        <p className="dsh-muted">ใส่วันที่ร้านปิดนอกจากวันอาทิตย์ เช่น ปีใหม่ ระบบจะไม่นับวันนั้นในค่าเฉลี่ยต่อวัน วันที่เหลือ และคาดการณ์</p>
        <form className="dsh-holiday-form" onSubmit={add}>
          <label>วันแรก<input type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></label>
          <label>วันสุดท้าย (หยุดวันเดียวไม่ต้องใส่)<input type="date" value={to} min={from || undefined} onChange={(e) => setTo(e.target.value)} /></label>
          <label>หมายเหตุ<input type="text" maxLength={100} value={note} onChange={(e) => setNote(e.target.value)} placeholder="เช่น ปีใหม่" /></label>
          <button type="submit" className="btn-primary" disabled={busy}>{busy ? 'กำลังบันทึก...' : 'เพิ่มวันหยุด'}</button>
        </form>
        {error && <p className="error-text" role="alert">{error}</p>}
        {list && list.length === 0 && <p className="dsh-muted">ยังไม่มีวันหยุดตั้งแต่เดือนนี้เป็นต้นไป</p>}
        {list && list.length > 0 && (
          <ul className="dsh-holiday-list">
            {list.map((h) => (
              <li key={h.date} className={h.date < todayYmd() ? 'dsh-muted' : undefined}>
                <span><strong>{thaiDay(h.date, true)}</strong> {h.note}</span>
                <button
                  type="button"
                  disabled={busy}
                  aria-label={`ลบวันหยุด ${thaiDay(h.date, true)}`}
                  onClick={() => change(() => client.delete(`/dashboard/holidays/${h.date}`), 'ลบวันหยุดร้านไม่สำเร็จ')}
                >
                  ลบ
                </button>
              </li>
            ))}
          </ul>
        )}
        <div className="modal-actions"><button type="button" onClick={onClose} disabled={busy}>ปิด</button></div>
      </div>
    </div>
  );
}
