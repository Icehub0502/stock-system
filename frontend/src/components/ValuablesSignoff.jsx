import React, { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import client from '../api/client';
import SignaturePad from './SignaturePad';
import { formatDbDateTime } from '../utils/format';

// Job page: at intake, the staff member who received the car signs that the customer took their valuables out,
// then hands the screen to the customer, who signs too (backend: routes/jobValuables.routes.js).
// Signed on screen only — the printed quotation carries the reminder text, not these signatures.
// Once both have signed it is fixed; a manager can start it over (the old signatures are kept on the server).

export const STAFF_STATEMENT = 'ข้าพเจ้า (พนักงานรับรถ) ได้ตรวจภายในรถร่วมกับลูกค้า และลูกค้าได้นำทรัพย์สินมีค่าออกจากรถเรียบร้อยแล้ว';
export const CUSTOMER_STATEMENT = 'ข้าพเจ้าได้นำทรัพย์สินมีค่าออกจากรถเรียบร้อยแล้ว และรับทราบว่าทางร้านไม่รับผิดชอบทรัพย์สินที่ทิ้งไว้ในรถ หากเกิดการสูญหายหรือเสียหาย';
const NOTE_MAX = 255;

function SignStep({ step, signoff, user, onSaved, onClose, jobId }) {
  const isStaff = step === 'staff';
  const [name, setName] = useState(signoff.staff_name || user?.full_name || user?.username || '');
  const [note, setNote] = useState(signoff.note || '');
  const [signature, setSignature] = useState(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const save = async () => {
    if (isStaff && !name.trim()) { setError('กรุณากรอกชื่อพนักงานรับรถ'); return; }
    if (!signature) { setError('กรุณาเซ็นชื่อในกรอบก่อนบันทึก'); return; }
    setSaving(true);
    setError('');
    try {
      const body = isStaff ? { signature, staff_name: name.trim(), note } : { signature, note };
      const res = await client.patch(`/jobs/${jobId}/valuables/${step}`, body);
      onSaved(res.data.data);
    } catch (err) {
      setError(err.response?.data?.error || 'บันทึกลายเซ็นไม่สำเร็จ กรุณาลองใหม่');
      setSaving(false);
    }
  };

  // Rendered on <body>: on narrow screens .dash-panel keeps a transform from its rise animation (fill-mode both),
  // which would turn this fixed backdrop into a strip inside the card and let the page cover the signature pad.
  return createPortal(
    // no close on a click outside: a half-drawn signature must not be lost by a stray tap
    <div className="modal-backdrop">
      <div className="modal-card vs-modal" role="dialog" aria-modal="true" aria-labelledby="vs-title">
        <div className="vs-step">ขั้นที่ {isStaff ? 1 : 2} จาก 2</div>
        <h2 id="vs-title" className="vs-title">{isStaff ? 'พนักงานรับรถเซ็น' : 'ลูกค้าเซ็น'}</h2>
        <p className="vs-statement">{isStaff ? STAFF_STATEMENT : CUSTOMER_STATEMENT}</p>

        {isStaff && (
          <>
            <label className="vs-label" htmlFor="vs-staff-name">ชื่อพนักงานรับรถ</label>
            <input id="vs-staff-name" type="text" maxLength={100} value={name} onChange={(e) => setName(e.target.value)} />
          </>
        )}
        {!isStaff && signoff.staff_name && (
          <p className="vs-muted">พนักงานรับรถ: {signoff.staff_name} · เซ็นเมื่อ {formatDbDateTime(signoff.staff_signed_at)}</p>
        )}

        <label className="vs-label" htmlFor="vs-note">หมายเหตุ (ไม่บังคับ)</label>
        <input
          id="vs-note"
          type="text"
          maxLength={NOTE_MAX}
          placeholder="เช่น ลูกค้าฝากเครื่องนำทางไว้ในรถ"
          value={note}
          onChange={(e) => setNote(e.target.value)}
        />

        <div className="vs-label">{isStaff ? 'ลายเซ็นพนักงานรับรถ' : 'ลายเซ็นลูกค้า'}</div>
        <SignaturePad onChange={setSignature} />
        {error && <p className="error-text" role="alert">{error}</p>}

        <div className="modal-actions">
          <button type="button" className="btn-primary" onClick={save} disabled={saving}>
            {saving ? 'กำลังบันทึก...' : isStaff ? 'บันทึก แล้วให้ลูกค้าเซ็น' : 'บันทึกลายเซ็นลูกค้า'}
          </button>
          <button type="button" onClick={onClose} disabled={saving}>{isStaff ? 'ยกเลิก' : 'ไว้ทีหลัง'}</button>
        </div>
      </div>
    </div>,
    document.body
  );
}

export default function ValuablesSignoff({ jobId, user }) {
  const [signoff, setSignoff] = useState(null);
  const [error, setError] = useState('');
  const [step, setStep] = useState(null); // 'staff' | 'customer' | null
  const [resetting, setResetting] = useState(false);

  const load = useCallback(() => {
    client.get(`/jobs/${jobId}/valuables`)
      .then((res) => { setSignoff(res.data.data); setError(''); })
      .catch((err) => setError(err.response?.data?.error || 'โหลดการเซ็นนำของออกไม่สำเร็จ'));
  }, [jobId]);

  useEffect(() => { load(); }, [load]);

  const saved = (data) => {
    setSignoff(data);
    // the staff member hands the screen straight to the customer
    setStep(data.status === 'staff' ? 'customer' : null);
  };

  const startOver = async () => {
    if (!window.confirm('เริ่มเซ็นใหม่ทั้ง 2 ฝั่ง? ลายเซ็นเดิมจะถูกเก็บไว้ในระบบ')) return;
    setResetting(true);
    try {
      const res = await client.post(`/jobs/${jobId}/valuables/reset`);
      setSignoff(res.data.data);
      setError('');
    } catch (err) {
      setError(err.response?.data?.error || 'เริ่มเซ็นใหม่ไม่สำเร็จ');
    } finally {
      setResetting(false);
    }
  };

  const status = signoff?.status;
  return (
    <div className="dash-panel vs-card">
      <div className="dash-panel-title vs-card-title">
        ยืนยันนำทรัพย์สินออกจากรถ
        {status === 'done' && <span className="vs-badge vs-badge-done">✅ เซ็นครบแล้ว</span>}
        {status === 'staff' && <span className="vs-badge vs-badge-wait">รอลูกค้าเซ็น</span>}
        {status === 'none' && <span className="vs-badge vs-badge-wait">ยังไม่เซ็น</span>}
      </div>
      {error && <p className="error-text">{error}</p>}
      {!signoff && !error && <p className="vs-muted">กำลังโหลด...</p>}

      {status === 'none' && (
        <button type="button" className="btn-primary" onClick={() => setStep('staff')}>เซ็นยืนยันนำทรัพย์สินออกจากรถ</button>
      )}

      {(status === 'staff' || status === 'done') && (
        <div className="vs-signed">
          <div className="vs-signed-side">
            <div className="vs-muted">พนักงานรับรถ</div>
            <img src={signoff.staff_signature} alt="ลายเซ็นพนักงานรับรถ" />
            <div><strong>{signoff.staff_name}</strong></div>
            <div className="vs-muted">{formatDbDateTime(signoff.staff_signed_at)}</div>
          </div>
          <div className="vs-signed-side">
            <div className="vs-muted">ลูกค้า</div>
            {signoff.customer_signature
              ? <img src={signoff.customer_signature} alt="ลายเซ็นลูกค้า" />
              : <div className="vs-empty-sig">ยังไม่เซ็น</div>}
            <div className="vs-muted">{signoff.customer_signed_at ? formatDbDateTime(signoff.customer_signed_at) : ''}</div>
          </div>
        </div>
      )}
      {signoff?.note && <p><strong>หมายเหตุ:</strong> {signoff.note}</p>}

      {status === 'staff' && (
        <div className="modal-actions">
          <button type="button" className="btn-primary" onClick={() => setStep('customer')}>ให้ลูกค้าเซ็น</button>
          <button type="button" onClick={() => setStep('staff')}>พนักงานเซ็นใหม่</button>
        </div>
      )}
      {status === 'done' && signoff.can_reset && (
        <button type="button" onClick={startOver} disabled={resetting}>
          {resetting ? 'กำลังเริ่มใหม่...' : 'เซ็นใหม่ (ผู้จัดการ)'}
        </button>
      )}

      {step && signoff && (
        <SignStep
          key={step}
          step={step}
          signoff={signoff}
          user={user}
          jobId={jobId}
          onSaved={saved}
          onClose={() => setStep(null)}
        />
      )}
    </div>
  );
}
