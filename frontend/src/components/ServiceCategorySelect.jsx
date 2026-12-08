import { MAIN_SERVICE_CATEGORIES, SECONDARY_SERVICE_CATEGORIES, SERVICE_CATEGORIES } from '../utils/serviceCategories';

// Category of a sale / service item: only the standard categories can be chosen (the API refuses others).
// An item saved before the list existed may still carry an old category: it is shown, but cannot be kept.
export default function ServiceCategorySelect({ value, onChange, id, required = false }) {
  const isOld = Boolean(value) && !SERVICE_CATEGORIES.includes(value);
  return (
    <select id={id} value={value || ''} required={required} onChange={(e) => onChange(e.target.value)}>
      <option value="">— เลือกหมวด —</option>
      {isOld && <option value={value} disabled>{value} (หมวดเดิม — กรุณาเลือกใหม่)</option>}
      <optgroup label="หมวดหลัก">
        {MAIN_SERVICE_CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}
      </optgroup>
      <optgroup label="หมวดอื่น">
        {SECONDARY_SERVICE_CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}
      </optgroup>
    </select>
  );
}
