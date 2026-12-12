import React, { useState } from 'react';
import { todayStr } from '../utils/format';
import { BOOKING_CHANNELS } from '../utils/bookingChannels';

// เพิ่มช่องมัดจำ (optional) เข้ามาในไดอะล็อกเดียวกับตั้งวันนัด — เดิมต้องไปกด
// "แก้ไข" ใบเสนอราคาแยกต่างหากเพื่อใส่มัดจำ ถ้าลืมทำ มัดจำจะไม่ถูกบันทึกไปเลยแม้จะ
// ตั้งวันนัดแล้ว (เจ้าของร้านเจอปัญหานี้จริง) — initialDepositAmount/Date เติมค่าเดิม
// ให้ (ถ้ามีอยู่แล้ว) แก้ไขทับได้ ไม่กรอกก็เก็บของเดิมไว้เหมือนเดิม (ดู backend
// COALESCE ที่ /schedule, /no-date)
// Time and booking channel are optional and only go with "บันทึกวันนัดหมาย" (they feed the appointment calendar
// and the statistics log); "ไม่ระบุวันนัดหมาย" sends the deposit only, as before.
export default function ScheduleDateDialog({
  title = 'รอทำครั้งหน้า', initialDate, initialTime, initialChannel, initialDepositAmount, initialDepositDate,
  onConfirm, onNoDate, onCancel, loading,
}) {
  const [date, setDate] = useState(initialDate || todayStr());
  const [time, setTime] = useState(initialTime ? String(initialTime).slice(0, 5) : '');
  const [channel, setChannel] = useState(initialChannel || '');
  const [depositAmount, setDepositAmount] = useState(initialDepositAmount != null ? String(initialDepositAmount) : '');
  const [depositDate, setDepositDate] = useState(initialDepositDate || todayStr());

  const depositPayload = depositAmount !== ''
    ? { deposit_amount: Number(depositAmount), deposit_date: depositDate }
    : {};

  return (
    <div className="modal-backdrop" onClick={onCancel}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h3>{title}</h3>
          <button className="btn-close" type="button" onClick={onCancel} disabled={loading}>✕</button>
        </div>
        <div className="modal-body">
          <p>เลือกวันที่ลูกค้าจะกลับมาทำรายการ (ใส่มัดจำพร้อมกันได้เลยถ้ามี)</p>
          <div className="form-group">
            <label>วันที่นัดหมาย</label>
            <input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
            {date && (
              <small className="apc-date-th">
                {new Date(`${date}T00:00:00`).toLocaleDateString('th-TH', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}
              </small>
            )}
          </div>
          <div className="form-group">
            <label>เวลานัด (ไม่บังคับ)</label>
            <input type="time" value={time} onChange={(e) => setTime(e.target.value)} />
          </div>
          <div className="form-group">
            <label>ลูกค้านัดผ่านช่องทางไหน (ไม่บังคับ)</label>
            <select value={channel} onChange={(e) => setChannel(e.target.value)}>
              <option value="">— ไม่ระบุ —</option>
              {BOOKING_CHANNELS.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
            </select>
          </div>
          <div className="form-group">
            <label>ยอดมัดจำ (บาท — ไม่บังคับ)</label>
            <input type="number" min="0" step="0.01" value={depositAmount} onChange={(e) => setDepositAmount(e.target.value)} />
          </div>
          {depositAmount !== '' && (
            <div className="form-group">
              <label>วันที่วางมัดจำ</label>
              <input type="date" value={depositDate} onChange={(e) => setDepositDate(e.target.value)} />
            </div>
          )}
        </div>
        <div className="modal-actions">
          <button type="button" className="btn btn-secondary" onClick={onCancel} disabled={loading}>
            ยกเลิก
          </button>
          {onNoDate && (
            <button type="button" className="btn btn-danger" onClick={() => {
                // clearing an existing appointment drops its date and time — ask first, it sits next to "บันทึก"
                if (initialDate && !window.confirm('ยกเลิกวันนัดของลูกค้าคนนี้ ย้ายไปอยู่ "ยังไม่ระบุวันนัดหมาย" ใช่ไหม?')) return;
                onNoDate(depositPayload);
              }} disabled={loading}>
              {loading ? 'กำลังบันทึก...' : 'ไม่ระบุวันนัดหมาย'}
            </button>
          )}
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => onConfirm(date, { ...depositPayload, scheduled_time: time || null, booking_channel: channel || null })}
            disabled={loading || !date}
          >
            {loading ? 'กำลังบันทึก...' : 'บันทึกวันนัดหมาย'}
          </button>
        </div>
      </div>
    </div>
  );
}
