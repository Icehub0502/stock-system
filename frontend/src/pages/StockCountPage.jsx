import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import client from '../api/client';
import QRScanner from '../components/QRScanner';
import ConfirmDialog from '../components/ConfirmDialog';
import Toast from '../components/Toast';
import { useAuth } from '../context/AuthContext';
import { canChange } from '../utils/roles';
import { formatDbDateTime } from '../utils/format';
import '../styles/stockCount.css';

// นับสต๊อก: a manager opens a round for one category (or a random spot check), staff scan what is on the shelf and type
// how many there are (the system's own number is never shown to them), then a manager reviews matched / short / over /
// not counted and applies it. Data from /stock-counts (backend/src/routes/stockCounts.routes.js).

const errorOf = (err, fallback) => err.response?.data?.error || fallback;

function StatusChip({ status, label }) {
  return <span className={`sc-chip sc-chip-${status}`}>{label}</span>;
}

function CountList() {
  const { user } = useAuth();
  const navigate = useNavigate();
  const manager = canChange(user, 'manager');
  const [rounds, setRounds] = useState(null);
  const [categories, setCategories] = useState([]);
  const [categoryId, setCategoryId] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    client.get('/stock-counts').then((res) => setRounds(res.data.data)).catch((err) => setError(errorOf(err, 'โหลดไม่สำเร็จ')));
    if (manager) client.get('/stock-items/categories').then((res) => setCategories(res.data)).catch(() => {});
  }, [manager]);

  const start = async (body) => {
    setBusy(true);
    setError('');
    try {
      const res = await client.post('/stock-counts', body);
      navigate(`/stock-count/${res.data.id}`);
    } catch (err) {
      if (err.response?.data?.count_id) navigate(`/stock-count/${err.response.data.count_id}`);
      else setError(errorOf(err, 'เริ่มรอบนับไม่สำเร็จ'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="quotation-page stock-count-page">
      <div className="quotation-header">
        <div>
          <h1>นับสต๊อก</h1>
          <p className="subtitle">สแกนของบนชั้นแล้วกรอกจำนวนที่นับได้จริง ผู้จัดการตรวจและยืนยันก่อนระบบปรับยอด</p>
        </div>
      </div>
      {error && <div className="error-message">{error}</div>}
      {manager && (
        <div className="dash-panel sc-start">
          <div className="dash-panel-title">เริ่มรอบนับใหม่</div>
          <div className="sc-start-row">
            <select value={categoryId} onChange={(e) => setCategoryId(e.target.value)} aria-label="หมวดที่จะนับ">
              <option value="">— เลือกหมวด —</option>
              {categories.map((c) => <option key={c.id} value={c.id}>{c.name} ({c.item_count} รายการ)</option>)}
            </select>
            <button type="button" className="btn btn-primary" disabled={!categoryId || busy} onClick={() => start({ category_id: Number(categoryId) })}>เริ่มนับหมวดนี้</button>
            <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => start({ kind: 'spot', size: 10 })}>สุ่มนับ 10 รายการ</button>
          </div>
        </div>
      )}
      <div className="dash-panel">
        <div className="dash-panel-title">รอบนับ</div>
        {!rounds ? <div className="loading">กำลังโหลด...</div> : rounds.length === 0 ? (
          <div className="empty-message">{manager ? 'ยังไม่มีรอบนับ — เลือกหมวดด้านบนเพื่อเริ่ม' : 'ยังไม่มีรอบนับ — รอผู้จัดการเปิดรอบนับ'}</div>
        ) : (
          <ul className="sc-rounds">
            {rounds.map((r) => (
              <li key={r.id}>
                <Link to={`/stock-count/${r.id}`} className="sc-round">
                  <span className="sc-round-title">#{r.id} {r.title}</span>
                  <StatusChip status={r.status} label={r.status_label} />
                  <span className="sc-muted">เริ่ม {formatDbDateTime(r.started_at)} โดย {r.started_by_name || '-'} · นับแล้ว {r.counted} ตำแหน่ง</span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

// The item just scanned / searched: one box per position, prefilled with what was counted before
function CountItemCard({ item, onSave, onClose, busy }) {
  const [values, setValues] = useState(() => Object.fromEntries(item.positions.map((p) => [p.position || '', p.counted_qty ?? ''])));
  // where the item sits, typed while standing at the shelf (a pick slip lists parts in this order)
  const [location, setLocation] = useState(item.location || '');
  const positioned = item.positions.some((p) => p.position);
  const counted = item.positions.some((p) => p.counted_qty !== null);

  const save = (e) => {
    e.preventDefault();
    const counts = item.positions
      .filter((p) => values[p.position || ''] !== '')
      .map((p) => ({ position: p.position, qty: Number(values[p.position || '']) }));
    if (counts.length === 0 || counts.some((c) => !Number.isInteger(c.qty) || c.qty < 0)) return;
    onSave(item.item_id, counts, location.trim() === (item.location || '') ? undefined : location.trim());
  };

  return (
    <form className="sc-item-card" onSubmit={save}>
      <div className="sc-item-head">
        <div>
          <strong>{item.code}</strong>
          <div className="sc-muted">{item.description || item.category_name}</div>
        </div>
        <button type="button" className="sc-link" onClick={onClose}>ปิด</button>
      </div>
      {counted && <p className="sc-note">นับรหัสนี้ไว้แล้ว — ถ้าเจอที่อื่นอีก ให้แก้เป็นยอดรวมทั้งหมด</p>}
      {positioned && <p className="sc-note">กรอกแยกตามตำแหน่งให้ตรงกับของจริง (ดู L/R บนกล่อง)</p>}
      {!positioned && item.unit === 'คู่' && <p className="sc-note">รายการนี้นับเป็นคู่ · ซ้าย + ขวา = 1 คู่</p>}
      <div className="sc-qty-grid">
        {item.positions.map((p) => (
          <label key={p.position || 'all'} className="sc-qty">
            <span>{p.position_label || 'จำนวนที่นับได้'} ({item.unit}){p.code && p.position ? <small> {p.code}</small> : null}</span>
            <input
              type="number"
              inputMode="numeric"
              min="0"
              step="1"
              value={values[p.position || '']}
              onChange={(e) => setValues((v) => ({ ...v, [p.position || '']: e.target.value }))}
              placeholder="0"
            />
          </label>
        ))}
      </div>
      <label className="sc-location">
        ที่เก็บ (ชั้น)
        <input type="text" value={location} maxLength={30} placeholder="เช่น A-3" onChange={(e) => setLocation(e.target.value)} />
      </label>
      <button type="submit" className="btn btn-primary sc-save" disabled={busy}>บันทึกจำนวนที่นับ</button>
    </form>
  );
}

const RESULT_TABS = [
  { key: 'short', label: 'ขาด' },
  { key: 'over', label: 'เกิน' },
  { key: 'match', label: 'ตรง' },
  { key: 'uncounted', label: 'ไม่ได้นับ' },
];

function ReviewPanel({ count, onChanged, onError, onToast }) {
  // open on the first result that has lines (a count with nothing short opens on "over")
  const [tab, setTab] = useState(() => (
    ['short', 'over', 'match'].find((k) => count.lines.some((l) => l.result === k)) || 'uncounted'
  ));
  const [recount, setRecount] = useState(() => new Set());
  const [zeroUncounted, setZeroUncounted] = useState(false);
  const [confirm, setConfirm] = useState(null);
  const [busy, setBusy] = useState(false);

  const groups = useMemo(() => ({
    short: count.lines.filter((l) => l.result === 'short'),
    over: count.lines.filter((l) => l.result === 'over'),
    match: count.lines.filter((l) => l.result === 'match'),
    uncounted: count.kind === 'category'
      ? count.uncounted
      : count.lines.filter((l) => l.result === 'pending').map((l) => ({ ...l, current_qty: l.current_qty })),
  }), [count]);

  const value = (lines) => lines.reduce((s, l) => s + (l.unit_cost ? l.diff * l.unit_cost : 0), 0);
  const act = async (fn, done) => {
    setBusy(true);
    try {
      const res = await fn();
      setConfirm(null);
      setRecount(new Set());
      onError('');
      if (done) onToast(done(res.data));
      onChanged();
    } catch (err) {
      setConfirm(null);
      onError(errorOf(err, 'บันทึกไม่สำเร็จ'));
    } finally {
      setBusy(false);
    }
  };
  const apply = () => act(
    () => client.post(`/stock-counts/${count.id}/apply`, { zero_uncounted: zeroUncounted }),
    (d) => `ปรับยอดแล้ว ${d.changed} ตำแหน่ง (เพิ่ม ${d.plus} ชิ้น ลด ${d.minus} ชิ้น)`
  );
  const reopen = () => act(() => client.post(`/stock-counts/${count.id}/reopen`, { line_ids: [...recount] }), () => 'ส่งกลับให้นับใหม่แล้ว');
  const cancel = () => act(() => client.post(`/stock-counts/${count.id}/cancel`), () => 'ยกเลิกรอบนับแล้ว');
  const closed = ['applied', 'cancelled'].includes(count.status);
  const shown = groups[tab] || [];

  return (
    <div className="dash-panel">
      <div className="dash-panel-title">ผลการนับ (ผู้จัดการ)</div>
      <div className="sc-summary">
        <span className="sc-sum sc-sum-short">ขาด {groups.short.length}</span>
        <span className="sc-sum sc-sum-over">เกิน {groups.over.length}</span>
        <span className="sc-sum sc-sum-match">ตรง {groups.match.length}</span>
        <span className="sc-sum">ไม่ได้นับ {groups.uncounted.length}</span>
        {value([...groups.short, ...groups.over]) !== 0 && (
          <span className="sc-muted">มูลค่าส่วนต่าง (เฉพาะรายการที่มีต้นทุน) {value([...groups.short, ...groups.over]).toLocaleString('th-TH')} บาท</span>
        )}
      </div>
      <div className="sc-tabs" role="tablist">
        {RESULT_TABS.map((t) => (
          <button key={t.key} type="button" role="tab" aria-selected={tab === t.key} className={tab === t.key ? 'active' : ''} onClick={() => setTab(t.key)}>
            {t.label} ({groups[t.key].length})
          </button>
        ))}
      </div>
      {shown.length === 0 ? <div className="empty-message">ไม่มีรายการ</div> : (
        <div className="sc-table-wrap">
          <table className="sc-table">
            <thead>
              <tr>
                {tab !== 'uncounted' && count.status === 'submitted' && <th aria-label="นับใหม่">นับใหม่</th>}
                <th>รหัส</th>
                <th>รายการ</th>
                <th>ตำแหน่ง</th>
                {tab !== 'uncounted' ? <><th>ระบบ (ตอนนับ)</th><th>นับได้</th><th>ต่าง</th></> : <th>ยอดในระบบ</th>}
                {closed && tab !== 'uncounted' && <th>ปรับจริง</th>}
              </tr>
            </thead>
            <tbody>
              {shown.map((l) => (
                <tr key={l.id || `${l.item_id}-${l.position}`} className={`sc-res-${tab}`}>
                  {tab !== 'uncounted' && count.status === 'submitted' && (
                    <td>
                      <input
                        type="checkbox"
                        checked={recount.has(l.id)}
                        onChange={(e) => setRecount((s) => { const n = new Set(s); if (e.target.checked) n.add(l.id); else n.delete(l.id); return n; })}
                        aria-label={`นับ ${l.code} ใหม่`}
                      />
                    </td>
                  )}
                  <td className="sc-code">{l.code}</td>
                  <td>{l.description}</td>
                  <td>{l.position_label || '-'}</td>
                  {tab !== 'uncounted' ? (
                    <>
                      <td>{l.system_qty}</td>
                      <td><strong>{l.counted_qty}</strong></td>
                      <td className={l.diff < 0 ? 'sc-neg' : l.diff > 0 ? 'sc-pos' : ''}>{l.diff > 0 ? `+${l.diff}` : l.diff}</td>
                    </>
                  ) : <td>{l.current_qty}</td>}
                  {closed && tab !== 'uncounted' && <td>{l.applied_diff ?? '-'}</td>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {!closed && (
        <div className="sc-review-actions">
          {count.kind === 'category' && groups.uncounted.length > 0 && (
            <label className="sc-check">
              <input type="checkbox" checked={zeroUncounted} onChange={(e) => setZeroUncounted(e.target.checked)} />
              ตั้งยอดรายการที่ไม่ได้นับเป็น 0 ({groups.uncounted.filter((u) => u.current_qty > 0).length} ตำแหน่งที่ยังมียอด) — เลือกเมื่อตรวจที่ชั้นแล้วว่าไม่มีของจริง
            </label>
          )}
          <div className="sc-review-buttons">
            {count.status === 'submitted' && (
              <button type="button" className="btn btn-secondary" disabled={busy} onClick={reopen}>
                {recount.size > 0 ? `ส่งกลับให้นับใหม่ (${recount.size} รายการ)` : 'ส่งกลับไปนับต่อ'}
              </button>
            )}
            <button type="button" className="btn btn-primary" disabled={busy} onClick={() => setConfirm('apply')}>ยืนยันปรับยอดตามที่นับ</button>
            <button type="button" className="btn btn-danger" disabled={busy} onClick={() => setConfirm('cancel')}>ยกเลิกรอบนับ</button>
          </div>
        </div>
      )}
      {confirm && (
        <ConfirmDialog
          title={confirm === 'apply' ? 'ยืนยันปรับยอดสต๊อก' : 'ยกเลิกรอบนับ'}
          message={confirm === 'apply'
            ? `ระบบจะปรับยอดของรายการที่ขาด ${groups.short.length} และเกิน ${groups.over.length} ตำแหน่ง${zeroUncounted ? ' และตั้งยอดรายการที่ไม่ได้นับเป็น 0' : ''} ทุกการเปลี่ยนแปลงจะบันทึกในประวัติ`
            : 'ยอดสต๊อกจะไม่เปลี่ยน และรอบนับนี้จะปิดไป'}
          confirmLabel={confirm === 'apply' ? 'ปรับยอด' : 'ยกเลิกรอบนับ'}
          cancelLabel="กลับ"
          loading={busy}
          onConfirm={confirm === 'apply' ? apply : cancel}
          onCancel={() => setConfirm(null)}
        />
      )}
    </div>
  );
}

function CountDetail({ id }) {
  const { user } = useAuth();
  const [count, setCount] = useState(null);
  const [error, setError] = useState('');
  const [toast, setToast] = useState('');
  const [scanning, setScanning] = useState(false);
  const [query, setQuery] = useState('');
  const [matches, setMatches] = useState(null);
  const [selected, setSelected] = useState(null);
  const [busy, setBusy] = useState(false);
  const counting = count?.status === 'open' && !user?.role?.includes('accountant');

  const load = useCallback(() => {
    client.get(`/stock-counts/${id}`).then((res) => setCount(res.data.data)).catch((err) => setError(errorOf(err, 'โหลดไม่สำเร็จ')));
  }, [id]);
  useEffect(() => { load(); }, [load]);

  const find = useCallback(async (params) => {
    setError('');
    try {
      const res = await client.get(`/stock-counts/${id}/find`, { params });
      const found = res.data.data;
      if (found.length === 1) {
        setSelected(found[0]);
        setMatches(null);
      } else {
        setSelected(null);
        setMatches(found);
        if (found.length === 0) {
          setError(res.data.elsewhere
            ? `รหัสนี้อยู่หมวด "${res.data.elsewhere}" ไม่ใช่หมวดที่กำลังนับ — วางแยกไว้แล้วนำไปคืนที่หมวดนั้น`
            : 'ไม่พบรหัสนี้ในรอบนับ — ถ้าเป็นของในหมวดนี้ ให้วางไว้ในตะกร้า "ไม่มีในระบบ" แล้วแจ้งผู้รับผิดชอบรับของเข้า');
        }
      }
    } catch (err) {
      setError(errorOf(err, 'ค้นหาไม่สำเร็จ'));
    }
  }, [id]);

  const onScan = useCallback((text) => {
    setScanning(false);
    find({ code: text });
  }, [find]);

  const save = async (itemId, counts, location) => {
    setBusy(true);
    try {
      await client.put(`/stock-counts/${id}/lines`, { item_id: itemId, counts, ...(location === undefined ? {} : { location }) });
      setSelected(null);
      setQuery('');
      setToast('บันทึกแล้ว');
      load();
    } catch (err) {
      setError(errorOf(err, 'บันทึกไม่สำเร็จ'));
    } finally {
      setBusy(false);
    }
  };

  const submit = async () => {
    setBusy(true);
    try {
      await client.post(`/stock-counts/${id}/submit`);
      setToast('ส่งให้ผู้จัดการตรวจแล้ว');
      load();
    } catch (err) {
      setError(errorOf(err, 'ส่งไม่สำเร็จ'));
    } finally {
      setBusy(false);
    }
  };

  // what was counted, one row per item (the positions of a left / right item side by side)
  const countedItems = useMemo(() => {
    if (!count) return [];
    const map = new Map();
    for (const l of count.lines) {
      if (!map.has(l.item_id)) map.set(l.item_id, { item_id: l.item_id, code: l.item_code || l.code, description: l.description, lines: [] });
      map.get(l.item_id).lines.push(l);
    }
    // positions in the order they were saved (left before right), as on the item
    map.forEach((it) => it.lines.sort((x, y) => x.id - y.id));
    return [...map.values()];
  }, [count]);

  if (!count) return <div className="quotation-page">{error ? <div className="error-message">{error}</div> : <div className="loading">กำลังโหลด...</div>}</div>;

  const pct = count.progress.total ? Math.round((count.progress.counted / count.progress.total) * 100) : 0;

  return (
    <div className="quotation-page stock-count-page">
      <div className="quotation-header">
        <div>
          <Link to="/stock-count" className="sc-link">← รอบนับทั้งหมด</Link>
          <h1>#{count.id} {count.title} <StatusChip status={count.status} label={count.status_label} /></h1>
          <p className="subtitle">เริ่ม {formatDbDateTime(count.started_at)} โดย {count.started_by_name || '-'}</p>
        </div>
      </div>
      {error && <div className="error-message">{error}</div>}
      <div className="sc-progress" aria-label="ความคืบหน้า">
        <div className="sc-progress-bar"><span style={{ width: `${pct}%` }} /></div>
        <span>นับแล้ว {count.progress.counted} จาก {count.progress.total} ตำแหน่ง</span>
      </div>

      {counting && (
        <div className="dash-panel">
          <div className="dash-panel-title">สแกนหรือค้นหาของบนชั้น</div>
          <div className="sc-find">
            <button type="button" className="btn btn-primary" onClick={() => setScanning((s) => !s)}>{scanning ? 'ปิดกล้อง' : '📷 สแกน'}</button>
            <form onSubmit={(e) => { e.preventDefault(); if (query.trim().length >= 2) find({ q: query.trim() }); }} className="sc-find-form">
              <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="พิมพ์รหัสหรือชื่อ (ป้ายเสีย)" aria-label="ค้นหารหัส" />
              <button type="submit" className="btn btn-secondary" disabled={query.trim().length < 2}>ค้นหา</button>
            </form>
          </div>
          {scanning && <QRScanner active={scanning} onResult={onScan} />}
          {matches && matches.length > 1 && (
            <ul className="sc-matches">
              {matches.map((m) => (
                <li key={m.item_id}><button type="button" onClick={() => { setSelected(m); setMatches(null); }}><strong>{m.code}</strong> {m.description}</button></li>
              ))}
            </ul>
          )}
          {selected && <CountItemCard key={selected.item_id} item={selected} busy={busy} onSave={save} onClose={() => setSelected(null)} />}
        </div>
      )}

      <div className="dash-panel">
        <div className="dash-panel-title">{count.kind === 'spot' ? 'รายการที่ต้องนับ' : 'รายการที่นับแล้ว'}</div>
        {countedItems.length === 0 ? <div className="empty-message">ยังไม่ได้นับรายการไหน</div> : (
          <ul className="sc-counted">
            {countedItems.map((it) => (
              <li key={it.item_id}>
                <button type="button" disabled={!counting} onClick={() => find({ code: it.code })}>
                  <span className="sc-code">{it.code}</span>
                  <span className="sc-desc">{it.description}</span>
                  <span className="sc-counted-qty">
                    {it.lines.map((l) => (
                      <span key={l.id} className={l.counted_qty === null ? 'sc-pending' : ''}>
                        {l.position_label ? `${l.position_label} ` : ''}{l.counted_qty === null ? 'ยังไม่นับ' : l.counted_qty}
                      </span>
                    ))}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
        {counting && (
          <div className="sc-submit">
            <button type="button" className="btn btn-primary" disabled={busy || count.progress.counted === 0} onClick={submit}>นับครบแล้ว ส่งให้ผู้จัดการตรวจ</button>
          </div>
        )}
        {count.status === 'submitted' && !count.can_review && <p className="sc-note">ส่งให้ผู้จัดการตรวจแล้ว — รอผู้จัดการยืนยัน</p>}
      </div>

      {count.can_review && <ReviewPanel count={count} onChanged={load} onError={setError} onToast={setToast} />}
      <Toast message={toast} onDone={() => setToast('')} />
    </div>
  );
}

export default function StockCountPage() {
  const { id } = useParams();
  return id ? <CountDetail id={id} /> : <CountList />;
}
