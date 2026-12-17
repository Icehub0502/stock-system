import React, { useEffect, useRef, useState } from 'react';
import client from '../api/client';
import { todayStr } from '../utils/format';
import { downloadStockExcel, readStockExcel } from '../utils/stockExcel';

const SHOWN = 200; // lines of a list drawn at once

function Problems({ title, list, tone }) {
  if (list.length === 0) return null;
  return (
    <div className={`stock-excel-box stock-excel-box--${tone}`}>
      <strong>{title}</strong>
      <ul>
        {list.slice(0, SHOWN).map((p, i) => <li key={i}>แถว {p.row}: {p.message}</li>)}
      </ul>
      {list.length > SHOWN && <p>และอีก {list.length - SHOWN} แถว</p>}
    </div>
  );
}

const show = (value) => (value === '' ? '(ว่าง)' : value);

function Preview({ plan }) {
  const { summary, errors, warnings, changes, new_items: newItems } = plan;
  return (
    <>
      <div className="stock-excel-summary">
        <div><strong>{summary.updated_items}</strong> รายการที่แก้</div>
        <div><strong>{summary.qty_changes}</strong> จุดที่จำนวนเปลี่ยน</div>
        <div><strong>{summary.created_items}</strong> รายการใหม่</div>
      </div>
      <Problems tone="error" title={`ต้องแก้ในไฟล์ก่อน ${errors.length} จุด (ยังไม่ได้บันทึกอะไร)`} list={errors} />
      <Problems tone="warning" title={`ข้าม ${warnings.length} ช่อง เพราะข้อมูลในระบบเปลี่ยนหลัง Export`} list={warnings} />
      {changes.length > 0 && (
        <>
          <h4>รายการที่แก้</h4>
          <div className="stock-excel-list">
            {changes.slice(0, SHOWN).map((c, i) => (
              <div key={i} className={`stock-excel-line${c.field === 'qty' ? ' stock-excel-line--qty' : ''}`}>
                <span className="stock-excel-item">แถว {c.row} · {c.item}</span>
                <span>{c.label}{c.position ? ` (${c.position})` : ''}: <s>{show(c.from)}</s> → <strong>{show(c.to)}</strong></span>
              </div>
            ))}
            {changes.length > SHOWN && <p>และอีก {changes.length - SHOWN} ช่อง</p>}
          </div>
        </>
      )}
      {newItems.length > 0 && (
        <>
          <h4>รายการใหม่</h4>
          <div className="stock-excel-list">
            {newItems.slice(0, SHOWN).map((n) => (
              <div key={n.row} className="stock-excel-line">
                <span className="stock-excel-item">แถว {n.row} · {n.category}{n.restores ? ' · เคยลบไว้ นำกลับมาใช้' : ''}</span>
                <span><strong>{n.code}</strong> {n.description} — จำนวน {n.qty}</span>
              </div>
            ))}
            {newItems.length > SHOWN && <p>และอีก {newItems.length - SHOWN} รายการ</p>}
          </div>
        </>
      )}
      {errors.length + changes.length + newItems.length === 0 && <p>ไม่มีอะไรเปลี่ยนจากในระบบ</p>}
    </>
  );
}

function ImportHistory() {
  const [imports, setImports] = useState([]);
  useEffect(() => {
    client.get('/stock-items/imports').then((res) => setImports(res.data.data)).catch(() => {}); // only an extra
  }, []);
  if (imports.length === 0) return null;
  return (
    <div className="stock-excel-history">
      <h4>นำเข้าล่าสุด</h4>
      {imports.map((m) => (
        <div key={m.id}>
          #{m.id} · {new Date(m.created_at).toLocaleString('th-TH', { dateStyle: 'short', timeStyle: 'short' })} · {m.user_name || '-'}
          {' '}— แก้ {m.updated_items} · เพิ่ม {m.created_items} · เปลี่ยนจำนวน {m.qty_changes}
        </div>
      ))}
    </div>
  );
}

function ImportDialog({ onClose, onImported }) {
  const [file, setFile] = useState(null); // { name, rows, base }
  const [plan, setPlan] = useState(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [result, setResult] = useState(null);
  const fileInput = useRef(null);

  async function chooseFile(e) {
    const chosen = e.target.files?.[0];
    e.target.value = '';
    if (!chosen) return;
    setPlan(null);
    setError('');
    setBusy('กำลังตรวจไฟล์...');
    try {
      const next = { name: chosen.name, ...(await readStockExcel(chosen)) };
      const res = await client.post('/stock-items/import', { rows: next.rows, base: next.base, file_name: next.name });
      setFile(next);
      setPlan(res.data.data);
    } catch (err) {
      setError(err.response?.data?.error || (err.isAxiosError ? 'ต่อเซิร์ฟเวอร์ไม่ได้ ลองใหม่อีกครั้ง' : err.message));
    } finally {
      setBusy('');
    }
  }

  async function confirm() {
    setError('');
    setBusy('กำลังบันทึก...');
    try {
      const res = await client.post('/stock-items/import', {
        rows: file.rows, base: file.base, file_name: file.name, plan_id: plan.plan_id,
      });
      setResult(res.data.data);
      onImported();
    } catch (err) {
      if (err.response?.data?.data) setPlan(err.response.data.data); // the stock changed meanwhile: look again
      setError(err.response?.data?.error || 'ต่อเซิร์ฟเวอร์ไม่ได้ — ปิดหน้าต่างนี้แล้วดูที่ "นำเข้าล่าสุด" ก่อนนำเข้าซ้ำ');
    } finally {
      setBusy('');
    }
  }

  const nothing = plan && plan.summary.updated_items + plan.summary.created_items === 0;
  const close = busy ? undefined : onClose;
  return (
    <div className="modal-backdrop" onClick={close}>
      <div className="modal-card stock-excel-modal" role="dialog" aria-modal="true" aria-label="นำเข้า Excel" onClick={(e) => e.stopPropagation()}>
        <h3 className="modal-title">นำเข้า Excel</h3>
        {result ? (
          <>
            <div className="stock-excel-box stock-excel-box--ok" role="status">
              <strong>นำเข้าเรียบร้อย (ครั้งที่ #{result.import_id})</strong>
              <p>
                แก้ {result.summary.updated_items} รายการ · เพิ่มใหม่ {result.summary.created_items} รายการ · เปลี่ยนจำนวน {result.summary.qty_changes} จุด
                {result.summary.skipped_cells > 0 && ` · ข้าม ${result.summary.skipped_cells} ช่องที่ข้อมูลเปลี่ยนหลัง Export`}
              </p>
            </div>
            <div className="modal-actions"><button type="button" className="btn-primary" onClick={onClose}>ปิด</button></div>
          </>
        ) : (
          <>
            {!plan && (
              <p className="stock-excel-intro">
                กด Export Excel ก่อน แก้ในไฟล์นั้น แล้วเลือกไฟล์ที่นี่ ระบบจะสรุปให้ตรวจก่อน ยังไม่บันทึกจนกว่าจะกดยืนยัน
              </p>
            )}
            {file && plan && <p className="stock-excel-intro">ไฟล์: {file.name}</p>}
            {busy && <p role="status">{busy}</p>}
            {error && <p className="error-text" role="alert">{error}</p>}
            {plan && <Preview plan={plan} />}
            <div className="modal-actions">
              {plan && plan.errors.length === 0 && !nothing && (
                <button type="button" className="btn-primary" onClick={confirm} disabled={Boolean(busy)}>ยืนยันนำเข้า</button>
              )}
              <button type="button" className={plan ? '' : 'btn-primary'} disabled={Boolean(busy)} onClick={() => fileInput.current.click()}>
                {plan ? 'เลือกไฟล์ใหม่' : 'เลือกไฟล์ Excel'}
              </button>
              <input ref={fileInput} type="file" accept=".xlsx,.xls" hidden onChange={chooseFile} />
              <button type="button" onClick={onClose} disabled={Boolean(busy)}>ยกเลิก</button>
            </div>
            {!plan && <ImportHistory />}
          </>
        )}
      </div>
    </div>
  );
}

// Export for everyone who sees the stock page; import sets quantities, so managers only (canImport)
export default function StockExcelButtons({ canImport, onImported, onError }) {
  const [exporting, setExporting] = useState(false);
  const [importing, setImporting] = useState(false);

  async function exportExcel() {
    setExporting(true);
    onError('');
    try {
      const res = await client.get('/stock-items/export');
      await downloadStockExcel(res.data.data, `สต๊อก-${todayStr()}.xlsx`);
    } catch (err) {
      onError(err.response?.data?.error || 'export ไม่สำเร็จ ลองใหม่อีกครั้ง');
    } finally {
      setExporting(false);
    }
  }

  return (
    <>
      <button type="button" onClick={exportExcel} disabled={exporting}>{exporting ? 'กำลังสร้างไฟล์...' : '📤 Export Excel'}</button>
      {canImport && <button type="button" onClick={() => setImporting(true)}>📥 นำเข้า Excel</button>}
      {importing && <ImportDialog onClose={() => setImporting(false)} onImported={onImported} />}
    </>
  );
}
