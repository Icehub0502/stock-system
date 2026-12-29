import React, { useCallback, useEffect, useMemo, useState } from 'react';
import client from '../api/client';
import SignatureModal from '../components/SignatureModal';
import { formatDateTh } from '../utils/dateGroups';
import { formatDbDateTime, formatMoney } from '../utils/format';

// ใบสั่งของใช้ในร้าน (PO): anyone orders (here or in the branch's LINE group, bot 4); all of a day's orders share one
// PO until a manager signs it; 2 different managers sign before it may be ordered (backend: routes/supplyOrders.routes.js).

const FILTERS = [
  { key: 'open', label: 'ยังไม่จบ' },
  { key: 'pending', label: 'รออนุมัติ' },
  { key: 'approved', label: 'อนุมัติแล้ว' },
  { key: 'ordered', label: 'สั่งแล้ว' },
  { key: 'received', label: 'ได้รับแล้ว' },
  { key: 'rejected', label: 'ไม่อนุมัติ' },
  { key: '', label: 'ทั้งหมด' },
];

const STATUS_CLASS = {
  pending: 'po-status-pending',
  approved: 'po-status-approved',
  ordered: 'po-status-ordered',
  received: 'po-status-received',
  rejected: 'po-status-rejected',
};
const STATUS_LABEL = { pending: 'รออนุมัติ', approved: 'อนุมัติแล้ว', ordered: 'สั่งแล้ว', received: 'ได้รับแล้ว', rejected: 'ไม่อนุมัติ' };

const emptyRow = () => ({ name: '', qty: '1', unit: '', unit_price: '' });
const lineTotal = (r) => (Number(r.qty) || 0) * (Number(r.unit_price) || 0);
const qtyText = (it) => `${Number(it.qty).toLocaleString('en-US', { maximumFractionDigits: 2 })}${it.unit ? ` ${it.unit}` : ''}`;
const errText = (err, fallback) => err.response?.data?.error || fallback;

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// A printable copy of one PO in its own window (lines, total, the signatures)
function printOrder(order) {
  const win = window.open('', '_blank');
  if (!win) return;
  const rows = order.items.map((it, i) => `<tr><td>${i + 1}</td><td>${escapeHtml(it.name)}</td><td class="r">${escapeHtml(qtyText(it))}</td>
    <td class="r">${formatMoney(it.unit_price)}</td><td class="r">${formatMoney(it.total)}</td><td>${escapeHtml(it.requested_by || '-')}</td></tr>`).join('');
  const signs = order.approvals.map((a) => `<div class="sign"><img src="${escapeHtml(a.signature)}" alt=""><div>${escapeHtml(a.user_name)}</div>
    <small>${escapeHtml(formatDbDateTime(a.signed_at))}</small></div>`).join('');
  win.document.write(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>${escapeHtml(order.po_no)}</title><style>
    body{font-family:sans-serif;padding:24px;color:#111}h1{font-size:20px;margin:0 0 4px}p{margin:2px 0;font-size:14px}
    table{width:100%;border-collapse:collapse;margin-top:14px;font-size:14px}th,td{border:1px solid #999;padding:6px 8px;text-align:left}
    .r{text-align:right}.total td{font-weight:bold}.signs{display:flex;gap:32px;margin-top:28px}.sign{text-align:center;font-size:14px}
    .sign img{width:200px;height:90px;object-fit:contain;border-bottom:1px solid #999;display:block}</style></head><body>
    <h1>ใบสั่งซื้อของใช้ในร้าน ${escapeHtml(order.po_no)}</h1>
    <p>วันที่ ${escapeHtml(formatDateTh(order.order_date))} · สถานะ ${escapeHtml(STATUS_LABEL[order.status])}</p>
    <table><thead><tr><th>#</th><th>รายการ</th><th class="r">จำนวน</th><th class="r">ราคา/หน่วย</th><th class="r">รวม</th><th>ผู้สั่ง</th></tr></thead>
    <tbody>${rows}<tr class="total"><td colspan="4" class="r">ยอดรวม</td><td class="r">${formatMoney(order.total)}</td><td></td></tr></tbody></table>
    <div class="signs">${signs || '<p>ยังไม่มีผู้เซ็นอนุมัติ</p>'}</div>
    <script>window.onload=function(){window.print()}</script></body></html>`);
  win.document.close();
}

function OrderForm({ names, onSaved }) {
  const [rows, setRows] = useState([emptyRow()]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const known = useMemo(() => new Map(names.map((n) => [n.name, n])), [names]);

  const update = (index, field, value) => {
    setRows((prev) => prev.map((r, i) => {
      if (i !== index) return r;
      const next = { ...r, [field]: value };
      // a name ordered before brings its last unit and price (still editable)
      const last = field === 'name' ? known.get(value.trim()) : null;
      if (last) {
        if (!r.unit) next.unit = last.unit || '';
        if (r.unit_price === '') next.unit_price = String(last.unit_price);
      }
      return next;
    }));
  };

  const filled = rows.filter((r) => r.name.trim() || r.unit_price !== '');
  const total = filled.reduce((sum, r) => sum + lineTotal(r), 0);

  const submit = async (e) => {
    e.preventDefault();
    setError('');
    if (filled.length === 0) {
      setError('กรุณาใส่รายการที่จะสั่ง');
      return;
    }
    setSaving(true);
    try {
      const res = await client.post('/supply-orders/items', {
        items: filled.map((r) => ({ name: r.name, qty: r.qty, unit: r.unit, unit_price: r.unit_price })),
      });
      setRows([emptyRow()]);
      onSaved(res.data.data);
    } catch (err) {
      setError(errText(err, 'บันทึกรายการไม่สำเร็จ'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <form className="po-form" onSubmit={submit}>
      <div className="po-form-title">สั่งของ <small>รายการจะเข้าใบของวันนี้ที่ยังไม่มีใครเซ็น</small></div>
      <datalist id="po-item-names">
        {names.map((n) => <option key={n.name} value={n.name} />)}
      </datalist>
      {rows.map((r, i) => (
        <div className="po-form-row" key={i}>
          <input aria-label="ชื่อของ" placeholder="ชื่อของ" list="po-item-names" value={r.name} maxLength={150} onChange={(e) => update(i, 'name', e.target.value)} />
          <input aria-label="จำนวน" type="number" min="0" step="any" inputMode="decimal" placeholder="จำนวน" value={r.qty} onChange={(e) => update(i, 'qty', e.target.value)} />
          <input aria-label="หน่วย" placeholder="หน่วย" value={r.unit} maxLength={30} onChange={(e) => update(i, 'unit', e.target.value)} />
          <input aria-label="ราคาต่อหน่วย" type="number" min="0" step="any" inputMode="decimal" placeholder="ราคา/หน่วย" value={r.unit_price} onChange={(e) => update(i, 'unit_price', e.target.value)} />
          <span className="po-form-line-total">{formatMoney(lineTotal(r))}</span>
          <button type="button" className="po-form-remove" aria-label="ลบแถว" disabled={rows.length === 1}
            onClick={() => setRows((prev) => prev.filter((_, idx) => idx !== i))}>✕</button>
        </div>
      ))}
      <div className="po-form-actions">
        <button type="button" className="btn btn-secondary" onClick={() => setRows((prev) => [...prev, emptyRow()])}>+ เพิ่มแถว</button>
        <span className="po-form-total">รวม ฿{formatMoney(total)}</span>
        <button type="submit" className="btn btn-primary" disabled={saving}>{saving ? 'กำลังบันทึก...' : 'ส่งรายการสั่งของ'}</button>
      </div>
      {error && <div className="error-message" role="alert">{error}</div>}
    </form>
  );
}

function OrderDetail({ id, onClose, onChanged }) {
  const [order, setOrder] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [signing, setSigning] = useState(false);
  const [editing, setEditing] = useState(null); // { id, name, qty, unit, unit_price }

  const load = useCallback(async () => {
    try {
      const res = await client.get(`/supply-orders/${id}`);
      setOrder(res.data.data);
      setError('');
    } catch (err) {
      setError(errText(err, 'โหลดใบสั่งของไม่สำเร็จ'));
    }
  }, [id]);

  useEffect(() => { load(); }, [load]);

  const act = async (request) => {
    setBusy(true);
    setError('');
    try {
      await request();
      await load();
      onChanged();
      return true;
    } catch (err) {
      setError(errText(err, 'บันทึกไม่สำเร็จ'));
      return false;
    } finally {
      setBusy(false);
    }
  };

  if (!order) {
    return (
      <div className="modal-backdrop" onClick={onClose}>
        <div className="modal-card" onClick={(e) => e.stopPropagation()}>
          {error ? <div className="error-message">{error}</div> : <div className="loading">กำลังโหลด...</div>}
        </div>
      </div>
    );
  }

  const signed = order.approvals.length;
  const canEditLines = order.can_approve && order.status === 'pending' && signed === 0;
  const reject = () => {
    const reason = window.prompt(`เหตุผลที่ไม่อนุมัติ ${order.po_no}`);
    if (reason === null) return;
    act(() => client.post(`/supply-orders/${id}/reject`, { reason }));
  };
  const reopen = () => {
    if (!window.confirm(`เอาลายเซ็นทั้งหมดของ ${order.po_no} ออกเพื่อแก้รายการ?\nหลังแก้ต้องเซ็นใหม่ครบ ${order.required_approvals} คน`)) return;
    act(() => client.post(`/supply-orders/${id}/reopen`));
  };
  const saveLine = async () => {
    const done = await act(() => client.patch(`/supply-orders/${id}/items/${editing.id}`, editing));
    if (done) setEditing(null);
  };
  const removeLine = (it) => {
    if (!window.confirm(`ลบ "${it.name}" ออกจากใบนี้?`)) return;
    act(() => client.delete(`/supply-orders/${id}/items/${it.id}`));
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card large po-detail" onClick={(e) => e.stopPropagation()}>
        <div className="po-detail-head">
          <div>
            <h2>{order.po_no}</h2>
            <p className="subtitle">
              วันที่ {formatDateTh(order.order_date)} · <span className={STATUS_CLASS[order.status]}>{STATUS_LABEL[order.status]}</span>
              {order.status === 'pending' && ` (เซ็นแล้ว ${signed}/${order.required_approvals})`}
            </p>
            {order.status === 'rejected' && <p className="po-reject">เหตุผลที่ไม่อนุมัติ: {order.reject_reason}</p>}
          </div>
          <button type="button" className="btn-close" onClick={onClose} aria-label="ปิด">✕</button>
        </div>

        {error && <div className="error-message" role="alert">{error}</div>}

        <div className="quotation-table-wrap">
          <table className="quotation-table po-items">
            <thead>
              <tr><th>รายการ</th><th>จำนวน</th><th>ราคา/หน่วย</th><th>รวม</th><th>ผู้สั่ง</th>{canEditLines && <th aria-label="จัดการ" />}</tr>
            </thead>
            <tbody>
              {order.items.map((it) => (editing?.id === it.id ? (
                <tr key={it.id}>
                  <td data-label="รายการ"><input aria-label="ชื่อของ" value={editing.name} maxLength={150} onChange={(e) => setEditing({ ...editing, name: e.target.value })} /></td>
                  <td data-label="จำนวน">
                    <input aria-label="จำนวน" type="number" min="0" step="any" className="po-num" value={editing.qty} onChange={(e) => setEditing({ ...editing, qty: e.target.value })} />
                    <input aria-label="หน่วย" className="po-unit" value={editing.unit || ''} maxLength={30} onChange={(e) => setEditing({ ...editing, unit: e.target.value })} />
                  </td>
                  <td data-label="ราคา/หน่วย"><input aria-label="ราคาต่อหน่วย" type="number" min="0" step="any" className="po-num" value={editing.unit_price} onChange={(e) => setEditing({ ...editing, unit_price: e.target.value })} /></td>
                  <td data-label="รวม">{formatMoney(lineTotal(editing))}</td>
                  <td data-label="ผู้สั่ง">{it.requested_by || '-'}</td>
                  <td>
                    <div className="wr-number-actions">
                      <button type="button" className="btn btn-primary" disabled={busy} onClick={saveLine}>บันทึก</button>
                      <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => setEditing(null)}>ยกเลิก</button>
                    </div>
                  </td>
                </tr>
              ) : (
                <tr key={it.id}>
                  <td data-label="รายการ">{it.name}</td>
                  <td data-label="จำนวน">{qtyText(it)}</td>
                  <td data-label="ราคา/หน่วย">{formatMoney(it.unit_price)}</td>
                  <td data-label="รวม"><b>{formatMoney(it.total)}</b></td>
                  <td data-label="ผู้สั่ง">{it.requested_by || '-'}{it.source === 'line' && <small className="wr-sub">จาก LINE</small>}</td>
                  {canEditLines && (
                    <td>
                      <div className="wr-number-actions">
                        <button type="button" className="btn btn-secondary" disabled={busy}
                          onClick={() => setEditing({ id: it.id, name: it.name, qty: String(it.qty), unit: it.unit || '', unit_price: String(it.unit_price) })}>แก้</button>
                        <button type="button" className="btn btn-danger" disabled={busy || order.items.length <= 1} onClick={() => removeLine(it)}>ลบ</button>
                      </div>
                    </td>
                  )}
                </tr>
              )))}
            </tbody>
          </table>
        </div>
        <div className="po-detail-total">ยอดรวม <b>฿{formatMoney(order.total)}</b></div>

        <div className="po-signs">
          <div className="po-signs-title">ผู้เซ็นอนุมัติ ({signed}/{order.required_approvals})</div>
          {signed === 0 && <p className="wr-sub">ยังไม่มีผู้เซ็น</p>}
          <div className="po-signs-list">
            {order.approvals.map((a) => (
              <div className="po-sign" key={a.user_id}>
                <img src={a.signature} alt={`ลายเซ็น ${a.user_name}`} />
                <div>{a.user_name}</div>
                <small className="wr-sub">{formatDbDateTime(a.signed_at)}</small>
              </div>
            ))}
          </div>
        </div>

        <div className="modal-actions po-detail-actions">
          <button type="button" className="btn btn-secondary" onClick={() => printOrder(order)}>🖨️ พิมพ์</button>
          {order.can_approve && (
            <>
              {order.status === 'pending' && !order.signed_by_me && (
                <button type="button" className="btn btn-primary" disabled={busy} onClick={() => setSigning(true)}>✍️ เซ็นอนุมัติ</button>
              )}
              {order.status === 'pending' && order.signed_by_me && <span className="po-signed-note">คุณเซ็นแล้ว รอผู้จัดการอีกคน</span>}
              {order.status === 'approved' && (
                <button type="button" className="btn btn-primary" disabled={busy} onClick={() => act(() => client.post(`/supply-orders/${id}/ordered`))}>สั่งแล้ว</button>
              )}
              {order.status === 'ordered' && (
                <button type="button" className="btn btn-primary" disabled={busy} onClick={() => act(() => client.post(`/supply-orders/${id}/received`))}>ได้รับของแล้ว</button>
              )}
              {['pending', 'approved'].includes(order.status) && signed > 0 && (
                <button type="button" className="btn btn-secondary" disabled={busy} onClick={reopen}>แก้ไขใบนี้</button>
              )}
              {!['received', 'rejected'].includes(order.status) && (
                <button type="button" className="btn btn-danger" disabled={busy} onClick={reject}>ไม่อนุมัติ</button>
              )}
            </>
          )}
        </div>
      </div>
      {signing && (
        <SignatureModal
          title={`เซ็นอนุมัติ ${order.po_no}`}
          subtitle={`ยอดรวม ฿${formatMoney(order.total)} · ${order.items.length} รายการ`}
          onSave={async (signature) => {
            await client.post(`/supply-orders/${id}/approve`, { signature });
            await load();
            onChanged();
          }}
          onClose={() => setSigning(false)}
        />
      )}
    </div>
  );
}

function Stats() {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => {
    client.get('/supply-orders/stats')
      .then((res) => setData(res.data.data))
      .catch((err) => setError(errText(err, 'โหลดสถิติไม่สำเร็จ')));
  }, []);
  if (error) return <div className="error-message">{error}</div>;
  if (!data) return <div className="loading">กำลังโหลด...</div>;
  if (data.months.length === 0) return <p className="wr-sub">ยังไม่มีใบที่อนุมัติแล้ว</p>;
  return (
    <div className="po-stats">
      <div>
        <div className="po-signs-title">ค่าใช้จ่ายต่อเดือน (ใบที่อนุมัติแล้ว)</div>
        <table className="quotation-table">
          <thead><tr><th>เดือน</th><th>จำนวนใบ</th><th>ยอดรวม</th></tr></thead>
          <tbody>{data.months.map((m) => <tr key={m.month}><td>{m.month}</td><td>{m.po_count}</td><td>฿{formatMoney(m.total)}</td></tr>)}</tbody>
        </table>
      </div>
      <div>
        <div className="po-signs-title">ของที่สั่งบ่อย / ใช้เงินมากที่สุด</div>
        <table className="quotation-table">
          <thead><tr><th>รายการ</th><th>จำนวนรวม</th><th>ยอดรวม</th></tr></thead>
          <tbody>{data.items.map((it) => <tr key={`${it.name}|${it.unit}`}><td>{it.name}</td><td>{qtyText(it)}</td><td>฿{formatMoney(it.total)}</td></tr>)}</tbody>
        </table>
      </div>
    </div>
  );
}

export default function SupplyOrdersPage() {
  const [status, setStatus] = useState('open');
  const [search, setSearch] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [data, setData] = useState(null);
  const [names, setNames] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [openId, setOpenId] = useState(null);
  const [showStats, setShowStats] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await client.get('/supply-orders', {
        params: { status: status || undefined, q: search.trim() || undefined, from: from || undefined, to: to || undefined },
      });
      setData(res.data);
      setError('');
    } catch (err) {
      setError(errText(err, 'โหลดใบสั่งของไม่สำเร็จ'));
    } finally {
      setLoading(false);
    }
  }, [status, search, from, to]);

  const loadNames = useCallback(() => {
    client.get('/supply-orders/item-names').then((res) => setNames(res.data.data)).catch(() => {});
  }, []);

  useEffect(() => {
    const timer = setTimeout(load, 300);
    return () => clearTimeout(timer);
  }, [load]);
  useEffect(() => { loadNames(); }, [loadNames]);

  const changed = () => {
    load();
    window.dispatchEvent(new Event('supply-orders-changed'));
  };

  const rows = data?.data || [];
  return (
    <div className="quotation-page">
      <div className="quotation-header">
        <div>
          <h1>ใบสั่งของใช้ในร้าน (PO)</h1>
          <p className="subtitle">ทุกคนสั่งได้ · รายการทั้งวันรวมเป็นใบเดียว · ผู้จัดการขึ้นไปเซ็นอนุมัติ {data?.required_approvals || 2} คนก่อนสั่ง</p>
        </div>
        <div className="quotation-actions">
          <button type="button" className="btn btn-secondary" onClick={() => setShowStats((s) => !s)}>{showStats ? 'ซ่อนสถิติ' : '📊 สถิติ'}</button>
        </div>
      </div>

      {showStats && <div className="po-panel"><Stats /></div>}

      <OrderForm
        names={names}
        onSaved={(saved) => {
          setNotice(`บันทึกรายการเข้า ${saved.po_no} แล้ว${saved.created ? ' (เปิดใบใหม่)' : ''}`);
          loadNames();
          changed();
        }}
      />
      {notice && <div className="info-message" role="status">{notice}</div>}

      <div className="po-filter-bar">
        <div className="wr-filters" role="group" aria-label="กรองตามสถานะ">
          {FILTERS.map((f) => (
            <button type="button" key={f.key} className={status === f.key ? 'is-on' : ''} aria-pressed={status === f.key} onClick={() => setStatus(f.key)}>
              {f.label}
            </button>
          ))}
        </div>
        <div className="po-filter-inputs">
          <input type="text" className="search-input" placeholder="ค้นหาชื่อของ" value={search} onChange={(e) => setSearch(e.target.value)} />
          <label>ตั้งแต่ <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></label>
          <label>ถึง <input type="date" value={to} onChange={(e) => setTo(e.target.value)} /></label>
        </div>
      </div>

      {error && <div className="error-message">{error}</div>}
      {loading && !data ? (
        <div className="loading">กำลังโหลด...</div>
      ) : rows.length === 0 ? (
        <div className="empty-message">ไม่มีใบสั่งของ</div>
      ) : (
        <div className="quotation-table-wrap">
          <table className="quotation-table">
            <thead>
              <tr><th>เลขที่</th><th>วันที่</th><th>รายการ</th><th>ยอดรวม</th><th>ผู้สั่ง</th><th>สถานะ</th></tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const waitsForMe = data.can_approve && r.status === 'pending' && !r.signed_by_me && r.item_count > 0;
                return (
                  <tr key={r.id} className={`po-row${waitsForMe ? ' po-row-mine' : ''}`} onClick={() => setOpenId(r.id)}>
                    <td data-label="เลขที่"><button type="button" className="po-link" onClick={(e) => { e.stopPropagation(); setOpenId(r.id); }}>{r.po_no}</button></td>
                    <td data-label="วันที่">{formatDateTh(r.order_date)}</td>
                    <td data-label="รายการ" className="po-items-cell">
                      <span className="po-items-summary">{(r.items || []).map((it) => `${it.name} ${qtyText(it)}`).join(', ')}</span>
                      <small className="wr-sub">{r.item_count} รายการ</small>
                    </td>
                    <td data-label="ยอดรวม"><b>฿{formatMoney(r.total)}</b></td>
                    <td data-label="ผู้สั่ง">{r.requested_by || '-'}</td>
                    <td data-label="สถานะ">
                      <span className={STATUS_CLASS[r.status]}>{STATUS_LABEL[r.status]}</span>
                      {r.status === 'pending' && <small className="wr-sub">เซ็นแล้ว {r.signed_count}/{data.required_approvals}</small>}
                      {waitsForMe && <small className="wr-sub po-mine">รอคุณเซ็น</small>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {openId && <OrderDetail id={openId} onClose={() => setOpenId(null)} onChanged={changed} />}
    </div>
  );
}
