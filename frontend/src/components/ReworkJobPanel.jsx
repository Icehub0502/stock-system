import React, { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import client from '../api/client';
import { CASE_STATUS } from '../utils/claimCases';
import ClaimCaseForm from './ClaimCaseForm';
import ClaimPartsModal from './ClaimPartsModal';
import { formatMoney } from '../utils/format';
import { buildLineQuoteText, copyTextToClipboard } from '../utils/lineQuoteText';
import { NO_CHARGE_METHOD } from '../utils/paymentMethods';

// What a come-back job (ลูกค้าเก่าแก้งาน) shows on its job page in place of the quotation: how it was fixed, the parts
// claimed or replaced, the claim document, and the customer's receipt (issued from here, where the job is worked on,
// so it is not forgotten on the claims page). Like a bill, the receipt is issued without a payment method and the
// LINE bot 3 fills it in when staff close the bill there; "คัดลอกหลักฐานการเคลม" gives the text to paste for it.
export default function ReworkJobPanel({ job, onCancelled }) {
  const [claim, setClaim] = useState(null);
  const [formVersion, setFormVersion] = useState(0);
  const [error, setError] = useState('');
  const [cancelling, setCancelling] = useState(false);
  const [savedNote, setSavedNote] = useState(false);
  const [partsOpen, setPartsOpen] = useState(false);
  const [copied, setCopied] = useState(false);

  const loadClaim = useCallback(async () => {
    try {
      const res = await client.get(`/claims/${job.case_id}`);
      setClaim(res.data.data);
      setFormVersion((n) => n + 1);
    } catch (err) {
      setError(err.response?.data?.error || 'โหลดเคสไม่สำเร็จ');
    }
  }, [job.case_id]);

  useEffect(() => { loadClaim(); }, [loadClaim]);

  const handleSaved = async () => {
    await loadClaim();
    setSavedNote(true);
    setTimeout(() => setSavedNote(false), 2500);
  };

  const handleCancelRework = async () => {
    if (!window.confirm('งานนี้ไม่ใช่งานแก้ใช่ไหม? รถจะกลับไปขั้นตรวจเช็คเพื่อเลือก "ลงรายการ"')) return;
    setCancelling(true);
    setError('');
    try {
      await client.post(`/claims/from-job/${job.id}/cancel`);
      onCancelled();
    } catch (err) {
      setError(err.response?.data?.error || 'เปลี่ยนเป็นลงรายการไม่สำเร็จ');
    } finally {
      setCancelling(false);
    }
  };

  // the customer receipt, from the parts saved on the case
  const savedItems = claim?.items || [];
  const charge = savedItems.reduce((sum, it) => sum + Number(it.quantity) * Number(it.unit_price), 0);
  // paid: bot 3 closed it, or a payment method was put on the receipt (by hand, or "ไม่คิดเงิน" for a free case)
  const paid = Boolean(claim?.paid_at || claim?.charge_payment_method);

  // The text of the case in the shop's LINE template (the same one the copy button of a bill uses and the bots read):
  // queue and date of this job's card, customer, car, symptom, the parts with what is charged (a free part says เคลม),
  // and the total charged. Pasted in the bot 3 group with the payment and "ชำระเงินเรียบร้อย", it closes the bill.
  const handleCopy = async () => {
    let template;
    try {
      template = (await client.get('/settings/line-template-blank')).data.template;
    } catch (err) {
      alert('โหลดเทมเพลตไม่สำเร็จ กรุณาลองใหม่อีกครั้ง');
      return;
    }
    const text = buildLineQuoteText({
      queue_no: job.queue_no,
      quotation_date: job.job_date,
      customer_name: claim.customer_name,
      phone: claim.phone,
      brand: claim.brand,
      model: claim.model,
      license_plate: claim.license_plate,
      color: claim.color,
      mileage: job.mileage_in || claim.mileage,
      symptom: claim.symptom,
      remark: [`เคลม ${claim.claim_no}`, claim.resolution].filter(Boolean).join(' · '),
      items: savedItems.map((it) => ({
        product_name: Number(it.unit_price) > 0 ? it.product_name : `${it.product_name} (เคลม)`,
        quantity: it.quantity,
        unit_price: it.unit_price,
      })),
      total_amount: charge,
    }, template);
    if (!(await copyTextToClipboard(text))) {
      alert('คัดลอกข้อความไม่สำเร็จ กรุณาลองใหม่อีกครั้ง');
      return;
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 2500);
  };

  const canCancel = ['received', 'inspecting', 'repairing'].includes(job.status) && !claim?.doc_issued_at;

  let receiptText;
  if (!claim?.charge_receipt_no) {
    receiptText = <>ยังไม่ได้ออกใบเสร็จลูกค้า · {charge > 0 ? <>เก็บ <b>฿{formatMoney(charge)}</b></> : 'ไม่คิดเงิน'}</>;
  } else if (paid) {
    receiptText = <>ใบเสร็จลูกค้า <b>{claim.charge_receipt_no}</b> · {claim.charge_payment_method === NO_CHARGE_METHOD ? 'ไม่คิดเงิน' : `ชำระแล้ว${claim.charge_payment_method ? ` (${claim.charge_payment_method})` : ''}`}</>;
  } else {
    receiptText = <>ใบเสร็จลูกค้า <b>{claim.charge_receipt_no}</b> · รอชำระ (ปิดบิลที่บอท 3)</>;
  }

  return (
    <div className="dash-panel">
      <div className="dash-panel-title rework-panel-title">
        <span>ข้อมูลการแก้งาน · {job.case_no}</span>
        {claim && (
          <span className={`status-badge ${CASE_STATUS[claim.status]?.badge || 'status-badge-neutral'}`}>
            {CASE_STATUS[claim.status]?.label || claim.status}
          </span>
        )}
      </div>
      {error && <div className="error-message">{error}</div>}
      {claim?.doc_issued_at && (
        <p className="fu-line">ออกใบเคลมแล้ว ดูย้อนหลังได้ที่ <Link to="/claim-documents">งานขาย → ใบเคลม</Link></p>
      )}
      {claim && savedItems.length > 0 && (
        <div className={`rework-receipt ${claim.charge_receipt_no && paid ? 'is-issued' : ''}`}>
          <span>{receiptText}</span>
          <div className="rework-receipt-actions">
            <button type="button" className="btn btn-secondary btn-sm" onClick={handleCopy}>
              {copied ? '✅ คัดลอกแล้ว' : '📋 คัดลอกหลักฐานการเคลม'}
            </button>
            <button type="button" className="btn btn-primary btn-sm" onClick={() => setPartsOpen(true)}>
              🧾 {claim.charge_receipt_no ? 'ดู / พิมพ์ใบเสร็จ' : 'ออกใบเสร็จลูกค้า'}
            </button>
          </div>
          {charge > 0 && !paid && (
            <p className="rework-receipt-hint">
              ปิดบิลเหมือนบิลปกติ: คัดลอกหลักฐานไปวางในกลุ่มบอท 3 เติมช่องทางการชำระ/ยอด แล้วพิมพ์ &quot;ชำระเงินเรียบร้อย&quot;
            </p>
          )}
        </div>
      )}
      {claim ? (
        <ClaimCaseForm
          key={formVersion}
          claim={claim}
          vehicle={{ vehicle_id: claim.vehicle_id, customer_id: claim.customer_id }}
          onSaved={handleSaved}
          notice={savedNote ? 'บันทึกแล้ว' : ''}
        />
      ) : !error && <div className="loading">กำลังโหลด...</div>}
      {partsOpen && (
        <ClaimPartsModal claimId={job.case_id} onClose={() => setPartsOpen(false)} onChanged={loadClaim} />
      )}
      {canCancel && (
        <button type="button" className="rework-cancel" disabled={cancelling} onClick={handleCancelRework}>
          {cancelling ? 'กำลังเปลี่ยน...' : 'ไม่ใช่งานแก้ เปลี่ยนเป็นลงรายการ'}
        </button>
      )}
    </div>
  );
}
