import React, { useEffect, useMemo, useRef, useState } from 'react';
import client from '../api/client';
import { todayStr } from '../utils/format';
import { formatDateTh } from '../utils/dateGroups';
import { IMAGE_ACCEPT } from '../utils/resizeImage';
import {
  addPhotos, assignPhotosToJob, discardPhotos, readyPhotos, retryPhotos, usePhotoUploads,
} from '../utils/photoUploads';
import CarPhotoUploadTile from './CarPhotoUploadTile';
import ProvinceSelect from './ProvinceSelect';
import ComboInput from './ComboInput';
import TransmissionPicker from './TransmissionPicker';
import { ENGINE_OPTIONS } from '../utils/vehicleSpec';
import { FOUND_VIA_CHANNELS, foundViaLabel } from '../utils/foundViaChannels';
import { ValuablesSignDialog, ValuablesSignedView } from './ValuablesSignoff';
import { useAuth } from '../context/AuthContext';

// ยี่ห้อ/รุ่นรถ: ช่องค้นหา (ComboInput) — พิมพ์แล้วกรองจากสมุดรุ่นรถ ต้องเลือกยี่ห้อก่อนถึงจะกรอกรุ่น
// ได้ ถ้าหาไม่เจอพิมพ์เองได้ (รถรุ่นใหม่) ค่าที่พิมพ์เองจะเข้าสมุดแบบ "รอตรวจ" ต้องให้ dev อนุมัติ
// ก่อนร้านอื่นจะเห็น (ดู POST /vehicle-models)

/**
 * ฟอร์มเพิ่มคิวรับรถ — เปิดเป็น modal จากปุ่ม "+" ลอยที่หน้ารายการงานวันนี้
 * (JobBoardPage.jsx) แทนที่การเป็นหน้าแยก /checkin เดิม ให้กรอกข้อมูลลูกค้า/รถ
 * ครบในหน้าเดียวตามตัวอย่างที่เจ้าของร้านให้มา (คิว/วันที่/ชื่อ/เบอร์/ยี่ห้อ/รุ่น/
 * ทะเบียน/สี/เลขไมล์/อาการ) ยี่ห้อ-รุ่นที่พิมพ์ใหม่ (ไม่มีในแคตตาล็อก) จะถูกเพิ่ม
 * เข้า vehicle_models ให้อัตโนมัติตอนบันทึก เพื่อให้ครั้งหน้าเด้งเป็นตัวเลือกได้เลย
 *
 * เพิ่มได้ทีละหลายคัน (ปุ่ม "+ เพิ่มอีกคัน") — แต่ละคันมีฟอร์มของตัวเอง กดบันทึกครั้งเดียว
 * สร้างคิวทุกคันต่อเนื่องกัน ลูกค้าคนเดียวกัน (ชื่อ+เบอร์ตรงกัน) ใช้ลูกค้ารายเดียว ไม่สร้างซ้ำ
 */
// prefill: ใช้ตอนกด "สร้างคิว" จากใบเสนอราคาเดิมในหน้านัดหมาย (ลูกค้ามัดจำ/นัดวันไว้
// แล้ว วันนัดถึงแล้วมาทำจริง) — เติมข้อมูลลูกค้า/รถ/อาการจากใบเดิมให้ทันที ไม่ต้อง
// พิมพ์ใหม่ ยังแก้ไขได้ทุกช่องเหมือนโหมดปกติ ทะเบียนที่เติมมาตรงกับ vehicles ที่โหลด
// มาอยู่แล้ว (เป็นรถเดิม) ดังนั้น matchedVehicle ด้านล่างจะ resolve เจอเองตามปกติ
// โดยไม่ต้องเขียน branch แยก — quotation_id ต้องส่งต่อไปกับ POST /jobs ด้วยเพื่อผูก
// งานใหม่เข้ากับใบเสนอราคาเดิมตั้งแต่ตอนสร้าง (กันสร้างใบเสนอราคาซ้ำซ้อน)
// โหมด prefill เป็นคันเดียวเสมอ (ผูกกับใบเสนอราคาใบเดียว) จึงไม่มีปุ่มเพิ่มอีกคัน

let carKeySeq = 0;
function newCar(overrides = {}) {
  carKeySeq += 1;
  return {
    key: carKeySeq,
    plate: '', province: '', customerName: '', phone: '', brand: '', model: '', color: '',
    engine: '', transmission: '', year: '', mileage: '', symptom: '',
    // ids of the photos in utils/photoUploads.js, in the order shown (the first one is the cover)
    photos: [],
    // how the customer found the shop: required unless the customer already has one saved
    foundVia: '', foundViaNote: '',
    // ใบเสนอราคาเดิมที่ค้างของรถคันนี้ (ทุกใบ) + id ใบที่พนักงานเลือกดึงเข้าคิว
    openQuotations: [], pullInId: null,
    // valuables sign-off: { staff_name, staff_signature, customer_signature, note } once signed (required per car)
    valuables: null,
    ...overrides,
  };
}

// จับคู่รถจากทะเบียน + จังหวัด: ทะเบียนซ้ำกันได้ถ้าคนละจังหวัด
//   - กรอกจังหวัด → ต้องตรงจังหวัด หรือรถเดิมยังไม่เคยระบุจังหวัด (ถือว่าตรงทุกจังหวัดจนกว่าจะกรอก)
//   - ไม่กรอกจังหวัด → จับคู่ได้เมื่อมีรถทะเบียนนี้คันเดียวเท่านั้น (หลายคันต้องระบุจังหวัด)
function plateCandidates(vehicles, plate) {
  const upper = plate.trim().toUpperCase();
  return upper ? vehicles.filter((v) => (v.license_plate || '').trim().toUpperCase() === upper) : [];
}
function findVehicle(vehicles, plate, province) {
  const candidates = plateCandidates(vehicles, plate);
  const prov = (province || '').trim();
  if (prov) {
    return candidates.find((v) => (v.province || '').trim() === prov)
      || candidates.find((v) => !(v.province || '').trim())
      || null;
  }
  return candidates.length === 1 ? candidates[0] : null;
}

// the channel already saved for the car's customer (matched car or the quotation the form was opened from), if any
function knownChannel(matchedVehicle, prefill) {
  return matchedVehicle?.found_via || prefill?.found_via || '';
}

// ฟอร์มของรถหนึ่งคัน (controlled — state อยู่ที่ AddJobModal) มี effect ค้นข้อมูลรถเดิม/ใบเสนอราคาค้างของตัวเอง
function CarForm({
  car, index, total, vehicles, brands, prefill, onChange, onRemove,
  queueNo, onQueueNoChange, setError, staffName,
}) {
  const [models, setModels] = useState([]);
  const [signing, setSigning] = useState(false);
  const matchedVehicle = useMemo(() => findVehicle(vehicles, car.plate, car.province), [vehicles, car.plate, car.province]);
  const plateAmbiguous = !car.province.trim() && plateCandidates(vehicles, car.plate).length > 1;
  const savedChannel = knownChannel(matchedVehicle, prefill);
  // a model that is not in the book needs the year of the car (see POST /vehicle-models)
  const modelIsNew = !matchedVehicle && !(prefill && index === 0) && Boolean(car.brand.trim()) && Boolean(car.model.trim())
    && !models.some((m) => m.model === car.model.trim() || m.display_name === car.model.trim());

  useEffect(() => {
    if (!car.brand.trim()) { setModels([]); return; }
    client.get('/vehicle-models/models', { params: { brand: car.brand.trim() } }).then((res) => setModels(res.data.data || []));
  }, [car.brand]);

  // เจอทะเบียนเดิม — เติมข้อมูลลูกค้า/รถให้อัตโนมัติเหมือนเดิม (พนักงานยังแก้ต่อ
  // ได้ทุกช่อง เผื่อเปลี่ยนเบอร์/สี ฯลฯ) ไม่ทับค่าที่พิมพ์เองไปแล้วถ้าทะเบียนไม่ตรง
  useEffect(() => {
    if (!matchedVehicle) return;
    onChange({
      customerName: matchedVehicle.customer_name || '',
      phone: matchedVehicle.phone || '',
      brand: matchedVehicle.brand || '',
      model: matchedVehicle.model || '',
      color: matchedVehicle.color || '',
      year: matchedVehicle.year ? String(matchedVehicle.year) : '',
      engine: matchedVehicle.engine_size || '',
      transmission: matchedVehicle.transmission || '',
      ...(car.province.trim() ? {} : { province: matchedVehicle.province || '' }),
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [matchedVehicle]);

  // ใบเสนอราคาเดิมที่ยังเปิดอยู่ของรถคันนี้ (ไม่จำกัดวันที่ ต่างจากการจับคู่อัตโนมัติ
  // ตอนบันทึกที่จำกัดแค่วันเดียวกัน) — เจอทะเบียนแล้วเช็คว่ามีใบค้างไว้ไหม (เช่นคุยไว้
  // ทางไลน์เมื่อวาน มีรายการ/มัดจำอยู่แล้ว) ให้พนักงานเลือกดึงเข้ามาผูกกับคิววันนี้ได้
  // เอง แทนที่จะพึ่งการจับคู่อัตโนมัติ/พิมพ์ไลน์ซ้ำ (เคยเจอปัญหาไลน์ทับรายการเดิมมาแล้ว)
  useEffect(() => {
    onChange({ openQuotations: [], pullInId: null });
    if (!matchedVehicle) return;
    client.get(`/vehicles/${matchedVehicle.id}/open-quotations`)
      .then((res) => onChange({ openQuotations: res.data.data || [] }))
      .catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [matchedVehicle?.id]);

  // ถ่ายจากกล้อง (input capture="environment") หรือเลือกจากคลังรูปทีละหลายรูป ต่อท้ายรายการเดียวกัน
  // Each photo starts uploading right away, while the rest of the form is filled in (utils/photoUploads.js)
  const uploads = usePhotoUploads();
  const photos = car.photos.map((id) => uploads.find((item) => item.id === id)).filter(Boolean);
  const photosSent = photos.filter((item) => item.status === 'ready').length;
  const photosToSend = photos.filter((item) => item.status !== 'broken').length;
  const photoProblems = [...new Set(photos.map((item) => item.message).filter(Boolean))];

  function handleFilesSelected(e) {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    if (files.length === 0) return;
    const ids = addPhotos(files);
    onChange((prev) => ({ photos: [...prev.photos, ...ids] }));
  }

  function removePhoto(id) {
    discardPhotos([id]);
    onChange((prev) => ({ photos: prev.photos.filter((photoId) => photoId !== id) }));
  }

  // สลับตำแหน่งรูป — เลขที่โชว์บนรูปคือลำดับ (รูปที่ 1 คือรูปปกที่จะโชว์บนการ์ด
  // หน้ารายการงานวันนี้ ดู photo_thumb ที่ GET /jobs)
  function movePhoto(id, dir) {
    onChange((prev) => {
      const next = [...prev.photos];
      const from = next.indexOf(id);
      const to = from + dir;
      if (from < 0 || to < 0 || to >= next.length) return {};
      [next[from], next[to]] = [next[to], next[from]];
      return { photos: next };
    });
  }

  const idp = `ajm-${car.key}`;
  return (
    <section className="ajm-car">
      {total > 1 && (
        <div className="ajm-car-head">
          <strong>คันที่ {index + 1}</strong>
          {onRemove && (
            <button type="button" className="ajm-car-remove" onClick={onRemove}>✕ เอาคันนี้ออก</button>
          )}
        </div>
      )}

      {index === 0 && prefill && (
        <p style={{ margin: '0 0 12px', color: '#15803d', fontSize: 13 }}>
          ✅ เติมข้อมูลจากใบเสนอราคา {prefill.quotation_no} ให้แล้ว แก้ไขได้ตามจริง
        </p>
      )}

      {!prefill && car.openQuotations.length > 0 && (
        <div className="ajm-quote-pick">
          <p className="ajm-quote-pick-title">
            📋 รถคันนี้มีใบเสนอราคาเดิมค้างอยู่ {car.openQuotations.length} ใบ — เลือกใบที่จะดึงเข้าคิวนี้ (รายการเดิมจะติดมาด้วย ไม่ต้องพิมพ์ใหม่)
          </p>
          {/* a pulled-in bill makes the car a quotation job: the board no longer offers "ลูกค้าเก่าแก้งาน" */}
          <p className="ajm-quote-pick-note">
            ⚠️ ถ้าลูกค้าเก่ากลับมาแก้งาน ไม่ต้องเลือกใบไหน — ไปกด "ลูกค้าเก่าแก้งาน" ที่ขั้นตรวจเช็คแทน
          </p>
          {car.openQuotations.map((q) => (
            <label key={q.id} className={`ajm-quote-option${car.pullInId === q.id ? ' is-on' : ''}`}>
              <input
                type="radio" name={`pull-${car.key}`} checked={car.pullInId === q.id}
                onChange={() => onChange({
                  pullInId: q.id,
                  ...(!car.symptom.trim() && q.symptom ? { symptom: q.symptom } : {}),
                })}
              />
              <span>
                <strong>{q.quotation_no}</strong> · {formatDateTh(q.quotation_date)} · ฿{Number(q.total_amount).toLocaleString('th-TH')}
                {q.deposit_amount > 0 && ` (มัดจำ ฿${Number(q.deposit_amount).toLocaleString('th-TH')})`}
                {q.status === 'declined' && <em className="ajm-quote-tag"> ลูกค้าไม่ได้ทำ</em>}
                {q.status === 'scheduled' && <em className="ajm-quote-tag"> นัดหมายแล้ว</em>}
                {q.product_summary && <small>{q.product_summary}</small>}
              </span>
            </label>
          ))}
          <label className={`ajm-quote-option${car.pullInId === null ? ' is-on' : ''}`}>
            <input
              type="radio" name={`pull-${car.key}`} checked={car.pullInId === null}
              onChange={() => onChange({ pullInId: null })}
            />
            <span>ไม่ดึงใบเดิม (เริ่มคิวใหม่เปล่า ๆ)</span>
          </label>
        </div>
      )}

      {/* photos come first: they are sent while the rest of the form is filled in */}
      <h4 className="ajm-section">รูปรถ</h4>
      {photos.length > 0 && (
        <div className="job-photo-picker">
          {photos.map((item, idx) => (
            <CarPhotoUploadTile key={item.id} item={item} number={idx + 1}>
              <button type="button" aria-label="เลื่อนไปก่อนหน้า" onClick={() => movePhoto(item.id, -1)} disabled={idx === 0}>◀</button>
              <button type="button" aria-label="เอารูปออก" onClick={() => removePhoto(item.id)}>✕</button>
              <button type="button" aria-label="เลื่อนไปถัดไป" onClick={() => movePhoto(item.id, 1)} disabled={idx === photos.length - 1}>▶</button>
            </CarPhotoUploadTile>
          ))}
        </div>
      )}
      <div className="job-photo-add-row">
        <label className="btn job-photo-add-btn">
          📷 ถ่ายรูป
          <input type="file" accept={IMAGE_ACCEPT} capture="environment" multiple hidden onChange={handleFilesSelected} />
        </label>
        <label className="btn job-photo-add-btn">
          🖼️ เลือกรูป
          <input type="file" accept={IMAGE_ACCEPT} multiple hidden onChange={handleFilesSelected} />
        </label>
        {photos.some((item) => item.status === 'failed') && (
          <button type="button" onClick={() => retryPhotos(car.photos)}>ส่งรูปที่ไม่ผ่านใหม่</button>
        )}
      </div>
      {photosToSend > 0 && (
        <p className="ajm-hint" role="status">
          {photosSent === photosToSend
            ? `ส่งรูปครบแล้ว ${photosSent} รูป`
            : `ส่งรูปแล้ว ${photosSent}/${photosToSend} — กรอกข้อมูลต่อได้เลย ไม่ต้องรอ`}
        </p>
      )}
      {photoProblems.map((message) => <p key={message} className="error-text">{message}</p>)}

      <h4 className="ajm-section">ทะเบียนรถ</h4>
      <div className="ajm-field">
        <label>เลขทะเบียน</label>
        <input
          type="text" placeholder="เช่น กข1234" value={car.plate}
          onChange={(e) => onChange({ plate: e.target.value })} autoFocus={index === 0}
        />
      </div>
      <div className="ajm-field">
        <label>จังหวัด</label>
        <ProvinceSelect value={car.province} onChange={(province) => onChange({ province })} />
      </div>
      {matchedVehicle && (
        <p className="ajm-note ajm-note-ok">✅ พบรถเดิม — เติมข้อมูลให้แล้ว แก้ไขได้ตามจริง</p>
      )}
      {plateAmbiguous && (
        <p className="ajm-note ajm-note-warn">
          ⚠️ มีรถทะเบียนนี้หลายคัน (คนละจังหวัด) — เลือกจังหวัดเพื่อให้ระบบหารถเดิมให้
        </p>
      )}

      <h4 className="ajm-section">ลูกค้า</h4>
      <div className="ajm-grid-2">
        <div className="ajm-field">
          <label>ชื่อลูกค้า</label>
          <input type="text" value={car.customerName} onChange={(e) => onChange({ customerName: e.target.value })} />
        </div>
        <div className="ajm-field">
          <label>เบอร์โทรศัพท์</label>
          <input type="text" inputMode="tel" value={car.phone} onChange={(e) => onChange({ phone: e.target.value })} />
        </div>
      </div>

      <div className="ajm-field">
        <label>ลูกค้าเจอเราจากช่องทางไหน {!savedChannel && <span style={{ color: '#b91c1c' }}>* จำเป็น</span>}</label>
        {savedChannel ? (
          <p className="ajm-note ajm-note-ok">{foundViaLabel(savedChannel)} (บันทึกไว้แล้ว)</p>
        ) : (
          <>
            <select value={car.foundVia} onChange={(e) => onChange({ foundVia: e.target.value })} required>
              <option value="">-- เลือกช่องทาง --</option>
              {FOUND_VIA_CHANNELS.map((c) => <option key={c.value} value={c.value}>{c.icon} {c.label}</option>)}
            </select>
            {car.foundVia === 'other' && (
              <input type="text" placeholder="ระบุช่องทาง" value={car.foundViaNote} onChange={(e) => onChange({ foundViaNote: e.target.value })} required />
            )}
          </>
        )}
      </div>

      <h4 className="ajm-section">ข้อมูลรถ</h4>
      <div className="ajm-grid-2">
        <div className="ajm-field">
          <label>ยี่ห้อรถ</label>
          <ComboInput
            value={car.brand}
            options={brands.map((b) => ({ value: b }))}
            placeholder="พิมพ์ค้นหายี่ห้อ"
            onChange={(brand) => onChange(brand.trim().toLowerCase() === car.brand.trim().toLowerCase() ? { brand } : { brand, model: '' })}
          />
        </div>
        <div className="ajm-field">
          <label>รุ่นรถ</label>
          <ComboInput
            value={car.model}
            options={models.map((m) => ({ value: m.display_name, hint: m.hint, pending: m.pending }))}
            disabled={!car.brand.trim()}
            placeholder={car.brand.trim() ? 'พิมพ์ค้นหารุ่นรถ' : 'เลือกยี่ห้อก่อน'}
            onChange={(model) => onChange({ model })}
          />
        </div>
        <div className="ajm-field">
          <label>สีรถ</label>
          <input type="text" value={car.color} onChange={(e) => onChange({ color: e.target.value })} />
        </div>
        <div className="ajm-field">
          <label>ปีรถ {modelIsNew ? <span style={{ color: '#b91c1c' }}>* จำเป็น เพราะเป็นรุ่นใหม่</span> : <small>(ไม่บังคับ)</small>}</label>
          <input type="number" min="1990" max="2100" placeholder="เช่น 2015" value={car.year} onChange={(e) => onChange({ year: e.target.value })} />
        </div>
        <div className="ajm-field">
          <label>เครื่อง <small>(ไม่บังคับ)</small></label>
          <ComboInput
            value={car.engine}
            options={ENGINE_OPTIONS}
            placeholder="เช่น 1.5, 1.8, 2.0"
            maxLength={20}
            onChange={(engine) => onChange({ engine })}
          />
        </div>
        <div className="ajm-field">
          <label>เกียร์ <small>(ไม่บังคับ)</small></label>
          <TransmissionPicker value={car.transmission} onChange={(transmission) => onChange({ transmission })} />
        </div>
        <div className="ajm-field">
          <label>เลขไมล์</label>
          <input type="number" min="0" value={car.mileage} onChange={(e) => onChange({ mileage: e.target.value })} />
        </div>
        {index === 0 ? (
          <div className="ajm-field">
            <label>เลขคิว</label>
            <input type="text" value={queueNo} onChange={(e) => onQueueNoChange(e.target.value)} />
          </div>
        ) : (
          <div className="ajm-field">
            <label>เลขคิว</label>
            <p className="ajm-queue-auto">รันต่อจากคันก่อนหน้าอัตโนมัติ</p>
          </div>
        )}
      </div>
      <p className="ajm-hint">ปีรถช่วยให้ระบบจับคู่อะไหล่ตามรุ่นได้แม่นขึ้น</p>

      <h4 className="ajm-section">อาการ</h4>
      <div className="ajm-field">
        <label>อาการ</label>
        <textarea rows={3} value={car.symptom} onChange={(e) => onChange({ symptom: e.target.value })} />
      </div>

      {/* required for every car: saved with the new job (POST /jobs valuables) */}
      <h4 className="ajm-section">เซ็นนำของมีค่าออกจากรถ <span className="ajm-required">*</span></h4>
      {car.valuables ? (
        <div className="ajm-valuables-done">
          <span className="vs-badge vs-badge-done">✅ เซ็นครบแล้ว</span>
          <ValuablesSignedView
            staffName={car.valuables.staff_name}
            staffSignature={car.valuables.staff_signature}
            customerSignature={car.valuables.customer_signature}
          />
          {car.valuables.note && <p className="ajm-hint">หมายเหตุ: {car.valuables.note}</p>}
          <button type="button" onClick={() => setSigning(true)}>เซ็นใหม่</button>
        </div>
      ) : (
        <>
          <p className="ajm-hint">ตรวจภายในรถกับลูกค้า ให้ลูกค้าเอาของมีค่าออก แล้วพนักงานเซ็นก่อน ตามด้วยลูกค้า</p>
          <button type="button" className="btn-primary ajm-valuables-btn" onClick={() => setSigning(true)}>
            เซ็นยืนยันนำทรัพย์สินออกจากรถ
          </button>
        </>
      )}
      {signing && (
        <ValuablesSignDialog
          defaultStaffName={car.valuables?.staff_name || staffName}
          defaultNote={car.valuables?.note || ''}
          subtitle={[total > 1 ? `คันที่ ${index + 1}` : '', car.plate.trim().toUpperCase()].filter(Boolean).join(' ')}
          onDone={(value) => { onChange({ valuables: value }); setSigning(false); setError(''); }}
          onClose={() => setSigning(false)}
        />
      )}
    </section>
  );
}

export default function AddJobModal({ onClose, onCreated, prefill = null }) {
  const { user } = useAuth();
  const [vehicles, setVehicles] = useState([]);
  const [brands, setBrands] = useState([]);
  const [loadingVehicles, setLoadingVehicles] = useState(true);
  const [queueNo, setQueueNo] = useState('');
  const [cars, setCars] = useState(() => [newCar({
    plate: prefill?.license_plate || '',
    province: prefill?.province || '',
    customerName: prefill?.customer_name || '',
    phone: prefill?.phone || '',
    brand: prefill?.brand || '',
    model: prefill?.model || '',
    color: prefill?.color || '',
    year: prefill?.year ? String(prefill.year) : '',
    mileage: prefill?.mileage ? String(prefill.mileage) : '',
    symptom: prefill?.symptom || '',
  })]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  // id งานแรกที่สร้างสำเร็จแล้วในรอบที่บางคันผิดพลาด — ปิดฟอร์มแล้วต้องรีเฟรชรายการด้วย
  const [partialJobId, setPartialJobId] = useState(null);

  useEffect(() => {
    client.get('/vehicles').then((res) => setVehicles(res.data.data || [])).finally(() => setLoadingVehicles(false));
    client.get('/vehicle-models/brands').then((res) => setBrands(res.data.data || []));
    client.get('/jobs/next-queue-no').then((res) => setQueueNo(res.data.queue_no || ''));
  }, []);

  // patch: the changed fields, or a function of the car that returns them
  const updateCar = (key, patch) => {
    setCars((prev) => prev.map((c) => (c.key === key ? { ...c, ...(typeof patch === 'function' ? patch(c) : patch) } : c)));
  };

  // form closed: photos of the cars not added are dropped (the ones of an added car keep going)
  const carsRef = useRef(cars);
  carsRef.current = cars;
  const savedCarKeys = useRef(new Set());
  useEffect(() => () => {
    discardPhotos(carsRef.current.filter((c) => !savedCarKeys.current.has(c.key)).flatMap((c) => c.photos));
  }, []);

  // คันถัดไปเติมชื่อ/เบอร์ลูกค้าจากคันก่อนหน้าให้ (เจ้าของมักพามาหลายคัน) แก้ได้ทุกช่อง
  const addCar = () => {
    setCars((prev) => {
      const last = prev[prev.length - 1];
      return [...prev, newCar({ customerName: last.customerName, phone: last.phone, foundVia: last.foundVia, foundViaNote: last.foundViaNote })];
    });
  };

  const removeCar = (key) => {
    discardPhotos(cars.find((c) => c.key === key)?.photos || []);
    setCars((prev) => prev.filter((c) => c.key !== key));
  };

  const isSavedCar = (car, isFirst) => Boolean(findVehicle(vehicles, car.plate, car.province))
    || Boolean(isFirst && prefill && car.plate.trim().toUpperCase() === (prefill.license_plate || '').trim().toUpperCase());

  // false only when the book answered and does not list this model (a failed lookup must not block the queue)
  async function modelInBook(brand, model) {
    if (!brands.includes(brand)) return false;
    const res = await client.get('/vehicle-models/models', { params: { brand } }).catch(() => null);
    return res ? (res.data.data || []).some((m) => m.model === model || m.display_name === model) : true;
  }

  // สร้างลูกค้า/รถ (ถ้ายังไม่มี) แล้วสร้างคิวของรถหนึ่งคัน — คืน id ของงานที่สร้าง
  // customerCache: ลูกค้าที่สร้างไปแล้วในรอบเดียวกัน (ชื่อ+เบอร์ตรงกัน) ใช้ซ้ำ ไม่สร้างลูกค้าซ้ำ
  async function createOneJob(car, isFirst, customerCache) {
    const plateUpper = car.plate.trim().toUpperCase();
    const province = car.province.trim();
    const matchedVehicle = findVehicle(vehicles, car.plate, car.province);
    // ยังไม่มี matchedVehicle (เช่น /vehicles ยังโหลดไม่เสร็จตอนกดบันทึกเร็วมาก)
    // แต่ทะเบียนยังตรงกับที่ prefill มา — ใช้ id จาก prefill ไปก่อนได้เลย เพราะเป็น
    // รถ/ลูกค้าเดิมของใบเสนอราคานั้นอยู่แล้วแน่นอน
    const prefillStillMatches = isFirst && prefill && plateUpper === (prefill.license_plate || '').trim().toUpperCase();
    let vehicleId = matchedVehicle?.id || (prefillStillMatches ? prefill.vehicle_id : undefined);
    let customerId = matchedVehicle?.customer_id || (prefillStillMatches ? prefill.customer_id : undefined);
    const hadVehicle = !!vehicleId;
    const name = car.customerName.trim();
    const phone = car.phone.trim();

    if (!vehicleId) {
      const cacheKey = `${name}|${phone}`;
      if (customerCache.has(cacheKey)) {
        customerId = customerCache.get(cacheKey);
      } else {
        const custRes = await client.post('/customers', { customer_name: name, phone });
        customerId = custRes.data.data.id;
        customerCache.set(cacheKey, customerId);
      }

      // ยี่ห้อ/รุ่นที่พิมพ์มาไม่มีในแคตตาล็อก — เพิ่มเข้าไปเลย (ไม่บล็อกถ้าพลาด
      // ยังสร้างรถ/รับเข้าคิวต่อได้ปกติ แค่ครั้งหน้าจะไม่เด้งเป็นตัวเลือกให้)
      const brand = car.brand.trim();
      const model = car.model.trim();
      if (!(await modelInBook(brand, model))) {
        await client.post('/vehicle-models', { brand, model, year: Number(car.year) }).catch(() => {});
      }

      const vehRes = await client.post('/vehicles', {
        customer_id: customerId, brand, model,
        color: car.color.trim(), license_plate: plateUpper, province, mileage: Number(car.mileage) || 0,
        year: Number(car.year) || null, engine_size: car.engine.trim(), transmission: car.transmission,
      });
      vehicleId = vehRes.data.data.id;
    } else if (matchedVehicle && (
      (province && !(matchedVehicle.province || '').trim())
      || car.engine.trim() !== (matchedVehicle.engine_size || '')
      || car.transmission !== (matchedVehicle.transmission || '')
    )) {
      // a car already on file: its province (when it had none), engine size and gearbox typed here are saved on it;
      // every other field keeps the car's own value
      await client.put(`/vehicles/${matchedVehicle.id}`, {
        brand: matchedVehicle.brand, model: matchedVehicle.model, color: matchedVehicle.color,
        license_plate: matchedVehicle.license_plate, mileage: matchedVehicle.mileage, year: matchedVehicle.year,
        province: (matchedVehicle.province || '').trim() || province,
        engine_size: car.engine.trim(), transmission: car.transmission,
      }).catch(() => {});
    }
    const savedPhone = ((matchedVehicle ? matchedVehicle.phone : prefill?.phone) || '').trim();
    if (hadVehicle && (name !== (matchedVehicle?.customer_name ?? prefill?.customer_name) || phone !== savedPhone)) {
      // แก้ชื่อหรือเบอร์ลูกค้าตรงนี้ก่อนบันทึก (พิมพ์ทับค่าที่เติมมาให้อัตโนมัติ) — อัปเดต
      // ลูกค้าเดิมไปด้วยเลย กันข้อมูลไม่ตรงกันระหว่างตารางลูกค้ากับที่กรอกจริง
      await client.put(`/customers/${customerId}`, { customer_name: name, phone }).catch(() => {});
    }

    // photos already sent go with the job; the ones still on their way follow by themselves
    const sentPhotos = readyPhotos(car.photos);
    const res = await client.post('/jobs', {
      vehicle_id: vehicleId,
      customer_id: customerId,
      // คันแรกใช้เลขคิวที่เห็นในฟอร์ม คันถัดไปไม่ส่ง — เซิร์ฟเวอร์รันเลขถัดไปที่ว่างให้เอง
      queue_no: isFirst ? queueNo : undefined,
      mileage_in: Number(car.mileage) || null,
      symptom: car.symptom.trim(),
      photos: sentPhotos,
      quotation_id: car.pullInId || (isFirst ? prefill?.quotation_id || null : null),
      valuables: car.valuables,
      ...(knownChannel(matchedVehicle, prefill) ? {} : { found_via: car.foundVia, found_via_note: car.foundViaNote.trim() }),
    });
    savedCarKeys.current.add(car.key);
    assignPhotosToJob(res.data.id, car.photos, sentPhotos, res.data.missing_photos);
    return res.data.id;
  }

  async function handleSubmit(e) {
    e.preventDefault();
    setError('');

    // ตรวจทุกคันก่อนสร้างจริง — ผิดคันไหนแจ้งเลขคันนั้นและยังไม่สร้างอะไรเลย
    const seenPlates = new Set();
    for (let i = 0; i < cars.length; i += 1) {
      const c = cars[i];
      const label = cars.length > 1 ? `คันที่ ${i + 1}: ` : '';
      const plate = `${c.plate.trim().toUpperCase()}|${c.province.trim()}`;
      if (!c.customerName.trim()) return setError(`${label}กรุณากรอกชื่อลูกค้า`);
      if (!c.plate.trim()) return setError(`${label}กรุณากรอกทะเบียนรถ`);
      if (seenPlates.has(plate)) return setError(`${label}ทะเบียน ${c.plate.trim().toUpperCase()} ซ้ำกับคันก่อนหน้าในรอบนี้`);
      seenPlates.add(plate);
      if (!c.brand.trim() || !c.model.trim()) return setError(`${label}กรุณากรอกยี่ห้อและรุ่นรถ`);
      if (!Number(c.year) && !isSavedCar(c, i === 0) && !(await modelInBook(c.brand.trim(), c.model.trim()))) {
        return setError(`${label}รุ่น ${c.model.trim()} ไม่มีในรายการ กรุณากรอกปีรถ`);
      }
      if (!knownChannel(findVehicle(vehicles, c.plate, c.province), i === 0 ? prefill : null)) {
        if (!c.foundVia) return setError(`${label}กรุณาเลือกช่องทางที่ลูกค้าเจอเรา`);
        if (c.foundVia === 'other' && !c.foundViaNote.trim()) return setError(`${label}กรุณาระบุช่องทางที่ลูกค้าเจอเรา`);
      }
      if (!c.valuables) return setError(`${label}กรุณาให้พนักงานและลูกค้าเซ็นนำของมีค่าออกจากรถก่อน`);
    }

    setSubmitting(true);
    const customerCache = new Map();
    const createdKeys = [];
    let firstJobId = null;
    try {
      for (let i = 0; i < cars.length; i += 1) {
        const jobId = await createOneJob(cars[i], i === 0, customerCache);
        if (firstJobId === null) firstJobId = jobId;
        createdKeys.push(cars[i].key);
      }
      onCreated(firstJobId);
    } catch (err) {
      const msg = err.response?.data?.error || 'เพิ่มคิวไม่สำเร็จ';
      if (createdKeys.length > 0) {
        // เอาคันที่สร้างสำเร็จแล้วออกจากฟอร์ม กันกดบันทึกซ้ำแล้วได้คิวซ้ำ
        setCars((prev) => prev.filter((c) => !createdKeys.includes(c.key)));
        setError(`สร้างคิวสำเร็จแล้ว ${createdKeys.length} คัน แต่คันถัดไปผิดพลาด: ${msg} (คันที่สร้างแล้วถูกเอาออกจากฟอร์มแล้ว แก้แล้วกดบันทึกอีกครั้ง)`);
        setPartialJobId(firstJobId);
      } else {
        setError(msg);
      }
    } finally {
      setSubmitting(false);
    }
  }

  const multi = cars.length > 1;
  // ปิดฟอร์มหลังสร้างได้บางคันแล้ว → ใช้ onCreated เพื่อรีเฟรชรายการงาน (ซึ่งปิดฟอร์มให้ด้วย)
  const handleClose = () => (partialJobId !== null ? onCreated(partialJobId) : onClose());
  return (
    <div className="modal-backdrop" onClick={handleClose}>
      <div className="modal-card" style={{ maxWidth: multi ? 560 : 480 }} onClick={(e) => e.stopPropagation()}>
        <h3 className="modal-title">{prefill ? '+ สร้างคิวจากใบเสนอราคาเดิม' : '+ เพิ่มคิวรับรถ'}</h3>
        <p style={{ marginBottom: 12, color: '#6b7280', fontSize: 14 }}>
          {multi ? `${cars.length} คัน — ` : ''}คิว {queueNo || '-'}{multi ? ' เป็นต้นไป' : ''} — {formatDateTh(todayStr())}
        </p>

        <form onSubmit={handleSubmit} className="modal-form">
          {cars.map((car, idx) => (
            <CarForm
              key={car.key}
              car={car}
              index={idx}
              total={cars.length}
              vehicles={vehicles}
              brands={brands}
              prefill={prefill}
              onChange={(patch) => updateCar(car.key, patch)}
              onRemove={cars.length > 1 ? () => removeCar(car.key) : null}
              queueNo={queueNo}
              onQueueNoChange={setQueueNo}
              setError={setError}
              staffName={user?.full_name || user?.username || ''}
            />
          ))}

          {!prefill && (
            <button type="button" className="ajm-add-car" onClick={addCar} disabled={submitting}>
              + เพิ่มอีกคัน
            </button>
          )}

          {error && <p className="error-text">{error}</p>}

          <div className="modal-actions">
            <button type="submit" className="btn-primary" disabled={submitting || loadingVehicles}>
              {submitting ? 'กำลังบันทึก...' : (multi ? `เพิ่มคิว ${cars.length} คัน` : 'เพิ่มคิว')}
            </button>
            <button type="button" onClick={handleClose} disabled={submitting}>{partialJobId !== null ? "ปิด" : "ยกเลิก"}</button>
          </div>
        </form>
      </div>
    </div>
  );
}
