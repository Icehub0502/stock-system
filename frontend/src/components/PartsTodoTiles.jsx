import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import client from '../api/client';
import '../styles/stockCount.css';

// The home page's three parts counts for the office (owner 2026-12-04): what to order (ต้องสั่ง), the slips waiting for
// the stockman, and the cars with parts on the shelf that no slip lists yet — each a tap away from where it is done.
// Hidden where the branch has not switched อะไหล่ของรถ on. Data from GET /job-parts/summary.
export default function PartsTodoTiles() {
  const [data, setData] = useState(null);
  useEffect(() => {
    let cancelled = false;
    client.get('/job-parts/summary').then((res) => { if (!cancelled) setData(res.data.data); }).catch(() => {});
    return () => { cancelled = true; };
  }, []);
  if (!data?.enabled) return null;
  return (
    <div className="dash-panel">
      <div className="dash-panel-title">อะไหล่ของรถ</div>
      <div className="parts-todo">
        <Link to="/parts-orders" className={`parts-todo-tile ${data.order_parts > 0 ? 'parts-todo-warn' : ''}`}>
          <span className="parts-todo-label">🛒 ต้องสั่ง</span>
          <span className="parts-todo-value">{data.order_suppliers} ร้าน</span>
          <span className="sc-muted">{data.order_parts} รายการ</span>
        </Link>
        <Link to="/pick-slips" className="parts-todo-tile">
          <span className="parts-todo-label">📦 รอสต๊อกหยิบ</span>
          <span className="parts-todo-value">{data.slips_waiting} ใบ</span>
        </Link>
        <div className={`parts-todo-tile ${data.cars_to_print > 0 ? 'parts-todo-ok' : ''}`}>
          <span className="parts-todo-label">✅ พร้อมพิมพ์ใบ</span>
          <span className="parts-todo-value">{data.cars_to_print} คัน</span>
          {data.print_cars.map((c) => (
            <Link key={c.job_id} to={`/jobs/${c.job_id}`} className="sc-link">{c.car || 'เปิดหน้างาน'} →</Link>
          ))}
        </div>
      </div>
    </div>
  );
}
