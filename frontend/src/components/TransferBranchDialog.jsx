import React, { useState } from 'react';
import { plateWithProvince } from '../utils/thaiProvinces';

// Pick the branch a booked car goes to (หน้านัดหมาย → "โอนสาขา"). The parent does the request; this only
// collects the choice and shows what will happen, so staff know the old quotation stays here as history.
export default function TransferBranchDialog({ quotation, branches, loading, onConfirm, onCancel }) {
  const [shopId, setShopId] = useState(branches.length === 1 ? branches[0].id : null);
  const car = [quotation.brand || quotation.car_brand, quotation.model || quotation.car_model].filter(Boolean).join(' ');
  const plate = plateWithProvince(quotation.license_plate, quotation.province);

  return (
    <div className="modal-backdrop" onClick={loading ? undefined : onCancel}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()} role="dialog" aria-labelledby="tb-title">
        <div className="modal-header">
          <h3 id="tb-title">โอนนัดไปสาขาอื่น</h3>
          <button className="btn-close" type="button" onClick={onCancel} disabled={loading} aria-label="ปิด">✕</button>
        </div>
        <div className="modal-body">
          <p>
            <strong>{quotation.quotation_no}</strong> · {quotation.customer_name}
            {(car || plate) && <> · {[car, plate].filter(Boolean).join(' ')}</>}
          </p>
          <fieldset className="tb-branches">
            <legend>โอนไปสาขา</legend>
            {branches.map((b) => (
              <label key={b.id} className={`tb-branch ${shopId === b.id ? 'is-selected' : ''}`}>
                <input type="radio" name="tb-branch" value={b.id} checked={shopId === b.id} onChange={() => setShopId(b.id)} />
                {b.name}
              </label>
            ))}
          </fieldset>
          <ul className="tb-notes">
            <li>สาขาที่เลือกจะได้ใบเสนอราคาใหม่ พร้อมรายการ วันเวลานัด และยอดมัดจำเดิม</li>
            <li>ใบนี้จะหายจากหน้านัดหมายของสาขานี้ แต่ยังเก็บไว้ในรายการใบเสนอราคาเป็นประวัติ</li>
            {Number(quotation.deposit_amount) > 0 && (
              <li>มัดจำ ฿{Number(quotation.deposit_amount).toFixed(2)} รับไว้ที่สาขานี้ — ใบใหม่จะบอกไว้ให้</li>
            )}
          </ul>
        </div>
        <div className="modal-actions">
          <button type="button" className="btn btn-secondary" onClick={onCancel} disabled={loading}>ยกเลิก</button>
          <button type="button" className="btn btn-primary" onClick={() => onConfirm(shopId)} disabled={loading || !shopId}>
            {loading ? 'กำลังโอน...' : 'ยืนยันโอนสาขา'}
          </button>
        </div>
      </div>
    </div>
  );
}
