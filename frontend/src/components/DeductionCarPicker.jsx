import React, { useEffect, useMemo, useState } from 'react';
import client from '../api/client';
import { carLabel, isPlateLike } from '../utils/deductionCar';
import { formatDateTh } from '../utils/dateGroups';
import '../styles/carPicker.css';

// Picks the car a stock deduction is for: a car of the day's job board (and cars from the days before still in the
// shop), a plate typed by hand when the car is not on the board, or "not for a car" with a reason. value / onChange
// use the shape of utils/deductionCar.js. Used by the stock deduction page and the scan page's pay-out mode.
export default function DeductionCarPicker({ date, value, onChange }) {
  const [cars, setCars] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [search, setSearch] = useState('');
  const [alt, setAlt] = useState(null); // null | 'plate' | 'none'
  const [plate, setPlate] = useState('');
  const [reason, setReason] = useState('');
  const [altError, setAltError] = useState('');

  useEffect(() => {
    if (value) return undefined;
    let cancelled = false;
    setLoading(true);
    setLoadError('');
    client.get('/stock-deductions/cars', { params: { date } })
      .then((res) => { if (!cancelled) setCars(res.data.data || []); })
      .catch(() => { if (!cancelled) setLoadError('โหลดรายชื่อรถไม่สำเร็จ'); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [date, value]);

  // a fresh picker next time: "เปลี่ยนรถ" should list every car again, not the last search
  const choose = (next) => {
    setSearch('');
    setAlt(null);
    setPlate('');
    setReason('');
    setAltError('');
    onChange(next);
  };

  const shown = useMemo(() => {
    const term = search.trim().toLowerCase().replace(/\s+/g, '');
    if (!term) return cars;
    return cars.filter((c) => [c.queue_no, c.plate, c.vehicle, c.customer_name, c.quotation_no]
      .join(' ').toLowerCase().replace(/\s+/g, '').includes(term));
  }, [cars, search]);

  if (value) {
    return (
      <div className="car-picker-chosen">
        <span className="car-picker-chosen-icon" aria-hidden="true">🚗</span>
        <span className="car-picker-chosen-text">
          <small>ตัดให้รถ</small>
          <strong>{carLabel(value)}</strong>
        </span>
        <button type="button" className="car-picker-change" onClick={() => onChange(null)}>เปลี่ยนรถ</button>
      </div>
    );
  }

  const usePlate = () => {
    if (!isPlateLike(plate)) return setAltError('พิมพ์ทะเบียนให้ถูก (ต้องมีตัวเลข ไม่เกิน 30 ตัว)');
    choose({ type: 'plate', plate: plate.trim().replace(/\s+/g, ' ') });
  };
  const useNone = () => {
    if (!reason.trim()) return setAltError('ใส่เหตุผลว่าเอาไปใช้อะไร');
    choose({ type: 'none', reason: reason.trim() });
  };

  return (
    <div className="car-picker">
      <p className="car-picker-title">ตัดให้รถคันไหน <span className="car-picker-required">*</span></p>
      <input
        type="search"
        className="car-picker-search"
        placeholder="ค้นหา ทะเบียน / คิว / รุ่น / ชื่อลูกค้า"
        value={search}
        onChange={(e) => setSearch(e.target.value)}
        aria-label="ค้นหารถ"
      />
      <div className="car-picker-list" role="list">
        {loading && <p className="car-picker-empty">กำลังโหลดรายชื่อรถ...</p>}
        {!loading && loadError && <p className="car-picker-empty car-picker-error">{loadError}</p>}
        {!loading && !loadError && shown.length === 0 && (
          <p className="car-picker-empty">{cars.length === 0 ? 'วันนี้ยังไม่มีรถในกระดานงาน' : 'ไม่พบรถที่ค้นหา'}</p>
        )}
        {!loading && shown.map((c) => (
          <button key={c.job_id} type="button" role="listitem" className="car-picker-item" onClick={() => choose({ type: 'job', job: c })}>
            <span className="car-picker-queue">{c.queue_no ? `คิว ${c.queue_no}` : '—'}</span>
            <span className="car-picker-main">
              <strong>{c.plate || 'ไม่มีทะเบียน'}</strong>
              <small>
                {[c.vehicle, c.customer_name, c.quotation_no].filter(Boolean).join(' · ')}
                {c.job_date !== date && ` · รับรถ ${formatDateTh(c.job_date)}`}
              </small>
            </span>
          </button>
        ))}
      </div>

      <div className="car-picker-alts">
        <button type="button" className={`car-picker-alt${alt === 'plate' ? ' is-on' : ''}`} onClick={() => { setAlt(alt === 'plate' ? null : 'plate'); setAltError(''); }}>
          รถไม่อยู่ในรายการ — พิมพ์ทะเบียน
        </button>
        <button type="button" className={`car-picker-alt${alt === 'none' ? ' is-on' : ''}`} onClick={() => { setAlt(alt === 'none' ? null : 'none'); setAltError(''); }}>
          ไม่ใช่ของรถ (ใช้ในร้าน / อื่นๆ)
        </button>
      </div>
      {alt === 'plate' && (
        <div className="car-picker-alt-form">
          <input type="text" placeholder="เช่น กค 863 กรุงเทพ" value={plate} maxLength={30}
            onChange={(e) => { setPlate(e.target.value); setAltError(''); }}
            onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); usePlate(); } }}
            aria-label="ทะเบียนรถ" autoFocus />
          <button type="button" className="btn-primary" onClick={usePlate}>ใช้ทะเบียนนี้</button>
        </div>
      )}
      {alt === 'none' && (
        <div className="car-picker-alt-form">
          <input type="text" placeholder="เอาไปใช้อะไร เช่น ใช้ในร้าน / ของเสีย" value={reason} maxLength={200}
            onChange={(e) => { setReason(e.target.value); setAltError(''); }}
            onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); useNone(); } }}
            aria-label="เหตุผล" autoFocus />
          <button type="button" className="btn-primary" onClick={useNone}>ตกลง</button>
        </div>
      )}
      {altError && <p className="car-picker-error">{altError}</p>}
    </div>
  );
}
