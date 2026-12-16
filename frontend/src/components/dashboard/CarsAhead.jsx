import React, { useCallback, useEffect, useState } from 'react';
import client from '../../api/client';
import useRealtimeEvent from '../../hooks/useRealtimeEvent';
import { thaiDay } from './dashFormat';

// Cars to expect on each of the next 7 days (GET /api/dashboard/cars-ahead): appointments booked for the day, how many
// of them should come, and the walk-ins usual for that weekday. Always from today, whatever period is picked above.
export default function CarsAhead() {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');

  const load = useCallback(() => client.get('/dashboard/cars-ahead')
    .then((res) => { setData(res.data.data); setError(''); })
    .catch((err) => setError(err.response?.data?.error || 'โหลดคาดการณ์รถเข้าไม่สำเร็จ')), []);

  useEffect(() => { load(); }, [load]);
  useRealtimeEvent(['quotation:created', 'quotation:updated', 'quotation:deleted'], () => load());

  if (error) return <div className="dash-panel dsh-error" role="alert">{error}</div>;
  if (!data) return <div className="dash-panel"><div className="loading">กำลังโหลดคาดการณ์รถเข้า...</div></div>;

  const max = Math.max(1, ...data.days.map((d) => d.expected_cars));
  const noHistory = !data.history_from;

  return (
    <section className="dsh-section">
      <h2 className="dsh-section-title">คาดการณ์รถเข้า 7 วันข้างหน้า</h2>
      <div className="dash-panel">
        <div className="dsh-table-wrap">
          <table className="dsh-table dsh-ahead">
            <thead>
              <tr>
                <th>วัน</th>
                <th className="num">นัดไว้</th>
                <th className="num">walk-in ปกติ</th>
                <th>คาดว่ารถเข้า</th>
              </tr>
            </thead>
            <tbody>
              {data.days.map((d, i) => (
                <tr key={d.date} className={i === 0 ? 'dsh-ahead-today' : undefined}>
                  <td>{i === 0 ? 'วันนี้' : d.weekday} <span className="dsh-muted">{thaiDay(d.date)}</span></td>
                  <td className="num">{d.booked} คัน</td>
                  <td className="num">{d.closed ? '-' : `≈ ${d.expected_walk_in.toLocaleString('en-US')}`}</td>
                  <td>
                    {d.closed ? (
                      <span className="dsh-muted">ร้านปิด{d.booked > 0 ? ' · มีนัดไว้ ควรเลื่อนวัน' : ''}</span>
                    ) : (
                      <div className="dsh-ahead-cell">
                        <strong>≈ {d.expected_cars} คัน</strong>
                        <span className="dsh-ahead-bar" aria-hidden="true">
                          <span style={{ width: `${(d.expected_cars / max) * 100}%` }} />
                        </span>
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="dsh-footnote dsh-panel-note">
          {noHistory
            ? 'ต้องมีข้อมูลรถเข้าอย่างน้อย 14 วัน ระบบถึงจะคาด walk-in ได้ ตอนนี้นับเฉพาะรถที่นัดไว้'
            : `walk-in ปกติ = รถที่เข้าโดยไม่ได้นัด เฉลี่ยของวันนั้นในสัปดาห์ ช่วง ${thaiDay(data.history_from)} – ${thaiDay(data.history_to)}`}
          {' · '}
          {data.show_rate === null
            ? 'ยังมีสถิติมาตามนัดไม่พอ จึงนับว่ารถที่นัดมาทุกคัน'
            : `รถที่นัดคิดว่ามา ${data.show_rate}% (สถิติมาตามนัด 8 สัปดาห์ที่ผ่านมา)`}
          {' · เป็นการประมาณ ไม่ใช่ตัวเลขจริง'}
        </p>
      </div>
    </section>
  );
}
