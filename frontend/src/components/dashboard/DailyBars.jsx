import React, { useMemo, useState } from 'react';
import { thaiDay } from './dashFormat';

const dayMonth = (s) => `${Number(s.slice(8, 10))}/${Number(s.slice(5, 7))}`; // '2026-12-05' → '5/12'

// Daily bar chart, one or two series side by side per day, one shared y-scale.
// series: [{ key, label, color }]; rows: [{ date, [key]: number }]; format: value → text
// Hover / tap a day for its numbers; "ดูเป็นตาราง" shows the same numbers as a table.
// compare: { key, average, today, levels: [{ from, label, color }] } colours the bars of series `key` by how they stand against
// the average (from = share of the average the level starts at, lowest level first) and draws the average as a line.
// Today is paler until it reaches the average: it is not over yet, not a bad day.
// Rows are days ({ date: 'YYYY-MM-DD' }) unless labelOf / titleOf are given (e.g. months: { key, label, title }).
export default function DailyBars({
  title, series, rows, format = (v) => String(v), emptyText = 'ยังไม่มีข้อมูลในช่วงนี้',
  labelOf = (r) => dayMonth(r.date), titleOf = (r) => thaiDay(r.date, true), keyOf = (r) => r.date, note, compare = null,
}) {
  const [active, setActive] = useState(null);
  const [asTable, setAsTable] = useState(false);
  const max = useMemo(() => Math.max(0, ...rows.flatMap((r) => series.map((s) => Number(r[s.key] || 0)))), [rows, series]);
  const labelEvery = Math.max(1, Math.ceil(rows.length / 10));
  const hasData = max > 0;
  const activeRow = active !== null ? rows[active] : null;
  const levels = compare && compare.average > 0 ? compare.levels : null;
  const levelOf = (r) => levels && [...levels].reverse().find((l) => Number(r[compare.key] || 0) >= l.from * compare.average);
  const colorOf = (s, r) => (levels && s.key === compare.key ? levelOf(r).color : s.color);
  const unfinished = (r) => levels && r.date === compare.today && Number(r[compare.key] || 0) < compare.average;
  // a closed day with nothing on it is not a bad day
  const levelText = (r) => {
    if (r.closed && !r[compare.key]) return 'ร้านปิด';
    return unfinished(r) ? 'วันนี้ยังขายไม่จบ' : levelOf(r).label;
  };
  const legend = levels
    ? [...levels.map((l) => ({ key: l.label, label: l.label, color: l.color })), ...series.filter((s) => s.key !== compare.key)]
    : series;

  return (
    <div className="dash-panel dsh-chart">
      <div className="dsh-chart-head">
        <div className="dash-panel-title">{title}</div>
        {hasData && (
          <button type="button" className="dsh-link-btn" onClick={() => setAsTable((v) => !v)}>
            {asTable ? 'ดูเป็นกราฟ' : 'ดูเป็นตาราง'}
          </button>
        )}
      </div>
      {legend.length > 1 && hasData && !asTable && (
        <div className="dsh-legend">
          {legend.map((s) => (
            <span key={s.key} className="dsh-legend-item">
              <span className="dsh-legend-swatch" style={{ background: s.color }} />
              {s.label}
            </span>
          ))}
          {levels && (
            <span className="dsh-legend-item"><span className="dsh-legend-line" />เฉลี่ยวันละ {format(compare.average)}</span>
          )}
        </div>
      )}
      {!hasData ? (
        <div className="dash-empty">{emptyText}</div>
      ) : asTable ? (
        <div className="dsh-table-wrap">
          <table className="dsh-table">
            <thead>
              <tr><th>{rows.length && rows[0].date ? 'วันที่' : 'ช่วง'}</th>{series.map((s) => <th key={s.key}>{s.label}</th>)}{levels && <th>เทียบค่าเฉลี่ย</th>}</tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={keyOf(r)}>
                  <td>{titleOf(r)}</td>
                  {series.map((s) => <td key={s.key}>{format(r[s.key] || 0)}</td>)}
                  {levels && <td>{levelText(r)}</td>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <>
          <div className="dsh-tooltip" aria-live="polite">
            {activeRow ? (
              <>
                <strong>{titleOf(activeRow)}</strong>
                {series.map((s) => (
                  <span key={s.key} className="dsh-tooltip-item">
                    <span className="dsh-legend-swatch" style={{ background: colorOf(s, activeRow) }} />
                    {s.label} {format(activeRow[s.key] || 0)}
                  </span>
                ))}
                {levels && <span className="dsh-tooltip-item">{levelText(activeRow)}</span>}
              </>
            ) : (
              <span className="dsh-tooltip-hint">แตะหรือชี้ที่แท่งเพื่อดูตัวเลข</span>
            )}
          </div>
          <div className="dsh-bars-scroll">
            <div className="dsh-bars" style={{ minWidth: rows.length * (series.length > 1 ? 14 : 9) }} onMouseLeave={() => setActive(null)}>
              {levels && <span className="dsh-average-line" aria-hidden="true" style={{ '--at': compare.average / max }} />}
              {rows.map((r, i) => (
                <button
                  key={keyOf(r)}
                  type="button"
                  className={`dsh-day ${active === i ? 'active' : ''}`}
                  onMouseEnter={() => setActive(i)}
                  onFocus={() => setActive(i)}
                  onClick={() => setActive(i)}
                  aria-label={`${titleOf(r)} ${series.map((s) => `${s.label} ${format(r[s.key] || 0)}`).join(' ')}${levels ? ` ${levelText(r)}` : ''}`}
                >
                  <span className="dsh-day-bars">
                    {series.map((s) => {
                      const v = Number(r[s.key] || 0);
                      return (
                        <span
                          key={s.key}
                          className="dsh-bar"
                          style={{ height: v > 0 ? `max(2px, ${(v / max) * 100}%)` : 0, background: colorOf(s, r), opacity: unfinished(r) && s.key === compare.key ? 0.5 : 1 }}
                        />
                      );
                    })}
                  </span>
                  <span className="dsh-day-label">{i % labelEvery === 0 ? labelOf(r) : ''}</span>
                </button>
              ))}
            </div>
          </div>
        </>
      )}
      {note && <p className="dsh-footnote dsh-panel-note">{note}</p>}
    </div>
  );
}
