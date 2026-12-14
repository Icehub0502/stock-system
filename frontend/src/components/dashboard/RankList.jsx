import React from 'react';

// Ranked rows with a thin bar showing each row against the first one.
// items: [{ key, primary, secondary?, value (number for the bar), valueText }]
// ranked=false: a fixed order (e.g. weekdays) — no rank badge
export default function RankList({ title, items, emptyText = 'ยังไม่มีข้อมูลในช่วงนี้', ranked = true, note }) {
  const top = items.length ? Math.max(...items.map((i) => i.value)) : 0;
  return (
    <div className="dash-panel">
      <div className="dash-panel-title">{title}</div>
      {items.length === 0 ? (
        <div className="dash-empty">{emptyText}</div>
      ) : (
        <ol className="dsh-rank">
          {items.map((it, idx) => (
            <li key={it.key} className="dsh-rank-row">
              {ranked && <span className="dash-rank-badge">{idx + 1}</span>}
              <div className="dsh-rank-body">
                <div className="dsh-rank-line">
                  <span className="dsh-rank-primary">{it.primary}</span>
                  <span className="dsh-rank-value">{it.valueText}</span>
                </div>
                {it.secondary && <div className="dsh-rank-secondary">{it.secondary}</div>}
                <div className="dsh-rank-track">
                  <span className="dsh-rank-fill" style={{ width: top > 0 ? `${(it.value / top) * 100}%` : 0 }} />
                </div>
              </div>
            </li>
          ))}
        </ol>
      )}
      {note && <p className="dsh-footnote dsh-panel-note">{note}</p>}
    </div>
  );
}
