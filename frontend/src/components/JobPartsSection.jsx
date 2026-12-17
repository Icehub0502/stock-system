import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import client from '../api/client';
import { useAuth } from '../context/AuthContext';
import { canChange, isStockman } from '../utils/roles';
import { copyTextToClipboard } from '../utils/lineQuoteText';
import '../styles/stockCount.css';

// อะไหล่ของรถคันนี้ on the job page: every parts task of the car in one box, in three groups (owner 2026-12-04):
//   รอหยิบ   on the shelf and kept for the car — one button prints the pick slip, which the stockman also sees in the system
//   ต้องสั่ง  one card per suggested supplier with the message to copy for its LINE chat; parts with no code yet sit here too,
//            with the codes on the shelf that fit the car (picking one moves the part to รอหยิบ)
//   ตัดแล้ว   folded away, with the parts the car turned out not to need
// Hidden while the branch has not switched the feature on, and for cars from before it did.
// Data from /job-parts (backend/src/routes/jobParts.routes.js).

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
// Why the system suggests this supplier for the row
export function whyText(r) {
  if (r.supplier_source === 'chosen') return 'คุณเลือกร้านนี้เอง';
  if (r.supplier_source === 'history') return lastBuyText(r.last_buy).replace('ซื้อล่าสุดจาก', 'ซื้อครั้งล่าสุดจากร้านนี้:');
  if (r.supplier_source === 'category') return `ยังไม่เคยซื้อชิ้นนี้ แต่ร้านนี้ขายหมวด${r.category_name || 'นี้'}`;
  return 'ไม่เคยซื้อ และยังไม่มีร้านไหนตั้งว่าขายหมวดนี้';
}

export function SupplierSelect({ row, suppliers, label, onPick }) {
  return (
    <select value="" onChange={(e) => e.target.value && onPick(row, e.target.value)} aria-label={label} className="jp-supplier-select">
      <option value="">{label}</option>
      {suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
    </select>
  );
}

// The three groups of the box (owner 2026-12-04: only three states). A part with no code yet sits under ต้องสั่ง
// until the office picks a code on the shelf; ไม่ต้องใช้ / มากับปีกนก / delivered without it fold away under ตัดแล้ว.
const READY = ['in_stock', 'arrived'];
const TO_ORDER = ['pick_code', 'to_order', 'ordered'];
const DONE = ['used', 'not_used', 'not_needed'];

function qtyText(r) {
  return `× ${r.short && r.short < r.qty ? r.short : r.qty}${r.pair ? ' คู่' : ''}`;
}

function CodeText({ r }) {
  if (!r.code) return null;
  return (
    <>
      {' · '}<span className="sc-code">{r.code}</span>
      {r.position_label && <span className="sc-muted"> {r.position_label}</span>}
    </>
  );
}

export default function JobPartsSection({ jobId }) {
  const { user } = useAuth();
  const editable = canChange(user, 'office') && user?.role !== 'sales' && !isStockman(user);
  const navigate = useNavigate();
  const [data, setData] = useState(null);
  const [suppliers, setSuppliers] = useState([]);
  const [issuing, setIssuing] = useState(false);
  const [picking, setPicking] = useState(null);
  const [changingSupplier, setChangingSupplier] = useState(null);
  const [shownMessage, setShownMessage] = useState(null);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  const load = useCallback(() => {
    client.get(`/job-parts/job/${jobId}`).then((res) => setData(res.data.data)).catch((err) => setError(errorOf(err, 'โหลดอะไหล่ของรถไม่สำเร็จ')));
  }, [jobId]);
  useEffect(() => { load(); }, [load]);
  // the supplier list, only once the car has something to order
  const needsSuppliers = editable && Boolean(data?.order_groups?.length);
  useEffect(() => {
    if (needsSuppliers && suppliers.length === 0) client.get('/suppliers').then((res) => setSuppliers(res.data.data || [])).catch(() => {});
  }, [needsSuppliers, suppliers.length]);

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
  // "เปลี่ยนรหัส": the code goes back, and the row offers the codes that fit the car
  const unpick = (row) => run(() => client.post(`/job-parts/rows/${row.id}/unpick`), 'เปลี่ยนรหัสไม่สำเร็จ');
  // one tap on a code the stock lists for this car
  const pickChoice = (row, c) => {
    if (!c.pick) { setPicking(row.id); return; }
    run(() => client.post(`/job-parts/rows/${row.id}/pick`, { item_id: c.item_id, ...c.pick }), 'เลือกรหัสไม่สำเร็จ');
  };
  const setSupplier = (row, supplierId) => {
    setChangingSupplier(null);
    patch(row, { supplier_id: Number(supplierId) });
  };
  const copyMessage = async (group) => {
    const ok = await copyTextToClipboard(group.message);
    if (ok === false) {
      setShownMessage(group.supplier_id);
      setNotice('คัดลอกไม่สำเร็จ — คัดลอกข้อความในกรอบเอง');
    } else {
      setShownMessage(null);
      setNotice(`คัดลอกข้อความสั่ง ${group.supplier_name} แล้ว — วางในไลน์ร้านได้เลย`);
    }
  };

  // the pick slip: printed for the stockman, and on his list in the system too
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
  const rows = data.rows.filter((r) => r.state !== 'cancelled');
  const ready = rows.filter((r) => READY.includes(r.state));
  const noCode = rows.filter((r) => r.state === 'pick_code');
  const ordered = rows.filter((r) => r.state === 'ordered');
  const toOrderCount = rows.filter((r) => TO_ORDER.includes(r.state)).length;
  const done = rows.filter((r) => DONE.includes(r.state));
  const usedCount = done.filter((r) => r.state === 'used').length;
  const skipped = done.length - usedCount;

  const picker = (r) => picking === r.id && (
    <PartPicker row={r} onCancel={() => setPicking(null)} onDone={() => { setPicking(null); load(); }} />
  );
  const offBill = (r) => r.off_bill && !r.with_arm && <div className="jp-offbill">⚠️ รายการนี้ไม่อยู่ในบิลแล้ว</div>;
  const notNeededBtn = (r) => (
    <button type="button" className="btn btn-secondary" onClick={() => patch(r, { not_needed: true })}>ไม่ต้องใช้</button>
  );
  // the code of a row to order: a wrong one goes back, a row ordered without one can still get one from the shelf
  const codeBtn = (r) => {
    if (r.item_id && !['ordered', 'arrived'].includes(r.order_status)) return <button type="button" className="btn btn-secondary" onClick={() => unpick(r)}>เปลี่ยนรหัส</button>;
    if (!r.item_id && r.order_without_code && !r.order_status) return <button type="button" className="btn btn-secondary" onClick={() => setPicking(r.id)}>เลือกรหัส</button>;
    return null;
  };

  return (
    <div className="dash-panel">
      <div className="jp-box-head">
        <div className="dash-panel-title" style={{ margin: 0 }}>อะไหล่ของรถคันนี้</div>
        {rows.length > 0 && (
          <div className="jp-counts">
            <span className="jp-count jp-count-ready">รอหยิบ {ready.length}</span>
            <span className="jp-count jp-count-order">ต้องสั่ง {toOrderCount}</span>
            <span className="jp-count jp-count-done">ตัดแล้ว {usedCount}{skipped > 0 && ` · ไม่ต้องใช้ ${skipped}`}</span>
          </div>
        )}
      </div>
      {error && <div className="error-message">{error}</div>}
      {rows.length === 0 ? (
        <div className="empty-message">ไม่มีอะไหล่ในสต๊อกที่ต้องตัดให้รถคันนี้ — ระบบดึงจากใบเสนอราคาที่อนุมัติแล้ว</div>
      ) : (
        <>
          {/* 1. รอหยิบ: on the shelf, kept for this car */}
          <section className="jp-sec">
            <div className="jp-sec-head">
              <h3>📦 รอหยิบ <span className="sc-muted">— มีของในสต๊อก</span></h3>
              {editable && data.ready_to_print > 0 && (
                <button type="button" className="btn btn-primary jp-print" disabled={issuing} onClick={printSlip}>
                  🖨️ พิมพ์ใบหยิบ ({data.ready_to_print} ชิ้น)
                </button>
              )}
            </div>
            {data.open_slips?.map((sl) => (
              <div key={sl.id} className="jp-slip">
                ใบหยิบ {sl.slip_no} · สต๊อกเห็นในระบบแล้ว · ยังไม่หยิบ {sl.left} ชิ้น{' '}
                <Link to={`/pick-slips/${sl.id}`} className="sc-link">{editable ? 'สแกนแทนสต๊อก →' : 'เปิดใบ →'}</Link>
              </div>
            ))}
            {ready.length === 0 ? <p className="sc-muted jp-none">ไม่มี</p> : (
              <ul className="jp-order-rows">
                {ready.map((r) => (
                  <li key={r.id}>
                    <div>
                      <div>{r.line_name} {qtyText(r)}<CodeText r={r} />{r.state === 'arrived' && <span className="jp-tag-ok">ของมาแล้ว</span>}</div>
                      <div className="sc-muted">
                        {r.item_description}{r.shelf && <> · ชั้น <strong>{r.shelf}</strong></>}
                        {r.used > 0 && <> · ตัดแล้ว {r.used}/{r.qty}</>}
                      </div>
                      {r.pair && <span className="jp-pair">นับเป็นคู่ · 1 คู่ใช้ทั้งซ้ายและขวา</span>}
                      {offBill(r)}
                    </div>
                    {editable && <div className="jp-actions">{codeBtn(r)}{notNeededBtn(r)}</div>}
                    {picker(r)}
                  </li>
                ))}
              </ul>
            )}
          </section>

          {/* 2. ต้องสั่ง: one card per suggested supplier with its message, then the parts with no code yet */}
          <section className="jp-sec">
            <div className="jp-sec-head">
              <h3>🚚 ต้องสั่ง <span className="sc-muted">— ระบบแนะนำร้านให้แล้ว</span></h3>
              {toOrderCount > 0 && <Link to="/parts-orders" className="sc-link">ของที่ต้องสั่งทุกคัน →</Link>}
            </div>
            {notice && <div className="jp-copied" role="status">{notice}</div>}
            {toOrderCount === 0 && <p className="sc-muted jp-none">ไม่มี</p>}
            {data.order_groups.map((g) => {
              const known = Boolean(g.supplier_id);
              return (
                <div key={g.supplier_id || 'none'} className={`jp-group ${known ? '' : 'jp-group-unknown'}`}>
                  <div className="jp-group-head">
                    <strong>{known ? `🏪 ${g.supplier_name}` : '❓ ยังไม่รู้ร้าน'}{!known && <span className="jp-tag-warn">ต้องเลือกเอง</span>}</strong>
                    {known && editable && <button type="button" className="btn btn-primary" onClick={() => copyMessage(g)}>📋 คัดลอกข้อความสั่ง</button>}
                  </div>
                  {!known && <div className="jp-notice">⚠️ {data.no_supplier_notice} แล้วเลือกร้านให้แถวนั้น ครั้งหน้าระบบจะจำ</div>}
                  {shownMessage === g.supplier_id && g.message && <div className="jp-message">{g.message}</div>}
                  <ul className="jp-order-rows">
                    {g.rows.map((r) => (
                      <li key={r.id}>
                        <div>
                          <div>{r.line_name} {qtyText(r)}<CodeText r={r} />{r.covered > 0 && <span className="sc-muted"> (มีในสต๊อก {r.covered} สั่งเพิ่ม {r.short})</span>}</div>
                          <div className="sc-muted">{whyText(r)}</div>
                          {offBill(r)}
                        </div>
                        {editable && (
                          <div className="jp-actions">
                            {!known || changingSupplier === r.id
                              ? <SupplierSelect row={r} suppliers={suppliers} label={known ? 'เลือกร้านใหม่' : 'เลือกร้าน'} onPick={setSupplier} />
                              : <button type="button" className="btn btn-secondary" onClick={() => setChangingSupplier(r.id)}>เปลี่ยนร้าน</button>}
                            {codeBtn(r)}
                            {notNeededBtn(r)}
                          </div>
                        )}
                        {picker(r)}
                      </li>
                    ))}
                  </ul>
                </div>
              );
            })}
            {ordered.length > 0 && (
              <ul className="jp-order-rows">
                {ordered.map((r) => (
                  <li key={r.id}><div>{r.line_name} {qtyText(r)}<CodeText r={r} /> <PartState row={r} /></div></li>
                ))}
              </ul>
            )}
            {noCode.length > 0 && (
              <div className="jp-group jp-nocode">
                <div className="jp-group-head"><strong>❔ ยังไม่รู้รหัส <span className="sc-muted">— ถ้ามีในสต๊อก กดรหัสนั้น ของจะย้ายไปรอหยิบ</span></strong></div>
                <ul className="jp-order-rows">
                  {noCode.map((r) => (
                    <li key={r.id}>
                      <div>
                        <div>{r.line_name} × {r.qty}</div>
                        {r.choices?.length > 0 && (
                          <div className="jp-choices">
                            {r.choices.map((c) => (
                              editable
                                ? <button key={c.item_id} type="button" className="jp-choice" title={c.description} onClick={() => pickChoice(r, c)}>{c.code} · มี {c.stock}{c.pair ? ' คู่' : ''}</button>
                                : <span key={c.item_id} className="jp-choice">{c.code} · มี {c.stock}{c.pair ? ' คู่' : ''}</span>
                            ))}
                          </div>
                        )}
                        {offBill(r)}
                      </div>
                      {editable && (
                        <div className="jp-actions">
                          <button type="button" className="btn btn-secondary" onClick={() => setPicking(r.id)}>{r.choices?.length ? 'รหัสอื่น…' : 'เลือกรหัส'}</button>
                          <button type="button" className="btn btn-secondary" onClick={() => patch(r, { order_without_code: true })}>ไม่มีในสต๊อก สั่งใหม่</button>
                          {notNeededBtn(r)}
                        </div>
                      )}
                      {picker(r)}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </section>

          {/* 3. ตัดแล้ว: folded away, with what the car turned out not to need */}
          {done.length > 0 && (
            <details className="jp-sec jp-done">
              <summary><h3>✅ ตัดแล้ว {usedCount} รายการ{skipped > 0 && ` · ไม่ต้องใช้ ${skipped}`} <span className="sc-muted">— กดเพื่อดู</span></h3></summary>
              <ul className="jp-order-rows">
                {done.map((r) => (
                  <li key={r.id} className={r.state === 'used' ? '' : 'jp-row-muted'}>
                    <div>
                      <div>{r.line_name} {r.state === 'used' && qtyText(r)}<CodeText r={r} /></div>
                      <div className="sc-muted">{r.state_label}</div>
                      {offBill(r)}
                    </div>
                    {editable && r.state === 'not_needed' && !r.with_arm && (
                      <div className="jp-actions"><button type="button" className="btn btn-secondary" onClick={() => patch(r, { not_needed: false })}>ใช้</button></div>
                    )}
                  </li>
                ))}
              </ul>
            </details>
          )}
        </>
      )}
    </div>
  );
}
