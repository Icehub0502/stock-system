import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router-dom';
import client from '../api/client';
import { useAuth } from '../context/AuthContext';
import { isReadOnly } from '../utils/roles';
import { jobStatusDef, nextMainStatus, prevMainStatus, nextReworkStatus, prevReworkStatus, REWORK_PATH } from '../utils/jobStatus';
import { CASE_BADGE_LABEL } from '../utils/claimCases';
import { formatDateTh } from '../utils/dateGroups';
import { todayStr } from '../utils/format';
import { buildLineQuoteText, copyTextToClipboard } from '../utils/lineQuoteText';
import AddJobModal from '../components/AddJobModal';
import CaseResolutionModal from '../components/CaseResolutionModal';
import DeclineReasonModal from '../components/DeclineReasonModal';
import CarIcon from '../components/CarIcon';
import StatusTrack from '../components/StatusTrack';
import RepairTimer from '../components/RepairTimer';
import { vehicleSpecText } from '../utils/vehicleSpec';
import useRealtimeEvent from '../hooks/useRealtimeEvent';
import { useBranchIdentity } from '../hooks/useDocHeader';

/**
 * รายการงานวันนี้ (สำหรับพนักงาน — ต่างจาก /board ที่เป็นจอสาธารณะห้องรับรอง)
 * แสดงเป็นการ์ด — ควบคุมสถานะ/ช่องยกได้จากหน้านี้เลยไม่ต้องกดเข้าไป (ย้ายมาจาก
 * JobDetailPage.jsx ตามที่เจ้าของร้านสั่ง) เหลือที่ JobDetailPage แค่เรื่องที่
 * ซับซ้อนกว่านั้น (แก้ข้อมูลรถ/ลูกค้า, รายการอะไหล่/ใบเสนอราคา)
 */
export default function JobBoardPage() {
  const { user } = useAuth();
  const { branchCode } = useBranchIdentity();
  const navigate = useNavigate();
  const [date, setDate] = useState(todayStr());
  const [jobs, setJobs] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busyId, setBusyId] = useState(null);
  const [showAddModal, setShowAddModal] = useState(false);
  // a come-back job: which open cases to choose from, and the job whose repair just ended
  const [reworkChoice, setReworkChoice] = useState(null);
  const [resolutionJob, setResolutionJob] = useState(null);
  const [declineJob, setDeclineJob] = useState(null);
  const [declineBusy, setDeclineBusy] = useState(false);
  // งานที่เพิ่งกด "ลูกค้าไม่ทำ" — โชว์แถบ "ดึงกลับ" ชั่วคราวเผื่อกดผิด
  const [lastDeclined, setLastDeclined] = useState(null);
  const [undoBusy, setUndoBusy] = useState(false);
  const [copyingQueueId, setCopyingQueueId] = useState(null);
  const [copiedQueueId, setCopiedQueueId] = useState(null);
  const [technicians, setTechnicians] = useState([]);
  const [qrData, setQrData] = useState(null);
  const [qrLoading, setQrLoading] = useState(false);
  const [qrError, setQrError] = useState('');

  // รถที่ออกจากอู่ไปแล้วโดยยังไม่ได้ทำ ไม่ควรค้างอยู่ในคิววันนี้ให้พนักงานสับสน —
  // ทั้ง 3 ทางแยกนี้ยังตามต่อได้จากหน้าอื่นอยู่แล้ว: มัดจำ/นัดวันมาทำ → หน้ามัดจำ
  // (/appointments), ลูกค้าไม่ได้ทำ → หน้าสรุปลูกค้าที่ไม่ได้ทำ ส่วน 'delivered'
  // (ส่งรถแล้ว) ยังโชว์อยู่ตามเดิม เพราะเป็นงานที่ทำเสร็จจริงในวันนั้น
  const HIDDEN_STATUSES = ['carout', 'scheduled', 'rejected'];

  const load = async ({ silent } = {}) => {
    try {
      if (!silent) setLoading(true);
      const res = await client.get('/jobs', { params: { date } });
      setJobs((res.data.data || []).filter((j) => !HIDDEN_STATUSES.includes(j.status)));
    } catch (err) {
      setError(err.response?.data?.error || 'โหลดรายการงานไม่สำเร็จ');
    } finally {
      if (!silent) setLoading(false);
    }
  };

  useEffect(() => { load(); }, [date]);

  const loadTechnicians = async () => {
    try {
      const res = await client.get('/technicians');
      setTechnicians(res.data.data || []);
    } catch (err) {
      // เงียบไว้พอ — dropdown แค่จะว่าง ไม่ใช่ปัญหาที่บล็อกงานอื่นในหน้านี้
    }
  };
  useEffect(() => { loadTechnicians(); }, []);

  useEffect(() => {
    if (!lastDeclined) return undefined;
    const timer = setTimeout(() => setLastDeclined(null), 60000);
    return () => clearTimeout(timer);
  }, [lastDeclined]);

  // Realtime: other tabs/devices changing today's jobs should refresh this
  // list without a manual reload. Guarded by `date` — staff browsing a past
  // date shouldn't have their view silently overwritten by "today" activity.
  useRealtimeEvent(
    ['job:created', 'job:updated', 'job:status-changed', 'job:quotation-linked', 'job:deleted'],
    (payload) => { if (payload.jobDate === date) load({ silent: true }); }
  );

  // "อนุมัติ" ไม่ใช่แค่เปลี่ยน label ของงานเฉยๆ เหมือนสถานะอื่นในเส้นทางหลัก — ต้อง
  // สร้างใบเสร็จ + อัปเดตสถานะใบเสนอราคาไปด้วยกันในธุรกรรมเดียว (เหมือนปุ่ม "อนุมัติ"
  // ที่หน้ารายละเอียดงาน) เดิมปุ่มนี้ที่การ์ดยิง PATCH /jobs/:id/status เฉยๆ เหมือน
  // สถานะอื่นทุกอัน เลยเปลี่ยนแค่ label งานเป็น "อนุมัติ" แต่ใบเสนอราคาไม่ขยับตาม
  // เลย (บั๊กที่เจ้าของร้านแจ้ง) — สถานะอื่นในเส้นทางหลัก (รับรถ/ตรวจเช็ค/เสนอราคา/
  // กำลังซ่อม/รอตั้งศูนย์/พร้อมส่ง/ส่งแล้ว) ไม่มีผลข้างเคียงแบบนี้ ใช้ endpoint เดิมได้
  //
  // สำคัญ: side effect นี้ต้องเกิดเฉพาะตอนใบเสนอราคาที่ผูกไว้ "ยังไม่อนุมัติ" เท่านั้น
  // — เช็คจาก job.quotation_status ตรง ๆ (ไม่ใช่เดาจากทิศทางปุ่มกด/ครั้งแรกหรือเปล่า)
  // เพราะมี 2 เคสที่ใบเสนอราคาอนุมัติไปแล้วก่อนกดปุ่มนี้: (1) ปุ่ม "← อนุมัติ" ย้อนกลับ
  // จากสถานะถัดไป เช่น กำลังซ่อม กลับมา approved — อนุมัติไปแล้วตั้งแต่ตอนเดินหน้าผ่าน
  // มา (2) ใบเสนอราคาถูกอนุมัติแยกไปเลยจากหน้าใบเสนอราคาโดยตรง (ไม่ผ่านปุ่มนี้) ทำให้
  // job.status ยังค้างที่ "เสนอราคา" (ไม่ทันขยับ) แต่ quotation_status เป็น approved
  // ไปแล้ว พอพนักงานมากดปุ่ม "อนุมัติ →" ที่การ์ดตามหลัง (เข้าใจว่ายังไม่อนุมัติ) — ทั้ง
  // 2 เคสนี้ไม่ควรไปพยายามอนุมัติซ้ำ แค่ให้สถานะงานตามให้ทันเฉย ๆ ก็พอ (เดิมโค้ดเช็ค
  // แค่ทิศทางปุ่ม/status==='approved' เฉยๆ ไม่ได้เช็คสถานะใบเสนอราคาจริง พอเจอ 2 เคสนี้
  // ยิง PATCH /quotations/:id/approve ซ้ำ ฝั่ง backend ปฏิเสธ ("ใบเสนอราคานี้อนุมัติ
  // และสร้างใบเสร็จไปแล้ว") ทำให้ขยับสถานะงานไม่ได้เลย — บั๊กที่เจ้าของร้านแจ้ง)
  // Delivering a car whose bill has parts not yet paid out of the stock warns first (the server asks for parts_ack);
  // the car can still go, and the delivery keeps the list for the daily report. Cancelling leaves the car where it is.
  async function deliverOrMove(job, status) {
    try {
      await client.patch(`/jobs/${job.id}/status`, { status });
    } catch (err) {
      const data = err.response?.data;
      if (data?.code !== 'PARTS_NOT_PAID_OUT') throw err;
      const ok = window.confirm([
        '⚠️ อะไหล่ในบิลยังไม่ได้ตัดสต๊อก:',
        ...data.parts.map((p) => `- ${p}`),
        '',
        'กด "ตกลง" เพื่อส่งรถต่อ (ระบบจะบันทึกไว้ในรายงานประจำวัน)',
        'กด "ยกเลิก" ถ้าจะให้สต๊อกหยิบ/ตัดให้รถคันนี้ก่อน',
      ].join('\n'));
      if (!ok) return;
      await client.patch(`/jobs/${job.id}/status`, { status, parts_ack: true });
    }
  }

  async function changeStatus(job, status) {
    // "← เสนอราคา" from อนุมัติ takes the approval back: the server moves the receipt it issued to the trash
    // (refused if it is already paid), so it does not stay on the day's sales summary
    if (job.status === 'approved' && status === 'quoted' && job.quotation_status === 'approved'
      && !window.confirm('ย้อนกลับไปเสนอราคา = ยกเลิกการอนุมัติ\nใบเสร็จที่ออกไว้ตอนอนุมัติจะถูกยกเลิก (ย้ายไปถังขยะ) และไม่นับในสรุปยอด\nยืนยันไหม?')) return;
    setBusyId(job.id);
    setError('');
    try {
      if (status === 'approved' && job.quotation_status !== 'approved') {
        if (job.quotation_id) {
          await client.patch(`/quotations/${job.quotation_id}/approve`);
          await client.patch(`/jobs/${job.id}/status`, { status: 'approved' });
        } else {
          await client.post(`/jobs/${job.id}/quotation/approve`);
        }
      } else {
        await deliverOrMove(job, status);
      }
      await load({ silent: true });
    } catch (err) {
      setError(err.response?.data?.error || 'เปลี่ยนสถานะไม่สำเร็จ');
    } finally {
      setBusyId(null);
    }
  }

  // "ลูกค้าเก่าแก้งาน" at the inspecting step. A car with a case still open is asked first: it usually came back about
  // that case, and continuing it keeps the earlier fix and calls together.
  async function pressRework(job) {
    setBusyId(job.id);
    setError('');
    try {
      const res = await client.get('/claims/open-cases', { params: { vehicle_id: job.vehicle_id } });
      const openCases = res.data.data || [];
      if (openCases.length > 0) {
        setReworkChoice({ job, openCases });
      } else {
        await client.post(`/claims/from-job/${job.id}`);
        await load({ silent: true });
      }
    } catch (err) {
      setError(err.response?.data?.error || 'เปลี่ยนเป็นงานแก้ไม่สำเร็จ');
    } finally {
      setBusyId(null);
    }
  }

  async function startRework(claimId) {
    const { job } = reworkChoice;
    setReworkChoice(null);
    setBusyId(job.id);
    setError('');
    try {
      await client.post(`/claims/from-job/${job.id}`, claimId ? { claim_id: claimId } : {});
      await load({ silent: true });
    } catch (err) {
      setError(err.response?.data?.error || 'เปลี่ยนเป็นงานแก้ไม่สำเร็จ');
    } finally {
      setBusyId(null);
    }
  }

  async function cancelRework(job) {
    if (!window.confirm('งานนี้ไม่ใช่งานแก้ใช่ไหม? จะกลับไปเลือก "ลงรายการ"')) return;
    setBusyId(job.id);
    setError('');
    try {
      await client.post(`/claims/from-job/${job.id}/cancel`);
      await load({ silent: true });
    } catch (err) {
      setError(err.response?.data?.error || 'เปลี่ยนเป็นลงรายการไม่สำเร็จ');
    } finally {
      setBusyId(null);
    }
  }

  // "ลูกค้าไม่ทำ" ที่การ์ด — มิเรอร์ handleDeclineConfirm ของ JobDetailPage.jsx: ใบ
  // เสนอราคาที่โปรโมทแล้วใช้ PATCH /quotations/:id/decline (ฝั่ง backend sync สถานะ
  // งานเป็น 'rejected' ให้เองอยู่แล้วผ่าน syncJobOnQuotationStatusChange ไม่ต้องยิง
  // PATCH /jobs/:id/status ซ้ำอีกที) ส่วนที่ยังเป็นแค่ร่าง (quote_draft ยังไม่โปรโมท)
  // ใช้ POST /jobs/:id/quotation/decline ซึ่งอัปเดตทั้งใบเสนอราคา+สถานะงานในทีเดียว
  // งานที่ถูกปฏิเสธจะหายจากบอร์ดทันทีหลังโหลดใหม่ (status 'rejected' อยู่ใน
  // HIDDEN_STATUSES ด้านบนแล้ว — ตามไปดูต่อได้ที่หน้าสรุปลูกค้าที่ไม่ได้ทำ)
  async function handleDeclineConfirm({ reason, note }) {
    if (!declineJob) return;
    setDeclineBusy(true);
    setError('');
    try {
      let quotationId = declineJob.quotation_id;
      if (quotationId) {
        await client.patch(`/quotations/${quotationId}/decline`, { reason, note });
      } else {
        const res = await client.post(`/jobs/${declineJob.id}/quotation/decline`, { reason, note });
        quotationId = res.data.quotation_id;
      }
      setLastDeclined({ quotationId, label: `คิว ${declineJob.queue_no || declineJob.job_no}` });
      setDeclineJob(null);
      await load({ silent: true });
    } catch (err) {
      setError(err.response?.data?.error || 'บันทึกไม่สำเร็จ');
    } finally {
      setDeclineBusy(false);
    }
  }

  async function handleUndoDecline() {
    if (!lastDeclined) return;
    setUndoBusy(true);
    setError('');
    try {
      await client.patch(`/quotations/${lastDeclined.quotationId}/undo-decline`);
      setLastDeclined(null);
      await load({ silent: true });
    } catch (err) {
      setError(err.response?.data?.error || 'ดึงกลับไม่สำเร็จ');
    } finally {
      setUndoBusy(false);
    }
  }

  const NEW_TECHNICIAN_OPTION = '__new__';

  async function changeTechnician(job, value) {
    if (value === NEW_TECHNICIAN_OPTION) {
      const name = window.prompt('ชื่อช่างใหม่:');
      if (!name || !name.trim()) return;
      setBusyId(job.id);
      setError('');
      try {
        const res = await client.post('/technicians', { name: name.trim() });
        setTechnicians((prev) => {
          if (prev.some((t) => t.id === res.data.data.id)) return prev;
          return [...prev, res.data.data].sort((a, b) => a.name.localeCompare(b.name, 'th'));
        });
        await client.patch(`/jobs/${job.id}`, { technician: res.data.data.name });
        await load({ silent: true });
      } catch (err) {
        setError(err.response?.data?.error || 'เพิ่มชื่อช่างไม่สำเร็จ');
      } finally {
        setBusyId(null);
      }
      return;
    }
    setBusyId(job.id);
    setError('');
    try {
      await client.patch(`/jobs/${job.id}`, { technician: value || null });
      await load({ silent: true });
    } catch (err) {
      setError(err.response?.data?.error || 'มอบหมายช่างไม่สำเร็จ');
    } finally {
      setBusyId(null);
    }
  }

  // คัดลอกข้อมูลคิว (ลูกค้า/รถ/อาการ) ไปวางในกลุ่มไลน์ได้เลย ไม่ต้องพิมพ์เอง — ใช้
  // เทมเพลตจริงเดียวกับที่บอทใช้ (เหมือนปุ่ม "คัดลอกลงกลุ่ม" ในใบเสนอราคา) โดยส่ง
  // "ใบเสนอราคาจำลอง" ที่มีแค่ข้อมูลหัวบิล (ไม่มีรายการ/ยอดเงิน เพราะยังไม่ถึงขั้น
  // เสนอราคา) เข้า buildLineQuoteText ตัวเดิม — ฟังก์ชันนั้นเว้นบรรทัดว่างให้เองอยู่แล้ว
  // เมื่อไม่มีข้อมูล จึงได้ผลลัพธ์เป็นเทมเพลตเปล่าที่กรอกแค่หัวบิลพอดี คัดลอกเฉพาะ
  // ข้อความอย่างเดียว (เจ้าของร้านสั่งเอารูปออก) จึงใช้ copyTextToClipboard ตัวเดียว
  // กับปุ่มคัดลอกอื่น ๆ ซึ่งมีทางสำรองสำหรับ HTTP บนวงแลนของร้านด้วย
  async function handleCopyQueue(job) {
    setCopyingQueueId(job.id);
    try {
      const [detailRes, templateRes] = await Promise.all([
        client.get(`/jobs/${job.id}`),
        client.get('/settings/line-template-blank'),
      ]);
      const detail = detailRes.data.data;
      const pseudoQuotation = {
        queue_no: detail.queue_no,
        quotation_date: todayStr(),
        customer_name: detail.customer_name,
        phone: detail.phone,
        brand: detail.brand,
        model: detail.model,
        license_plate: detail.license_plate,
        color: detail.color,
        mileage: detail.mileage_in,
        symptom: detail.symptom,
        items: [],
      };
      // engine/gearbox and province have no template label: extra lines the bot skips (the plate line stays the
      // bare plate, which the bot uses to find the car)
      const spec = vehicleSpecText(detail);
      const text = buildLineQuoteText(pseudoQuotation, templateRes.data.template, {
        'รุ่นรถ': spec ? [spec] : [], // "เครื่อง 2.5 · เกียร์ธรรมดา"
        'ทะเบียนรถ': detail.province ? [`จังหวัด: ${detail.province}`] : [],
      });
      const ok = await copyTextToClipboard(text);
      if (!ok) {
        alert('คัดลอกข้อความไม่สำเร็จ กรุณาลองใหม่อีกครั้ง');
        return;
      }
      setCopiedQueueId(job.id);
      setTimeout(() => setCopiedQueueId(null), 2500);
    } catch (err) {
      console.error('Error copying queue text:', err);
      alert('คัดลอกข้อความไม่สำเร็จ กรุณาลองใหม่อีกครั้ง');
    } finally {
      setCopyingQueueId(null);
    }
  }

  // QR ติดตามสถานะรถ — คงที่ ไม่ผูกกับงานไหนเลย (ลิงก์แค่หน้า /track เฉย ๆ ลูกค้า
  // พิมพ์ทะเบียน+เบอร์โทร 4 ตัวท้ายเอง) พิมพ์ครั้งเดียวแปะห้องรับรองถาวรได้เลย — ย้าย
  // มาจากหน้ารายละเอียดงานเดิม (เจ้าของร้านสั่ง — ของเดิมสร้างใหม่ทุกครั้งไม่จำเป็น)
  async function handleShowQr() {
    setQrLoading(true);
    setQrError('');
    try {
      const res = await client.get('/jobs/qr/track');
      setQrData(res.data);
    } catch (err) {
      setQrError(err.response?.data?.error || 'สร้าง QR ไม่สำเร็จ');
    } finally {
      setQrLoading(false);
    }
  }

  return (
    <div className="office-dashboard container">
      <div className="dashboard-header">
        <h2>รายการงานวันนี้ <span className="dashboard-header-sub">— ระบบคิวรับรถ</span></h2>
        <div className="job-board-header-actions">
          <div className="form-group">
            <label>วันที่</label>
            <input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
          </div>
          {!isReadOnly(user) && (
            <button type="button" className="btn btn-primary" onClick={() => setShowAddModal(true)}>
              + เพิ่มคิว
            </button>
          )}
          <button type="button" onClick={handleShowQr} disabled={qrLoading}>
            {qrLoading ? 'กำลังสร้าง QR...' : '📱 QR ให้ลูกค้าดูสถานะรถ'}
          </button>
        </div>
      </div>

      {error && <div className="error-message">{error}</div>}
      {lastDeclined && (
        <div className="info-message" role="status">
          {lastDeclined.label} ถูกตั้งเป็น "ลูกค้าไม่ทำ" แล้ว{' '}
          <button type="button" className="btn-icon-small" disabled={undoBusy} onClick={handleUndoDecline}>
            {undoBusy ? 'กำลังดึงกลับ...' : 'ดึงกลับเข้าคิว'}
          </button>{' '}
          <button type="button" className="btn-icon-small" disabled={undoBusy} onClick={() => setLastDeclined(null)}>ปิด</button>
        </div>
      )}

      {loading ? (
        <div className="loading">กำลังโหลด...</div>
      ) : jobs.length === 0 ? (
        <div className="empty-message">ยังไม่มีรถเข้าคิววันนี้</div>
      ) : (
        <fieldset disabled={isReadOnly(user)} className="job-page-fields">
        <div className="job-card-grid">
          {jobs.map((j) => {
            const st = jobStatusDef(j.status);
            const isRework = Boolean(j.case_id);
            const next = isRework ? nextReworkStatus(j.status) : nextMainStatus(j.status);
            const prev = isRework ? prevReworkStatus(j.status) : prevMainStatus(j.status);
            // at the inspecting step a job with no bill yet goes one of two ways
            const choosePath = !isRework && j.status === 'inspecting' && !j.quotation_id;
            const busy = busyId === j.id;
            return (
              <div key={j.id} className="job-card" onClick={() => navigate(`/jobs/${j.id}`)}>
                <div className="job-card-top">
                  <span className="job-card-queue">คิว {j.queue_no || '-'}</span>
                  {isRework && <span className="job-card-case-badge">🛠️ {CASE_BADGE_LABEL[j.case_type] || CASE_BADGE_LABEL.rework}</span>}
                  {Number(j.case_charge) > 0 && j.status !== 'delivered' && (
                    <span className="job-card-deposit-badge">💰 เก็บค่าอะไหล่ ฿{Number(j.case_charge).toLocaleString('th-TH')}</span>
                  )}
                  {j.quotation_no && <span className="job-card-quote-no">{j.quotation_no}</span>}
                  {j.deposit_amount > 0 && (
                    <span className="job-card-deposit-badge">💰 มัดจำ ฿{Number(j.deposit_amount).toLocaleString('th-TH')}</span>
                  )}
                  {j.quotation_id && (
                    j.repair_notice_printed_at ? (
                      <span className="job-card-worksheet-badge job-card-worksheet-printed" title={`พิมพ์แล้วเมื่อ ${new Date(j.repair_notice_printed_at).toLocaleString('th-TH')}`}>
                        🖨️ พิมพ์ใบแจ้งซ่อมแล้ว
                      </span>
                    ) : (
                      <span className="job-card-worksheet-badge job-card-worksheet-unprinted">
                        ยังไม่พิมพ์ใบแจ้งซ่อม
                      </span>
                    )
                  )}
                  {/* valuables sign-off at intake (ValuablesSignoff); a reminder only, it blocks nothing */}
                  {user?.role !== 'stockman' && j.status !== 'delivered' && (
                    Number(j.valuables_signed) === 1 ? (
                      <span className="job-card-worksheet-badge job-card-worksheet-printed">✍️ เซ็นนำของออกแล้ว</span>
                    ) : Number(j.valuables_staff_signed) === 1 ? (
                      <span className="job-card-worksheet-badge job-card-worksheet-waiting">✍️ รอลูกค้าเซ็นนำของออก</span>
                    ) : (
                      <span className="job-card-worksheet-badge job-card-worksheet-unprinted">ยังไม่เซ็นนำของออก</span>
                    )
                  )}
                </div>

                <div className="job-card-vehicle">
                  {j.photo_thumb ? (
                    <img src={j.photo_thumb} alt="" className="job-card-photo" />
                  ) : (
                    <CarIcon className="job-card-car-icon" />
                  )}
                  <div className="plate-badge">
                    <span className="plate-badge-no">{j.license_plate || '-'}</span>
                    {j.province && <span className="plate-badge-province">{j.province}</span>}
                  </div>
                </div>

                <div className="job-card-info">
                  <div className="job-card-customer">{j.customer_name || '-'}</div>
                  {j.symptom && <div className="job-card-symptom">{j.symptom}</div>}
                  <div className="job-card-model">{[`${j.brand || ''} ${j.model || ''}`.trim(), j.color, vehicleSpecText(j)].filter(Boolean).join(' · ')}</div>
                </div>

                <div className="job-card-status-block" onClick={(e) => e.stopPropagation()}>
                  <StatusTrack status={j.status} path={isRework ? REWORK_PATH : undefined} />
                  <RepairTimer seconds={j.repair_seconds} running={j.repair_running} />
                  <div className="job-card-status-row">
                    <span className={`status-badge ${st.badge}`}>{st.label}</span>
                    <div className="job-card-status-actions">
                      {prev && (
                        <button type="button" disabled={busy} onClick={() => changeStatus(j, prev)}>
                          ← {jobStatusDef(prev).label}
                        </button>
                      )}
                      {choosePath ? (
                        <>
                          <button type="button" className="job-card-rework-btn" disabled={busy} onClick={() => pressRework(j)}>
                            🛠️ ลูกค้าเก่าแก้งาน
                          </button>
                          <button type="button" className="btn-primary" disabled={busy} onClick={() => changeStatus(j, next)}>
                            ลงรายการ →
                          </button>
                        </>
                      ) : isRework && j.status === 'repairing' ? (
                        <button type="button" className="btn-primary" disabled={busy} onClick={() => setResolutionJob(j)}>
                          กดเพื่อระบุวิธีแก้ไข →
                        </button>
                      ) : next && (
                        <button type="button" className="btn-primary" disabled={busy} onClick={() => changeStatus(j, next)}>
                          {jobStatusDef(next).label} →
                        </button>
                      )}
                      {isRework && j.status === 'inspecting' && (
                        <button type="button" disabled={busy} onClick={() => cancelRework(j)}>
                          เปลี่ยนเป็นลงรายการ
                        </button>
                      )}
                      {j.status === 'quoted' && (
                        <button type="button" className="btn-danger" disabled={busy} onClick={() => setDeclineJob(j)}>
                          ลูกค้าไม่ทำ
                        </button>
                      )}
                    </div>
                  </div>
                  <select
                    value={j.technician || ''}
                    disabled={busy}
                    onChange={(e) => changeTechnician(j, e.target.value)}
                  >
                    <option value="">ช่าง: -</option>
                    {technicians.map((t) => <option key={t.id} value={t.name}>ช่าง: {t.name}</option>)}
                    <option value={NEW_TECHNICIAN_OPTION}>+ เพิ่มชื่อช่างใหม่...</option>
                  </select>
                  <button
                    type="button"
                    className="job-card-copy-queue-btn"
                    disabled={copyingQueueId === j.id}
                    onClick={() => handleCopyQueue(j)}
                  >
                    {copiedQueueId === j.id ? '✅ คัดลอกแล้ว' : copyingQueueId === j.id ? 'กำลังคัดลอก...' : '📋 คัดลอกคิว'}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
        </fieldset>
      )}

      {showAddModal && (
        <AddJobModal
          onClose={() => setShowAddModal(false)}
          onCreated={() => { setShowAddModal(false); load({ silent: true }); }}
        />
      )}

      {reworkChoice && (
        <div className="modal-backdrop" onClick={() => setReworkChoice(null)}>
          <div className="modal-card" style={{ maxWidth: 460 }} onClick={(e) => e.stopPropagation()}>
            <h3 className="modal-title">รถคันนี้มีเคสที่ยังเปิดอยู่</h3>
            <p className="fu-line">กลับมาเรื่องเดิมให้ทำต่อจากเคสเดิม ระบบจะออกเลขเคสใหม่ของรอบนี้ และเก็บประวัติรอบก่อนไว้ให้ดู</p>
            <div className="rework-case-list">
              {reworkChoice.openCases.map((c) => (
                <button type="button" key={c.id} className="rework-case-option" onClick={() => startRework(c.id)}>
                  <strong>ทำต่อจาก {c.claim_no}</strong>
                  <span className="vh-muted">{formatDateTh(c.claim_date)}</span>
                  <span>{c.symptom || 'ไม่ได้ระบุอาการ'}</span>
                </button>
              ))}
            </div>
            <div className="modal-actions">
              <button type="button" onClick={() => startRework(null)}>เปิดเคสใหม่ (เรื่องอื่น)</button>
              <button type="button" onClick={() => setReworkChoice(null)}>ยกเลิก</button>
            </div>
          </div>
        </div>
      )}

      {resolutionJob && (
        <CaseResolutionModal
          job={resolutionJob}
          onClose={() => setResolutionJob(null)}
          onDone={() => { setResolutionJob(null); load({ silent: true }); }}
        />
      )}

      {declineJob && (
        <DeclineReasonModal
          quotation={{ quotation_no: declineJob.quotation_no || declineJob.job_no, customer_name: declineJob.customer_name }}
          loading={declineBusy}
          onConfirm={handleDeclineConfirm}
          onCancel={() => setDeclineJob(null)}
        />
      )}

      {(qrData || qrError) && (
        <div className="modal-backdrop" onClick={() => { setQrData(null); setQrError(''); }}>
          <div className="modal-card" style={{ maxWidth: 360, textAlign: 'center' }} onClick={(e) => e.stopPropagation()}>
            <h3 className="modal-title">QR ติดตามสถานะรถ</h3>
            {qrError ? (
              <p className="error-text">{qrError}</p>
            ) : (
              <>
                <p style={{ fontSize: 13, color: '#6b7280' }}>
                  ลูกค้าสแกนแล้วพิมพ์ทะเบียน+เบอร์โทร 4 ตัวท้ายเองเพื่อดูสถานะรถ
                </p>
                <img src={qrData.qr_data_url} alt="QR ติดตามสถานะ" style={{ width: '100%', maxWidth: 260, margin: '12px auto' }} />
                <p style={{ fontSize: 12, color: '#6b7280', wordBreak: 'break-all' }}>{qrData.tracking_url}</p>
                {/* พิมพ์เฉพาะกล่องนี้ (ดู #track-qr-print-area ใน app.css) — ตรึงไว้ที่
                    2 ใบต่อแผ่น A4 เสมอ (ขนาดการ์ด ~12x12cm พอดี 2 ใบต่อหน้าแนวตั้งพอดี)

                    Portal ไปเป็นลูกตรงของ document.body — ตอนแรกลองใช้ pattern เดียวกับ
                    print-area อื่นในระบบ (visibility:hidden ทั้งหน้า + position:absolute
                    ดึงกล่องนี้มาไว้บนสุด) ดูเหมือนน่าจะโอเคเพราะมีแค่ 2 ใบพอดี 1 หน้า แต่
                    เจอปัญหาจริง: เนื้อหาจริงของหน้า Job Board (การ์ดงานทั้งหมดที่ถูกซ่อน
                    ด้วย visibility:hidden แต่ "ยังกินพื้นที่อยู่" เพราะ visibility ไม่ยุบ
                    layout) สูงเกิน 1 หน้ากระดาษ เบราว์เซอร์เลยแบ่งเป็น 2 หน้าให้เนื้อหาที่
                    มองไม่เห็นนี้ และ position:absolute (ไม่ผูกกับหน้าไหนหน้าหนึ่งโดยเฉพาะ)
                    ถูกวาดซ้ำในทุกหน้าที่เบราว์เซอร์สร้างขึ้น กลายเป็นพิมพ์ QR ซ้ำ 2 รอบ
                    (4 ใบ 2 หน้า) ตามที่เจ้าของร้านเจอจริง

                    แก้โดยซ่อนแอปทั้งหมด (#root) ด้วย display:none แทน (ไม่ใช่ visibility)
                    — display:none ยุบพื้นที่จริง ทำให้ไม่มีเนื้อหาที่มองไม่เห็นเหลือให้
                    ต้องแบ่งหน้าอีก เอกสารที่พิมพ์จริงจึงมีแค่ #track-qr-print-area (2 ใบ)
                    พอดี 1 หน้าเป๊ะ ไม่ต้องพึ่ง position:absolute เลย (ดูกฎ
                    body:has(#track-qr-print-area) #root ใน app.css — ซ่อนเฉพาะตอนมี
                    portal นี้อยู่จริงเท่านั้น ไม่กระทบการพิมพ์หน้าอื่นในระบบ) */}
                {createPortal(
                  <div id="track-qr-print-area">
                    {[0, 1].map((i) => (
                      <div className="track-qr-print-cell" key={i}>
                        <div className="tqr-brand">
                          <span className="tqr-brand-champ">Champ</span><span className="tqr-brand-power">power</span><span className="tqr-brand-spk">{branchCode}</span>
                        </div>
                        <div className="tqr-title">สแกนเช็คสถานะรถ</div>
                        <div className="tqr-qr-frame">
                          <span className="tqr-corner tqr-corner-tl" />
                          <span className="tqr-corner tqr-corner-tr" />
                          <span className="tqr-corner tqr-corner-bl" />
                          <span className="tqr-corner tqr-corner-br" />
                          <img src={qrData.qr_data_url} alt="QR ติดตามสถานะ" />
                        </div>
                        <div className="tqr-steps">
                          <div className="tqr-step"><span className="tqr-step-no">1</span>สแกน <span className="tqr-latin">QR</span> ด้วยกล้องมือถือ</div>
                          <div className="tqr-step"><span className="tqr-step-no">2</span>พิมพ์ทะเบียนรถ <span className="tqr-latin">+</span> เบอร์โทร <span className="tqr-latin">4</span> ตัวท้าย</div>
                        </div>
                        <div className="tqr-footer">{qrData.tracking_url}</div>
                      </div>
                    ))}
                  </div>,
                  document.body
                )}
              </>
            )}
            <div className="modal-actions">
              {qrData && <button type="button" className="btn-primary" onClick={() => window.print()}>🖨️ พิมพ์</button>}
              <button type="button" onClick={() => { setQrData(null); setQrError(''); }}>ปิด</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
