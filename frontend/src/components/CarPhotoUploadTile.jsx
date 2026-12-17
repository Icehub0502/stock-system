import React from 'react';

const STATUS_TEXT = {
  waiting: 'รอ', preparing: 'กำลังย่อ', prepared: 'รอส่ง', retrying: 'ส่งใหม่...', failed: 'ส่งไม่ผ่าน', broken: 'เปิดไม่ได้',
};

// One car photo that is being sent (utils/photoUploads.js): its picture, where it is, and the buttons given as children
export default function CarPhotoUploadTile({ item, number, children }) {
  const uploading = item.status === 'uploading';
  const problem = item.status === 'failed' || item.status === 'broken';
  const label = uploading ? `${Math.round(item.progress * 100)}%` : STATUS_TEXT[item.status];
  return (
    <div className={`job-photo-thumb${problem ? ' job-photo-thumb--problem' : ''}`}>
      {number && <span className="job-photo-num">{number}</span>}
      {item.preview ? <img src={item.preview} alt="" /> : <div className="job-photo-blank" />}
      {item.status === 'ready' && <span className="job-photo-ok" role="img" aria-label="ส่งแล้ว">✓</span>}
      {label && <span className="job-photo-state">{label}</span>}
      {uploading && <span className="job-photo-progress" style={{ width: `${item.progress * 100}%` }} />}
      {children && <div className="job-photo-thumb-actions">{children}</div>}
    </div>
  );
}
