import React from 'react';

// Building blocks of the report pages (รายงานผลประจำวัน, สรุปสินค้าออก), styled by styles/dailyReport.css.
// data-pdf-block marks where a PDF page may break (utils/exportReport.js).

export function StatCard({ label, value, sub, tone }) {
  return (
    <div className={`dr-stat${tone ? ` dr-stat-${tone}` : ''}`}>
      <div className="dr-stat-label">{label}</div>
      <div className="dr-stat-value">{value}</div>
      {sub && <div className="dr-stat-sub">{sub}</div>}
    </div>
  );
}

export function Section({ title, count, children, className = '' }) {
  return (
    <section className={`dr-section${className ? ` ${className}` : ''}`} data-pdf-block>
      <h2 className="dr-section-title">
        {title}
        {count != null && <span className="dr-count">{count}</span>}
      </h2>
      {children}
    </section>
  );
}
