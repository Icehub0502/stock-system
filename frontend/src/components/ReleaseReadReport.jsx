import React, { useEffect, useState } from 'react';
import client from '../api/client';
import { formatDateTh } from '../utils/dateGroups';
import { ROLE_LABEL } from '../utils/roles';
import { formatDbDateTime } from '../utils/format';

// Manager page: who in this branch has read each release note shown after a deploy (GET /releases/report).
// Staff whose account was made after a note are not listed for it — they were never asked to read it.

const audienceText = (audience) => (audience === 'all' ? 'ทุกคน' : audience.map((r) => ROLE_LABEL[r] || r).join(', '));
// the database keeps UTC: shown in the viewer's own time
const timeText = (at) => formatDbDateTime(at);

export default function ReleaseReadReport() {
  const [releases, setReleases] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    client.get('/releases/report')
      .then((res) => { setReleases(res.data.releases || []); setError(''); })
      .catch((err) => setError(err.response?.data?.error || 'โหลดรายงานการอ่านประกาศไม่สำเร็จ'));
  }, []);

  return (
    <div className="dash-panel">
      <div className="dash-panel-title">ประกาศอัปเดตระบบ — ใครอ่านแล้ว</div>
      {error && <div className="error-message">{error}</div>}
      {!error && !releases && <div className="loading">กำลังโหลด...</div>}
      {releases && releases.length === 0 && <div className="empty-message">ยังไม่มีประกาศ</div>}
      {releases && releases.map((r, i) => {
        const total = r.read.length + r.unread.length;
        return (
          <details key={r.id} className="rr-item" open={i === 0}>
            <summary>
              <span className="rr-title">{r.title}</span>
              <span className="mg-muted">{formatDateTh(`${r.date}T00:00:00`)} · ส่งถึง: {audienceText(r.audience)}</span>
              <span className={`rr-score${r.unread.length > 0 ? ' rr-score-open' : ''}`}>
                อ่านแล้ว {r.read.length}/{total}
              </span>
            </summary>
            <div className="rr-group">
              <div className="mg-group-title">ยังไม่อ่าน <span className="mg-count">{r.unread.length}</span></div>
              {r.unread.length === 0
                ? <div className="mg-muted">อ่านครบทุกคนแล้ว</div>
                : (
                  <div className="rr-chips">
                    {r.unread.map((p) => <span key={p.id} className="rr-chip rr-chip-unread">{p.name} · {ROLE_LABEL[p.role] || p.role}</span>)}
                  </div>
                )}
            </div>
            {r.read.length > 0 && (
              <div className="rr-group">
                <div className="mg-group-title">อ่านแล้ว <span className="mg-count">{r.read.length}</span></div>
                {r.read.map((p) => (
                  <div key={p.id} className="mg-line">
                    <span>{p.name} · {ROLE_LABEL[p.role] || p.role}</span>
                    <span className="mg-muted">{timeText(p.acknowledged_at)}</span>
                  </div>
                ))}
              </div>
            )}
          </details>
        );
      })}
    </div>
  );
}
