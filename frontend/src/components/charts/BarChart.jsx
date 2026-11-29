// Plain HTML/CSS bar charts (no chart library): they render the same on screen, in a saved picture and in a PDF
// (html2canvas draws them like any other element). Styles live in styles/charts.css.
import React from 'react';
import '../../styles/charts.css';

// One bar per row, label on the left, value on the right.
// items: [{ key, label, value, color, display? }] — display is the text shown instead of the value
export function HBarChart({ items, emptyText = 'ไม่มีข้อมูล' }) {
  const max = Math.max(...items.map((i) => Number(i.value) || 0), 0);
  if (max === 0) return <p className="chart-empty">{emptyText}</p>;
  return (
    <div className="hbar-chart" role="list">
      {items.map((item) => {
        const width = max > 0 ? Math.max((Number(item.value) / max) * 100, item.value > 0 ? 2 : 0) : 0;
        return (
          <div className="hbar-row" role="listitem" key={item.key || item.label}>
            <span className="hbar-label" title={item.label}>{item.label}</span>
            <span className="hbar-track">
              <span className="hbar-fill" style={{ width: `${width}%`, background: item.color }} />
            </span>
            <span className="hbar-value">{item.display ?? item.value}</span>
          </div>
        );
      })}
    </div>
  );
}

// Grouped columns per day. groups: [{ key, label, sublabel?, highlight?, onClick? }],
// series: [{ key, label, color }], values: { [groupKey]: { [seriesKey]: number } }, format(value) for the column tip
export function VBarChart({ groups, series, values, format = (v) => v, height = 160 }) {
  const max = Math.max(...groups.flatMap((g) => series.map((s) => Number(values[g.key]?.[s.key]) || 0)), 0);
  return (
    <div className="vbar-chart">
      <div className="vbar-legend">
        {series.map((s) => (
          <span key={s.key} className="vbar-legend-item">
            <span className="vbar-swatch" style={{ background: s.color }} />{s.label}
          </span>
        ))}
      </div>
      <div className="vbar-plot" style={{ height }}>
        {groups.map((g) => (
          <div
            key={g.key}
            className={`vbar-group${g.highlight ? ' vbar-group-active' : ''}${g.onClick ? ' vbar-group-clickable' : ''}`}
            onClick={g.onClick}
            role={g.onClick ? 'button' : undefined}
            tabIndex={g.onClick ? 0 : undefined}
            onKeyDown={g.onClick ? (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); g.onClick(); } } : undefined}
          >
            <div className="vbar-bars">
              {series.map((s) => {
                const v = Number(values[g.key]?.[s.key]) || 0;
                const h = max > 0 ? (v / max) * 100 : 0;
                return (
                  <div key={s.key} className="vbar-col" title={`${g.label} · ${s.label}: ${format(v)}`}>
                    {v > 0 && <span className="vbar-num">{format(v)}</span>}
                    <span className="vbar-fill" style={{ height: `${h}%`, background: s.color }} />
                  </div>
                );
              })}
            </div>
            <div className="vbar-label">{g.label}</div>
            {g.sublabel && <div className="vbar-sublabel">{g.sublabel}</div>}
          </div>
        ))}
      </div>
    </div>
  );
}

// A single 100% bar split into parts with their percentages, e.g. done / declined / appointment / deciding
// parts: [{ key, label, value, color }]
export function StackedBar({ parts, emptyText = 'ไม่มีข้อมูล' }) {
  const total = parts.reduce((sum, p) => sum + (Number(p.value) || 0), 0);
  if (total === 0) return <p className="chart-empty">{emptyText}</p>;
  return (
    <div className="stacked-bar-wrap">
      <div className="stacked-bar">
        {parts.filter((p) => p.value > 0).map((p) => {
          const pct = (p.value / total) * 100;
          return (
            <span key={p.key} className="stacked-seg" style={{ width: `${pct}%`, background: p.color }} title={`${p.label} ${p.value}`}>
              {pct >= 8 ? `${Math.round(pct)}%` : ''}
            </span>
          );
        })}
      </div>
      <div className="stacked-legend">
        {parts.map((p) => (
          <span key={p.key} className="stacked-legend-item">
            <span className="vbar-swatch" style={{ background: p.color }} />
            {p.label} <b>{p.value}</b> คัน ({total > 0 ? Math.round((p.value / total) * 1000) / 10 : 0}%)
          </span>
        ))}
      </div>
    </div>
  );
}
