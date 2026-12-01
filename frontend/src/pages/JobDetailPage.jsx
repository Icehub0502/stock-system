import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useParams, useNavigate, Link } from 'react-router-dom';
import client from '../api/client';
import { plateWithProvince } from '../utils/thaiProvinces';
import ProvinceSelect from '../components/ProvinceSelect';
import ComboInput from '../components/ComboInput';
import { jobStatusDef, MAIN_PATH } from '../utils/jobStatus';
import { formatDbDateTime, formatMoney, todayStr } from '../utils/format';
import { resizePhotos, resizeFullPhotos, describePhotoFailures, IMAGE_ACCEPT } from '../utils/resizeImage';
import DeclineReasonModal from '../components/DeclineReasonModal';
import ExtraBillModal from '../components/ExtraBillModal';
import PhotoLightbox from '../components/PhotoLightbox';
import QuotationPrintModal from '../components/QuotationPrintModal';
import RepairWorksheetPrintModal from '../components/RepairWorksheetPrintModal';
import WarrantyNumberCard from '../components/WarrantyNumberCard';
import ReworkJobPanel from '../components/ReworkJobPanel';
import JobPartsSection from '../components/JobPartsSection';
import { CASE_BADGE_LABEL } from '../utils/claimCases';
import CarModelPicker from '../components/CarModelPicker';
import useRealtimeEvent from '../hooks/useRealtimeEvent';
import useVehicleGeneration from '../hooks/useVehicleGeneration';
import { useAuth } from '../context/AuthContext';
import { canChange, isReadOnly } from '../utils/roles';

// quotation status as staff say it
const QUOTATION_STATUS_TH = {
  pending: 'รอลูกค้าตอบ', approved: 'อนุมัติแล้ว', no_date: 'อนุมัติ รอนัดวัน', declined: 'ลูกค้าไม่ทำ', scheduled: 'นัดแล้ว',
  arrived: 'ของมาถึงแล้ว', completed: 'เสร็จแล้ว', cancelled: 'ยกเลิก',
};

/**
 * รายละเอียดงาน 1 คัน — ข้อมูลรถ/ลูกค้า, รายการอะไหล่/ใบเสนอราคา, ประวัติสถานะ
 * ส่วนสถานะ/ช่องยก (เปลี่ยนไปมา, ย้อนกลับ) ย้ายไปอยู่หน้าการ์ดที่ JobBoardPage.jsx
 * แล้วตามที่เจ้าของร้านสั่ง — หน้านี้เหลือแค่เรื่องที่ซับซ้อนกว่านั้น: แก้ข้อมูล
 * รถ/ลูกค้า และตัดสินใจใบเสนอราคา (อนุมัติ/นัดวัน/ไม่ทำ)
 *
 * จุดตัดสินใจ 3 ทางแยก (อนุมัติ/นัดวันมาทำ/ไม่อนุมัติ) เรียก endpoint เฉพาะของ
 * ใบเสนอราคาเอง (/approve สร้างใบเสร็จ, /schedule ต้องมีวันนัด, /decline ต้องมี
 * เหตุผล — ตัวเดียวกับที่ QuotationListPage.jsx ใช้) แล้วค่อยอัปเดตสถานะงานให้
 * ตรงกันทีหลัง ไม่ใช่ยิง PATCH /jobs/:id/status เฉย ๆ เพราะงั้นจะข้าม side effect
 * สำคัญไป (ดูคอมเมนต์ที่ backend/src/routes/jobs.routes.js PATCH /:id/status)
 */
export default function JobDetailPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [job, setJob] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [brands, setBrands] = useState([]);
  const [models, setModels] = useState([]);
  const [form, setForm] = useState(null);

  // เลือกรายการสินค้า/บริการ (tick-select เหมือน PartsCatalogKioskPage.jsx)
  // แทนตารางกรอกมือแบบเดิม — คีย์ด้วย part.id ดึงจาก service_items แทน
  // quote_part_prices เพราะ (1) มีหมวดหมู่ครบอยู่แล้ว ไม่ผูกกับยี่ห้อ/รุ่นรถ
  // เหมือน quote_part_prices ที่ต้องกรอกยี่ห้อ/รุ่นก่อนถึงจะเห็นรายการ (2) ไม่มี
  // คอลัมน์ราคาเก็บไว้เลย ตรงกับที่ต้องการ — พนักงานเสนอราคาเองทุกครั้งตามแต่ละ
  // เคส ไม่ใช้ราคาตายตัวจากแคตตาล็อก (quote_part_prices ยังเก็บไว้ใช้ในอนาคต
  // ที่อื่นตามเดิม แค่ไม่ใช้ในแผงนี้แล้ว)
  //
  // selectedParts รวม "รายการที่มีอยู่แล้วในใบเสนอราคา" (คีย์ existing-<id>, seed
  // ตอนโหลดใบเสนอราคาที่มีอยู่) กับ "รายการที่เพิ่งติ๊กเลือกใหม่" (คีย์ = part.id
  // ตัวเลข) ไว้ในก้อนเดียวกัน เพื่อให้หน้านี้แก้ไขรายการได้ตลอดแม้สร้างใบเสนอราคา
  // ไปแล้ว (เจ้าของร้านขอ — เจอว่าต้องเพิ่มอะไหล่ทีหลังจะได้เพิ่มเข้าใบเดิมได้เลย
  // ไม่ต้องออกไปแก้ที่หน้าใบเสนอราคาแยก) และให้เป็น single source of truth เดียว
  // สำหรับทั้งช่อง checkmark ในกริดและรายการสรุปด้านบนที่โชว์ตลอดไม่ว่าจะกรอง
  // หมวดหมู่ไหนอยู่ (แก้ปัญหาเดิม: ติ๊กแล้วเปลี่ยนหมวดหมู่ มองไม่เห็นว่าเลือกอะไรไว้)
  const [catalogParts, setCatalogParts] = useState([]);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [catalogError, setCatalogError] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('');
  const [partSearch, setPartSearch] = useState('');
  const [selectedParts, setSelectedParts] = useState({});
  // ลำดับที่แท้จริงของรายการที่เลือก — เก็บแยกจาก selectedParts เพราะคีย์บางตัวเป็น
  // ตัวเลขล้วน (part.id จากแคตตาล็อก) ซึ่งตาม JS spec คีย์ตัวเลขจะถูกเรียงจากน้อยไป
  // มากเองเสมอ ไม่ใช่ตามลำดับที่ใส่ (Object.keys/values ใช้อ้างลำดับไม่ได้) จึงต้องมี
  // array นี้เป็นแหล่งความจริงของลำดับแสดงผล/บันทึก แทน — ทุกจุดที่เพิ่ม/ลบคีย์ใน
  // selectedParts ต้อง sync ตรงนี้ด้วยเสมอ (ดู togglePart/changePartQty/
  // removeSelected/handleAddPart และ effect สำหรับ seed ด้านล่าง)
  const [orderedKeys, setOrderedKeys] = useState([]);
  // ลากสลับตำแหน่งรายการด้วยการกดค้างแล้วลาก (Pointer Events รองรับทั้งเมาส์/นิ้ว
  // ในตัวเดียว ไม่ต้องพึ่ง HTML5 drag-and-drop ที่ใช้บนจอสัมผัสไม่ได้) — ระหว่างลาก
  // จะ "ลอย" แถวที่จับอยู่ด้วย CSS transform ตามนิ้ว/เมาส์ (ไม่แตะ orderedKeys เลย
  // จนกว่าจะปล่อย) แถวอื่นอยู่นิ่งตามเดิม แล้วสลับ array จริงทีเดียวตอนปล่อยนิ้ว —
  // เลือกทำแบบนี้แทนการสลับตำแหน่งจริงทุกครั้งที่ผ่านแถวถัดไป เพราะแบบเดิมพอสลับ
  // แล้ว DOM ของแถวที่ลากขยับตำแหน่งจริงกลางอากาศ ทำให้ลากต่อได้แค่ทีละบรรทัดแล้ว
  // ค้าง — วิธีนี้ลากยาวข้ามหลายบรรทัดในจังหวะเดียวได้ตามที่ต้องการ
  // draggingKey/dragOffsetY/dragTargetIndex เป็น state (ต้อง re-render ให้เห็นภาพ
  // ลอย+เส้นบอกตำแหน่งจะวาง) ส่วน dragInfo เป็น ref เก็บค่าที่ไม่ต้อง re-render ทุก
  // ครั้ง (ตำแหน่งเริ่มลาก + สแนปช็อตตำแหน่งแถวอื่น ๆ ตอนเริ่มลาก + ตัวธง moved กัน
  // แตะเบา ๆ กลายเป็นลากโดยไม่ตั้งใจ)
  const [draggingKey, setDraggingKey] = useState(null);
  const [dragOffsetY, setDragOffsetY] = useState(0);
  const [dragTargetIndex, setDragTargetIndex] = useState(null);
  const dragInfo = useRef({ key: null, startY: 0, moved: false, staticRects: [] });
  const rowNodeRefs = useRef({});
  const [quotationMeta, setQuotationMeta] = useState(null);
  const [itemsLoading, setItemsLoading] = useState(false);
  const [showAddPart, setShowAddPart] = useState(false);
  const [newPart, setNewPart] = useState({ part_name: '', category: '' });
  const [addingPart, setAddingPart] = useState(false);
  const [addPartError, setAddPartError] = useState('');

  const [showSchedule, setShowSchedule] = useState(false);
  const [scheduleDate, setScheduleDate] = useState(todayStr());
  const [showDecline, setShowDecline] = useState(false);
  const [showPrintModal, setShowPrintModal] = useState(false);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [showDeposit, setShowDeposit] = useState(false);
  const [depositAmount, setDepositAmount] = useState('');
  const [depositDate, setDepositDate] = useState(todayStr());
  const [partPhotosBusy, setPartPhotosBusy] = useState(false);
  const [partPhotosError, setPartPhotosError] = useState('');
  const [intakePhotosBusy, setIntakePhotosBusy] = useState(false);
  const [intakePhotosError, setIntakePhotosError] = useState('');
  const [showWorksheetModal, setShowWorksheetModal] = useState(false);
  const [warrantyNo, setWarrantyNo] = useState(null); // printed in the branch box of the repair notice
  const [lightboxSrc, setLightboxSrc] = useState(null);
  const [siblingQuotations, setSiblingQuotations] = useState([]);
  const [showExtraBillModal, setShowExtraBillModal] = useState(false);

  // ── standard prices per vehicle generation ──────────────────────────────────
  // The generation of the job's car decides which standard prices fill in when an item is ticked (see
  // hooks/useVehicleGeneration.js and routes/modelPrices.routes.js). Rows keep what is known about their standard
  // price: stdPrice / stdLabor (undefined = not checked yet, null = no standard price), priceKey (the set name a promo
  // set's price is remembered under), setMember (a later row of a set, price 0), autoLabor (a labour line added from a
  // standard price, not remembered on its own).
  const { user } = useAuth();
  const canSetStandard = canChange(user, 'manager');
  const gen = useVehicleGeneration({ vehicleId: job?.vehicle_id, vehicleModelId: job?.vehicle_model_id, brand: job?.brand, model: job?.model });
  const vehicleModel = gen.vehicleModel;
  const vehicleModelRef = useRef(null);
  vehicleModelRef.current = vehicleModel;
  const selectedPartsRef = useRef({});
  selectedPartsRef.current = selectedParts;
  const [partsNotice, setPartsNotice] = useState('');
  const partsNoticeTimer = useRef(null);

  const showPartsNotice = (text) => {
    setPartsNotice(text);
    clearTimeout(partsNoticeTimer.current);
    partsNoticeTimer.current = setTimeout(() => setPartsNotice(''), 4000);
  };
  useEffect(() => () => clearTimeout(partsNoticeTimer.current), []);

  const stdName = (item) => String(item.priceKey || item.part_name || '').trim();

  // put the standard price on a row; force = also fill the price (the item was just ticked)
  const withStandard = (item, std, force) => {
    if (!std) return { ...item, stdPrice: null, stdLabor: null };
    const price = Number(std.part_price);
    const next = { ...item, stdPrice: price, stdLabor: std.labor_price != null ? Number(std.labor_price) : null };
    if (force || item.unitPrice === '' || item.unitPrice === null || item.unitPrice === undefined) next.unitPrice = String(price);
    return next;
  };

  // a single item was ticked: fill its standard price and add a labour line when labour is billed separately
  const fillStandard = async (key, name) => {
    const model = vehicleModelRef.current;
    if (!model) return;
    const std = await gen.lookupStandard(model.id, name);
    const labor = std && std.labor_price != null ? Number(std.labor_price) : 0;
    const laborKey = `labor-${key}`;
    setSelectedParts((prev) => {
      if (!prev[key] || prev[key].part_name !== name) return prev;
      const next = { ...prev, [key]: withStandard(prev[key], std, true) };
      const laborName = `ค่าแรง${name}`;
      const hasLabor = Object.values(next).some((it) => it.autoLabor && it.part_name === laborName);
      if (labor > 0 && !hasLabor) {
        next[laborKey] = { part_name: `ค่าแรง${name}`, quantity: 1, unitPrice: String(labor), enabled: true, autoLabor: true };
      }
      return next;
    });
    if (labor > 0) {
      setOrderedKeys((prev) => {
        if (prev.includes(laborKey) || !prev.includes(key) || !selectedPartsRef.current[laborKey]) return prev;
        const next = [...prev];
        next.splice(prev.indexOf(key) + 1, 0, laborKey);
        return next;
      });
    }
  };

  // a promo set was ticked: its price is one price for the whole set, on the first row; the other rows carry 0
  const fillSetStandard = async (part, keys) => {
    const model = vehicleModelRef.current;
    if (!model) return;
    const std = await gen.lookupStandard(model.id, part.part_name);
    setSelectedParts((prev) => {
      if (!prev[keys[0]]) return prev;
      const next = { ...prev };
      keys.forEach((k, i) => {
        if (!next[k]) return;
        if (i === 0) next[k] = withStandard(next[k], std, true);
        else if (std) next[k] = { ...next[k], unitPrice: '0' };
      });
      return next;
    });
  };

  // the generation became known (or the rows were loaded): check every named row
  useEffect(() => {
    if (itemsLoading) return undefined;
    if (!vehicleModel) {
      setSelectedParts((prev) => (Object.values(prev).some((it) => it.stdPrice !== undefined)
        ? Object.fromEntries(Object.entries(prev).map(([k, it]) => [k, it.stdPrice === undefined ? it : { ...it, stdPrice: undefined, stdLabor: undefined }]))
        : prev));
      return undefined;
    }
    let cancelled = false;
    (async () => {
      const current = selectedPartsRef.current;
      const names = [...new Set(Object.values(current).filter((it) => !it.autoLabor).map(stdName).filter(Boolean))];
      const found = {};
      for (const name of names) {
        found[name] = await gen.lookupStandard(vehicleModel.id, name);
        if (cancelled) return;
      }
      setSelectedParts((prev) => {
        const next = { ...prev };
        Object.keys(next).forEach((k) => {
          const it = next[k];
          const name = it.autoLabor ? '' : stdName(it);
          if (name && name in found) next[k] = withStandard(it, found[name], false);
        });
        return next;
      });
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vehicleModel?.id, itemsLoading, job?.id]);

  const applyStandardPrice = (key) => {
    setSelectedParts((prev) => (prev[key] ? { ...prev, [key]: { ...prev[key], unitPrice: String(prev[key].stdPrice) } } : prev));
  };

  // a manager makes the price on a row the standard price of this generation
  const saveStandard = async (key) => {
    const item = selectedParts[key];
    const price = Number(item?.unitPrice);
    if (!vehicleModel || !item || !(price > 0)) return;
    const name = item.priceKey || item.part_name;
    if (item.stdPrice !== undefined && item.stdPrice !== null
      && !window.confirm(`เปลี่ยนราคามาตรฐานของ "${name}" (${vehicleModel.display_name})\nจาก ฿${formatMoney(item.stdPrice)} เป็น ฿${formatMoney(price)}\n\nมีผลกับทุกสาขาของเจ้าของเดียวกัน ยืนยันหรือไม่?`)) return;
    try {
      await client.put('/model-prices', { vehicle_model_id: vehicleModel.id, item_name: name, part_price: price, is_set: Boolean(item.priceKey) });
      gen.forgetStandards();
      setSelectedParts((prev) => (prev[key] ? { ...prev, [key]: { ...prev[key], stdPrice: price } } : prev));
      showPartsNotice(`จำราคา "${name}" ของ ${vehicleModel.display_name} แล้ว`);
    } catch (err) {
      setError(err.response?.data?.error || 'บันทึกราคามาตรฐานไม่สำเร็จ');
    }
  };

  // what sits under a row: the standard price and the buttons to use / remember it
  const renderPriceExtra = (key, item) => {
    if (item.setMember && item.unitPrice === '0') return <div className="std-note jdp-std-note">รวมในราคาชุดแล้ว</div>;
    if (!vehicleModel || item.autoLabor) return null;
    const price = Number(item.unitPrice || 0);
    const hasStandard = item.stdPrice !== undefined && item.stdPrice !== null;
    if (hasStandard && price === item.stdPrice) return <div className="std-note std-note-ok jdp-std-note">ราคามาตรฐานของรุ่นนี้</div>;
    const canRemember = canSetStandard && price > 0;
    if (!hasStandard && !canRemember) return null;
    return (
      <div className="std-note jdp-std-note">
        {hasStandard && (
          <>
            <span>มาตรฐาน ฿{formatMoney(item.stdPrice)}</span>
            <button type="button" className="std-btn" onClick={() => applyStandardPrice(key)}>ใช้ราคามาตรฐาน</button>
          </>
        )}
        {canRemember && (
          <button type="button" className="std-btn" onClick={() => saveStandard(key)}>
            {hasStandard ? 'ตั้งเป็นราคามาตรฐานใหม่' : 'จำราคานี้ให้รุ่นนี้'}
          </button>
        )}
      </div>
    );
  };

  const load = async ({ silent } = {}) => {
    try {
      if (!silent) setLoading(true);
      const res = await client.get(`/jobs/${id}`);
      setJob(res.data.data);
    } catch (err) {
      setError(err.response?.data?.error || 'โหลดข้อมูลงานไม่สำเร็จ');
    } finally {
      if (!silent) setLoading(false);
    }
  };

  // บิลอื่นๆ ของงานนี้ (ลูกค้า+รถ+วันเดียวกัน แต่แยกจากบิลหลัก) — ดู
  // GET /jobs/:id/quotations ฝั่ง backend และ ExtraBillModal.jsx ที่สร้างบิลพวกนี้
  const loadSiblingQuotations = async () => {
    try {
      const res = await client.get(`/jobs/${id}/quotations`);
      setSiblingQuotations((res.data.data || []).filter((q) => !q.is_primary));
    } catch (err) {
      // เงียบไว้พอ — แค่แผงเสริม ไม่บล็อกการทำงานหลักของหน้านี้
    }
  };
  useEffect(() => { loadSiblingQuotations(); }, [id]);

  useEffect(() => { load(); }, [id]);

  // Realtime: pick up status/quotation changes made elsewhere (e.g. the job
  // board card, or another staff device) without a manual reload. Skipped
  // while the user has the edit form open or a mutation in flight, so a
  // background refresh never clobbers unsaved input or races an in-flight
  // action's own `load()` call.
  useRealtimeEvent(
    ['job:updated', 'job:status-changed', 'job:quotation-linked'],
    (payload) => {
      if (String(payload.jobId) !== String(id)) return;
      if (editing || saving || busy) return;
      load({ silent: true });
    }
  );

  useEffect(() => {
    if (!form?.brand?.trim()) { setModels([]); return; }
    client.get('/vehicle-models/models', { params: { brand: form.brand.trim() } }).then((res) => setModels(res.data.data || []));
  }, [form?.brand]);

  // โหลดรายการสินค้า/บริการ (ไม่ผูกกับยี่ห้อ/รุ่นรถ) เสมอ ไม่ว่าจะมีใบเสนอราคา
  // อยู่แล้วหรือยัง เพราะแผงนี้แก้ไข/เพิ่มรายการได้ตลอด — รวม "ชุดโปร" (is_set)
  // ไว้ด้วย ติ๊กแล้วจะ "กระเด้ง" ขยายเป็นรายการย่อยให้อัตโนมัติ (ดู togglePart)
  // เหมือนพฤติกรรมเดิมที่ PartsCatalogKioskPage.jsx ใช้
  useEffect(() => {
    if (!job) return;
    setCatalogLoading(true);
    setCatalogError('');
    client.get('/service-items')
      .then((res) => setCatalogParts(
        (res.data.data || [])
          .map((si) => ({ id: si.id, part_name: si.product_name, category: si.category, kind: si.is_set ? 'set' : 'part' }))
      ))
      .catch((err) => setCatalogError(err.response?.data?.error || 'โหลดรายการสินค้า/บริการไม่สำเร็จ'))
      .finally(() => setCatalogLoading(false));
  }, [job?.id]);

  // มีใบเสนอราคาจริงอยู่แล้ว (งานเก่าที่ผ่านขั้นตอนเดิม หรือมาจากไลน์บอท) — โหลด
  // รายการที่มีอยู่มา seed selectedParts (คีย์ existing-<quotation_items.id>)
  // พร้อมเก็บฟิลด์อื่นของใบเสนอราคาไว้ใน quotationMeta ไว้ส่งกลับตอนบันทึกทับ (PUT
  // ต้องส่งฟิลด์ครบ ไม่งั้นข้อมูลเดิมเช่นมัดจำ/หมายเหตุจะหาย) — ถ้ายังไม่มีใบเสนอราคา
  // จริง seed จาก job.quote_draft แทน (ร่างที่ยังไม่ตัดสินใจ เก็บไว้บนตัวงานเอง ดู
  // PATCH /jobs/:id/quote-draft) คีย์ draft-<index> ผูก dependency กับ
  // job?.quotation_id เท่านั้น (ไม่ใช่ทั้ง job object หรือ job?.quote_draft) กัน
  // effect นี้รันซ้ำทุกครั้งที่ job ถูก reload เบื้องหลัง (เช่นจาก realtime) ซึ่งจะทับ
  // รายการที่กำลังแก้ไขอยู่ทิ้ง — จึงรันใหม่แค่ตอนโหลดครั้งแรก หรือตอน quotation_id
  // เปลี่ยน (เช่นหลังโปรโมท draft เป็นใบจริงสำเร็จ)
  useEffect(() => {
    if (!job?.quotation_id) {
      setQuotationMeta(null);
      const draftItems = job?.quote_draft?.items || [];
      const seeded = {};
      draftItems.forEach((it, idx) => {
        seeded[`draft-${idx}`] = {
          part_name: it.product_name,
          quantity: it.quantity,
          unitPrice: String(it.unit_price),
          enabled: true,
          priceKey: it.price_key_name || undefined,
          setMember: it.set_member || undefined,
          autoLabor: it.skip_price_memory || undefined,
        };
      });
      setSelectedParts(seeded);
      setOrderedKeys(Object.keys(seeded));
      return;
    }
    setItemsLoading(true);
    client.get(`/quotations/${job.quotation_id}`)
      .then((res) => {
        const q = res.data.data;
        setQuotationMeta(q);
        const seeded = {};
        (q.items || []).forEach((it) => {
          seeded[`existing-${it.id}`] = {
            part_name: it.product_name,
            quantity: it.quantity,
            unitPrice: String(it.unit_price),
            enabled: true,
          };
        });
        setSelectedParts(seeded);
        setOrderedKeys(Object.keys(seeded));
      })
      .catch((err) => setCatalogError(err.response?.data?.error || 'โหลดรายการในใบเสนอราคาไม่สำเร็จ'))
      .finally(() => setItemsLoading(false));
  }, [job?.quotation_id]);

  // A model typed here that is not in the book needs the year of the car. The name the car already carries does not
  // count as new, so an old typed name never goes back into the book when other fields are edited.
  const typedNewModel = Boolean(job && form?.brand?.trim() && form?.model?.trim())
    && (form.brand.trim() !== (job.brand || '').trim() || form.model.trim() !== (job.model || '').trim())
    && !(brands.includes(form.brand.trim()) && models.some((m) => m.model === form.model.trim() || m.display_name === form.model.trim()));

  function startEdit() {
    setForm({
      customer_name: job.customer_name || '',
      phone: job.phone || '',
      brand: job.brand || '',
      model: job.model || '',
      color: job.color || '',
      license_plate: job.license_plate || '',
      province: job.province || '',
      mileage_in: job.mileage_in ?? '',
      queue_no: job.queue_no || '',
      symptom: job.symptom || '',
      year: '',
    });
    if (brands.length === 0) client.get('/vehicle-models/brands').then((res) => setBrands(res.data.data || []));
    setEditing(true);
  }

  // แก้ 3 จุดพร้อมกัน (ลูกค้า/รถ/งาน อยู่คนละตารางกัน) — ยี่ห้อ/รุ่นที่พิมพ์ใหม่ไม่มี
  // ในแคตตาล็อกก็เพิ่มให้เหมือนตอนเพิ่มคิว (ดู AddJobModal.jsx) ไม่มี transaction
  // ครอบคุมทั้ง 3 endpoint เพราะเป็นการแก้ไขข้อมูลอ้างอิง (ไม่ใช่ตัดสต๊อก/เงิน) ถ้า
  // ล้มเหลวกลางทางแค่กด "บันทึก" ซ้ำได้ ไม่มีผลข้างเคียงที่ต้อง rollback
  async function saveEdit() {
    if (typedNewModel && !Number(form.year)) {
      setError(`รุ่น ${form.model.trim()} ไม่มีในรายการ กรุณากรอกปีรถ`);
      return;
    }
    setSaving(true);
    setError('');
    try {
      if (typedNewModel) {
        await client.post('/vehicle-models', { brand: form.brand.trim(), model: form.model.trim(), year: Number(form.year) }).catch(() => {});
      }

      await client.put(`/customers/${job.customer_id}`, { customer_name: form.customer_name.trim(), phone: form.phone.trim() });
      await client.put(`/vehicles/${job.vehicle_id}`, {
        brand: form.brand.trim(), model: form.model.trim(), color: form.color.trim(),
        license_plate: form.license_plate.trim().toUpperCase(), province: form.province.trim(),
        // an empty mileage on this job says nothing about the car, so the car keeps its last reading
        ...(Number(form.mileage_in) > 0 ? { mileage: Number(form.mileage_in) } : {}),
        ...(typedNewModel ? { year: Number(form.year) } : {}),
      });
      await client.patch(`/jobs/${id}`, {
        queue_no: form.queue_no, mileage_in: Number(form.mileage_in) || null, symptom: form.symptom,
      });

      setEditing(false);
      await load();
    } catch (err) {
      setError(err.response?.data?.error || 'บันทึกไม่สำเร็จ');
    } finally {
      setSaving(false);
    }
  }

  // จิ้มเลือก/ถอนรายการ (เหมือน PartsCatalogKioskPage.jsx) — ไม่มีราคาตั้งต้น
  // จากแคตตาล็อกให้เติมให้ (service_items ไม่เก็บราคา) พนักงานพิมพ์ราคาเอง
  // ทุกครั้งตามหน้างานจริง
  //
  // "ชุดโปร" (kind === 'set') ไม่ใช่รายการเดียว — จิ้มเลือกแล้วต้อง "กระเด้ง"
  // ขยายเป็นรายการย่อยของชุดนั้นทุกชิ้น (มาจาก service_item_components) ลงไปใน
  // selectedParts ทีเดียว คีย์ `set-<setId>-comp-<idx>` ไม่ใช่เพิ่มเป็นบรรทัดเดียว
  // ชื่อ "ชุดโปร..." เฉยๆ — พฤติกรรมเดียวกับ PartsCatalogKioskPage.jsx.togglePart
  async function togglePart(part) {
    if (part.kind === 'set') {
      const alreadyIn = Object.values(selectedParts).some((it) => it.setId === part.id);
      if (alreadyIn) {
        setSelectedParts((prev) => {
          const next = { ...prev };
          Object.keys(next).forEach((k) => {
            if (next[k].setId === part.id) delete next[k];
          });
          return next;
        });
        setOrderedKeys((prev) => prev.filter((k) => selectedParts[k]?.setId !== part.id));
        return;
      }
      try {
        const res = await client.get(`/service-items/${part.id}/components`);
        const components = res.data.data || [];
        const rows = components.length > 0 ? components : [{ component_name: part.part_name, default_qty: 1 }];
        const newKeys = rows.map((comp, idx) => `set-${part.id}-comp-${idx}`);
        setSelectedParts((prev) => {
          const next = { ...prev };
          rows.forEach((comp, idx) => {
            next[`set-${part.id}-comp-${idx}`] = {
              setId: part.id,
              part_name: comp.component_name,
              quantity: Number(comp.default_qty) > 0 ? Number(comp.default_qty) : 1,
              unitPrice: '',
              enabled: true,
              priceKey: idx === 0 ? part.part_name : undefined,
              setMember: idx > 0 ? true : undefined,
            };
          });
          return next;
        });
        setOrderedKeys((prev) => [...prev, ...newKeys]);
        fillSetStandard(part, newKeys);
      } catch (err) {
        setCatalogError(err.response?.data?.error || 'โหลดรายการย่อยของชุดไม่สำเร็จ');
      }
      return;
    }

    const key = String(part.id);
    const isRemoving = Boolean(selectedParts[key]);
    if (isRemoving) {
      removeKeys(relatedKeys(key));
      return;
    }
    setSelectedParts((prev) => ({ ...prev, [key]: { ...part, quantity: 1, unitPrice: '', enabled: true } }));
    setOrderedKeys((prev) => [...prev, key]);
    fillStandard(key, part.part_name);
  }

  // Removing an item takes along what the system added for it: the "ค่าแรง..." line made from its standard price,
  // and, for the first row of a promo set, the set's other rows (the following rows marked setMember).
  function relatedKeys(key) {
    const item = selectedParts[key];
    if (!item) return [key];
    const keys = [key];
    if (item.priceKey) {
      const start = orderedKeys.indexOf(key);
      for (let i = start + 1; i < orderedKeys.length && selectedParts[orderedKeys[i]]?.setMember; i += 1) keys.push(orderedKeys[i]);
    }
    if (!item.autoLabor && !item.setMember) {
      const laborName = `ค่าแรง${item.part_name}`;
      orderedKeys.forEach((k) => {
        if (selectedParts[k]?.autoLabor && selectedParts[k].part_name === laborName) keys.push(k);
      });
    }
    return keys;
  }

  function removeKeys(keys) {
    const gone = new Set(keys);
    setSelectedParts((prev) => {
      const next = { ...prev };
      keys.forEach((k) => { delete next[k]; });
      return next;
    });
    setOrderedKeys((prev) => prev.filter((k) => !gone.has(k)));
  }

  function changePartQty(key, delta) {
    // อ่าน current จาก selectedParts ตรงๆ (ไม่ใช่จากใน updater ของ setSelectedParts)
    // เพราะ updater function ไม่ได้รันซิงโครนัสเสมอไป เช็ค "ลบไปแล้วหรือยัง" ในนั้น
    // ไม่แม่นพอจะใช้ตัดสินใจอัปเดต orderedKeys ต่อได้ทันที
    const current = selectedParts[key];
    if (!current) return;
    const nextQty = current.quantity + delta;
    if (nextQty <= 0) {
      removeKeys(relatedKeys(key));
    } else {
      setSelectedParts((prev) => ({ ...prev, [key]: { ...prev[key], quantity: nextQty } }));
    }
  }

  function updatePartPrice(key, value) {
    setSelectedParts((prev) => (prev[key] ? { ...prev, [key]: { ...prev[key], unitPrice: value } } : prev));
  }

  function removeSelected(key) {
    removeKeys(relatedKeys(key));
  }

  // ปิดการมองเห็น/นับราคา — ไม่ได้ลบรายการทิ้ง แค่กันไม่ให้นับรวมยอด ใช้ตอนเสนอลูกค้า
  // ที่มีตัวเลือกราคาต่างกัน (เช่นโช้ค 2 แบบ) พิมพ์ทั้งสองแบบไว้ในรายการเดียวกัน แล้ว
  // กดปิดอันที่ลูกค้ายังไม่เลือกเพื่อให้เห็นราคาสุทธิของอันที่เปิดอยู่ — ปิดไว้ตอนกด
  // "บันทึกรายการ" ก็จะไม่ถูกบันทึกไปด้วย (ดู saveQuotationItems ที่กรองเฉพาะ enabled)
  function toggleEnabled(key) {
    setSelectedParts((prev) => (prev[key] ? { ...prev, [key]: { ...prev[key], enabled: prev[key].enabled === false } } : prev));
  }

  // ลากสลับลำดับรายการที่เลือก — กดค้างแล้วลากที่ตัวแถวได้เลย (ไม่ต้องมีปุ่ม/ที่จับ
  // แยก) ใช้ Pointer Events เพราะรองรับทั้งเมาส์และนิ้วในโค้ดชุดเดียว ต่างจาก HTML5
  // drag-and-drop ที่ใช้บนจอสัมผัสไม่ได้เลย ยกเว้นปุ่ม/ช่องกรอกในแถว (+/-/ราคา/ลบ/
  // ปิดการมองเห็น) ไม่ให้เริ่มลาก กันชนกับการกดปุ่มพวกนั้นตามปกติ
  function handleRowPointerDown(e, key) {
    if (e.button != null && e.button !== 0) return; // ซ้ายเท่านั้น (เมาส์)
    if (e.target.closest('button, input')) return;
    dragInfo.current = { key, startY: e.clientY, moved: false, staticRects: [] };
  }

  function handleRowPointerMove(e, key) {
    if (dragInfo.current.key !== key) return;
    const dy = e.clientY - dragInfo.current.startY;
    if (!dragInfo.current.moved) {
      if (Math.abs(dy) < 6) return; // threshold กันแตะเบาๆ กลายเป็นลากโดยไม่ตั้งใจ
      dragInfo.current.moved = true;
      // สแนปช็อตตำแหน่งของทุกแถว ณ ตอนเริ่มลากไว้ครั้งเดียว — ตลอดการลากแถวอื่นๆ
      // ไม่ขยับ DOM จริงเลย (แค่แถวที่จับอยู่ลอยด้วย transform) จึงใช้ค่าที่จำไว้
      // ตอนเริ่มคำนวณตำแหน่งเป้าหมายได้ตลอด ไม่ต้องวัด DOM ซ้ำทุกครั้งที่ขยับ
      dragInfo.current.staticRects = orderedKeys
        .filter((k) => k !== key)
        .map((k) => {
          const node = rowNodeRefs.current[k];
          const rect = node?.getBoundingClientRect();
          return rect ? { key: k, center: rect.top + rect.height / 2 } : null;
        })
        .filter(Boolean);
      setDraggingKey(key);
      e.currentTarget.setPointerCapture(e.pointerId);
    }
    setDragOffsetY(dy);
    // นับว่ามีแถวอื่นกี่แถวที่จุดกึ่งกลาง (ตำแหน่งเดิมตอนเริ่มลาก) อยู่เหนือตัวชี้ ณ
    // ตอนนี้ — จำนวนนั้นคือตำแหน่งที่จะแทรกแถวนี้ลงไปพอดี (นับจากบนสุด)
    const pointerY = e.clientY;
    let index = 0;
    for (const r of dragInfo.current.staticRects) {
      if (pointerY > r.center) index += 1;
    }
    setDragTargetIndex(index);
  }

  function handleRowPointerUp(e, key) {
    if (dragInfo.current.key === key && dragInfo.current.moved && dragTargetIndex !== null) {
      setOrderedKeys((prev) => {
        const from = prev.indexOf(key);
        if (from === -1) return prev;
        const next = [...prev];
        next.splice(from, 1);
        next.splice(dragTargetIndex, 0, key);
        return next;
      });
    }
    dragInfo.current = { key: null, startY: 0, moved: false, staticRects: [] };
    setDraggingKey(null);
    setDragOffsetY(0);
    setDragTargetIndex(null);
  }

  const catalogCategories = useMemo(() => {
    const seen = new Set();
    const list = [];
    catalogParts.forEach((p) => {
      if (p.category && !seen.has(p.category)) {
        seen.add(p.category);
        list.push(p.category);
      }
    });
    return list;
  }, [catalogParts]);

  // พิมพ์ค้นหาได้ (แคตตาล็อกอะไหล่ยาวขึ้นเรื่อย ๆ เลื่อนหาด้วยตาไม่ไหวแล้ว) — แยกคำด้วย
  // ช่องว่างแล้วต้องมีครบทุกคำ (เช่น "โช๊ค showa") ตรงกับชื่อหรือหมวดหมู่ก็ได้ ตอนมีคำ
  // ค้นหาจะค้นข้ามทุกหมวดเลย ไม่ติดชิปหมวดที่เลือกค้างไว้ ไม่งั้นพิมพ์แล้วไม่เจอเพราะ
  // ชิปกรองอยู่ ทั้งที่ของอยู่อีกหมวด
  const searchTokens = partSearch.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const filteredCatalogParts = searchTokens.length > 0
    ? catalogParts.filter((p) => {
        const haystack = `${p.part_name || ''} ${p.category || ''}`.toLowerCase();
        return searchTokens.every((t) => haystack.includes(t));
      })
    : categoryFilter
      ? catalogParts.filter((p) => p.category === categoryFilter)
      : catalogParts;

  // ยึด orderedKeys เป็นแหล่งความจริงของลำดับ (ดูคอมเมนต์ตอนประกาศ state) แทน
  // Object.values(selectedParts) ที่ไม่รับประกันลำดับเมื่อมีคีย์ตัวเลขปนอยู่
  const selectedPartsList = orderedKeys.map((k) => selectedParts[k]).filter(Boolean);
  // เฉพาะรายการที่ "เปิด" อยู่เท่านั้นที่นับเป็นจำนวน/ยอดรวม/สิ่งที่จะบันทึกจริง —
  // รายการที่ปิดไว้ (toggleEnabled) ยังโชว์ในลิสต์เผื่อเทียบราคาต่อ แต่ไม่นับรวม
  const activePartsList = selectedPartsList.filter((p) => p.enabled !== false);
  const selectedPartsCount = activePartsList.reduce((sum, p) => sum + p.quantity, 0);
  const selectedPartsTotal = activePartsList.reduce((sum, p) => sum + p.quantity * (Number(p.unitPrice) || 0), 0);

  // ใบแจ้งซ่อม (RepairWorksheetPrintModal) เป็น checklist ให้ช่างติ๊กงานที่ต้อง
  // ทำจริง — รายการหมวด "ส่วนลด"/"ค่าใช้จ่าย" เป็นรายการทางบัญชี ไม่ใช่งานที่ช่าง
  // ต้องเช็ค เจ้าของร้านขอให้ตัดออกจากใบนี้โดยเฉพาะ (ยังคงอยู่ในใบเสนอราคา/ยอดเงิน
  // ตามปกติ) — รายการที่ติ๊กจากแคตตาล็อกโดยตรงมี category ติดมาอยู่แล้ว แต่รายการที่
  // seed มาจากใบเสนอราคาที่บันทึกไว้แล้ว (คีย์ existing-/draft-) ไม่มี category ติด
  // มาด้วย (quotation_items ไม่ได้เก็บ category ไว้) จึงต้องย้อนไปหาจากชื่อในแคตตาล็อก
  const EXCLUDED_WORKSHEET_CATEGORIES = ['ส่วนลด', 'ค่าใช้จ่าย'];
  const catalogCategoryByName = useMemo(() => {
    const map = {};
    catalogParts.forEach((p) => { map[p.part_name] = p.category; });
    return map;
  }, [catalogParts]);
  const worksheetPartsList = activePartsList.filter((p) => {
    const category = p.category || catalogCategoryByName[p.part_name];
    return !EXCLUDED_WORKSHEET_CATEGORIES.includes(category);
  });

  // เพิ่มรายการสินค้า/บริการใหม่ที่ยังไม่มีในระบบ (POST /service-items) — ไม่มี
  // ช่องราคา เพราะ service_items ไม่เก็บราคาไว้เลย พนักงานพิมพ์ราคาเองตอนติ๊ก
  // เลือกเข้ารายการ (เหมือนรายการอื่นทุกชิ้นในแผงนี้)
  async function submitNewPart(e) {
    e.preventDefault();
    if (!newPart.part_name.trim()) {
      setAddPartError('กรุณากรอกชื่อสินค้า/บริการ');
      return;
    }
    if (!newPart.category.trim()) {
      setAddPartError('กรุณากรอกหมวดหมู่');
      return;
    }
    setAddingPart(true);
    setAddPartError('');
    try {
      const res = await client.post('/service-items', {
        category: newPart.category.trim(),
        product_name: newPart.part_name.trim(),
      });
      const created = {
        id: res.data.data.id,
        part_name: newPart.part_name.trim(),
        category: newPart.category.trim(),
      };
      setCatalogParts((prev) => [...prev, created]);
      setSelectedParts((prev) => ({
        ...prev,
        [created.id]: { ...created, quantity: 1, unitPrice: '' },
      }));
      setOrderedKeys((prev) => [...prev, String(created.id)]);
      setNewPart({ part_name: '', category: '' });
      setShowAddPart(false);
    } catch (err) {
      setAddPartError(err.response?.data?.error || 'เพิ่มรายการไม่สำเร็จ');
    } finally {
      setAddingPart(false);
    }
  }

  // บันทึกรายการที่ติ๊กเลือกไว้ — ถ้ามีใบเสนอราคาจริงอยู่แล้ว (งานเก่า/มาจากไลน์บอท)
  // แก้ไขรายการทับของเดิมทั้งชุดผ่าน PUT ปกติเหมือนเดิมทุกอย่าง; ถ้ายังไม่มี ไม่สร้าง
  // ใบเสนอราคาจริงอีกต่อไป — บันทึกเป็นแค่ "ร่าง" ไว้บนตัวงานเอง (quote_draft) แล้ว
  // เปิดหน้าต่างเซ็น/พิมพ์ให้ทันที ลูกค้าดู/เซ็น/ขอใบพิมพ์ได้โดยยังไม่ต้องมีใบเสนอ
  // ราคาจริงในระบบ จนกว่าจะกด อนุมัติ/นัดวันมาทำ/ไม่ทำ อย่างใดอย่างหนึ่ง (เจ้าของร้าน
  // ขอ — ไม่อยากให้ทุกครั้งที่ติ๊กเลือกอะไหล่กลายเป็นใบเสนอราคาจริงรกพื้นที่ทันที)
  async function saveQuotationItems() {
    if (activePartsList.length === 0) {
      setError('กรุณาเลือกรายการอย่างน้อย 1 รายการ');
      return;
    }
    setBusy(true);
    setError('');
    // บันทึกเฉพาะรายการที่ "เปิด" อยู่ — รายการที่ปิดไว้เพื่อเทียบราคา (toggleEnabled)
    // เป็นแค่ตัวช่วยตัดสินใจตอนคุยกับลูกค้า ไม่ควรติดไปในใบเสนอราคาจริง
    const items = activePartsList.map((p) => ({
      product_name: p.part_name,
      quantity: p.quantity,
      unit_price: Number(p.unitPrice) || 0,
      // for the standard-price memory: the set name a promo set's price is remembered under, rows to skip
      price_key_name: p.priceKey || undefined,
      set_member: p.setMember || undefined,
      skip_price_memory: p.autoLabor ? true : undefined,
    }));
    try {
      if (job.quotation_id) {
        await client.put(`/quotations/${job.quotation_id}`, {
          customer_id: quotationMeta?.customer_id,
          vehicle_id: quotationMeta?.vehicle_id,
          quotation_date: quotationMeta?.quotation_date,
          mileage: quotationMeta?.mileage,
          remark: quotationMeta?.remark,
          queue_no: quotationMeta?.queue_no,
          symptom: quotationMeta?.symptom,
          deposit_amount: quotationMeta?.deposit_amount,
          deposit_date: quotationMeta?.deposit_date,
          vehicle_model_id: vehicleModel ? vehicleModel.id : null,
          items,
        });
        await load();
      } else {
        await client.patch(`/jobs/${id}/quote-draft`, { items });
        await load();
        setShowPrintModal(true);
      }
    } catch (err) {
      setError(err.response?.data?.error || 'บันทึกรายการไม่สำเร็จ');
    } finally {
      setBusy(false);
    }
  }

  // อนุมัติ/นัดวันมาทำ/ไม่ทำ: งานเก่าที่มีใบเสนอราคาจริงอยู่แล้วใช้ endpoint เดิมของ
  // ใบเสนอราคา (ไม่เปลี่ยนพฤติกรรม); งานที่ยังเป็นแค่ร่าง (ปกติตอนนี้) ใช้ endpoint
  // ใหม่ที่ "โปรโมท" quote_draft เป็นใบเสนอราคาจริงในทีเดียวกับการตัดสินใจ (ดู
  // POST /jobs/:id/quotation/* ใน backend/src/routes/jobs.routes.js)
  async function handleApprove() {
    setBusy(true);
    setError('');
    try {
      if (job.quotation_id) {
        await client.patch(`/quotations/${job.quotation_id}/approve`);
        await client.patch(`/jobs/${id}/status`, { status: 'approved' });
      } else {
        await client.post(`/jobs/${id}/quotation/approve`);
      }
      await load();
    } catch (err) {
      setError(err.response?.data?.error || 'อนุมัติไม่สำเร็จ');
    } finally {
      setBusy(false);
    }
  }

  async function handleSchedule() {
    if (!scheduleDate) return;
    setBusy(true);
    setError('');
    try {
      if (job.quotation_id) {
        await client.patch(`/quotations/${job.quotation_id}/schedule`, { scheduled_date: scheduleDate });
        await client.patch(`/jobs/${id}/status`, { status: 'scheduled' });
      } else {
        await client.post(`/jobs/${id}/quotation/schedule`, { scheduled_date: scheduleDate });
      }
      setShowSchedule(false);
      await load();
    } catch (err) {
      setError(err.response?.data?.error || 'บันทึกวันนัดหมายไม่สำเร็จ');
    } finally {
      setBusy(false);
    }
  }

  // มัดจำ: ลูกค้าวางเงินแล้วขับรถกลับไปก่อน (รออะไหล่) ยังไม่รู้วันที่จะกลับมาทำ —
  // ใบเสนอราคาไปอยู่สถานะ "ยังไม่ระบุวันนัดหมาย" ในหน้ามัดจำ ส่วนงานจบเป็น "เอารถลง"
  // หลุดจากคิววันนี้ พอถึงวันนัดค่อยกด "สร้างคิว" จากหน้ามัดจำเพื่อรับรถกลับเข้ามาใหม่
  async function handleDeposit() {
    if (!(Number(depositAmount) > 0)) {
      setError('กรุณากรอกยอดมัดจำให้ถูกต้อง');
      return;
    }
    setBusy(true);
    setError('');
    try {
      if (job.quotation_id) {
        await client.patch(`/quotations/${job.quotation_id}/no-date`);
        await client.patch(`/jobs/${id}/status`, { status: 'carout' });
      } else {
        await client.post(`/jobs/${id}/quotation/deposit`, {
          deposit_amount: Number(depositAmount),
          deposit_date: depositDate,
        });
      }
      setShowDeposit(false);
      navigate('/appointments');
    } catch (err) {
      setError(err.response?.data?.error || 'บันทึกมัดจำไม่สำเร็จ');
    } finally {
      setBusy(false);
    }
  }

  // รูปรถตอนรับเข้า — เดิมตั้งได้ครั้งเดียวตอนสร้างงานที่หน้า "เพิ่มคิว" เท่านั้น ไม่มี
  // ทางเพิ่ม/ลบทีหลังเลย พังกับงานที่สร้างจากไลน์ (ยังไม่มีรูปตอนสร้าง ตั้งใจให้มา
  // แนบทีหลังตอนรถถึงร้านจริง) เพิ่ม/ลบ/จัดลำดับได้ทุกสถานะงาน (mirror รูปอะไหล่ด้านล่าง
  // ทุกอย่างยกเว้นไม่ต้องเช็คสถานะอนุมัติ)
  async function handleAddIntakePhotos(e) {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    if (files.length === 0) return;
    setIntakePhotosBusy(true);
    setIntakePhotosError('');
    try {
      // ลูกค้าเปิดดูและเซฟรูปเองได้จากหน้าประวัติ (/track) — ใช้ขนาด/คุณภาพสูงกว่า
      // ค่าเริ่มต้นของฟังก์ชัน (ตั้งไว้สำหรับรูปการ์ดอะไหล่เล็ก ๆ) กันรูปแตกตอนเซฟ —
      // เก็บรูปย่อเล็กจริง ๆ คู่กันไปด้วย (thumb) ให้ GET /jobs ใช้โชว์บนการ์ดรายการ
      // งานวันนี้แทนรูปเต็ม (เดิมโหลดหนักทั้งวัน)
      const { photos: resized, failed } = await resizePhotos(files);
      if (resized.length > 0) {
        await client.post(`/jobs/${id}/photos`, { photos: resized });
        await load({ silent: true });
      }
      if (failed.length > 0) setIntakePhotosError(describePhotoFailures(failed));
    } catch (err) {
      setIntakePhotosError(err.response?.data?.error || 'เพิ่มรูปรถไม่สำเร็จ');
    } finally {
      setIntakePhotosBusy(false);
    }
  }

  async function handleDeleteIntakePhoto(photoId) {
    setIntakePhotosBusy(true);
    setIntakePhotosError('');
    try {
      await client.delete(`/jobs/${id}/photos/${photoId}`);
      await load({ silent: true });
    } catch (err) {
      setIntakePhotosError(err.response?.data?.error || 'ลบรูปรถไม่สำเร็จ');
    } finally {
      setIntakePhotosBusy(false);
    }
  }

  async function handleMoveIntakePhoto(photoId, direction) {
    setIntakePhotosBusy(true);
    setIntakePhotosError('');
    try {
      await client.patch(`/jobs/${id}/photos/${photoId}/move`, { direction });
      await load({ silent: true });
    } catch (err) {
      setIntakePhotosError(err.response?.data?.error || 'จัดลำดับรูปไม่สำเร็จ');
    } finally {
      setIntakePhotosBusy(false);
    }
  }

  // รูปอะไหล่ของใหม่ก่อนใส่ — เพิ่ม/ลบ/จัดลำดับได้ตลอด (หลังอนุมัติแล้วเท่านั้น ดู
  // canAddPartPhotos ด้านล่าง) mirror utils/resizeImage.js เดียวกับ AddJobModal.jsx
  // ที่ใช้ตอนถ่ายรูปรถรับเข้าคิว แต่ยิงเข้า API ทันทีทีละครั้ง ไม่รอกดบันทึกฟอร์ม
  // เพราะรูปพวกนี้เพิ่มเข้าไปทีหลังหลังงานสร้างไปนานแล้ว ไม่มีฟอร์มให้รอบันทึกรวม
  async function handleAddPartPhotos(e) {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    if (files.length === 0) return;
    setPartPhotosBusy(true);
    setPartPhotosError('');
    try {
      // ลูกค้าเปิดดูและเซฟรูปเองได้จากหน้าประวัติ (/track) — ใช้ขนาด/คุณภาพสูงกว่า
      // ค่าเริ่มต้นของฟังก์ชัน (ตั้งไว้สำหรับรูปการ์ดอะไหล่เล็ก ๆ) กันรูปแตกตอนเซฟ
      const { photos: resized, failed } = await resizeFullPhotos(files);
      if (resized.length > 0) {
        await client.post(`/jobs/${id}/part-photos`, { photos: resized });
        await load({ silent: true });
      }
      if (failed.length > 0) setPartPhotosError(describePhotoFailures(failed));
    } catch (err) {
      setPartPhotosError(err.response?.data?.error || 'เพิ่มรูปอะไหล่ไม่สำเร็จ');
    } finally {
      setPartPhotosBusy(false);
    }
  }

  async function handleDeletePartPhoto(photoId) {
    setPartPhotosBusy(true);
    setPartPhotosError('');
    try {
      await client.delete(`/jobs/${id}/part-photos/${photoId}`);
      await load({ silent: true });
    } catch (err) {
      setPartPhotosError(err.response?.data?.error || 'ลบรูปอะไหล่ไม่สำเร็จ');
    } finally {
      setPartPhotosBusy(false);
    }
  }

  async function handleMovePartPhoto(photoId, direction) {
    setPartPhotosBusy(true);
    setPartPhotosError('');
    try {
      await client.patch(`/jobs/${id}/part-photos/${photoId}/move`, { direction });
      await load({ silent: true });
    } catch (err) {
      setPartPhotosError(err.response?.data?.error || 'จัดลำดับรูปไม่สำเร็จ');
    } finally {
      setPartPhotosBusy(false);
    }
  }

  async function handleDeclineConfirm({ reason, note }) {
    setBusy(true);
    setError('');
    try {
      if (job.quotation_id) {
        await client.patch(`/quotations/${job.quotation_id}/decline`, { reason, note });
        await client.patch(`/jobs/${id}/status`, { status: 'rejected' });
      } else {
        await client.post(`/jobs/${id}/quotation/decline`, { reason, note });
      }
      setShowDecline(false);
      navigate('/quotations/declined-summary');
    } catch (err) {
      setError(err.response?.data?.error || 'บันทึกไม่สำเร็จ');
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteJob() {
    setBusy(true);
    setError('');
    try {
      await client.delete(`/jobs/${id}`);
      navigate('/jobs');
    } catch (err) {
      setError(err.response?.data?.error || 'ลบงานไม่สำเร็จ');
      setBusy(false);
      setShowDeleteConfirm(false);
    }
  }

  if (loading) return <div className="office-dashboard container"><div className="loading">กำลังโหลด...</div></div>;
  if (!job) return <div className="office-dashboard container"><div className="error-message">{error || 'ไม่พบงานนี้'}</div></div>;

  const isDecisionPoint = job.status === 'quoted';
  // มีข้อมูลให้ตัดสินใจแล้วหรือยัง — ใบเสนอราคาจริง (งานเก่า/ไลน์บอท) หรือร่างที่
  // บันทึกไว้แล้ว (ปกติตอนนี้) อย่างใดอย่างหนึ่งก็พอ
  const hasQuoteData = Boolean(job.quotation_id) || (job.quote_draft?.items?.length > 0);
  // ลายเซ็นลูกค้า: อ่านจากใบเสนอราคาจริงถ้ามีแล้ว ไม่งั้นอ่านจากร่าง
  const customerSigned = job.quotation_id ? Boolean(job.customer_signature) : Boolean(job.quote_draft?.customer_signature);
  // older jobs can still show "quoted" while their quotation was approved elsewhere
  const quotationApproved = ['approved', 'no_date', 'scheduled'].includes(job.quotation_status);

  const intakePhotos = (job.photos || []).filter((p) => p.photo_type !== 'part');
  const partPhotos = (job.photos || []).filter((p) => p.photo_type === 'part');
  // ถ่ายรูปอะไหล่ได้ตั้งแต่อนุมัติเป็นต้นไป (อนุมัติ/กำลังซ่อม/รอตั้งศูนย์/พร้อมส่ง/
  // ส่งแล้ว) — mirror PART_PHOTO_ALLOWED_STATUSES ฝั่ง backend/src/routes/jobs.routes.js
  const canAddPartPhotos = MAIN_PATH.indexOf(job.status) >= MAIN_PATH.indexOf('approved');

  return (
    <div className="office-dashboard container">
      <div className="dashboard-header">
        <h2>
          {job.job_no} <span className="dashboard-header-sub">— คิว {job.queue_no || '-'}</span>
          {job.case_id && <span className="job-card-case-badge job-page-case-badge">🛠️ {CASE_BADGE_LABEL[job.case_type] || CASE_BADGE_LABEL.rework}</span>}
        </h2>
        <div style={{ display: 'flex', gap: 8 }}>
          <button type="button" onClick={() => navigate('/jobs')}>← กลับรายการงาน</button>
        </div>
      </div>

      {/* the read-only role sees the whole job, and every control on it is switched off */}
      <fieldset disabled={isReadOnly(user)} className="job-page-fields">
      <div className="dash-panel">
        <div className="dash-panel-title" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          ข้อมูลรถ / ลูกค้า
          {!editing && <button type="button" onClick={startEdit}>แก้ไข</button>}
        </div>

        {editing ? (
          <form className="modal-form" onSubmit={(e) => { e.preventDefault(); saveEdit(); }}>
            <label>เลขคิว</label>
            <input type="text" value={form.queue_no} onChange={(e) => setForm({ ...form, queue_no: e.target.value })} />

            <label>ทะเบียนรถ</label>
            <input type="text" value={form.license_plate} onChange={(e) => setForm({ ...form, license_plate: e.target.value })} />

            <label>จังหวัด (ของทะเบียน)</label>
            <ProvinceSelect value={form.province || ''} onChange={(province) => setForm({ ...form, province })} />

            <label>ชื่อลูกค้า</label>
            <input type="text" value={form.customer_name} onChange={(e) => setForm({ ...form, customer_name: e.target.value })} />

            <label>เบอร์โทรศัพท์</label>
            <input type="text" value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} />

            <label>ยี่ห้อรถ</label>
            <ComboInput
              value={form.brand}
              options={brands.map((b) => ({ value: b }))}
              placeholder="พิมพ์ค้นหายี่ห้อ"
              onChange={(brand) => setForm((f) => (brand.trim().toLowerCase() === f.brand.trim().toLowerCase() ? { ...f, brand } : { ...f, brand, model: '' }))}
            />

            <label>รุ่นรถ</label>
            <ComboInput
              value={form.model}
              options={models.map((m) => ({ value: m.display_name, pending: m.pending }))}
              disabled={!form.brand.trim()}
              placeholder={form.brand.trim() ? 'พิมพ์ค้นหารุ่นรถ' : 'เลือกยี่ห้อก่อน'}
              onChange={(model) => setForm((f) => ({ ...f, model }))}
            />

            {typedNewModel && (
              <>
                <label>ปีรถ <span style={{ color: '#b91c1c' }}>* จำเป็น เพราะเป็นรุ่นใหม่</span></label>
                <input type="number" min="1950" placeholder="เช่น 2015" value={form.year} onChange={(e) => setForm({ ...form, year: e.target.value })} />
              </>
            )}

            <label>สีรถ</label>
            <input type="text" value={form.color} onChange={(e) => setForm({ ...form, color: e.target.value })} />

            <label>เลขไมล์</label>
            <input type="number" min="0" value={form.mileage_in} onChange={(e) => setForm({ ...form, mileage_in: e.target.value })} />

            <label>อาการ</label>
            <textarea rows={3} value={form.symptom} onChange={(e) => setForm({ ...form, symptom: e.target.value })} />

            {error && <p className="error-text">{error}</p>}

            <div className="modal-actions">
              <button type="submit" className="btn-primary" disabled={saving}>{saving ? 'กำลังบันทึก...' : 'บันทึก'}</button>
              <button type="button" onClick={() => { setEditing(false); setError(''); }} disabled={saving}>ยกเลิก</button>
            </div>
          </form>
        ) : (
          <>
            <p><strong>ชื่อลูกค้า:</strong> {job.customer_name || '-'} {job.phone && `(${job.phone})`}</p>
            <p><strong>ยี่ห้อรถ:</strong> {job.brand || '-'}</p>
            <p><strong>รุ่นรถ:</strong> {job.model || '-'} {job.color && `· ${job.color}`}</p>
            <p><strong>ทะเบียนรถ:</strong> {plateWithProvince(job.license_plate, job.province) || '-'}</p>
            <p><strong>เลขไมล์:</strong> {job.mileage_in ?? '-'}</p>
            <p><strong>อาการที่แจ้ง:</strong> {job.symptom || '-'}</p>
            {job.note && <p><strong>หมายเหตุ:</strong> {job.note}</p>}
            <p style={{ fontSize: 13, color: '#6b7280' }}>ดูหรือเปลี่ยนสถานะรถได้ที่การ์ดในหน้า <Link to="/jobs">คิวรถวันนี้</Link></p>
          </>
        )}
      </div>

      <WarrantyNumberCard jobId={Number(id)} onChange={(info) => setWarrantyNo(info.warranty_no)} />

      {isDecisionPoint && !job.case_id && (
        <div className="dash-panel">
          <div className="dash-panel-title">ตัดสินใจใบเสนอราคา</div>
          {error && <p className="error-text">{error}</p>}
          {hasQuoteData ? (
            <>
              <div className="modal-actions" style={{ marginBottom: 10 }}>
                <button type="button" onClick={() => setShowPrintModal(true)}>
                  เซ็นเอกสาร / พิมพ์ใบเสนอราคา
                </button>
              </div>
              <div className="modal-actions">
                {!quotationApproved && (
                  <button type="button" className="btn-primary" disabled={busy || !customerSigned} onClick={handleApprove}>
                    {customerSigned ? 'อนุมัติ (ลูกค้าตกลงทำ)' : 'อนุมัติ — ต้องเซ็นเอกสารก่อน'}
                  </button>
                )}
                <button type="button" disabled={busy} onClick={() => setShowSchedule(true)}>
                  นัดวันมาทำ
                </button>
                <button type="button" disabled={busy} onClick={() => { setError(''); setShowDeposit(true); }}>
                  มัดจำ
                </button>
                <button type="button" disabled={busy} onClick={() => setShowDecline(true)}>
                  ลูกค้าไม่ทำ
                </button>
              </div>
              {quotationApproved && (
                <p style={{ color: '#166534', fontSize: 12.5, marginTop: 6 }}>ใบเสนอราคานี้อนุมัติแล้ว — เปลี่ยนสถานะรถได้ที่การ์ดในหน้า <Link to="/jobs">คิวรถวันนี้</Link></p>
              )}
              {!quotationApproved && !customerSigned && (
                <p style={{ color: '#92400e', fontSize: 12.5, marginTop: 6 }}>กรุณาเซ็นเอกสารก่อนกดอนุมัติ</p>
              )}
            </>
          ) : (
            <p style={{ color: '#92400e', fontSize: 13 }}>⚠️ เพิ่มรายการอะไหล่แล้วกดบันทึกข้อมูลก่อน ถึงจะตัดสินใจได้</p>
          )}
        </div>
      )}

      {job.quotation_status === 'approved' && <JobPartsSection jobId={job.id} />}

      {job.case_id ? (
        <ReworkJobPanel job={job} onCancelled={() => navigate('/jobs')} />
      ) : (
      <div className="dash-panel">
        <div className="dash-panel-title" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          ใบเสนอราคา
          {hasQuoteData && (
            <button type="button" onClick={() => setShowWorksheetModal(true)}>
              🔧 พิมพ์ใบแจ้งซ่อม
            </button>
          )}
        </div>
        {job.quotation_id && (
          <p className="jdp-quotation-meta">
            เลขที่ <strong>{job.quotation_no}</strong> — สถานะ: {QUOTATION_STATUS_TH[job.quotation_status] || job.quotation_status}
            {' '}(<Link to="/quotations">ไปหน้าใบเสนอราคา / พิมพ์</Link>)
          </p>
        )}
        {job.deposit_amount > 0 && (
          <p className="jdp-deposit-meta">
            💰 มัดจำแล้ว <strong>฿{Number(job.deposit_amount).toLocaleString('th-TH')}</strong>
            {job.deposit_date && ` เมื่อวันที่ ${new Date(job.deposit_date).toLocaleDateString('th-TH')}`}
          </p>
        )}

        <div className="jdp-part-picker">
          {error && <p className="error-text">{error}</p>}
          {catalogError && <p className="error-text">{catalogError}</p>}

          {/* รุ่นรถของงานนี้ — ใช้หาราคามาตรฐานของรุ่น (เหมือนในฟอร์มใบเสนอราคา) */}
          {job.vehicle_id && (
            <div className="info-card model-price-card">
              <div className="info-card-title">รุ่นรถสำหรับราคามาตรฐาน</div>
              {vehicleModel ? (
                <div className="model-price-known">
                  <span>{vehicleModel.brand} <strong>{vehicleModel.display_name}</strong></span>
                  <button type="button" className="btn btn-secondary" onClick={gen.clear}>เปลี่ยนรุ่น</button>
                </div>
              ) : gen.resolving ? (
                <div className="receipt-subtle">กำลังหาราคามาตรฐานของรุ่นนี้...</div>
              ) : (job.brand || job.model) ? (
                <>
                  <CarModelPicker brandHint={job.brand || ''} choices={gen.modelChoices} onPick={gen.pick} />
                  {gen.previousModel && (
                    <button type="button" className="btn btn-secondary" onClick={gen.restore}>
                      ยกเลิก (กลับไปใช้ {gen.previousModel.display_name})
                    </button>
                  )}
                </>
              ) : (
                <div className="receipt-subtle">งานนี้ยังไม่มียี่ห้อ/รุ่นรถ กด "แก้ไข" ที่ข้อมูลรถก่อน ระบบจะหาราคามาตรฐานของรุ่นนั้นให้</div>
              )}
              {partsNotice && <div className="std-note std-note-ok">{partsNotice}</div>}
            </div>
          )}

          {/* รายการที่เลือกไว้ — โชว์ตลอดไม่ว่าจะกรองหมวดหมู่ไหนอยู่ (ทั้งของเดิม
              ที่มีอยู่แล้วในใบเสนอราคา และของที่เพิ่งติ๊กเพิ่ม) แก้จำนวน/ราคา/ลบ
              ได้ตรงนี้เลย ไม่ต้องไล่หาในกริดด้านล่าง */}
          {selectedPartsList.length > 0 && (
            <div className="jdp-selected-list">
              <div className="jdp-selected-list-title">รายการที่เลือก ({selectedPartsCount} ชิ้น)</div>
              {(() => {
                // เส้นบอกตำแหน่งที่จะวาง — dragTargetIndex นับใน "แถวอื่นๆ ไม่รวมตัวที่
                // กำลังลาก" (ดูคอมเมนต์ handleRowPointerMove) แปลงกลับเป็น "วางก่อนคีย์
                // ไหน" ตรงนี้ (null = วางท้ายสุด) เพื่อรู้ว่าจะแทรกเส้นก่อนแถวไหนตอนวาด
                const otherKeys = draggingKey ? orderedKeys.filter((k) => k !== draggingKey) : [];
                const insertBeforeKey = draggingKey && dragTargetIndex !== null
                  ? (otherKeys[dragTargetIndex] ?? null)
                  : undefined; // undefined = ไม่ได้ลากอยู่ ไม่ต้องวาดเส้นเลย
                return orderedKeys.map((key) => {
                  const item = selectedParts[key];
                  if (!item) return null;
                  const isEnabled = item.enabled !== false;
                  const isDragging = draggingKey === key;
                  const showIndicatorBefore = insertBeforeKey !== undefined && insertBeforeKey === key;
                  const showIndicatorAfter = insertBeforeKey === null && key === otherKeys[otherKeys.length - 1];
                  return (
                    <React.Fragment key={key}>
                      {showIndicatorBefore && <div className="jdp-drag-indicator" />}
                      <div
                        className={`jdp-selected-row${isEnabled ? '' : ' jdp-selected-row--disabled'}${isDragging ? ' jdp-selected-row--dragging' : ''}`}
                        ref={(node) => { rowNodeRefs.current[key] = node; }}
                        style={isDragging ? { transform: `translateY(${dragOffsetY}px)` } : undefined}
                        onPointerDown={(e) => handleRowPointerDown(e, key)}
                        onPointerMove={(e) => handleRowPointerMove(e, key)}
                        onPointerUp={(e) => handleRowPointerUp(e, key)}
                        onPointerCancel={(e) => handleRowPointerUp(e, key)}
                      >
                    <span className="jdp-selected-name">{item.part_name}</span>
                    {/* กลุ่มควบคุมทั้งสี่ (ปิดการมองเห็น/จำนวน/ราคา/ลบ) รวมเป็นก้อนเดียว
                        ไม่แยกกันห่อบรรทัดใหม่ทีละปุ่ม — กันปัญหาเดิมที่จอแคบแล้วปุ่มหลุด
                        กระจัดกระจาย/โดนตัดขอบ ถ้าพื้นที่ไม่พอก็ตกไปทั้งก้อนแทน */}
                    <div className="jdp-selected-controls">
                      <button
                        type="button"
                        className="jdp-selected-toggle"
                        onClick={() => toggleEnabled(key)}
                        aria-label={isEnabled ? 'ปิดการมองเห็น (ไม่นับราคา)' : 'เปิดการมองเห็น (นับราคา)'}
                        title={isEnabled ? 'ปิดการมองเห็น (ไม่นับราคา)' : 'เปิดการมองเห็น (นับราคา)'}
                      >
                        {isEnabled ? '✓ นับในราคา' : '✗ ไม่นับ'}
                      </button>
                      <div className="jdp-selected-qty">
                        <button type="button" onClick={() => changePartQty(key, -1)} aria-label="ลดจำนวน">−</button>
                        <span>{item.quantity}</span>
                        <button type="button" onClick={() => changePartQty(key, 1)} aria-label="เพิ่มจำนวน">+</button>
                      </div>
                      <label className="jdp-selected-price">
                        <span>฿</span>
                        <input
                          type="number"
                          min="0"
                          step="0.01"
                          placeholder="ราคา/หน่วย"
                          value={item.unitPrice}
                          onChange={(e) => updatePartPrice(key, e.target.value)}
                        />
                      </label>
                      <button type="button" className="jdp-selected-remove" onClick={() => removeSelected(key)} aria-label="ลบรายการ">
                        ลบ
                      </button>
                    </div>
                    {renderPriceExtra(key, item)}
                      </div>
                      {showIndicatorAfter && <div className="jdp-drag-indicator" />}
                    </React.Fragment>
                  );
                });
              })()}
              <div className="jdp-selected-total">รวม {selectedPartsTotal.toLocaleString('th-TH')} บาท</div>
            </div>
          )}

          {catalogLoading || itemsLoading ? (
            <div className="loading">กำลังโหลดรายการสินค้า/บริการ...</div>
          ) : (
            <>
              <div className="jdp-part-search">
                <input
                  type="search"
                  placeholder="พิมพ์ค้นหาอะไหล่/รายการ เช่น โช๊ค, ลูกหมาก, น้ำมัน..."
                  value={partSearch}
                  onChange={(e) => setPartSearch(e.target.value)}
                />
                {partSearch && (
                  <button type="button" onClick={() => setPartSearch('')} aria-label="ล้างคำค้นหา">✕</button>
                )}
              </div>
              {catalogCategories.length > 0 && (
                <div className="jdp-category-bar">
                  <button
                    type="button"
                    className={`jdp-category-chip ${!categoryFilter ? 'active' : ''}`}
                    onClick={() => setCategoryFilter('')}
                  >
                    ทั้งหมด
                  </button>
                  {catalogCategories.map((cat) => (
                    <button
                      type="button"
                      key={cat}
                      className={`jdp-category-chip ${categoryFilter === cat ? 'active' : ''}`}
                      onClick={() => setCategoryFilter(cat)}
                    >
                      {cat}
                    </button>
                  ))}
                </div>
              )}

              {filteredCatalogParts.length === 0 ? (
                <p className="empty-message">
                  {searchTokens.length > 0
                    ? `ไม่พบรายการที่ตรงกับ "${partSearch.trim()}" — ลองคำอื่น หรือเพิ่มใหม่ได้ด้านล่าง`
                    : 'ยังไม่มีรายการสินค้า/บริการในระบบ — เพิ่มใหม่ได้ด้านล่าง'}
                </p>
              ) : (
                <div className="jdp-item-grid">
                  {filteredCatalogParts.map((part) => {
                    const selected = part.kind === 'set'
                      ? Object.values(selectedParts).some((it) => it.setId === part.id)
                      : selectedParts[part.id];
                    return (
                      <button
                        type="button"
                        key={part.id}
                        className={`jdp-item-btn ${selected ? 'active' : ''} ${part.kind === 'set' ? 'jdp-item-set' : ''}`}
                        onClick={() => togglePart(part)}
                      >
                        {selected && <span className="jdp-item-check">✓</span>}
                        {part.part_name}
                        {part.kind === 'set' && <span className="jdp-item-set-badge">ชุดโปร</span>}
                      </button>
                    );
                  })}
                </div>
              )}
            </>
          )}

          <div className="jdp-add-part">
            {!showAddPart ? (
              <button type="button" onClick={() => setShowAddPart(true)}>
                + เพิ่มรายการใหม่
              </button>
            ) : (
              <form className="modal-form jdp-add-part-form" onSubmit={submitNewPart}>
                <label>ชื่อสินค้า/บริการ</label>
                <input
                  type="text"
                  value={newPart.part_name}
                  onChange={(e) => setNewPart({ ...newPart, part_name: e.target.value })}
                />
                <label>หมวดหมู่</label>
                <input
                  type="text"
                  list="jdp-category-options"
                  value={newPart.category}
                  onChange={(e) => setNewPart({ ...newPart, category: e.target.value })}
                />
                <datalist id="jdp-category-options">
                  {catalogCategories.map((c) => <option key={c} value={c} />)}
                </datalist>
                {addPartError && <p className="error-text">{addPartError}</p>}
                <div className="modal-actions">
                  <button type="submit" className="btn-primary" disabled={addingPart}>
                    {addingPart ? 'กำลังเพิ่ม...' : 'เพิ่ม'}
                  </button>
                  <button type="button" onClick={() => { setShowAddPart(false); setAddPartError(''); }} disabled={addingPart}>
                    ยกเลิก
                  </button>
                </div>
              </form>
            )}
          </div>

          <button
            type="button"
            className="btn-primary"
            disabled={busy || itemsLoading || activePartsList.length === 0}
            onClick={saveQuotationItems}
          >
            {busy ? 'กำลังบันทึก...' : job.quotation_id ? '+ เพิ่มรายการเข้าใบเสนอราคา' : 'บันทึกข้อมูล'}
          </button>
        </div>
      </div>
      )}

      <div className="dash-panel">
        <div className="dash-panel-title" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          บิลอื่นๆ ของงานนี้ {siblingQuotations.length > 0 && `(${siblingQuotations.length})`}
          <button type="button" onClick={() => setShowExtraBillModal(true)}>+ เพิ่มบิลใหม่</button>
        </div>
        <p style={{ fontSize: 13, color: '#6b7280', marginTop: -6 }}>
          แยกรายการที่ลูกค้าอยากทำวันหลัง/ขอใบเสนอราคาไว้ก่อนออกเป็นบิลต่างหาก ไม่กระทบบิลหลัก/สถานะคิวนี้
        </p>
        {siblingQuotations.length === 0 ? (
          <p className="empty-message">ยังไม่มีบิลแยก</p>
        ) : (
          <table className="quotation-table">
            <thead>
              <tr>
                <th>เลขที่</th>
                <th>สถานะ</th>
                <th>ยอดรวม</th>
                <th>มัดจำ</th>
              </tr>
            </thead>
            <tbody>
              {siblingQuotations.map((q) => (
                <tr key={q.id}>
                  <td>{q.quotation_no}</td>
                  <td>{QUOTATION_STATUS_TH[q.status] || q.status}{q.scheduled_date && ` — นัด ${new Date(q.scheduled_date).toLocaleDateString('th-TH')}`}</td>
                  <td>฿{Number(q.total_amount).toLocaleString('th-TH')}</td>
                  <td>{q.deposit_amount > 0 ? `฿${Number(q.deposit_amount).toLocaleString('th-TH')}` : '-'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <p style={{ fontSize: 12, color: '#9ca3af', marginTop: 6 }}>
          ดูรายละเอียด/พิมพ์บิลเหล่านี้ได้ที่ <Link to="/quotations">หน้าใบเสนอราคา</Link>
        </p>
      </div>

      {/* deleting the whole job is rare and cannot be undone: kept at the very end, away from the back button */}
      <div className="jdp-danger-zone">
        <span>เปิดงานผิดคัน/ซ้ำ ต้องการลบทิ้งทั้งงาน</span>
        <button type="button" className="btn-danger-outline" onClick={() => setShowDeleteConfirm(true)}>ลบงานนี้ทั้งงาน</button>
      </div>

      {showExtraBillModal && (
        <ExtraBillModal
          job={job}
          catalogParts={catalogParts}
          onClose={() => setShowExtraBillModal(false)}
          onCreated={() => { setShowExtraBillModal(false); loadSiblingQuotations(); }}
        />
      )}

      <div className="dash-panel">
        <div className="dash-panel-title">รูปรถตอนรับเข้า</div>
        <p style={{ fontSize: 13, color: '#6b7280', marginTop: -6 }}>
          เพิ่มรูปรถได้ทุกเมื่อ — เช่นงานที่รับคิวมาจากไลน์ยังไม่มีรูปตอนสร้าง หรือถ่ายตอนรับรถไม่ครบ
        </p>
        {intakePhotosError && <p className="error-text">{intakePhotosError}</p>}
        {intakePhotos.length > 0 && (
          <div className="job-photo-picker">
            {intakePhotos.map((p, idx) => (
              <div className="job-photo-thumb" key={p.id}>
                <span className="job-photo-num">{idx + 1}</span>
                <img src={p.photo_data} alt="" onClick={() => setLightboxSrc(p.photo_data)} />
                <div className="job-photo-thumb-actions">
                  <button type="button" disabled={intakePhotosBusy || idx === 0} onClick={() => handleMoveIntakePhoto(p.id, -1)}>◀</button>
                  <button type="button" disabled={intakePhotosBusy} onClick={() => handleDeleteIntakePhoto(p.id)}>✕</button>
                  <button type="button" disabled={intakePhotosBusy || idx === intakePhotos.length - 1} onClick={() => handleMoveIntakePhoto(p.id, 1)}>▶</button>
                </div>
              </div>
            ))}
          </div>
        )}
        <div className="job-photo-add-row">
          <label className="btn job-photo-add-btn">
            📷 ถ่ายรูป
            <input type="file" accept={IMAGE_ACCEPT} capture="environment" multiple hidden disabled={intakePhotosBusy} onChange={handleAddIntakePhotos} />
          </label>
          <label className="btn job-photo-add-btn">
            🖼️ เลือกรูป
            <input type="file" accept={IMAGE_ACCEPT} multiple hidden disabled={intakePhotosBusy} onChange={handleAddIntakePhotos} />
          </label>
          {intakePhotosBusy && <span style={{ fontSize: 13, color: '#6b7280' }}>กำลังบันทึก...</span>}
        </div>
      </div>

      {canAddPartPhotos && (
        <div className="dash-panel">
          <div className="dash-panel-title">รูปอะไหล่ของใหม่</div>
          <p style={{ fontSize: 13, color: '#6b7280', marginTop: -6 }}>
            {job.case_id
              ? 'ถ่ายรูปอะไหล่ของใหม่ที่เปลี่ยนให้ลูกค้า เก็บไว้เป็นหลักฐานของเคสนี้'
              : 'ถ่ายรูปอะไหล่ของใหม่ตามรายการที่เปลี่ยน ให้ลูกค้าดูได้ว่าเปลี่ยนของจริงตามที่เสนอราคาไว้'}
          </p>
          {partPhotosError && <p className="error-text">{partPhotosError}</p>}
          {partPhotos.length > 0 && (
            <div className="job-photo-picker">
              {partPhotos.map((p, idx) => (
                <div className="job-photo-thumb" key={p.id}>
                  <span className="job-photo-num">{idx + 1}</span>
                  <img src={p.photo_data} alt="" onClick={() => setLightboxSrc(p.photo_data)} />
                  <div className="job-photo-thumb-actions">
                    <button type="button" disabled={partPhotosBusy || idx === 0} onClick={() => handleMovePartPhoto(p.id, -1)}>◀</button>
                    <button type="button" disabled={partPhotosBusy} onClick={() => handleDeletePartPhoto(p.id)}>✕</button>
                    <button type="button" disabled={partPhotosBusy || idx === partPhotos.length - 1} onClick={() => handleMovePartPhoto(p.id, 1)}>▶</button>
                  </div>
                </div>
              ))}
            </div>
          )}
          <div className="job-photo-add-row">
            <label className="btn job-photo-add-btn">
              📷 ถ่ายรูป
              <input type="file" accept={IMAGE_ACCEPT} capture="environment" multiple hidden disabled={partPhotosBusy} onChange={handleAddPartPhotos} />
            </label>
            <label className="btn job-photo-add-btn">
              🖼️ เลือกรูป
              <input type="file" accept={IMAGE_ACCEPT} multiple hidden disabled={partPhotosBusy} onChange={handleAddPartPhotos} />
            </label>
            {partPhotosBusy && <span style={{ fontSize: 13, color: '#6b7280' }}>กำลังบันทึก...</span>}
          </div>
        </div>
      )}

      <div className="dash-panel">
        <div className="dash-panel-title">ประวัติสถานะ</div>
        <ul className="job-history-list">
          {(job.history || []).map((h, i) => (
            <li key={i}>
              <span className={`status-badge ${jobStatusDef(h.status).badge}`}>{jobStatusDef(h.status).label}</span>
              <span className="job-history-time">{formatDbDateTime(h.changed_at)}</span>
              <span className="job-history-by">{h.full_name || h.username || '-'}</span>
            </li>
          ))}
        </ul>
      </div>

      {showSchedule && (
        <div className="modal-backdrop" onClick={() => setShowSchedule(false)}>
          <div className="modal-card" style={{ maxWidth: 360 }} onClick={(e) => e.stopPropagation()}>
            <h3 className="modal-title">นัดวันมาทำ</h3>
            <div className="modal-form">
              <label>วันที่นัด</label>
              <input type="date" value={scheduleDate} min={todayStr()} onChange={(e) => setScheduleDate(e.target.value)} />
              {error && <p className="error-text">{error}</p>}
              <div className="modal-actions">
                <button type="button" className="btn-primary" disabled={busy} onClick={handleSchedule}>
                  {busy ? 'กำลังบันทึก...' : 'บันทึก'}
                </button>
                <button type="button" onClick={() => setShowSchedule(false)} disabled={busy}>ยกเลิก</button>
              </div>
            </div>
          </div>
        </div>
      )}

      {showDeposit && (
        <div className="modal-backdrop" onClick={() => setShowDeposit(false)}>
          <div className="modal-card" style={{ maxWidth: 380 }} onClick={(e) => e.stopPropagation()}>
            <h3 className="modal-title">รับมัดจำ</h3>
            <p style={{ color: '#6b7280', fontSize: 13, marginTop: -4 }}>
              ลูกค้าวางมัดจำแล้วขับรถกลับไปก่อน (รออะไหล่) — รถจะออกจากคิววันนี้ ไปรออยู่หน้ามัดจำ
              พอนัดวันได้แล้วค่อยกด "สร้างคิว" จากหน้านั้น
            </p>
            <div className="modal-form">
              <label>ยอดมัดจำ (บาท)</label>
              <input
                type="number" min="0" step="0.01" autoFocus
                value={depositAmount}
                onChange={(e) => setDepositAmount(e.target.value)}
              />
              <label>วันที่มัดจำ</label>
              <input type="date" value={depositDate} onChange={(e) => setDepositDate(e.target.value)} />
              {error && <p className="error-text">{error}</p>}
              <div className="modal-actions">
                <button type="button" className="btn-primary" disabled={busy} onClick={handleDeposit}>
                  {busy ? 'กำลังบันทึก...' : 'บันทึกมัดจำ'}
                </button>
                <button type="button" onClick={() => setShowDeposit(false)} disabled={busy}>ยกเลิก</button>
              </div>
            </div>
          </div>
        </div>
      )}

      {showDecline && (
        <DeclineReasonModal
          quotation={{ quotation_no: job.quotation_no || job.job_no, customer_name: job.customer_name }}
          loading={busy}
          onConfirm={handleDeclineConfirm}
          onCancel={() => setShowDecline(false)}
        />
      )}

      </fieldset>

      {showPrintModal && job.quotation_id && (
        <QuotationPrintModal
          quotation={{ id: job.quotation_id }}
          onClose={() => { setShowPrintModal(false); load({ silent: true }); }}
        />
      )}

      {/* ยังไม่มีใบเสนอราคาจริง — ประกอบข้อมูลแสดงผล/พิมพ์จากงาน+ร่าง (quote_draft)
          ตรงๆ ไม่ fetch จาก /quotations/:id (ยังไม่มีให้ fetch) ลายเซ็นบันทึกกลับไป
          ที่ร่างบนงานนี้แทน ไม่ใช่ใบเสนอราคา (skipFetch/markPrintedUrl=null เพราะ
          ยังไม่ใช่เอกสารจริงที่ต้องติดตามว่า "พิมพ์แล้ว") */}
      {showPrintModal && !job.quotation_id && job.quote_draft?.items?.length > 0 && (
        <QuotationPrintModal
          quotation={{
            id: null,
            quotation_no: null,
            quotation_date: todayStr(),
            queue_no: job.queue_no,
            symptom: job.symptom,
            customer_name: job.customer_name,
            phone: job.phone,
            brand: job.brand,
            model: job.model,
            color: job.color,
            license_plate: job.license_plate,
            mileage: job.mileage_in,
            items: job.quote_draft.items,
            remark: job.quote_draft.remark,
            customer_signature: job.quote_draft.customer_signature,
            staff_signature: job.quote_draft.staff_signature,
            staff_name: job.quote_draft.staff_name,
            deposit_amount: job.quote_draft.deposit_amount,
            deposit_date: job.quote_draft.deposit_date,
          }}
          skipFetch
          signatureUrl={`/jobs/${id}/quote-draft/signature`}
          staffSignatureUrl={`/jobs/${id}/quote-draft/staff-signature`}
          markPrintedUrl={null}
          onClose={() => { setShowPrintModal(false); load({ silent: true }); }}
        />
      )}

      {showWorksheetModal && (
        <RepairWorksheetPrintModal
          data={{
            job_no: job.job_no,
            queue_no: job.queue_no,
            date: todayStr(),
            symptom: job.symptom,
            customer_name: job.customer_name,
            phone: job.phone,
            vehicle: { brand: job.brand, model: job.model, color: job.color, license_plate: job.license_plate, mileage: job.mileage_in },
            items: worksheetPartsList.map((p) => ({ product_name: p.part_name, quantity: p.quantity })),
            warranty_no: warrantyNo,
          }}
          markPrintedUrl={`/jobs/${id}/mark-worksheet-printed`}
          onClose={() => { setShowWorksheetModal(false); load({ silent: true }); }}
        />
      )}

      {lightboxSrc && <PhotoLightbox src={lightboxSrc} onClose={() => setLightboxSrc(null)} />}

      {showDeleteConfirm && (
        <div className="modal-backdrop" onClick={() => setShowDeleteConfirm(false)}>
          <div className="modal-card" style={{ maxWidth: 380 }} onClick={(e) => e.stopPropagation()}>
            <h3 className="modal-title">ลบงานนี้?</h3>
            <p>ยืนยันลบงาน {job.job_no} — คิว {job.queue_no || '-'} ของ {job.customer_name || 'ลูกค้า'} ข้อมูลนี้จะหายถาวร กู้คืนไม่ได้</p>
            {error && <p className="error-text">{error}</p>}
            <div className="modal-actions">
              <button type="button" className="btn-danger" disabled={busy} onClick={handleDeleteJob}>
                {busy ? 'กำลังลบ...' : 'ยืนยันลบ'}
              </button>
              <button type="button" onClick={() => setShowDeleteConfirm(false)} disabled={busy}>ยกเลิก</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
