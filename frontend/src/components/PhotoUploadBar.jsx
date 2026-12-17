import React from 'react';
import { usePhotoUploads, attachedCount, retryPhotos, discardPhotos } from '../utils/photoUploads';

// Photos of cars already in the queue that are still being sent. Shown on every page, because closing the app stops them.
export default function PhotoUploadBar() {
  const pending = usePhotoUploads().filter((item) => item.jobId);
  if (pending.length === 0) return null;
  const stuck = pending.filter((item) => item.status === 'failed' || item.status === 'broken');
  const done = attachedCount();
  const total = done + pending.length;
  const sent = done + pending.reduce((sum, item) => sum + item.progress, 0); // half-sent photos move the bar too

  if (stuck.length === pending.length) {
    const ids = stuck.map((item) => item.id);
    const canRetry = stuck.some((item) => item.status === 'failed');
    return (
      <div className="photo-upload-bar photo-upload-bar--problem" role="alert">
        <span>รูปรถ {stuck.length} รูปส่งไม่ผ่าน — {stuck[0].message}</span>
        <span className="photo-upload-bar-actions">
          {canRetry && <button type="button" onClick={() => retryPhotos(ids)}>ส่งใหม่</button>}
          <button type="button" onClick={() => {
            if (!canRetry || window.confirm(`ไม่ส่งรูปรถ ${stuck.length} รูปนี้แล้วใช่ไหม? รูปจะไม่เข้างาน`)) discardPhotos(ids);
          }}>ไม่ส่งแล้ว</button>
        </span>
      </div>
    );
  }
  return (
    <div className="photo-upload-bar" role="status">
      <span>กำลังส่งรูปรถ {done}/{total} — อย่าเพิ่งปิดแอป</span>
      <span className="photo-upload-bar-track"><span style={{ width: `${(sent / total) * 100}%` }} /></span>
    </div>
  );
}
