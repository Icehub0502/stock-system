import React from 'react';
import { NO_PICTURE, PART_IMAGE_KEYS, partImageKey, partTypeImage } from '../utils/partImages';

// The part picture an item prints with on the repair worksheet (service_items.part_type). '' = guess from the name,
// NO_PICTURE = none, else one of the drawings in public/part-thumbs/. Used on the sale / service items page.
const SORTED_KEYS = [...PART_IMAGE_KEYS].sort((a, b) => a.localeCompare(b, 'th'));

// small picture + what it is; "(เดาจากชื่อ)" when nobody chose one
export function PartTypeThumb({ partType, productName }) {
  if (partType === NO_PICTURE) return <span className="pts-muted">ไม่ใส่รูป</span>;
  const key = partType || partImageKey(productName);
  if (!key) return <span className="pts-muted">-</span>;
  return (
    <span className="pts-thumb">
      <img src={partTypeImage(key)} alt={key} loading="lazy" />
      <span>{key}{!partType && <span className="pts-muted"> (เดาจากชื่อ)</span>}</span>
    </span>
  );
}

export default function PartTypeSelect({ id, value, productName, onChange }) {
  const guess = partImageKey(productName);
  return (
    <div className="pts">
      <select id={id} value={value || ''} onChange={(e) => onChange(e.target.value)}>
        <option value="">เดาจากชื่อ{guess ? ` (ตอนนี้: ${guess})` : ' (ตอนนี้: ไม่มีรูป)'}</option>
        <option value={NO_PICTURE}>ไม่ใส่รูป</option>
        <optgroup label="รูปอะไหล่">
          {SORTED_KEYS.map((key) => <option key={key} value={key}>{key}</option>)}
        </optgroup>
      </select>
      <PartTypeThumb partType={value || null} productName={productName} />
    </div>
  );
}
