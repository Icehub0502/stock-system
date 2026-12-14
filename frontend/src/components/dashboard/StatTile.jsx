import React from 'react';

// A headline number with its change against the previous period.
// changePct: number | null (null: the previous period was 0, so no % — prevText shows the 0); goodWhenUp=false flips the colour
export default function StatTile({ label, value, changePct, prevText, note, goodWhenUp = true, tone }) {
  let delta = null;
  if (changePct !== undefined && changePct !== null) {
    const up = changePct > 0;
    const flat = changePct === 0;
    const good = flat ? null : (up === goodWhenUp);
    delta = (
      <span className={`dsh-delta ${good === null ? '' : good ? 'dsh-delta--good' : 'dsh-delta--bad'}`}>
        {flat ? '• เท่าเดิม' : `${up ? '▲' : '▼'} ${Math.abs(changePct).toLocaleString('en-US')}%`}
      </span>
    );
  }
  return (
    <div className={`dsh-tile ${tone ? `dsh-tile--${tone}` : ''}`}>
      <div className="dsh-tile-label">{label}</div>
      <div className="dsh-tile-value">{value}</div>
      {(delta || prevText) && (
        <div className="dsh-tile-foot">
          {delta}
          {prevText && <span className="dsh-tile-prev">{prevText}</span>}
        </div>
      )}
      {note && <div className="dsh-tile-note">{note}</div>}
    </div>
  );
}
