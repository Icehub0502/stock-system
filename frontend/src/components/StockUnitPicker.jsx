import React from 'react';
import { unitOf, UNIT_KEY } from '../utils/stockUnit';

// [ ชิ้น ] [ คู่ ]: what one unit of an item is. value '' = not chosen yet, the name decides. An item kept left / right
// always counts in pieces, so there is nothing to choose.
export default function StockUnitPicker({ description, split = false, value = '', onChange, disabled = false }) {
  if (split) return <p className="unit-picker-note">นับเป็นชิ้น แยกซ้าย / ขวา</p>;
  const current = value || UNIT_KEY[unitOf(description)];
  return (
    <div className="unit-picker" role="group" aria-label="หน่วยนับ">
      <span className="unit-picker-label">หน่วยนับ</span>
      <div className="unit-picker-buttons">
        {[['piece', 'ชิ้น', 'ขายทีละข้าง'], ['pair', 'คู่', 'ซ้าย + ขวา = 1']].map(([key, label, note]) => (
          <button key={key} type="button" aria-pressed={current === key} className={current === key ? 'is-on' : ''}
            disabled={disabled} onClick={() => onChange(key)}>
            <b>{label}</b> <small>{note}</small>
          </button>
        ))}
      </div>
      {disabled && <p className="unit-picker-note">เปลี่ยนหน่วยได้เฉพาะผู้จัดการขึ้นไป</p>}
    </div>
  );
}
