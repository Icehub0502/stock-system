import React from 'react';
import { useDocHeader } from '../hooks/useDocHeader';
import { partImageForItem } from '../utils/partImages';
import { vehicleSpecText } from '../utils/vehicleSpec';

// ใบแจ้งซ่อมแบบใหม่ — ให้หน้าตาเหมือนใบแจ้งซ่อมกระดาษแบบเดิม (checklist ตัวใหญ่
// ติ๊ก ✓ ไม่ใช่ตารางใบเสร็จ/ใบเสนอราคา) แต่รายการมาจากใบเสนอราคาที่เลือกไว้แล้ว
// โดยตรง ไม่ต้องติ๊กเลือกซ้ำเอง (ต่างจาก RepairNoticePrintTemplate.jsx เดิมที่เป็น
// checklist 9 หมวดตายตัว)
//
// Each row shows a small line drawing of the part (owner's request, Dec 2026) so
// technicians see at a glance which piece to replace. The picture is the part
// type a manager chose for the item (part_type), else guessed from the item
// name by utils/partImages.js; rows it cannot name (labour,
// alignment, pieces with no drawing) keep the picture cell empty. Drawings are
// black-and-white line art from public/part-thumbs/ so a mono printer is fine.
// RepairWorksheetPrintModal waits for them to load before printing.
//
// Still no shared classes with .rnf-* of the old form (see styles/receipt.css),
// so tweaks here cannot change the old form by accident. .doc-page is the
// common A4 wrapper used by every document in the system.
const ITEMS_PER_PAGE = 10;

function formatThaiDate(dateInput) {
  if (!dateInput) return '-';
  const d = new Date(dateInput);
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const yyyy = d.getFullYear() + 543;
  return `${dd}/${mm}/${yyyy}`;
}

function chunkItems(items, size) {
  if (items.length === 0) return [[]];
  const pages = [];
  for (let i = 0; i < items.length; i += size) {
    pages.push(items.slice(i, i + size));
  }
  return pages;
}

// header: optional override (the settings page previews unsaved changes); branch_text is the branch code (SPK, PKS)
export default function RepairWorksheetPrintTemplate({ data, header: headerOverride }) {
  const saved = useDocHeader('repair_notice').header;
  const branchCode = (headerOverride || saved).branch_text;
  if (!data) return null;

  const {
    job_no, queue_no, date, symptom,
    vehicle = {},
  } = data;
  const items = data.items || [];

  const pages = chunkItems(items, ITEMS_PER_PAGE);

  return (
    <div className="doc-print-wrap" id="repair-worksheet-print-area">
      {pages.map((pageItems, pageIndex) => {
        const startNo = pageIndex * ITEMS_PER_PAGE;
        return (
          <div className="doc-page rw-page" key={pageIndex}>
            <div className="rw-header">
              <div className="rw-spk">
                <div className="rw-spk-label">{branchCode}</div>
                {data.warranty_no && <div className="rw-spk-no">{data.warranty_no}</div>}
              </div>

              <div className="rw-title">
                <div className="rw-brand">
                  <span className="rw-champ">Champ</span><span className="rw-power">power</span><span className="rw-spktext">{branchCode}</span>
                </div>
                <div className="rw-doctitle">ใบแจ้งซ่อม / รายการซ่อม</div>
                <div className="rw-plate">
                  {[vehicle.brand, vehicle.model, vehicle.color].filter(Boolean).join(' ')}
                  {vehicleSpecText(vehicle) && ` · ${vehicleSpecText(vehicle)}`}
                  {' '}· ทะเบียน <strong>{vehicle.license_plate || '____________'}</strong>
                </div>
              </div>

              <div className="rw-queue">
                <div className="rw-queue-label">เลขที่คิว</div>
                <div className="rw-queue-value">{queue_no || '—'}</div>
              </div>
            </div>

            {symptom && <div className="rw-symptom"><b>อาการที่แจ้ง :</b> {symptom}</div>}

            <table className="rw-table">
              <tbody>
                {pageItems.map((it, idx) => {
                  const imgSrc = partImageForItem(it.product_name, it.part_type);
                  return (
                    <tr key={startNo + idx}>
                      <td className="rw-num"><span>{startNo + idx + 1}</span></td>
                      <td className="rw-img">
                        {imgSrc && <img src={imgSrc} alt={it.product_name} loading="eager" />}
                      </td>
                      <td className="rw-part">
                        {it.product_name}
                        {it.quantity > 1 && <span className="rw-qty"> x{it.quantity}</span>}
                      </td>
                      <td className="rw-ans"><span className="rw-box rw-box-on">✓</span></td>
                    </tr>
                  );
                })}
                {Array.from({ length: ITEMS_PER_PAGE - pageItems.length }).map((_, idx) => (
                  <tr key={`blank-${idx}`} className="rw-row-blank">
                    <td className="rw-num">&nbsp;</td>
                    <td className="rw-img" />
                    <td className="rw-part">&nbsp;</td>
                    <td className="rw-ans"><span className="rw-box" /></td>
                  </tr>
                ))}
              </tbody>
            </table>

            <div className="rw-footer">
              <div>ตรวจเช็คโดย <span className="rw-fill" /></div>
              <div>ซ่อมโดย <span className="rw-fill" /></div>
              <div>วันที่ <span className="rw-fill">{formatThaiDate(date)}</span></div>
            </div>
            <div className="rw-code">{job_no || ''}</div>
          </div>
        );
      })}
    </div>
  );
}
