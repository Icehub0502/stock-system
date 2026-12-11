import React, { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import client from '../api/client';
import SignaturePad from './SignaturePad';
import { formatDbDateTime } from '../utils/format';

// Valuables sign-off at car intake: the staff member who received the car signs, then hands the screen to the
// customer, who signs too. Both signatures are saved together (backend: routes/jobValuables.routes.js).
//   ValuablesSignDialog  the two signing steps; used by the add-queue form (AddJobModal: required for every car,
//                        saved with the new job) and by the job page card below
//   default export       job page card: shows the signatures; signs a job that has none (LINE bot, older jobs)
//                        or signs it again — anyone but the accountant (read only) and the stockman (hidden)
// Signed on screen only — the printed quotation carries the reminder text, not these signatures.

export const STAFF_STATEMENT = 'ข้าพเจ้า (พนักงานรับรถ) ได้ตรวจภายในรถร่วมกับลูกค้า และลูกค้าได้นำทรัพย์สินมีค่าออกจากรถเรียบร้อยแล้ว';
export const CUSTOMER_STATEMENT = 'ข้าพเจ้าได้นำทรัพย์สินมีค่าออกจากรถเรียบร้อยแล้ว และรับทราบว่าทางร้านไม่รับผิดชอบทรัพย์สินที่ทิ้งไว้ในรถ หากเกิดการสูญหายหรือเสียหาย';
const NOTE_MAX = 255;

// onDone({ staff_name, staff_signature, customer_signature, note }) runs when the customer has signed; it may
// return a promise — a rejection shows its message here and keeps the window open.
export function ValuablesSignDialog({ defaultStaffName = '', defaultNote = '', subtitle = '', onDone, onClose }) {
  const [step, setStep] = useState('staff');
  const [name, setName] = useState(defaultStaffName);
  const [note, setNote] = useState(defaultNote);
  const [staffSignature, setStaffSignature] = useState(null);
  const [customerSignature, setCustomerSignature] = useState(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const isStaff = step === 'staff';

  const next = () => {
    if (!name.trim()) { setError('กรุณากรอกชื่อพนักงานรับรถ'); return; }
    if (!staffSignature) { setError('กรุณาเซ็นชื่อในกรอบก่อน'); return; }
    setError('');
    setStep('customer');
  };

  const back = () => {
    setError('');
    setCustomerSignature(null);
    setStep('staff');
  };

  const finish = async () => {
    if (!customerSignature) { setError('กรุณาให้ลูกค้าเซ็นชื่อในกรอบก่อนบันทึก'); return; }
    setSaving(true);
    setError('');
    try {
      await onDone({ staff_name: name.trim(), staff_signature: staffSignature, customer_signature: customerSignature, note: note.trim() });
    } catch (err) {
      setError(err.response?.data?.error || err.message || 'บันทึกลายเซ็นไม่สำเร็จ กรุณาลองใหม่');
      setSaving(false);
    }
  };

  // Rendered on <body>: on narrow screens .dash-panel keeps a transform from its rise animation (fill-mode both),
  // and the add-queue form is itself a modal — either would trap this fixed window inside its box.
  return createPortal(
    // no close on a click outside: a half-drawn signature must not be lost by a stray tap
    <div className="modal-backdrop vs-backdrop">
      <div className="modal-card vs-modal" role="dialog" aria-modal="true" aria-labelledby="vs-title">
        <div className="vs-step">ขั้นที่ {isStaff ? 1 : 2} จาก 2{subtitle ? ` · ${subtitle}` : ''}</div>
        <h2 id="vs-title" className="vs-title">{isStaff ? 'พนักงานรับรถเซ็น' : 'ลูกค้าเซ็น'}</h2>
        <p className="vs-statement">{isStaff ? STAFF_STATEMENT : CUSTOMER_STATEMENT}</p>

        {isStaff ? (
          <>
            <label className="vs-label" htmlFor="vs-staff-name">ชื่อพนักงานรับรถ</label>
            <input id="vs-staff-name" type="text" maxLength={100} value={name} onChange={(e) => setName(e.target.value)} />
            <label className="vs-label" htmlFor="vs-note">หมายเหตุ (ไม่บังคับ)</label>
            <input
              id="vs-note"
              type="text"
              maxLength={NOTE_MAX}
              placeholder="เช่น ลูกค้าฝากเครื่องนำทางไว้ในรถ"
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
          </>
        ) : (
          <p className="vs-muted">พนักงานรับรถ: {name.trim()}{note.trim() ? ` · หมายเหตุ: ${note.trim()}` : ''}</p>
        )}

        <div className="vs-label">{isStaff ? 'ลายเซ็นพนักงานรับรถ' : 'ลายเซ็นลูกค้า'}</div>
        {/* key: a fresh pad for each step */}
        <SignaturePad key={step} onChange={isStaff ? setStaffSignature : setCustomerSignature} />
        {error && <p className="error-text" role="alert">{error}</p>}

        <div className="modal-actions">
          {isStaff ? (
            <>
              <button type="button" className="btn-primary" onClick={next}>ถัดไป: ให้ลูกค้าเซ็น</button>
              <button type="button" onClick={onClose}>ยกเลิก</button>
            </>
          ) : (
            <>
              <button type="button" className="btn-primary" onClick={finish} disabled={saving}>
                {saving ? 'กำลังบันทึก...' : 'บันทึกลายเซ็น'}
              </button>
              <button type="button" onClick={back} disabled={saving}>ย้อนกลับ</button>
              <button type="button" onClick={onClose} disabled={saving}>ยกเลิก</button>
            </>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
}

// the two signatures side by side (job page card, and the add-queue form once a car is signed)
export function ValuablesSignedView({ staffName, staffSignature, staffSignedAt, customerSignature, customerSignedAt }) {
  return (
    <div className="vs-signed">
      <div className="vs-signed-side">
        <div className="vs-muted">พนักงานรับรถ</div>
        <img src={staffSignature} alt="ลายเซ็นพนักงานรับรถ" />
        <div><strong>{staffName}</strong></div>
        {staffSignedAt && <div className="vs-muted">{formatDbDateTime(staffSignedAt)}</div>}
      </div>
      <div className="vs-signed-side">
        <div className="vs-muted">ลูกค้า</div>
        {customerSignature
          ? <img src={customerSignature} alt="ลายเซ็นลูกค้า" />
          : <div className="vs-empty-sig">ยังไม่เซ็น</div>}
        {customerSignedAt && <div className="vs-muted">{formatDbDateTime(customerSignedAt)}</div>}
      </div>
    </div>
  );
}

export default function ValuablesSignoff({ jobId, user }) {
  const [signoff, setSignoff] = useState(null);
  const [error, setError] = useState('');
  const [signing, setSigning] = useState(false);

  const load = useCallback(() => {
    client.get(`/jobs/${jobId}/valuables`)
      .then((res) => { setSignoff(res.data.data); setError(''); })
      .catch((err) => setError(err.response?.data?.error || 'โหลดการเซ็นนำของออกไม่สำเร็จ'));
  }, [jobId]);

  useEffect(() => { load(); }, [load]);

  const save = async (value) => {
    const res = await client.put(`/jobs/${jobId}/valuables`, value);
    setSignoff(res.data.data);
    setSigning(false);
  };

  const startSigning = () => {
    if (signoff?.status !== 'none'
      && !window.confirm('เซ็นใหม่ทั้ง 2 ฝั่ง? ลายเซ็นเดิมจะถูกเก็บไว้ในระบบ')) return;
    setSigning(true);
  };

  const status = signoff?.status;
  return (
    <div className="dash-panel vs-card">
      <div className="dash-panel-title vs-card-title">
        ยืนยันนำทรัพย์สินออกจากรถ
        {status === 'done' && <span className="vs-badge vs-badge-done">✅ เซ็นครบแล้ว</span>}
        {status === 'staff' && <span className="vs-badge vs-badge-wait">ลูกค้ายังไม่เซ็น</span>}
        {status === 'none' && <span className="vs-badge vs-badge-wait">ยังไม่เซ็น</span>}
      </div>
      {error && <p className="error-text">{error}</p>}
      {!signoff && !error && <p className="vs-muted">กำลังโหลด...</p>}

      {(status === 'staff' || status === 'done') && (
        <ValuablesSignedView
          staffName={signoff.staff_name}
          staffSignature={signoff.staff_signature}
          staffSignedAt={signoff.staff_signed_at}
          customerSignature={signoff.customer_signature}
          customerSignedAt={signoff.customer_signed_at}
        />
      )}
      {signoff?.note && <p><strong>หมายเหตุ:</strong> {signoff.note}</p>}

      {signoff && (
        <button type="button" className={status === 'none' ? 'btn-primary' : ''} onClick={startSigning}>
          {status === 'none' ? 'เซ็นยืนยันนำทรัพย์สินออกจากรถ' : 'เซ็นใหม่'}
        </button>
      )}

      {signing && (
        <ValuablesSignDialog
          defaultStaffName={user?.full_name || user?.username || ''}
          defaultNote={signoff?.note || ''}
          onDone={save}
          onClose={() => setSigning(false)}
        />
      )}
    </div>
  );
}
