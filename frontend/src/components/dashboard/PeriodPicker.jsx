import React, { useState } from 'react';
import { addDays, daysBetween, todayYmd } from './dashFormat';

export const MAX_DAYS = 92; // same cap as GET /api/dashboard/stats

// Preset → { from, to } in local dates
export function presetRange(key) {
  const today = todayYmd();
  const [y, m] = today.split('-').map(Number);
  const first = `${y}-${String(m).padStart(2, '0')}-01`;
  switch (key) {
    case 'today': return { from: today, to: today };
    case '7d': return { from: addDays(today, -6), to: today };
    case 'last_month': {
      const lastDay = addDays(first, -1);
      return { from: `${lastDay.slice(0, 7)}-01`, to: lastDay };
    }
    case 'month':
    default: return { from: first, to: today };
  }
}

const PRESETS = [
  { key: 'today', label: 'วันนี้' },
  { key: '7d', label: '7 วัน' },
  { key: 'month', label: 'เดือนนี้' },
  { key: 'last_month', label: 'เดือนก่อน' },
  { key: 'custom', label: 'กำหนดเอง' },
];

// One row of period buttons; "กำหนดเอง" opens two date inputs (at most MAX_DAYS days)
export default function PeriodPicker({ value, onChange }) {
  const [draft, setDraft] = useState({ from: value.from, to: value.to });
  const draftDays = draft.from && draft.to && draft.from <= draft.to ? daysBetween(draft.from, draft.to) : 0;
  const draftError = !draft.from || !draft.to
    ? 'เลือกวันเริ่มและวันสุดท้าย'
    : draft.from > draft.to ? 'วันเริ่มต้องไม่เกินวันสุดท้าย'
      : draftDays > MAX_DAYS ? `เลือกได้ไม่เกิน ${MAX_DAYS} วัน` : '';

  const pick = (key) => {
    if (key === 'custom') {
      setDraft({ from: value.from, to: value.to });
      onChange({ ...value, preset: 'custom' });
      return;
    }
    onChange({ preset: key, ...presetRange(key) });
  };

  return (
    <div className="dsh-period">
      <div className="dsh-period-buttons" role="group" aria-label="ช่วงเวลา">
        {PRESETS.map((p) => (
          <button
            key={p.key}
            type="button"
            className={`dsh-period-btn ${value.preset === p.key ? 'active' : ''}`}
            aria-pressed={value.preset === p.key}
            onClick={() => pick(p.key)}
          >
            {p.label}
          </button>
        ))}
      </div>
      {value.preset === 'custom' && (
        <div className="dsh-period-custom">
          <label>
            ตั้งแต่
            <input type="date" value={draft.from} max={todayYmd()} onChange={(e) => setDraft((d) => ({ ...d, from: e.target.value }))} />
          </label>
          <label>
            ถึง
            <input type="date" value={draft.to} max={todayYmd()} onChange={(e) => setDraft((d) => ({ ...d, to: e.target.value }))} />
          </label>
          <button
            type="button"
            className="dsh-period-apply"
            disabled={!!draftError}
            onClick={() => onChange({ preset: 'custom', from: draft.from, to: draft.to })}
          >
            ดูช่วงนี้
          </button>
          {draftError && <span className="dsh-period-error">{draftError}</span>}
        </div>
      )}
    </div>
  );
}
