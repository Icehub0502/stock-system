import React, { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import client from '../api/client';
import Toast from '../components/Toast';
import { lastBuyText } from '../components/JobPartsSection';
import { useAuth } from '../context/AuthContext';
import { canChange } from '../utils/roles';
import { copyTextToClipboard } from '../utils/lineQuoteText';
import '../styles/stockCount.css';

// ต้องสั่ง: every part the open cars of the branch need and the stock cannot cover, one card per supplier the system
// suggests (last bought from, else the supplier that sells the category), each with one button: copy the message for
// the supplier's LINE chat, then mark it ordered. What nobody knows where to order is in its own card. Then what was
// ordered and is waiting, and what has arrived for a car. A manager switches the feature on for the branch here.
// No LINE message is sent by the system: staff paste the message themselves.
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

// Why the system suggests this supplier for the row
function whyText(r) {
  if (r.supplier_source === 'chosen') return 'คุณเลือกร้านนี้เอง';
  if (r.supplier_source === 'history') return lastBuyText(r.last_buy).replace('ซื้อล่าสุดจาก', 'ซื้อครั้งล่าสุดจากร้านนี้:');
  if (r.supplier_source === 'category') return `ยังไม่เคยซื้อชิ้นนี้ แต่ร้านนี้ขายหมวด${r.category_name || 'นี้'}`;
  return 'ไม่เคยซื้อ และยังไม่มีร้านไหนตั้งว่าขายหมวดนี้';
}

function SupplierSelect({ row, suppliers, label, onPick }) {
  return (
    <select value="" onChange={(e) => e.target.value && onPick(row, e.target.value)} aria-label={label} className="jp-supplier-select">
      <option value="">{label}</option>
      {suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
    </select>
  );
}

// One card per supplier the system suggests: the parts to order there and one button that copies the message for the
// supplier's LINE (owner 2026-12-04: the page only says where to order; nothing is marked ordered here). The parts
// nobody knows where to order come last, each with a supplier to choose.
function SupplierGroup({ group, notice, suppliers, editable, onChanged, onToast, onError }) {
  const [showMessage, setShowMessage] = useState(false);
  const [changing, setChanging] = useState(null);
  const known = Boolean(group.supplier_id);
  const suggested = group.rows.some((r) => r.supplier_source !== 'chosen');

  const copy = async () => {
    const ok = await copyTextToClipboard(group.message);
    if (ok === false) {
      setShowMessage(true);
      onToast('คัดลอกไม่สำเร็จ — คัดลอกข้อความด้านล่างเอง');
    } else {
      onToast(`คัดลอกข้อความสั่ง ${group.supplier_name} แล้ว — วางในไลน์ร้านได้เลย`);
    }
  };
  // the row moves to that supplier's card, and the system remembers the choice for the row
  const setSupplier = async (row, supplierId) => {
    try {
      await client.patch(`/job-parts/rows/${row.id}`, { supplier_id: Number(supplierId) });
      setChanging(null);
      onChanged();
    } catch (err) {
      onError(errorOf(err, 'บันทึกไม่สำเร็จ'));
    }
  };

  return (
    <div className={`jp-group ${known ? '' : 'jp-group-unknown'}`}>
      <div className="jp-group-head">
        <h3>
          {known ? `🏪 ${group.supplier_name}` : '❓ ยังไม่รู้ร้าน'}{' '}
          {known && suggested && <span className="jp-tag-ok">ระบบแนะนำ</span>}
          {!known && <span className="jp-tag-warn">ต้องเลือกเอง</span>}
          <span className="sc-muted"> ({group.rows.length} รายการ)</span>
        </h3>
        {known && editable && <button type="button" className="btn btn-primary" onClick={copy}>📋 คัดลอกข้อความสั่ง</button>}
      </div>
      {!known && <div className="jp-notice">⚠️ {notice} แล้วเลือกร้านให้แถวนั้น ครั้งหน้าระบบจะจำ</div>}
      {showMessage && group.message && <div className="jp-message">{group.message}</div>}
      <ul className="jp-order-rows">
        {group.rows.map((r) => (
          <li key={r.id}>
            <div>
              <div>{r.item_description || r.line_name}{r.position_label ? ` (${r.position_label})` : ''} × {r.short || r.qty}{r.code && <> · <span className="sc-code">{r.code}</span></>}</div>
              <div className="sc-muted"><Link to={`/jobs/${r.job_id}`}>{carText(r.car)}</Link> · {whyText(r)}</div>
            </div>
            {editable && (!known || changing === r.id ? (
              <SupplierSelect row={r} suppliers={suppliers} label={known ? 'เลือกร้านใหม่' : 'เลือกร้าน'} onPick={setSupplier} />
            ) : (
              <button type="button" className="sc-link" onClick={() => setChanging(r.id)}>เปลี่ยนร้าน</button>
            ))}
          </li>
        ))}
      </ul>
    </div>
  );
}

export default function PartOrdersPage() {
  const { user } = useAuth();
  const editable = canChange(user, 'office') && user?.role !== 'sales';
  const manager = canChange(user, 'manager');
  const [settings, setSettings] = useState(null);
  const [data, setData] = useState(null);
  const [suppliers, setSuppliers] = useState([]); // for choosing / changing a row's supplier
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

  if (!settings) return <div className="quotation-page">{error ? <div className="error-message">{error}</div> : <div className="loading">กำลังโหลด...</div>}</div>;

  return (
    <div className="quotation-page stock-count-page">
      <div className="quotation-header">
        <div>
          <h1>ต้องสั่ง</h1>
          <p className="subtitle">ระบบแนะนำร้านให้แล้ว กดคัดลอกข้อความของร้าน แล้ววางในไลน์ร้านได้เลย</p>
        </div>
      </div>
      {error && <div className="error-message">{error}</div>}
      {!settings.enabled ? (
        <div className="dash-panel"><div className="empty-message">ระบบอะไหล่ของรถยังไม่เปิดใช้ที่สาขานี้{manager ? ' — กดเปิดใช้ด้านล่าง' : ' — ติดต่อผู้จัดการ'}</div></div>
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
        </>
      )}
      {/* the manager's settings sit below the day's work */}
      {manager && <Settings settings={settings} onSaved={load} />}
      <Toast message={toast} onDone={() => setToast('')} />
    </div>
  );
}
