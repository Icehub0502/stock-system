import React, { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import client from '../api/client';
import { useAuth } from '../context/AuthContext';
import { canChange, isStockman } from '../utils/roles';
import '../styles/stockCount.css';

// อะไหล่ของรถคันนี้ on the job page: the parts the approved bill names, the stock code picked for each, and whether it is
// on the shelf (kept for this car), to order, ordered, arrived or paid out. Hidden while the branch has not switched
// the feature on. Data from /job-parts (backend/src/routes/jobParts.routes.js).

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

  const load = useCallback((query = '') => {
    client.get(`/job-parts/rows/${row.id}/candidates`, { params: query ? { q: query } : {} })
      .then((res) => setCandidates(res.data.data))
      .catch((err) => setError(errorOf(err, 'โหลดไม่สำเร็จ')));
  }, [row.id]);
  useEffect(() => { load(); }, [load]);

  const choose = (c) => {
    setChosen(c);
    setAlloc(c.suggested || {});
    setQty(row.qty);
  };

  const total = chosen?.positions.length ? Object.values(alloc).reduce((s, v) => s + (Number(v) || 0), 0) : Number(qty);
  const pick = async () => {
    setBusy(true);
    setError('');
    try {
      const body = chosen.positions.length
        ? { item_id: chosen.item_id, positions: Object.fromEntries(Object.entries(alloc).map(([k, v]) => [k, Number(v) || 0])) }
        : { item_id: chosen.item_id, qty: Number(qty) };
      await client.post(`/job-parts/rows/${row.id}/pick`, body);
      onDone();
    } catch (err) {
      setError(errorOf(err, 'เลือกรหัสไม่สำเร็จ'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="jp-picker">
      <div className="jp-group-head">
        <strong>เลือกรหัสสำหรับ "{row.line_name}" ({row.qty} ชิ้น)</strong>
        <button type="button" className="sc-link" onClick={onCancel}>ปิด</button>
      </div>
      <form onSubmit={(e) => { e.preventDefault(); load(q.trim()); }} className="sc-find-form">
        <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="ค้นรหัส/ชื่อจากทุกหมวด (ถ้าไม่เจอในรายการ)" aria-label="ค้นหารหัส" />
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
                <span><strong className="sc-code">{c.code}</strong> {c.description} <span className="sc-muted">· {c.category_name}</span></span>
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
                  <button type="button" className="btn btn-primary" disabled={busy || total < 1 || total > row.qty} onClick={pick}>ใช้รหัสนี้</button>
                </>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export default function JobPartsSection({ jobId }) {
  const { user } = useAuth();
  const editable = canChange(user, 'office') && user?.role !== 'sales' && !isStockman(user);
  const navigate = useNavigate();
  const [data, setData] = useState(null);
  const [slips, setSlips] = useState([]);
  const [issuing, setIssuing] = useState(false);
  const [suppliers, setSuppliers] = useState([]);
  const [picking, setPicking] = useState(null);
  const [error, setError] = useState('');

  const load = useCallback(() => {
    client.get(`/job-parts/job/${jobId}`).then((res) => setData(res.data.data)).catch((err) => setError(errorOf(err, 'โหลดอะไหล่ของรถไม่สำเร็จ')));
  }, [jobId]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    if (data?.enabled) client.get('/pick-slips', { params: { job_id: jobId } }).then((res) => setSlips(res.data.data || [])).catch(() => {});
  }, [data?.enabled, jobId]);
  useEffect(() => {
    if (editable && data?.enabled) client.get('/suppliers').then((res) => setSuppliers(res.data.data || [])).catch(() => {});
  }, [editable, data?.enabled]);

  const patch = async (row, body) => {
    try {
      await client.patch(`/job-parts/rows/${row.id}`, body);
      setError('');
      load();
    } catch (err) {
      setError(errorOf(err, 'บันทึกไม่สำเร็จ'));
    }
  };
  const unpick = async (row) => {
    try {
      await client.post(`/job-parts/rows/${row.id}/unpick`);
      setError('');
      load();
    } catch (err) {
      setError(errorOf(err, 'เปลี่ยนรหัสไม่สำเร็จ'));
    }
  };

  // a slip for the stockman: the parts on the shelf kept for this car, printed straight away
  const issueSlip = async () => {
    setIssuing(true);
    try {
      const res = await client.post('/pick-slips', { job_id: jobId });
      navigate(`/pick-slips/${res.data.id}?print=1`);
    } catch (err) {
      setError(errorOf(err, 'ออกใบเบิกไม่สำเร็จ'));
    } finally {
      setIssuing(false);
    }
  };

  if (!data || !data.enabled) return null;
  const toOrder = data.rows.filter((r) => r.state === 'to_order').length;
  const ready = data.rows.filter((r) => ['in_stock', 'arrived'].includes(r.state)).length;
  const openSlips = slips.filter((sl) => ['open', 'partial'].includes(sl.status));

  return (
    <div className="dash-panel">
      <div className="dash-panel-title" style={{ display: 'flex', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
        อะไหล่ของรถคันนี้
        {toOrder > 0 && <Link to="/parts-orders" className="sc-link">ไปหน้ารายการสั่งอะไหล่ ({toOrder} รายการต้องสั่ง) →</Link>}
      </div>
      {error && <div className="error-message">{error}</div>}
      {(ready > 0 || slips.length > 0) && (
        <div className="jp-actions" style={{ marginBottom: 8, alignItems: 'center' }}>
          {editable && ready > 0 && (
            <button type="button" className="btn btn-primary" disabled={issuing} onClick={issueSlip}>🖨️ ออกใบเบิก ({ready} รายการพร้อมหยิบ)</button>
          )}
          {openSlips.map((sl) => (
            <Link key={sl.id} to={`/pick-slips/${sl.id}`} className="sc-link">ใบเบิก {sl.slip_no} · {sl.status_label} ({sl.picked}/{sl.qty})</Link>
          ))}
        </div>
      )}
      {data.rows.length === 0 ? (
        <div className="empty-message">ยังไม่มีรายการอะไหล่ — ระบบจะดึงจากใบเสนอราคาเมื่ออนุมัติแล้ว</div>
      ) : (
        <div className="sc-table-wrap">
          <table className="jp-table">
            <thead>
              <tr><th>รายการในบิล</th><th>รหัสอะไหล่</th><th>ตำแหน่ง</th><th>จำนวน</th><th>สถานะ</th><th>ร้านที่สั่ง</th>{editable && <th aria-label="จัดการ" />}</tr>
            </thead>
            <tbody>
              {data.rows.map((r) => (
                <React.Fragment key={r.id}>
                  <tr>
                    <td>
                      {r.line_name}
                      {r.off_bill && <div className="jp-offbill">⚠️ รายการนี้ไม่อยู่ในบิลแล้ว</div>}
                    </td>
                    <td>{r.code ? <><span className="sc-code">{r.code}</span><div className="sc-muted">{r.item_description}</div></> : <span className="sc-muted">{r.category_name ? `หมวด ${r.category_name}` : 'ไม่ได้อยู่ในสต๊อก'}</span>}</td>
                    <td data-label="ตำแหน่ง">{r.position_label || '-'}</td>
                    <td data-label="จำนวน">{r.qty}</td>
                    <td data-label="สถานะ"><PartState row={r} /></td>
                    <td data-label="ร้านที่สั่ง">
                      {['to_order', 'ordered', 'arrived'].includes(r.state) ? (
                        r.supplier_name ? (
                          <>
                            {r.supplier_name}
                            {r.last_buy && <div className="sc-muted">{lastBuyText(r.last_buy)}</div>}
                          </>
                        ) : <span className="jp-offbill">{data.no_supplier_notice}</span>
                      ) : '-'}
                    </td>
                    {editable && (
                      <td>
                        <div className="jp-actions">
                          {r.state === 'pick_code' && (
                            <>
                              <button type="button" className="btn btn-primary" onClick={() => setPicking(r.id)}>เลือกรหัส</button>
                              <button type="button" className="btn btn-secondary" onClick={() => patch(r, { order_without_code: true })}>ไม่มีในสต๊อก สั่งใหม่</button>
                            </>
                          )}
                          {!r.item_id && r.order_without_code && !r.order_status && (
                            <button type="button" className="btn btn-secondary" onClick={() => patch(r, { order_without_code: false })}>เลือกรหัสจากสต๊อก</button>
                          )}
                          {r.item_id && !['ordered', 'arrived'].includes(r.order_status) && r.state !== 'used' && (
                            <button type="button" className="btn btn-secondary" onClick={() => unpick(r)}>เปลี่ยนรหัส</button>
                          )}
                          {r.state === 'to_order' && (
                            <>
                              <select value={r.supplier_source === 'chosen' ? r.supplier_id : ''} onChange={(e) => patch(r, { supplier_id: e.target.value ? Number(e.target.value) : null })} aria-label="เลือกร้านที่จะสั่ง">
                                <option value="">{r.supplier_name ? `ร้านที่แนะนำ: ${r.supplier_name}` : '— เลือกร้าน —'}</option>
                                {suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                              </select>
                              <button type="button" className="btn btn-secondary" onClick={() => patch(r, { not_needed: true })}>ไม่ต้องสั่ง</button>
                            </>
                          )}
                          {r.state === 'not_needed' && (
                            <button type="button" className="btn btn-secondary" onClick={() => patch(r, { not_needed: false })}>กลับมาสั่ง</button>
                          )}
                        </div>
                      </td>
                    )}
                  </tr>
                  {picking === r.id && (
                    <tr>
                      <td colSpan={editable ? 7 : 6}>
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
