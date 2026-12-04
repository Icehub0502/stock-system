import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import client from '../api/client';
import QRScanner from '../components/QRScanner';
import Toast from '../components/Toast';
import { useAuth } from '../context/AuthContext';
import { canChange, isStockman } from '../utils/roles';
import { formatDbDateTime } from '../utils/format';
import '../styles/stockCount.css';

// ใบหยิบอะไหล่: the office prints a slip of the parts on the shelf kept for a car (from อะไหล่ของรถ on the job page) and
// hands it to the stockman. The same slips are on his phone (ใบที่รอหยิบ, his home page); the QR on the paper opens one
// too. He scans each part off the shelf: every scan pays that part out to the car. The office scans in his place when
// he is away.
// Data from /pick-slips (backend/src/routes/pickSlips.routes.js).

const errorOf = (err, fallback) => err.response?.data?.error || fallback;

// the code a scanned label stands for (the old wing-arm labels hold JSON with the code as sku)
function scannedCode(raw) {
  const text = String(raw ?? '').trim();
  if (text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text);
      const code = parsed && (parsed.sku ?? parsed.model_code ?? parsed.code);
      if (typeof code === 'string' && code.trim()) return code.trim();
    } catch {
      // not JSON: the text is the code
    }
  }
  return text;
}

// a code without case or separators: ABC-123 and abc123 are the same code
function compact(text) {
  return String(text ?? '').toUpperCase().replace(/[\s\-_./]/g, '');
}

// a new slip printed at the office shows up on the stockman's phone without reloading
const LIST_REFRESH_MS = 30000;

function SlipList() {
  const [slips, setSlips] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => {
    const load = () => client.get('/pick-slips').then((res) => { setSlips(res.data.data); setError(''); })
      .catch((err) => setError(errorOf(err, 'โหลดไม่สำเร็จ')));
    load();
    const timer = setInterval(load, LIST_REFRESH_MS);
    return () => clearInterval(timer);
  }, []);
  const open = (slips || []).filter((s) => ['open', 'partial'].includes(s.status));
  const closed = (slips || []).filter((s) => !['open', 'partial'].includes(s.status));
  const Item = ({ s }) => (
    <li>
      <Link to={`/pick-slips/${s.id}`} className="sc-round">
        <span className="sc-round-title">{s.slip_no}</span>
        <span className={`sc-chip ps-chip-${s.status}`}>{s.status_label}</span>
        <span>{s.car.text} · {s.car.vehicle}</span>
        <span className="sc-muted">หยิบแล้ว {s.picked}/{s.qty} ชิ้น · พิมพ์เมื่อ {formatDbDateTime(s.issued_at)} โดย {s.issued_by_name || '-'}</span>
      </Link>
    </li>
  );
  return (
    <div className="quotation-page stock-count-page">
      <div className="quotation-header">
        <div>
          <h1>ใบที่รอหยิบ</h1>
          <p className="subtitle">ใบที่ออฟฟิศพิมพ์ให้ ขึ้นที่นี่ด้วย — เปิดใบ หยิบตามชั้น แล้วสแกนอะไหล่ทีละชิ้นเพื่อตัดสต๊อก</p>
        </div>
      </div>
      {error && <div className="error-message">{error}</div>}
      <div className="dash-panel">
        <div className="dash-panel-title">รอหยิบ ({open.length})</div>
        {!slips ? <div className="loading">กำลังโหลด...</div> : open.length === 0 ? <div className="empty-message">ไม่มีใบที่รอหยิบ</div>
          : <ul className="sc-rounds">{open.map((s) => <Item key={s.id} s={s} />)}</ul>}
      </div>
      {closed.length > 0 && (
        <div className="dash-panel">
          <div className="dash-panel-title">ปิดแล้ว (3 วันล่าสุด)</div>
          <ul className="sc-rounds">{closed.map((s) => <Item key={s.id} s={s} />)}</ul>
        </div>
      )}
    </div>
  );
}

function SlipDetail({ id }) {
  const { user } = useAuth();
  const [params, setParams] = useSearchParams();
  const printedRef = useRef(false);
  const [slip, setSlip] = useState(null);
  const [error, setError] = useState('');
  const [toast, setToast] = useState('');
  const [scanning, setScanning] = useState(false);
  const [choice, setChoice] = useState(null); // lines one scanned code fits (left and right of the same code)
  const [busy, setBusy] = useState(false);
  const office = canChange(user, 'office') && !isStockman(user) && user?.role !== 'sales';
  const mayPick = user?.role !== 'sales' && user?.role !== 'accountant';
  const pickable = slip && ['open', 'partial'].includes(slip.status);

  const load = useCallback(() => {
    return client.get(`/pick-slips/${id}`).then((res) => setSlip(res.data.data)).catch((err) => setError(errorOf(err, 'โหลดไม่สำเร็จ')));
  }, [id]);
  useEffect(() => { load(); }, [load]);
  // issued from the job page: print straight away, once (the slip reloads after every part paid out)
  useEffect(() => {
    if (!slip || params.get('print') !== '1' || printedRef.current) return;
    printedRef.current = true;
    setParams({}, { replace: true });
    setTimeout(() => window.print(), 300);
  }, [slip, params, setParams]);

  const pick = async (line) => {
    setBusy(true);
    setChoice(null);
    try {
      const res = await client.post(`/pick-slips/${id}/pick`, { item_id: line.item_id, position: line.position, qty: 1 });
      setError('');
      setToast(res.data.status === 'done'
        ? 'หยิบครบทุกรายการแล้ว ✅ ใบนี้ปิดเอง'
        : `ตัดสต๊อก ${line.code}${line.position_label ? ` (${line.position_label})` : ''} แล้ว — เหลืออีก ${res.data.left} ชิ้น`);
      await load();
    } catch (err) {
      setError(errorOf(err, 'จ่ายของไม่สำเร็จ'));
    } finally {
      setBusy(false);
    }
  };

  const onScan = useCallback((text) => {
    setScanning(false);
    const code = compact(scannedCode(text));
    // the code itself, else a supplier's box barcode written differently (3E3871 for 3E-3871, or with more around it)
    const same = (c) => compact(c) === code;
    const near = (c) => { const k = compact(c); return (k.length >= 5 && code.includes(k)) || (code.length >= 5 && k.includes(code)); };
    const open = (slip?.lines || []).filter((l) => l.left > 0);
    let fits = open.filter((l) => l.codes.some(same));
    if (fits.length === 0) fits = open.filter((l) => l.codes.some(near));
    if (fits.length === 0) {
      const done = (slip?.lines || []).some((l) => l.codes.some((c) => same(c) || near(c)));
      setError(done ? 'รหัสนี้หยิบครบตามใบแล้ว' : `รหัส ${scannedCode(text)} ไม่อยู่ในใบนี้ — ไม่ได้ตัดสต๊อก ตรวจว่าหยิบถูกชิ้น ถูกข้างหรือไม่`);
      return;
    }
    if (fits.length === 1) pick(fits[0]);
    else setChoice(fits);
  }, [slip]); // eslint-disable-line react-hooks/exhaustive-deps

  const cancel = async () => {
    if (!window.confirm('ยกเลิกใบนี้? ของที่สแกนไปแล้วยังนับว่าตัดให้รถคันนี้')) return;
    try {
      await client.post(`/pick-slips/${id}/cancel`);
      load();
    } catch (err) {
      setError(errorOf(err, 'ยกเลิกไม่สำเร็จ'));
    }
  };

  const totals = useMemo(() => (slip ? slip.lines.reduce((t, l) => ({ qty: t.qty + l.qty, picked: t.picked + l.picked_qty }), { qty: 0, picked: 0 }) : null), [slip]);

  if (!slip) return <div className="quotation-page">{error ? <div className="error-message">{error}</div> : <div className="loading">กำลังโหลด...</div>}</div>;

  return (
    <div className="quotation-page stock-count-page">
      <div className="quotation-header ps-noprint">
        <div>
          <Link to="/pick-slips" className="sc-link">← ใบที่รอหยิบ</Link>
          <h1>{slip.slip_no} <span className={`sc-chip ps-chip-${slip.status}`}>{slip.status_label}</span></h1>
          <p className="subtitle">{slip.car.text} · {slip.car.vehicle} · หยิบแล้ว {totals.picked}/{totals.qty} ชิ้น · เรียงตามชั้น</p>
        </div>
      </div>
      {error && <div className="error-message ps-noprint">{error}</div>}

      <div className="dash-panel ps-noprint">
        <div className="jp-actions">
          {pickable && mayPick && (
            <button type="button" className="btn btn-primary ps-scan" onClick={() => { setError(''); setScanning((s) => !s); }}>
              {scanning ? 'ปิดกล้อง' : '📷 สแกนอะไหล่'}
            </button>
          )}
          {office && <button type="button" className="btn btn-secondary" onClick={() => window.print()}>🖨️ พิมพ์อีกครั้ง</button>}
          {office && pickable && <button type="button" className="btn btn-danger" onClick={cancel}>ยกเลิกใบนี้</button>}
          {office && <Link to={`/jobs/${slip.job_id}`} className="btn btn-secondary">หน้างานของรถ</Link>}
        </div>
        {scanning && <QRScanner active={scanning} onResult={onScan} errorHint={'กด "ปิดกล้อง" แล้วกดปุ่ม "ตัด 1 ชิ้น" ที่แถวของอะไหล่ในใบแทน'} />}
        {choice && (
          <div className="jp-notice">
            รหัสนี้ใช้ได้หลายตำแหน่ง เลือกข้างที่หยิบ:{' '}
            {choice.map((l) => <button key={l.id} type="button" className="btn btn-primary" disabled={busy} onClick={() => pick(l)}>{l.position_label || 'ชิ้นนี้'}</button>)}
          </div>
        )}
      </div>

      {/* the printed slip */}
      <div className="dash-panel ps-print">
        <div className="ps-head">
          <div>
            <div className="ps-title">ใบหยิบอะไหล่ {slip.slip_no}</div>
            <div><b>{slip.car.text}</b> · {slip.car.vehicle}</div>
            <div className="sc-muted">ใบเสนอราคา {slip.quotation_no || '-'} · พิมพ์เมื่อ {formatDbDateTime(slip.issued_at)} โดย {slip.issued_by_name || '-'}</div>
          </div>
          <img src={slip.qr} alt="QR ของใบหยิบ" className="ps-qr" />
        </div>
        <table className="jp-table ps-table">
          <thead>
            <tr><th>ชั้น</th><th>รหัส</th><th>รายการ</th><th>ตำแหน่ง</th><th>จำนวน</th><th>หยิบแล้ว</th>{pickable && mayPick && <th className="ps-noprint" aria-label="ตัดเอง" />}</tr>
          </thead>
          <tbody>
            {slip.lines.map((l) => (
              <tr key={l.id} className={l.left === 0 ? 'ps-done' : ''}>
                <td data-label="ชั้น" className={l.location ? '' : 'ps-no-shelf'}><b>{l.location || '-'}</b></td>
                <td className="sc-code" data-label="รหัส">{l.code}</td>
                <td>{l.description}<div className="sc-muted">{l.category_name}</div></td>
                <td data-label="ตำแหน่ง">{l.position_label || '-'}</td>
                <td data-label="จำนวน">{l.qty}</td>
                <td data-label="หยิบแล้ว">{l.left === 0 ? '✅ ตัดแล้ว' : '☐'} {l.picked_qty}/{l.qty}</td>
                {pickable && mayPick && (
                  <td className="ps-noprint">
                    {l.left > 0 && (
                      <button type="button" className="btn btn-secondary" disabled={busy}
                        onClick={() => window.confirm(`ป้ายสแกนไม่ได้? ยืนยันตัดสต๊อก ${l.code}${l.position_label ? ` (${l.position_label})` : ''} 1 ชิ้นให้รถคันนี้`) && pick(l)}>
                        ตัด 1 ชิ้น
                      </button>
                    )}
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
        {slip.waiting?.length > 0 && (
          <div className="ps-waiting">
            <b>ของที่ยังไม่พร้อม — ยังไม่ต้องหยิบ:</b>
            <ul>{slip.waiting.map((w, i) => <li key={i}>{w.name}{w.code ? ` · ${w.code}` : ''} · {w.qty} ชิ้น · {w.state_label}</li>)}</ul>
          </div>
        )}
        <div className="ps-signs">
          <div>ผู้พิมพ์ใบ (ออฟฟิศ)</div>
          <div>ผู้หยิบของ (สต๊อกแมน)</div>
          <div>ผู้รับของ (ช่าง)</div>
        </div>
      </div>
      <Toast message={toast} onDone={() => setToast('')} />
    </div>
  );
}

export default function PickSlipPage() {
  const { id } = useParams();
  return id ? <SlipDetail id={id} /> : <SlipList />;
}
