import React, { useState, useEffect, useMemo, useRef } from "react";
import { useNavigate, Link } from "react-router-dom";
import client from "../api/client";
import { plateWithProvince } from '../utils/thaiProvinces';
import QuotationFormModal from "../components/QuotationFormModal";
import QuotationPrintModal from "../components/QuotationPrintModal";
import ScheduleDateDialog from "../components/ScheduleDateDialog";
import StatusBadge from "../components/StatusBadge";
import AddJobModal from "../components/AddJobModal";
import TransferBranchDialog from "../components/TransferBranchDialog";
import { todayStr } from "../utils/format";
import useRealtimeEvent from "../hooks/useRealtimeEvent";
import AppointmentCalendar, { monthRange, byTime } from "../components/AppointmentCalendar";
import { channelShort } from "../utils/bookingChannels";

const VIEW_KEY = 'appointments.view';
const thaiDay = (date) => new Date(`${date}T00:00:00`).toLocaleDateString('th-TH', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });

// รวมใบเสนอราคาที่ยังไม่อนุมัติและอยู่ในสถานะ "นัดหมาย" ไว้หน้าเดียว แยกเป็น 2
// กลุ่มชัดเจน: มีวันนัดแล้ว (status='scheduled') กับยังไม่ได้ระบุวันนัด
// (status='no_date') — ใช้ endpoint/คอมโพเนนต์เดียวกับ QuotationListPage
// (โมดัลแก้ไข/ตั้งวันนัด) ไม่สร้างซ้ำ ต่างกันแค่ตัวกรอง+การจัดกลุ่ม
export default function AppointmentsPage() {
  const navigate = useNavigate();
  const [quotations, setQuotations] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [actioningId, setActioningId] = useState(null);

  const [showFormModal, setShowFormModal] = useState(false);
  const [showPrintModal, setShowPrintModal] = useState(false);
  const [selectedQuotation, setSelectedQuotation] = useState(null);
  const [editingQuotation, setEditingQuotation] = useState(null);
  const [schedulingQuotation, setSchedulingQuotation] = useState(null);
  const [creatingJobFor, setCreatingJobFor] = useState(null);
  const [transferringQuotation, setTransferringQuotation] = useState(null);
  // other branches of the same owner; empty = a single-branch shop, so no "โอนสาขา" button
  const [branches, setBranches] = useState([]);

  // ตาราง (month calendar) is the default; the old list stays one tap away and the choice is remembered per device
  const [view, setView] = useState(() => (localStorage.getItem(VIEW_KEY) === 'list' ? 'list' : 'calendar'));
  const today = todayStr();
  const [calMonth, setCalMonth] = useState(() => ({ year: Number(today.slice(0, 4)), month: Number(today.slice(5, 7)) - 1 }));
  const [selectedDate, setSelectedDate] = useState(today);
  const [summary, setSummary] = useState({});

  // a month change picks today when it is in that month, otherwise the 1st, so the list never shows another month
  const changeMonth = (year, month) => {
    setCalMonth({ year, month });
    const key = `${year}-${String(month + 1).padStart(2, '0')}`;
    setSelectedDate(today.startsWith(key) ? today : `${key}-01`);
  };

  // picking a day brings its list into view when it sits below the screen (staff are often on the phone with the customer)
  const selectDay = (date) => {
    setSelectedDate(date);
    requestAnimationFrame(() => {
      const el = document.getElementById('apc-day-title');
      if (el && el.getBoundingClientRect().top > window.innerHeight - 220) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  };

  const chooseView = (v) => {
    setView(v);
    localStorage.setItem(VIEW_KEY, v);
  };

  const fetchSummary = async () => {
    const { from, to } = monthRange(calMonth.year, calMonth.month);
    try {
      const res = await client.get('/quotations/calendar/summary', { params: { from, to } });
      setSummary(Object.fromEntries((res.data.data || []).map((d) => [d.date, d])));
    } catch {
      // the grid still shows the open appointments without the counts
      setSummary({});
    }
  };

  useEffect(() => {
    fetchSummary();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [calMonth.year, calMonth.month]);

  const fetchQuotations = async ({ silent } = {}) => {
    try {
      if (!silent) setLoading(true);
      const response = await client.get('/quotations');
      setQuotations(response.data.data || []);
    } catch (err) {
      setError(err.response?.data?.error || "เกิดข้อผิดพลาด");
    } finally {
      if (!silent) setLoading(false);
    }
  };

  useEffect(() => {
    fetchQuotations();
    client.get('/quotations/transfer-branches')
      .then((res) => setBranches(res.data.data || []))
      .catch(() => setBranches([]));
  }, []);

  // Realtime: same pattern as QuotationListPage — refresh in the background,
  // deferring while a row-level action is in flight or the form modal is
  // open so we never clobber unsaved input, catching up once the guard clears.
  const pendingRefreshRef = useRef(false);
  useRealtimeEvent(
    ['quotation:created', 'quotation:updated', 'quotation:deleted'],
    () => {
      if (actioningId !== null || showFormModal) {
        pendingRefreshRef.current = true;
        return;
      }
      fetchQuotations({ silent: true });
      fetchSummary();
    }
  );
  // a car taken into the queue changes "มาจริง"
  useRealtimeEvent(['job:created'], () => fetchSummary());

  useEffect(() => {
    if (actioningId === null && !showFormModal && pendingRefreshRef.current) {
      pendingRefreshRef.current = false;
      fetchQuotations({ silent: true });
    }
  }, [showFormModal, actioningId]);

  // ปิดบิล/อนุมัติไปแล้วไม่ใช่ "รอนัดหมาย" อีกต่อไป — กรองเฉพาะที่ยังค้างจริง ๆ
  const openAppointments = useMemo(
    () => quotations.filter((q) => !q.closed_at && ['scheduled', 'parts_ready', 'no_date'].includes(q.status)),
    [quotations]
  );

  const scheduled = useMemo(
    () =>
      openAppointments
        .filter((q) => q.status === 'scheduled')
        .sort((a, b) => (a.scheduled_date || '').localeCompare(b.scheduled_date || '') || byTime(a, b)),
    [openAppointments]
  );

  const dayRows = useMemo(
    () => scheduled.filter((q) => q.scheduled_date === selectedDate).sort(byTime),
    [scheduled, selectedDate]
  );

  // อะไหล่มาถึงร้านแล้ว โทรแจ้งลูกค้าแล้ว แต่ยังไม่ได้วันที่แน่นอน — แยกจาก noDate
  // (ยังไม่ได้โทรแจ้งเลย) ให้เห็นชัดว่ากลุ่มไหนต้องติดตามลูกค้าต่อ
  const calledPartsReady = useMemo(
    () => openAppointments.filter((q) => q.status === 'parts_ready'),
    [openAppointments]
  );

  const noDate = useMemo(
    () => openAppointments.filter((q) => q.status === 'no_date'),
    [openAppointments]
  );

  const handleDelete = async (id) => {
    if (window.confirm("คุณต้องการลบใบเสนอราคานี้หรือไม่?")) {
      try {
        await client.delete(`/quotations/${id}`);
        setQuotations((prev) => prev.filter((q) => q.id !== id));
        setShowFormModal(false);
        setEditingQuotation(null);
        alert("ลบสำเร็จ");
      } catch (err) {
        alert(err.response?.data?.error || "เกิดข้อผิดพลาด");
      }
    }
  };

  const handleScheduleConfirm = async (date, depositPayload = {}) => {
    if (!schedulingQuotation) return;
    setActioningId(schedulingQuotation.id);
    try {
      await client.patch(`/quotations/${schedulingQuotation.id}/schedule`, { scheduled_date: date, ...depositPayload });
      setSchedulingQuotation(null);
      fetchQuotations();
      fetchSummary();
    } catch (err) {
      alert(err.response?.data?.error || "บันทึกวันนัดหมายไม่สำเร็จ");
    } finally {
      setActioningId(null);
    }
  };

  const handleMarkCalled = async (q) => {
    setActioningId(q.id);
    try {
      await client.patch(`/quotations/${q.id}/mark-called`);
      fetchQuotations();
    } catch (err) {
      alert(err.response?.data?.error || "บันทึกไม่สำเร็จ");
    } finally {
      setActioningId(null);
    }
  };

  // สร้างงาน (คิว) จากใบเสนอราคาเดิม — เติมข้อมูลลูกค้า/รถ/อาการให้ AddJobModal
  // อัตโนมัติ ไม่ต้องพิมพ์ใหม่ (ดู prefill ใน AddJobModal.jsx) ผูก quotation_id
  // ตั้งแต่ตอนสร้างงานเลย
  const buildJobPrefill = (q) => ({
    quotation_id: q.id,
    quotation_no: q.quotation_no,
    customer_id: q.customer_id,
    vehicle_id: q.vehicle_id,
    customer_name: q.customer_name,
    phone: q.phone,
    brand: q.brand || q.car_brand,
    model: q.model || q.car_model,
    color: q.color || q.car_color,
    license_plate: q.license_plate,
    province: q.province,
    mileage: q.mileage,
    symptom: q.symptom,
  });

  const handleTransfer = async (shopId) => {
    const q = transferringQuotation;
    if (!q || !shopId) return;
    setActioningId(q.id);
    try {
      const res = await client.post(`/quotations/${q.id}/transfer`, { shop_id: shopId });
      setTransferringQuotation(null);
      setQuotations((prev) => prev.filter((x) => x.id !== q.id));
      fetchSummary();
      alert(`โอนไป ${res.data.shop_name} แล้ว\nเลขที่ใบใหม่ ${res.data.quotation_no}`);
    } catch (err) {
      alert(err.response?.data?.error || "โอนสาขาไม่สำเร็จ");
    } finally {
      setActioningId(null);
    }
  };

  const handleJobCreated = (jobId) => {
    setCreatingJobFor(null);
    navigate(`/jobs/${jobId}`);
  };

  const handleNoDate = async (depositPayload = {}) => {
    if (!schedulingQuotation) return;
    setActioningId(schedulingQuotation.id);
    try {
      await client.patch(`/quotations/${schedulingQuotation.id}/no-date`, depositPayload);
      setSchedulingQuotation(null);
      fetchQuotations();
      fetchSummary();
    } catch (err) {
      alert(err.response?.data?.error || "บันทึกไม่สำเร็จ");
    } finally {
      setActioningId(null);
    }
  };

  const handleFormSuccess = () => {
    setShowFormModal(false);
    setEditingQuotation(null);
    fetchQuotations();
  };

  const handlePrinted = (quotationId) => {
    setQuotations((prev) =>
      prev.map((q) => (q.id === quotationId ? { ...q, printed_at: new Date().toISOString() } : q))
    );
  };

  const renderTable = (rows) => (
    <div className="quotation-table-wrap">
      <table className="quotation-table">
        <thead>
          <tr>
            <th>เลขที่</th>
            <th>เวลานัด</th>
            <th>ชื่อลูกค้า</th>
            <th>รุ่น/สี/ทะเบียน</th>
            <th>จำนวนรวม</th>
            <th>มัดจำ</th>
            <th>สถานะ</th>
            <th>จัดการ</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((q) => (
            <tr key={q.id} className={q.status === 'scheduled' && q.scheduled_date === todayStr() ? 'row-scheduled-today' : ''}>
              <td data-label="เลขที่"><strong>{q.quotation_no}</strong></td>
              <td data-label="เวลานัด">
                {q.status !== 'scheduled' ? '-' : q.scheduled_time ? `${q.scheduled_time} น.` : <span className="apc-muted">ไม่ระบุเวลา</span>}
                {q.status === 'scheduled' && q.scheduled_date < todayStr() && !q.linked_job_id && (
                  <span className="apc-tag apc-tag--overdue">เลยวันนัด ยังไม่มา</span>
                )}
              </td>
              <td className="col-customer-name" data-label="ชื่อลูกค้า">
                {q.customer_name}
                {q.booking_channel && <span className={`apc-tag apc-tag--${q.booking_channel}`}>{channelShort(q.booking_channel)}</span>}
                {q.transferred_from_shop_name && (
                  <span className="apc-tag apc-tag--transfer" title={`ใบเดิม ${q.transferred_from_quotation_no || ''}`}>
                    โอนมาจาก {q.transferred_from_shop_name}
                  </span>
                )}
              </td>
              <td className="car-info" data-label="รุ่น/สี/ทะเบียน">
                {q.brand || q.car_brand} {q.model || q.car_model} / {q.color || q.car_color} / {plateWithProvince(q.license_plate, q.province)}
              </td>
              <td className="amount" data-label="จำนวนรวม">฿{parseFloat(q.total_amount).toFixed(2)}</td>
              <td data-label="มัดจำ">
                {q.deposit_amount
                  ? <span className="apc-tag apc-tag--deposit">มัดจำแล้ว ฿{parseFloat(q.deposit_amount).toFixed(2)}{q.deposit_date ? ` (${new Date(q.deposit_date).toLocaleDateString('th-TH')})` : ''}</span>
                  : <span className="apc-muted">ยังไม่มัดจำ</span>}
                {q.deposit_amount && q.transferred_from_shop_name && (
                  <span className="apc-tag apc-tag--transfer apc-tag--block">รับมัดจำไว้ที่ {q.transferred_from_shop_name}</span>
                )}
              </td>
              <td data-label="สถานะ">
                <StatusBadge status={q.status} scheduledDate={q.scheduled_date} closedAt={q.closed_at} />
              </td>
              <td className="actions" data-label="จัดการ">
                <button
                  className="btn-icon-small"
                  onClick={() => {
                    setEditingQuotation(q);
                    setShowFormModal(true);
                  }}
                >
                  แก้ไข
                </button>
                <button
                  className={`btn-icon-small ${q.printed_at ? 'btn-printed' : ''}`}
                  onClick={() => {
                    setSelectedQuotation(q);
                    setShowPrintModal(true);
                  }}
                  title={q.printed_at ? `พิมพ์แล้วเมื่อ ${new Date(q.printed_at).toLocaleString('th-TH')}` : 'ยังไม่ได้พิมพ์'}
                >
                  {q.printed_at ? '🖨️ พิมพ์ซ้ำ' : '🖨️ พิมพ์'}
                </button>
                <button
                  className="btn-icon-small"
                  onClick={() => setSchedulingQuotation(q)}
                  disabled={actioningId === q.id}
                >
                  ตั้ง/เลื่อนวันนัด
                </button>
                {q.status === 'no_date' && (
                  <button
                    className="btn-icon-small"
                    onClick={() => handleMarkCalled(q)}
                    disabled={actioningId === q.id}
                  >
                    📞 โทรแจ้งแล้ว
                  </button>
                )}
                {branches.length > 0 && !q.linked_job_id && (
                  <button
                    className="btn-icon-small"
                    onClick={() => setTransferringQuotation(q)}
                    disabled={actioningId === q.id}
                  >
                    🔀 โอนสาขา
                  </button>
                )}
                {q.linked_job_id ? (
                  <Link className="btn-icon-small" to={`/jobs/${q.linked_job_id}`}>
                    ไปหน้างาน
                  </Link>
                ) : (
                  <button
                    className="btn-icon-small btn-primary"
                    onClick={() => setCreatingJobFor(q)}
                    disabled={actioningId === q.id}
                  >
                    สร้างคิว
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );

  return (
    <div className="quotation-page">
      <div className="quotation-header">
        <h1>ลูกค้าที่นัดหมาย</h1>
        <div className="apc-switch" role="group" aria-label="รูปแบบการแสดง">
          <button type="button" className={view === 'calendar' ? 'active' : ''} aria-pressed={view === 'calendar'} onClick={() => chooseView('calendar')}>📅 ตาราง</button>
          <button type="button" className={view === 'list' ? 'active' : ''} aria-pressed={view === 'list'} onClick={() => chooseView('list')}>📋 รายการ</button>
        </div>
      </div>

      {error && <div className="error-message">{error}</div>}

      {loading ? (
        <div className="loading">กำลังโหลด...</div>
      ) : (
        <>
          {view === 'calendar' ? (
            <>
              <AppointmentCalendar
                year={calMonth.year}
                month={calMonth.month}
                appointments={scheduled}
                summary={summary}
                today={today}
                selectedDate={selectedDate}
                onSelectDate={selectDay}
                onMonthChange={changeMonth}
              />
              <h2 className="appointments-section-title" id="apc-day-title">
                📅 {thaiDay(selectedDate)} — นัด {dayRows.length} คัน
                {selectedDate <= today && ` · มาจริง ${summary[selectedDate]?.arrived || 0} คัน`}
              </h2>
              {dayRows.length === 0 ? (
                <div className="empty-message">ไม่มีลูกค้านัดวันนี้ที่ยังรออยู่</div>
              ) : (
                renderTable(dayRows)
              )}
            </>
          ) : (
            <>
              <h2 className="appointments-section-title">📅 มีวันนัดหมาย ({scheduled.length})</h2>
              {scheduled.length === 0 ? (
                <div className="empty-message">ไม่มีลูกค้าที่นัดหมายไว้</div>
              ) : (
                renderTable(scheduled)
              )}
            </>
          )}

          <h2 className="appointments-section-title">📞 โทรแจ้งแล้ว รอยืนยันวันมา ({calledPartsReady.length})</h2>
          {calledPartsReady.length === 0 ? (
            <div className="empty-message">ไม่มีรายการที่โทรแจ้งลูกค้าแล้ว</div>
          ) : (
            renderTable(calledPartsReady)
          )}

          <h2 className="appointments-section-title">⚠️ ยังไม่ระบุวันนัดหมาย ({noDate.length})</h2>
          {noDate.length === 0 ? (
            <div className="empty-message">ไม่มีรายการที่ยังไม่ระบุวันนัดหมาย</div>
          ) : (
            renderTable(noDate)
          )}
        </>
      )}

      {showFormModal && (
        <QuotationFormModal
          quotation={editingQuotation}
          onClose={() => {
            setShowFormModal(false);
            setEditingQuotation(null);
          }}
          onSuccess={handleFormSuccess}
          onDelete={handleDelete}
        />
      )}

      {showPrintModal && selectedQuotation && (
        <QuotationPrintModal
          quotation={selectedQuotation}
          onClose={() => setShowPrintModal(false)}
          onPrinted={handlePrinted}
        />
      )}

      {schedulingQuotation && (
        <ScheduleDateDialog
          title="ตั้ง/เลื่อนวันนัด"
          initialDate={schedulingQuotation.scheduled_date}
          initialTime={schedulingQuotation.scheduled_time}
          initialChannel={schedulingQuotation.booking_channel}
          initialDepositAmount={schedulingQuotation.deposit_amount}
          initialDepositDate={schedulingQuotation.deposit_date}
          loading={actioningId === schedulingQuotation.id}
          onConfirm={handleScheduleConfirm}
          onNoDate={handleNoDate}
          onCancel={() => setSchedulingQuotation(null)}
        />
      )}

      {transferringQuotation && (
        <TransferBranchDialog
          quotation={transferringQuotation}
          branches={branches}
          loading={actioningId === transferringQuotation.id}
          onConfirm={handleTransfer}
          onCancel={() => setTransferringQuotation(null)}
        />
      )}

      {creatingJobFor && (
        <AddJobModal
          prefill={buildJobPrefill(creatingJobFor)}
          onClose={() => setCreatingJobFor(null)}
          onCreated={handleJobCreated}
        />
      )}
    </div>
  );
}
