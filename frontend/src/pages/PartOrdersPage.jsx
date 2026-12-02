import React, { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import client from '../api/client';
import Toast from '../components/Toast';
import { PartState, lastBuyText } from '../components/JobPartsSection';
import { useAuth } from '../context/AuthContext';
import { canChange } from '../utils/roles';
import { copyTextToClipboard } from '../utils/lineQuoteText';
import { formatDbDateTime } from '../utils/format';
import '../styles/stockCount.css';

// รายการสั่งอะไหล่: every part the open cars of the branch need and the stock cannot cover, grouped by the supplier to
// order from, each group with the message to paste into that supplier's chat. Then what was ordered and is waiting,
// and what has arrived for a car. A manager switches the feature on for the branch here.
// Data from /job-parts (backend/src/routes/jobParts.routes.js).

const errorOf = (err, fallback) => err.response?.data?.error || fallback;

function carText(car) {
  return [car.queue_no ? `คิว ${car.queue_no}` : null, car.plate, car.vehicle].filter(Boolean).join(' · ');
}

function Settings({ settings, onSaved }) {
  const [buyer, setBuyer] = useState(settings.buyer_name || '');
  const [error, setError] = useState('');
  const save = async (body) => {
    try {
      await client.put('/job-parts/settings', body);
      setError('');
      onSaved();
    } catch (err) {
      setError(errorOf(err, 'บันทึกไม่สำเร็จ'));
    }
  };
  return (
    <div className="dash-panel">
      <div className="dash-panel-title">ตั้งค่าของสาขานี้ (ผู้จัดการ)</div>
      {error && <div className="error-message">{error}</div>}
      <div className="jp-settings">
        <label>
          ผู้รับผิดชอบการสั่งซื้ออะไหล่{' '}
          <input type="text" value={buyer} maxLength={100} placeholder="ชื่อ เช่น คุณเอ" onChange={(e) => setBuyer(e.target.value)} />
        </label>
        <button type="button" className="btn btn-secondary" disabled={buyer === (settings.buyer_name || '')} onClick={() => save({ buyer_name: buyer })}>บันทึกชื่อ</button>
        {settings.enabled ? (
          <button type="button" className="btn btn-danger" onClick={() => save({ enabled: false })}>ปิดระบบอะไหล่ของรถที่สาขานี้</button>
        ) : (
          <button type="button" className="btn btn-primary" onClick={() => save({ enabled: true })}>เปิดใช้ระบบอะไหล่ของรถที่สาขานี้</button>
        )}
      </div>
      <p className="sc-muted">ชื่อนี้จะขึ้นในข้อความเตือนเมื่อระบบไม่รู้ว่าต้องสั่งอะไหล่จากร้านไหน</p>
    </div>
  );
}

function SupplierGroup({ group, notice, suppliers, editable, onChanged, onToast, onError }) {
  const [showMessage, setShowMessage] = useState(false);
  const [busy, setBusy] = useState(false);
  const ids = group.rows.map((r) => r.id);

  const copy = async () => {
    const ok = await copyTextToClipboard(group.message);
    onToast(ok === false ? 'คัดลอกไม่สำเร็จ — เปิดดูข้อความแล้วคัดลอกเอง' : `คัดลอกข้อความสั่ง ${group.supplier_name} แล้ว — วางในไลน์ร้านได้เลย`);
    setShowMessage(true);
  };
  const markOrdered = async () => {
    setBusy(true);
    try {
      await client.post('/job-parts/orders/mark', { row_ids: ids, status: 'ordered', supplier_id: group.supplier_id });
      onToast(`บันทึกว่าสั่ง ${group.supplier_name} แล้ว`);
      onChanged();
    } catch (err) {
      onError(errorOf(err, 'บันทึกไม่สำเร็จ'));
    } finally {
      setBusy(false);
    }
  };
  const setSupplier = async (row, supplierId) => {
    try {
      await client.patch(`/job-parts/rows/${row.id}`, { supplier_id: supplierId ? Number(supplierId) : null });
      onChanged();
    } catch (err) {
      onError(errorOf(err, 'บันทึกไม่สำเร็จ'));
    }
  };

  return (
    <div className="jp-group">
      <div className="jp-group-head">
        <h3>{group.supplier_id ? `🏪 Pre-Order | ${group.supplier_name}` : '❓ Pre-Order | หาร้านอะไหล่'} <span className="sc-muted">({group.rows.length} รายการ)</span></h3>
        {group.supplier_id && editable && (
          <div className="jp-actions">
            <button type="button" className="btn btn-primary" onClick={copy}>📋 คัดลอกข้อความสั่งของ</button>
            <button type="button" className="btn btn-secondary" onClick={() => setShowMessage((s) => !s)}>{showMessage ? 'ซ่อนข้อความ' : 'ดูข้อความ'}</button>
            <button type="button" className="btn btn-secondary" disabled={busy} onClick={markOrdered}>✔ บันทึกว่าสั่งแล้ว</button>
          </div>
        )}
      </div>
      {!group.supplier_id && <div className="jp-notice">⚠️ {notice}</div>}
      {showMessage && group.message && <div className="jp-message">{group.message}</div>}
      <div className="sc-table-wrap">
        <table className="jp-table">
          <thead><tr><th>รถ</th><th>อะไหล่</th><th>รหัส</th><th>ตำแหน่ง</th><th>ต้องสั่ง</th><th>หมายเหตุ</th>{editable && <th>ร้าน</th>}</tr></thead>
          <tbody>
            {group.rows.map((r) => (
              <tr key={r.id}>
                <td><Link to={`/jobs/${r.job_id}`}>{carText(r.car)}</Link></td>
                <td>{r.item_description || r.line_name}</td>
                <td className="sc-code" data-label="รหัส">{r.code || <span className="sc-muted">ไม่มีรหัส</span>}</td>
                <td data-label="ตำแหน่ง">{r.position_label || '-'}</td>
                <td data-label="ต้องสั่ง">{r.short || r.qty}</td>
                <td className="sc-muted">{lastBuyText(r.last_buy)}</td>
                {editable && (
                  <td>
                    <select value={r.supplier_source === 'chosen' ? r.supplier_id : ''} onChange={(e) => setSupplier(r, e.target.value)} aria-label="เปลี่ยนร้าน">
                      <option value="">{r.supplier_name ? `แนะนำ: ${r.supplier_name}` : '— เลือกร้าน —'}</option>
                      {suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                    </select>
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export default function PartOrdersPage() {
  const { user } = useAuth();
  const editable = canChange(user, 'office') && user?.role !== 'sales';
  const manager = canChange(user, 'manager');
  const [settings, setSettings] = useState(null);
  const [data, setData] = useState(null);
  const [suppliers, setSuppliers] = useState([]);
  const [error, setError] = useState('');
  const [toast, setToast] = useState('');

  const load = useCallback(async () => {
    try {
      const s = (await client.get('/job-parts/settings')).data.data;
      setSettings(s);
      if (s.enabled) setData((await client.get('/job-parts/orders')).data.data);
      else setData(null);
    } catch (err) {
      setError(errorOf(err, 'โหลดไม่สำเร็จ'));
    }
  }, []);
  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    if (editable) client.get('/suppliers').then((res) => setSuppliers(res.data.data || [])).catch(() => {});
  }, [editable]);

  const mark = async (rows, status, okText) => {
    try {
      await client.post('/job-parts/orders/mark', { row_ids: rows.map((r) => r.id), status });
      setToast(okText);
      load();
    } catch (err) {
      setError(errorOf(err, 'บันทึกไม่สำเร็จ'));
    }
  };

  if (!settings) return <div className="quotation-page">{error ? <div className="error-message">{error}</div> : <div className="loading">กำลังโหลด...</div>}</div>;

  return (
    <div className="quotation-page stock-count-page">
      <div className="quotation-header">
        <div>
          <h1>รายการสั่งอะไหล่</h1>
          <p className="subtitle">อะไหล่ที่รถในร้านต้องใช้แต่สต๊อกไม่พอ แยกตามร้านที่ต้องสั่ง กดคัดลอกข้อความแล้ววางในไลน์ร้านอะไหล่ได้เลย</p>
        </div>
      </div>
      {error && <div className="error-message">{error}</div>}
      {manager && <Settings settings={settings} onSaved={load} />}
      {!settings.enabled ? (
        <div className="dash-panel"><div className="empty-message">ระบบอะไหล่ของรถยังไม่เปิดใช้ที่สาขานี้{manager ? ' — กดเปิดใช้ด้านบน' : ' — ติดต่อผู้จัดการ'}</div></div>
      ) : !data ? <div className="loading">กำลังโหลด...</div> : (
        <>
          <div className="dash-panel">
            <div className="dash-panel-title">ต้องสั่ง</div>
            {data.groups.length === 0 ? <div className="empty-message">ไม่มีอะไหล่ที่ต้องสั่งตอนนี้ 🎉</div>
              : data.groups.map((g) => (
                <SupplierGroup key={g.supplier_id || 'none'} group={g} notice={data.no_supplier_notice} suppliers={suppliers} editable={editable}
                  onChanged={load} onToast={setToast} onError={setError} />
              ))}
          </div>

          {data.to_check?.length > 0 && (
            <div className="dash-panel">
              <div className="dash-panel-title">⚠️ ระบบเลือกให้ รอตรวจ ({data.to_check.length}) — ยังไม่ขึ้นในรายการสั่ง จนกว่าจะตรวจที่หน้างานของรถ</div>
              <ul className="sc-rounds">
                {data.to_check.map((r) => (
                  <li key={r.id}><Link className="sc-round" to={`/jobs/${r.job_id}`}><span>{r.line_name}{r.code ? ` · ${r.code}` : ''}</span><span className="sc-muted">{carText(r.car)} · {r.qty} ชิ้น · {r.state_label} · <b>กดเพื่อไปตรวจ →</b></span></Link></li>
                ))}
              </ul>
            </div>
          )}

          {data.pick_code.length > 0 && (
            <div className="dash-panel">
              <div className="dash-panel-title">ยังไม่เลือกรหัสอะไหล่ ({data.pick_code.length}) — ยังไม่รู้ว่ามีในสต๊อกหรือต้องสั่ง</div>
              <ul className="sc-rounds">
                {data.pick_code.map((r) => (
                  <li key={r.id}><Link className="sc-round" to={`/jobs/${r.job_id}`}><span>{r.line_name}</span><span className="sc-muted">{carText(r.car)} · {r.qty} ชิ้น · กดเพื่อเลือกรหัสที่หน้างาน</span></Link></li>
                ))}
              </ul>
            </div>
          )}

          <div className="dash-panel">
            <div className="dash-panel-title">สั่งแล้ว รอของ ({data.ordered.length})</div>
            {data.ordered.length === 0 ? <div className="empty-message">ไม่มีรายการ</div> : (
              <div className="sc-table-wrap">
                <table className="jp-table">
                  <thead><tr><th>รถ</th><th>อะไหล่</th><th>รหัส</th><th>จำนวน</th><th>ร้าน</th><th>สั่งเมื่อ</th>{editable && <th aria-label="จัดการ" />}</tr></thead>
                  <tbody>
                    {data.ordered.map((r) => (
                      <tr key={r.id}>
                        <td><Link to={`/jobs/${r.job_id}`}>{carText(r.car)}</Link></td>
                        <td>{r.item_description || r.line_name}{r.position_label ? ` (${r.position_label})` : ''}</td>
                        <td className="sc-code" data-label="รหัส">{r.code || '-'}</td>
                        <td data-label="จำนวน">{r.short || r.qty}</td>
                        <td data-label="ร้าน">{r.supplier_name}</td>
                        <td className="sc-muted">{formatDbDateTime(r.ordered_at)}{r.ordered_by_name ? ` · ${r.ordered_by_name}` : ''}</td>
                        {editable && (
                          <td>
                            <div className="jp-actions">
                              {!r.item_id && <button type="button" className="btn btn-primary" onClick={() => mark([r], 'arrived', 'บันทึกว่าของมาแล้ว')}>ของมาแล้ว</button>}
                              <button type="button" className="btn btn-secondary" onClick={() => mark([r], 'to_order', 'ยกเลิกการสั่งแล้ว')}>ยกเลิกการสั่ง</button>
                            </div>
                          </td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <p className="sc-muted">อะไหล่ที่มีรหัสในสต๊อก เมื่อรับของเข้าตามบิลของร้าน ระบบจะย้ายมาเป็น "ของมาแล้ว" และกันไว้ให้รถคันนั้นเอง</p>
          </div>

          <div className="dash-panel">
            <div className="dash-panel-title">ของมาแล้ว รอเบิก ({data.arrived.length})</div>
            {data.arrived.length === 0 ? <div className="empty-message">ไม่มีรายการ</div> : (
              <ul className="sc-rounds">
                {data.arrived.map((r) => (
                  <li key={r.id}>
                    <Link className="sc-round" to={`/jobs/${r.job_id}`}>
                      <span>{r.item_description || r.line_name}{r.position_label ? ` (${r.position_label})` : ''} × {r.qty}</span>
                      <PartState row={r} />
                      <span className="sc-muted">{carText(r.car)}{r.code ? ` · ${r.code}` : ''}</span>
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </>
      )}
      <Toast message={toast} onDone={() => setToast('')} />
    </div>
  );
}
