import React from 'react';
import { TRANSMISSIONS } from '../utils/vehicleSpec';

// Gearbox of a car: one tap picks it, tapping the picked one again clears it (not required)
export default function TransmissionPicker({ value, onChange }) {
  return (
    <div className="gear-picker" role="group" aria-label="เกียร์">
      {TRANSMISSIONS.map((t) => (
        <button
          key={t.value}
          type="button"
          className={value === t.value ? 'is-on' : ''}
          aria-pressed={value === t.value}
          onClick={() => onChange(value === t.value ? '' : t.value)}
        >
          {t.label}
        </button>
      ))}
    </div>
  );
}
