import React, { useMemo } from 'react';
import { channelShort } from '../utils/bookingChannels';

const WEEKDAYS = ['อา', 'จ', 'อ', 'พ', 'พฤ', 'ศ', 'ส'];
const MAX_LINES = 3;

const pad = (n) => String(n).padStart(2, '0');
export const monthKey = (year, month) => `${year}-${pad(month + 1)}`;
export const monthRange = (year, month) => {
  const last = new Date(year, month + 1, 0).getDate();
  return { from: `${monthKey(year, month)}-01`, to: `${monthKey(year, month)}-${pad(last)}` };
};

// Appointments sorted by time; a booking without a time goes last
export const byTime = (a, b) => (a.scheduled_time || '99:99').localeCompare(b.scheduled_time || '99:99');

// Month grid for the appointments page. Each day shows how many cars are booked and, up to today, how many really came
// (summary from GET /quotations/calendar/summary), plus the open appointments of that day with time, plate, channel
// and deposit. Picking a day hands it to the page, which lists that day below the grid.
export default function AppointmentCalendar({
  year, month, appointments, summary, today, selectedDate, onSelectDate, onMonthChange,
}) {
  const byDate = useMemo(() => {
    const map = {};
    for (const q of appointments) {
      if (!q.scheduled_date) continue;
      (map[q.scheduled_date] ||= []).push(q);
    }
    Object.values(map).forEach((list) => list.sort(byTime));
    return map;
  }, [appointments]);

  const cells = useMemo(() => {
    const first = new Date(year, month, 1).getDay();
    const days = new Date(year, month + 1, 0).getDate();
    const out = Array.from({ length: first }, () => null);
    for (let d = 1; d <= days; d += 1) out.push(`${monthKey(year, month)}-${pad(d)}`);
    while (out.length % 7) out.push(null);
    return out;
  }, [year, month]);

  const totals = useMemo(() => {
    let booked = 0;
    let arrived = 0;
    for (const date of cells) {
      if (!date) continue;
      const s = summary[date];
      booked += Math.max(s?.booked || 0, (byDate[date] || []).length);
      if (date <= today) arrived += s?.arrived || 0;
    }
    return { booked, arrived };
  }, [cells, summary, byDate, today]);

  const title = new Date(year, month, 1).toLocaleDateString('th-TH', { month: 'long', year: 'numeric' });
  // "มาจริง" for a past month is the whole month, for this month up to today, for a future month nothing yet
  const firstDay = cells.find(Boolean);
  const lastDay = cells.filter(Boolean).pop();
  const arrivedLabel = lastDay < today ? `มาจริง ${totals.arrived} คัน` : firstDay <= today ? `มาจริงถึงวันนี้ ${totals.arrived} คัน` : null;
  const step = (delta) => {
    const d = new Date(year, month + delta, 1);
    onMonthChange(d.getFullYear(), d.getMonth());
  };

  return (
    <div className="apc">
      <div className="apc-head">
        <button type="button" className="btn btn-secondary apc-nav" onClick={() => step(-1)} aria-label="เดือนก่อน">◀</button>
        <div className="apc-title">
          <strong>{title}</strong>
          <span className="apc-total">นัดทั้งเดือน {totals.booked} คัน{arrivedLabel && ` · ${arrivedLabel}`}</span>
        </div>
        <button type="button" className="btn btn-secondary apc-nav" onClick={() => step(1)} aria-label="เดือนถัดไป">▶</button>
      </div>

      <div className="apc-grid" role="grid">
        {WEEKDAYS.map((w) => <div key={w} className="apc-weekday" role="columnheader">{w}</div>)}
        {cells.map((date, i) => {
          if (!date) return <div key={`blank-${i}`} className="apc-day apc-day--blank" />;
          const list = byDate[date] || [];
          const s = summary[date];
          const booked = Math.max(s?.booked || 0, list.length);
          const isPast = date < today;
          const classes = [
            'apc-day',
            date === today && 'apc-day--today',
            date === selectedDate && 'apc-day--selected',
            isPast && 'apc-day--past',
            booked > 0 && 'apc-day--busy',
          ].filter(Boolean).join(' ');
          return (
            <button
              key={date}
              type="button"
              className={classes}
              onClick={() => onSelectDate(date)}
              aria-pressed={date === selectedDate}
              aria-label={`${Number(date.slice(8))} นัด ${booked} คัน${date <= today ? ` มาจริง ${s?.arrived || 0} คัน` : ''}`}
            >
              <span className="apc-num">{Number(date.slice(8))}</span>
              {booked > 0 && <span className="apc-count">นัด {booked}<span className="apc-long"> คัน</span></span>}
              {/* a past day with bookings always shows how many came, 0 included, so a no-show day is visible */}
              {date <= today && ((s?.arrived || 0) > 0 || (isPast && booked > 0)) && (
                <span className={`apc-arrived${(s?.arrived || 0) === 0 ? ' apc-arrived--none' : ''}`}>
                  <span className="apc-long">มาจริง </span><span className="apc-short">มา </span>{s?.arrived || 0}
                </span>
              )}
              <span className="apc-lines">
                {list.slice(0, MAX_LINES).map((q) => (
                  <span key={q.id} className="apc-line">
                    <span className="apc-time">{q.scheduled_time || '--:--'}</span>
                    <span className="apc-plate">{q.license_plate || q.customer_name}</span>
                    {q.booking_channel && <span className={`apc-tag apc-tag--${q.booking_channel}`}>{channelShort(q.booking_channel)}</span>}
                    {Number(q.deposit_amount) > 0 && <span className="apc-tag apc-tag--deposit">มัดจำ</span>}
                  </span>
                ))}
                {list.length > MAX_LINES && <span className="apc-more">+{list.length - MAX_LINES} คัน</span>}
              </span>
            </button>
          );
        })}
      </div>

      <div className="apc-legend">
        <span><span className="apc-tag apc-tag--deposit">มัดจำ</span> วางมัดจำแล้ว</span>
        <span><span className="apc-tag apc-tag--facebook">เพจ</span> ทักทางเพจ Facebook</span>
        <span><span className="apc-tag apc-tag--line">LINE</span></span>
        <span><span className="apc-tag apc-tag--phone">โทร</span></span>
        <span><span className="apc-tag apc-tag--walk_in">หน้าร้าน</span></span>
      </div>
    </div>
  );
}
