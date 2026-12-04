import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import client from '../api/client';
import { useAuth } from '../context/AuthContext';
import { canChange, isStockman } from '../utils/roles';
import '../styles/stockCount.css';

// อะไหล่ของรถคันนี้ on the job page: the parts of the approved bill the shop keeps in stock, with the code the system
// filled in for each (the office changes a wrong one with "เปลี่ยน"), and one button that prints the pick slip for the
// stockman. Parts not on the shelf go to the ต้องสั่ง page. Hidden while the branch has not switched the feature on, and
// for cars from before it did. Data from /job-parts (backend/src/routes/jobParts.routes.js).

const errorOf = (err, fallback) => err.response?.data?.error || fallback;

export function PartState({ row }) {
  const extra = row.state === 'to_order' && row.covered > 0 ? ` (มีในสต๊อก ${row.covered} สั่งเพิ่ม ${row.short})` : '';
  return <span className={`jp-state jp-state-${row.state}`}>{row.state_label}{extra}</span>;
}

export function lastBuyText(lastBuy) {
  if (!lastBuy) return '';
  const date = lastBuy.bill_date ? new Date(`${lastBuy.bill_date}T00:00:00`).toLocaleDateString('th-TH', { day: 'numeric', month: 'short' }) : '';
  const price = lastBuy.unit_cost !== null && lastBuy.unit_cost !== undefined ? ` ${Number(lastBuy.unit_cost).toLocaleString('th-TH')} บาท` : '';
  return `ซื้อล่าสุดจาก ${lastBuy.supplier_name}${price}${date ? ` (${date})` : ''}`;
}

// Picks the stock item (code) of one part: the items of its category, the car's own first
function PartPicker({ row, onDone, onCancel }) {
  const [candidates, setCandidates] = useState(null);
  const [q, setQ] = useState('');
  const [chosen, setChosen] = useState(null);
  const [alloc, setAlloc] = useState({});
  const [qty, setQty] = useState(row.qty);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [carLabel, setCarLabel] = useState('');
  const [remember, setRemember] = useState(true);
  const boxRef = useRef(null);
  // the picker opens under its row: bring it into view (on a phone the row alone fills the screen)
  useEffect(() => { boxRef.current?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' }); }, []);
  // once a code is chosen, its warning and the button to use it come into view
  const useBtnRef = useRef(null);
  useEffect(() => { if (chosen) useBtnRef.current?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' }); }, [chosen]);

  const load = useCallback((query = '') => {
    client.get(`/job-parts/rows/${row.id}/candidates`, { params: query ? { q: query } : {} })
      .then((res) => { setCandidates(res.data.data); setCarLabel(res.data.car_label || ''); })
      .catch((err) => setError(errorOf(err, 'โหลดไม่สำเร็จ')));
  }, [row.id]);
  useEffect(() => { load(); }, [load]);

  const choose = (c) => {
    setChosen(c);
    setAlloc(c.suggested || {});
    setQty(row.qty);
    // a code whose own record names another car is not remembered unless staff say so
    setRemember(!c.other_car);
  };
  // the stock does not list this car for the code yet: staff can teach it, so the next such car gets it by itself
  const canRemember = Boolean(chosen && !chosen.fits && carLabel);

  const total = chosen?.positions.length ? Object.values(alloc).reduce((s, v) => s + (Number(v) || 0), 0) : Number(qty);
  const pick = async () => {
    setBusy(true);
    setError('');
    try {
      const body = chosen.positions.length
        ? { item_id: chosen.item_id, positions: Object.fromEntries(Object.entries(alloc).map(([k, v]) => [k, Number(v) || 0])) }
        : { item_id: chosen.item_id, qty: Number(qty) };
      if (canRemember && remember) body.remember_fitment = true;
      await client.post(`/job-parts/rows/${row.id}/pick`, body);
      onDone();
    } catch (err) {
      setError(errorOf(err, 'เลือกรหัสไม่สำเร็จ'));
    } finally {
      setBusy(false);
    }
  };

  // nothing on the shelf fits this car: the part goes to ต้องสั่ง without a code
  const orderNew = async () => {
    setBusy(true);
    setError('');
    try {
      await client.patch(`/job-parts/rows/${row.id}`, { order_without_code: true });
      onDone();
    } catch (err) {
      setError(errorOf(err, 'บันทึกไม่สำเร็จ'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="jp-picker" ref={boxRef}>
      <div className="jp-group-head">
        <strong>เลือกรหัสสำหรับ "{row.line_name}" ({row.qty} ชิ้น)</strong>
        <button type="button" className="sc-link" onClick={onCancel}>ปิด</button>
      </div>
      <form onSubmit={(e) => { e.preventDefault(); load(q.trim()); }} className="sc-find-form">
        <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="ค้นรหัส/ชื่อ (ทุกหมวด)" aria-label="ค้นหารหัส" />
        <button type="submit" className="btn btn-secondary" disabled={q.trim().length > 0 && q.trim().length < 2}>ค้นหา</button>
      </form>
      {error && <div className="error-message">{error}</div>}
      {!candidates ? <div className="loading">กำลังโหลด...</div> : candidates.length === 0 ? (
        <div className="empty-message">ไม่พบอะไหล่ในสต๊อกที่ตรงกัน — ค้นด้วยรหัส หรือกด "ไม่มีในสต๊อก สั่งใหม่"</div>
      ) : (
        <ul className="jp-cands">
          {candidates.map((c) => (
            <li key={c.item_id} className={`jp-cand ${chosen?.item_id === c.item_id ? 'chosen' : ''}`}>
              <div className="jp-cand-head" onClick={() => choose(c)} role="button" tabIndex={0} onKeyDown={(e) => { if (e.key === 'Enter') choose(c); }}>
                <span><strong className="sc-code">{c.code}</strong> {c.description} <span className="sc-muted">· {c.category_name}</span>{c.fits && <span className="jp-fits">ใช้กับรถคันนี้</span>}{c.pair && <span className="jp-pair">1 ชิ้น = 1 คู่ (ซ้าย+ขวา)</span>}</span>
                <span className="sc-muted">
                  {c.positions.length ? c.positions.map((p) => `${p.position_label} ${p.qty}`).join(' · ') : `คงเหลือ ${c.stock_qty}`}
                </span>
              </div>
              {chosen?.item_id === c.item_id && (
                <>
                  {c.positions.length ? (
                    <div className="jp-pos-grid">
                      {c.positions.map((p) => (
                        <label key={p.position}>
                          {p.position_label}
                          <input type="number" min="0" inputMode="numeric" value={alloc[p.position] ?? ''} placeholder="0"
                            onChange={(e) => setAlloc((a) => ({ ...a, [p.position]: e.target.value }))} />
                        </label>
                      ))}
                    </div>
                  ) : (
                    <div className="jp-pos-grid">
                      <label>จำนวน<input type="number" min="1" max={row.qty} inputMode="numeric" value={qty} onChange={(e) => setQty(e.target.value)} /></label>
                    </div>
                  )}
                  {total < row.qty && total > 0 && <p className="sc-note">เลือกรหัสนี้ {total} ชิ้น ที่เหลือ {row.qty - total} ชิ้นเลือกรหัสอื่นต่อได้ (เช่น โช๊คหน้ากับหลังคนละรหัส)</p>}
                  {c.other_car && (
                    <p className="jp-warn">⚠️ รหัสนี้บันทึกไว้ว่าเป็นของ {c.other_car} ไม่ใช่ {carLabel || 'รถคันนี้'} — ตรวจให้แน่ใจก่อนใช้</p>
                  )}
                  {canRemember && (
                    <label className="jp-remember">
                      <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
                      จำไว้ว่ารหัสนี้ใช้กับ {carLabel} ด้วย (คันต่อไประบบจะเลือกให้เอง)
                    </label>
                  )}
                  <button type="button" ref={useBtnRef} className="btn btn-primary jp-use" disabled={busy || total < 1 || total > row.qty} onClick={pick}>ใช้รหัสนี้</button>
                </>
              )}
            </li>
          ))}
        </ul>
      )}
      <div className="jp-actions" style={{ marginTop: 8 }}>
        <button type="button" className="btn btn-secondary" disabled={busy} onClick={orderNew}>ไม่มีในสต๊อก สั่งใหม่</button>
      </div>
    </div>
  );
}

export default function JobPartsSection({ jobId }) {
  const { user } = useAuth();
  const editable = canChange(user, 'office') && user?.role !== 'sales' && !isStockman(user);
  const navigate = useNavigate();
  const [data, setData] = useState(null);
  const [issuing, setIssuing] = useState(false);
  const [picking, setPicking] = useState(null);
  const [error, setError] = useState('');

  const load = useCallback(() => {
    client.get(`/job-parts/job/${jobId}`).then((res) => setData(res.data.data)).catch((err) => setError(errorOf(err, 'โหลดอะไหล่ของรถไม่สำเร็จ')));
  }, [jobId]);
  useEffect(() => { load(); }, [load]);

  const run = async (request, fallback) => {
    try {
      await request();
      setError('');
      load();
    } catch (err) {
      setError(errorOf(err, fallback));
    }
  };
  const patch = (row, body) => run(() => client.patch(`/job-parts/rows/${row.id}`, body), 'บันทึกไม่สำเร็จ');
  // "เปลี่ยน": the code goes back, and the row offers the codes that fit the car
  const unpick = (row) => run(() => client.post(`/job-parts/rows/${row.id}/unpick`), 'เปลี่ยนรหัสไม่สำเร็จ');
  // one tap on a code the stock lists for this car
  const pickChoice = (row, c) => {
    if (!c.pick) { setPicking(row.id); return; }
    run(() => client.post(`/job-parts/rows/${row.id}/pick`, { item_id: c.item_id, ...c.pick }), 'เลือกรหัสไม่สำเร็จ');
  };

  // the slip for the stockman: printed straight away, and on his phone too
  const printSlip = async () => {
    setIssuing(true);
    try {
      const res = await client.post('/pick-slips', { job_id: jobId });
      navigate(`/pick-slips/${res.data.id}?print=1`);
    } catch (err) {
      setError(errorOf(err, 'พิมพ์ใบไม่สำเร็จ'));
    } finally {
      setIssuing(false);
    }
  };

  if (!data || !data.enabled) return null;
  const toOrder = data.rows.filter((r) => r.state === 'to_order').length;
  const rows = data.rows.filter((r) => r.state !== 'cancelled');

  return (
    <div className="dash-panel">
      <div className="dash-panel-title" style={{ display: 'flex', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
        อะไหล่ของรถคันนี้
        {toOrder > 0 && <Link to="/parts-orders" className="sc-link">ต้องสั่ง {toOrder} รายการ →</Link>}
      </div>
      {error && <div className="error-message">{error}</div>}
      {(data.ready_to_print > 0 || data.open_slips?.length > 0) && (
        <div className="jp-actions" style={{ marginBottom: 8, alignItems: 'center' }}>
          {editable && data.ready_to_print > 0 && (
            <button type="button" className="btn btn-primary jp-print" disabled={issuing} onClick={printSlip}>
              🖨️ พิมพ์ใบให้สต๊อก ({data.ready_to_print} ชิ้น)
            </button>
          )}
          {data.open_slips?.map((sl) => (
            <span key={sl.id} className="jp-slip">
              ใบ {sl.slip_no} · รอสต๊อกหยิบ อีก {sl.left} ชิ้น{' '}
              <Link to={`/pick-slips/${sl.id}`} className="sc-link">{editable ? 'สแกนแทนสต๊อก →' : 'เปิดใบ →'}</Link>
            </span>
          ))}
        </div>
      )}
      {rows.length === 0 ? (
        <div className="empty-message">ไม่มีอะไหล่ในสต๊อกที่ต้องตัดให้รถคันนี้ — ระบบดึงจากใบเสนอราคาที่อนุมัติแล้ว</div>
      ) : (
        <div className="sc-table-wrap">
          <table className="jp-table">
            <thead>
              <tr><th>รายการในบิล</th><th>รหัสอะไหล่</th><th>จำนวน</th><th>สถานะ</th>{editable && <th aria-label="จัดการ" />}</tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <React.Fragment key={r.id}>
                  <tr className={r.with_arm ? 'jp-row-muted' : ''}>
                    <td>
                      {r.line_name}
                      {r.off_bill && !r.with_arm && <div className="jp-offbill">⚠️ รายการนี้ไม่อยู่ในบิลแล้ว</div>}
                    </td>
                    <td>
                      {r.code ? (
                        <><span className="sc-code">{r.code}</span>{r.position_label && <span className="sc-muted"> · {r.position_label}</span>}<div className="sc-muted">{r.item_description}</div></>
                      ) : r.with_arm ? <span className="sc-muted">มากับปีกนกในบิลนี้ ไม่ต้องตัด</span>
                        : <span className="sc-muted">{r.state === 'pick_code' ? 'เลือกรหัส' : 'ไม่มีในสต๊อกสำหรับรถคันนี้'}</span>}
                      {r.pair && <div className="jp-pair">1 ชิ้น = 1 คู่ ใช้ทั้งซ้ายและขวา</div>}
                      {r.state === 'pick_code' && r.choices?.length > 0 && (
                        <div className="jp-choices">
                          {r.choices.map((c) => (
                            editable
                              ? <button key={c.item_id} type="button" className="jp-choice" title={c.description} onClick={() => pickChoice(r, c)}>{c.code} · มี {c.stock}{c.pair ? ' คู่' : ''}</button>
                              : <span key={c.item_id} className="jp-choice">{c.code} · มี {c.stock}{c.pair ? ' คู่' : ''}</span>
                          ))}
                        </div>
                      )}
                    </td>
                    <td data-label="จำนวน">{r.qty}</td>
                    <td data-label="สถานะ"><PartState row={r} /></td>
                    {editable && (
                      <td>
                        <div className="jp-actions">
                          {r.state === 'pick_code' && (
                            <button type="button" className="btn btn-secondary" onClick={() => setPicking(r.id)}>{r.choices?.length ? 'รหัสอื่น…' : 'เลือกรหัส'}</button>
                          )}
                          {!r.item_id && r.order_without_code && !r.order_status && (
                            <button type="button" className="btn btn-secondary" onClick={() => setPicking(r.id)}>เปลี่ยน</button>
                          )}
                          {r.item_id && !['ordered', 'arrived'].includes(r.order_status) && r.state !== 'used' && (
                            <button type="button" className="btn btn-secondary" onClick={() => unpick(r)}>เปลี่ยน</button>
                          )}
                          {/* a part the car does not need after all: not picked, not ordered, its stock freed */}
                          {['pick_code', 'in_stock', 'to_order'].includes(r.state) && (
                            <button type="button" className="btn btn-secondary" onClick={() => patch(r, { not_needed: true })}>ไม่ต้องใช้</button>
                          )}
                          {r.state === 'not_needed' && !r.with_arm && (
                            <button type="button" className="btn btn-secondary" onClick={() => patch(r, { not_needed: false })}>ใช้</button>
                          )}
                        </div>
                      </td>
                    )}
                  </tr>
                  {picking === r.id && (
                    <tr>
                      <td colSpan={editable ? 5 : 4}>
                        <PartPicker row={r} onCancel={() => setPicking(null)} onDone={() => { setPicking(null); load(); }} />
                      </td>
                    </tr>
                  )}
                </React.Fragment>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
