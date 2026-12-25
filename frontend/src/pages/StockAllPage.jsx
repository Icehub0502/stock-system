import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useLocation } from 'react-router-dom';
import client from '../api/client';
import { useAuth } from '../context/AuthContext';
import { canMoveStock, hasRole } from '../utils/roles';
import useRealtimeEvent from '../hooks/useRealtimeEvent';
import StockPairModal, { StockPairButton } from '../components/StockPairModal';
import StockExcelButtons from '../components/StockExcelButtons';
import { positionsFor, positionLabel, POSITION_COLOR, NEUTRAL_POSITION_COLOR } from '../utils/stockPositions';
import { unitOf, UNIT_KEY, UNIT_LABEL } from '../utils/stockUnit';
import StockUnitPicker from '../components/StockUnitPicker';

const ALL_TAB = 'all';
const emptyFitment = { brand: '', model: '', year_from: '', year_to: '' };
const emptyForm = {
  category_id: '', oem_code: '', description: '', has_sides: false, has_axles: false, has_levels: false,
  stock_qty: 0, stocks: {}, codes: {}, min_stock: 1, count_unit: '', fitments: [], qty_reason: '', qty_note: '', location: '',
  ref_code: '', supplier_name: '', cost: '',
};
// cost per piece as the form shows it: '' when not typed
const costText = (value) => (value === null || value === undefined || value === '' ? '' : String(Number(value)));
// why a manager changes a quantity by hand (backend QTY_REASONS); staff change stock through bills, deductions and counts
const QTY_REASONS = [
  ['recount', 'นับใหม่แล้วไม่ตรง'],
  ['damaged', 'ของเสีย/ชำรุด'],
  ['returned', 'คืนร้านอะไหล่'],
  ['found', 'เจอของเพิ่ม'],
  ['other', 'อื่นๆ (พิมพ์รายละเอียด)'],
];
function PositionChip({ position }) {
  const color = POSITION_COLOR[position] || NEUTRAL_POSITION_COLOR;
  return (
    <span className="stock-all-chip-pos" style={{ color: color.fg, background: color.bg }}>
      {positionLabel(position)}
    </span>
  );
}

// ของแยกตำแหน่ง ต้องมีครบทุกตำแหน่งถึงใช้ได้ → นับเป็น "ใกล้หมด/หมด" ตามตำแหน่งที่น้อยที่สุด
function effectiveQty(item) {
  return item.positions.length > 0 ? Math.min(...item.positions.map((p) => p.qty)) : item.stock_qty;
}

// supplier filter value for items with no supplier typed
const NO_SUPPLIER = '__none__';
const supplierKey = (item) => (item.supplier_name || '').trim() || NO_SUPPLIER;

function formatFitment(f) {
  const years = f.year_from && f.year_to
    ? (f.year_from === f.year_to ? `${f.year_from}` : `${f.year_from}-${f.year_to}`)
    : (f.year_from ? `${f.year_from}+` : (f.year_to ? `ถึง ${f.year_to}` : ''));
  return `${f.brand} ${f.model}${years ? ` ${years}` : ''}`;
}

const REASON_LABEL = { create: 'เพิ่มรายการ', adjust: 'ปรับ +/−', set: 'ตั้งยอด', deduct: 'ตัดสต๊อก', receive: 'รับเข้า', count: 'นับสต๊อก' };

// จำนวนคงเหลือ: ตัวเลขสีปกติ (ไม่ใช้สีบอกสถานะที่ตัวเลข) ส่วนของใกล้หมด/หมดมีไอคอนเตือนข้างตัวเลข
// ⚠ สามเหลี่ยม = ใกล้หมด (จำนวน ≤ ค่าแจ้งเตือน) · ⊘ วงกลมกากบาท = หมดแล้ว (0)
function StockAlertIcon({ qty, minStock }) {
  if (qty === 0) {
    return (
      <span className="stock-all-alert stock-all-alert--out" title="หมดแล้ว" role="img" aria-label="หมดแล้ว">
        <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
          <circle cx="12" cy="12" r="9.5" /><path d="M8.5 8.5l7 7M15.5 8.5l-7 7" />
        </svg>
      </span>
    );
  }
  if (qty <= minStock) {
    return (
      <span className="stock-all-alert stock-all-alert--low" title="ใกล้หมด" role="img" aria-label="ใกล้หมด">
        <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M12 3.5L2.5 20h19L12 3.5z" /><path d="M12 10v4.5M12 17.4v.1" />
        </svg>
      </span>
    );
  }
  return null;
}

function QtyBadge({ qty, minStock, unit }) {
  return (
    <span className="stock-all-qty-wrap">
      <span className="stock-all-qty">{qty}</span>
      <span className={`stock-unit${unit === 'คู่' ? ' stock-unit--pair' : ''}`}>{unit}</span>
      <StockAlertIcon qty={qty} minStock={minStock} />
    </span>
  );
}

function formatDateTime(value) {
  const d = new Date(value);
  return Number.isNaN(d.getTime())
    ? ''
    : d.toLocaleString('th-TH', { dateStyle: 'short', timeStyle: 'short' });
}

export default function StockAllPage() {
  const { user } = useAuth();
  const mayEditStock = canMoveStock(user);
  // quantities change through bills, deductions and stock counts; by hand only a manager, with a reason
  const mayEditQty = hasRole(user, 'manager') && mayEditStock;
  const [categories, setCategories] = useState([]);
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(true);
  const [activeTab, setActiveTab] = useState(ALL_TAB);
  const [searchTerm, setSearchTerm] = useState('');
  const location = useLocation();
  // the dashboard's low-stock card opens this page already filtered
  const [stockFilter, setStockFilter] = useState(() => (location.state?.stockFilter === 'low' ? 'low' : '')); // '' | 'low' | 'out'
  const [supplierFilter, setSupplierFilter] = useState(''); // '' = every supplier
  const [errorMsg, setErrorMsg] = useState('');
  const [loadError, setLoadError] = useState(''); // list loading only: a background refresh never clears a form error

  const [showForm, setShowForm] = useState(false);
  const [showPair, setShowPair] = useState(false);
  const [editingItem, setEditingItem] = useState(null);
  const [form, setForm] = useState(emptyForm);
  // the quantities typed differ from the item's (an edit then needs a reason)
  const qtyChanged = Boolean(editingItem) && (editingItem.positions.length > 0
    ? editingItem.positions.some((p) => Number(form.stocks[p.position]) !== p.qty)
    : Number(form.stock_qty) !== editingItem.stock_qty);
  const [saving, setSaving] = useState(false);
  const [movements, setMovements] = useState([]);
  const [suppliers, setSuppliers] = useState([]); // names offered in the ผู้ขาย box

  // ── เลือกหลายรายการเพื่อพิมพ์ป้าย QR (เหมือนหน้า StockRack เดิม) ──
  // หนึ่งรายการแยกตำแหน่งได้หลายป้าย (หนึ่งป้ายต่อรหัสอะไหล่ ของแต่ละตำแหน่ง) ป้ายพิมพ์ผ่าน
  // #qr-print-area ตัวเดียวกับหน้าเดิม (สไตล์อยู่ใน app.css) QR เป็นรหัสล้วน ๆ จึงสแกนที่
  // หน้า /scan ได้ และป้ายเก่าที่ติดของไปแล้วก็ใช้ต่อได้เพราะรหัสเดียวกัน
  // ดู QR ของรายการเดียว (ปุ่ม QR ท้ายแต่ละบรรทัด) — เปิดให้พนักงานสแกนจากหน้าจอได้ทีละรายการ
  // หรือกดพิมพ์เฉพาะรายการนี้ ({ item, labels, loading, error } | null)
  const [qrView, setQrView] = useState(null);

  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState([]);
  const [printLoading, setPrintLoading] = useState(false);
  const [printQueue, setPrintQueue] = useState([]);

  const load = useCallback(async () => {
    try {
      const [catRes, itemRes] = await Promise.all([
        client.get('/stock-items/categories'),
        client.get('/stock-items'),
      ]);
      setCategories(catRes.data);
      setItems(itemRes.data);
      setLoadError('');
    } catch (err) {
      setLoadError(err.response?.data?.error || 'โหลดข้อมูลไม่สำเร็จ');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  // supplier names for the form, read each time it opens (a new name typed on a bill shows up)
  useEffect(() => {
    if (!showForm) return undefined;
    let alive = true;
    client.get('/suppliers')
      .then((res) => { if (alive) setSuppliers(res.data.data.map((s) => s.name)); })
      .catch(() => {}); // the box still takes a typed name
    return () => { alive = false; };
  }, [showForm]);

  // สั่งพิมพ์เมื่อโหลดป้ายเสร็จ (หน่วงเล็กน้อยให้รูป QR เรนเดอร์ก่อน) และล้างคิวหลังพิมพ์/ยกเลิก
  useEffect(() => {
    if (printQueue.length === 0) return undefined;
    const timer = setTimeout(() => window.print(), 300);
    return () => clearTimeout(timer);
  }, [printQueue]);

  useEffect(() => {
    const handleAfterPrint = () => setPrintQueue([]);
    window.addEventListener('afterprint', handleAfterPrint);
    return () => window.removeEventListener('afterprint', handleAfterPrint);
  }, []);

  // ฟอร์มเปิดอยู่ = กำลังพิมพ์ ไม่รีเฟรชทับ (ข้อมูลฟอร์มอยู่ใน state แยกอยู่แล้ว แต่รายการ
  // ข้างหลังเปลี่ยนได้ปลอดภัย) — รีเฟรชเงียบ ๆ ทุกครั้งที่เครื่องอื่นแก้สต๊อก
  useRealtimeEvent(['stock:item-created', 'stock:item-updated', 'stock:item-deleted'], load);

  const countsByCategory = useMemo(() => {
    const map = {};
    items.forEach((i) => { map[i.category_id] = (map[i.category_id] || 0) + 1; });
    return map;
  }, [items]);

  const visibleItems = useMemo(() => {
    const term = searchTerm.trim().toLowerCase();
    return items.filter((i) => {
      // ค้นหา/กรองเฉพาะหมวดที่เลือกอยู่ (แท็บ "ทั้งหมด" = ค้นทุกหมวด)
      if (activeTab !== ALL_TAB && i.category_id !== activeTab) return false;
      if (term && !`${i.oem_code} ${i.positions.map((p) => p.oem_code || '').join(' ')} ${i.description} ${i.fitments.map(formatFitment).join(' ')}`.toLowerCase().includes(term)) return false;
      const qty = effectiveQty(i);
      if (stockFilter === 'out' && qty !== 0) return false;
      if (stockFilter === 'low' && !(qty > 0 && qty <= i.min_stock)) return false;
      if (supplierFilter && supplierKey(i) !== supplierFilter) return false;
      return true;
    });
  }, [items, activeTab, searchTerm, stockFilter, supplierFilter]);

  // suppliers found on the items, with how many items each (named ones A–Z, "no supplier" last)
  const supplierOptions = useMemo(() => {
    const counts = new Map();
    items.forEach((i) => { const key = supplierKey(i); counts.set(key, (counts.get(key) || 0) + 1); });
    // the chosen supplier stays listed (0) after its last item moved to another one: the box and the table then agree
    if (supplierFilter && !counts.has(supplierFilter)) counts.set(supplierFilter, 0);
    return [...counts.entries()]
      .sort(([a], [b]) => (a === NO_SUPPLIER) - (b === NO_SUPPLIER) || a.localeCompare(b, 'th'))
      .map(([key, count]) => ({ key, count, label: key === NO_SUPPLIER ? 'ไม่ระบุผู้ขาย' : key }));
  }, [items, supplierFilter]);

  // what is left of the chosen supplier's parts (within the tab/search/filters in use)
  const supplierSummary = useMemo(() => {
    if (!supplierFilter) return null;
    const out = visibleItems.filter((i) => effectiveQty(i) === 0).length;
    return { total: visibleItems.length, inStock: visibleItems.length - out, out };
  }, [supplierFilter, visibleItems]);

  const brandOptions = useMemo(
    () => [...new Set(items.flatMap((i) => i.fitments.map((f) => f.brand)))].sort(),
    [items]
  );
  const modelOptions = useMemo(
    () => [...new Set(items.flatMap((i) => i.fitments.map((f) => f.model)))].sort(),
    [items]
  );

  const formPositions = positionsFor(form.has_sides, form.has_axles, form.has_levels);
  // what the quantities in the form count
  const formUnit = form.has_sides ? 'ชิ้น' : (form.count_unit ? UNIT_LABEL[form.count_unit] : unitOf(form.description));

  const showCategoryColumn = activeTab === ALL_TAB;
  const activeCategory = categories.find((c) => c.id === activeTab) || null;

  async function handleShowQr(item) {
    setQrView({ item, labels: [], loading: true, error: '' });
    try {
      const res = await client.get('/stock-receive/qrcodes', { params: { ids: String(item.id) } });
      setQrView({
        item,
        labels: res.data.labels,
        loading: false,
        error: res.data.labels.length === 0 ? 'รายการนี้ยังไม่มีรหัสอะไหล่ จึงยังไม่มี QR — กด "แก้ไข" เพื่อใส่รหัสก่อน' : '',
      });
    } catch (err) {
      setQrView({ item, labels: [], loading: false, error: err.response?.data?.error || 'โหลด QR Code ไม่สำเร็จ' });
    }
  }

  function toggleSelectMode() {
    setSelectMode((prev) => !prev);
    setSelectedIds([]);
  }

  function toggleSelectOne(id) {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  }

  async function handlePrintSelected() {
    // เฉพาะรายการที่ยังมีอยู่ในตาราง (เครื่องอื่นอาจซ่อนไปแล้วระหว่างเลือก)
    const ids = selectedIds.filter((id) => items.some((i) => i.id === id));
    if (ids.length === 0) return;
    setPrintLoading(true);
    setErrorMsg('');
    try {
      const res = await client.get('/stock-receive/qrcodes', { params: { ids: ids.join(',') } });
      if (res.data.labels.length === 0) {
        setErrorMsg('รายการที่เลือกยังไม่มีรหัสอะไหล่ จึงไม่มี QR ให้พิมพ์');
      } else {
        setPrintQueue(res.data.labels);
      }
    } catch (err) {
      setErrorMsg(err.response?.data?.error || 'โหลด QR Code ไม่สำเร็จ ลองใหม่อีกครั้ง');
    } finally {
      setPrintLoading(false);
    }
  }

  function openAdd() {
    setEditingItem(null);
    setMovements([]);
    setForm({ ...emptyForm, category_id: activeCategory ? activeCategory.id : (categories[0]?.id ?? '') });
    setErrorMsg('');
    setShowForm(true);
  }

  async function openEdit(item) {
    setEditingItem(item);
    setForm({
      category_id: item.category_id,
      oem_code: item.oem_code,
      description: item.description,
      has_sides: Boolean(item.has_sides),
      has_axles: Boolean(item.has_axles),
      has_levels: Boolean(item.has_levels),
      stock_qty: item.stock_qty,
      stocks: Object.fromEntries(item.positions.map((p) => [p.position, p.qty])),
      codes: Object.fromEntries(item.positions.map((p) => [p.position, p.oem_code || ''])),
      min_stock: item.min_stock,
      count_unit: UNIT_KEY[item.unit],
      location: item.location || '',
      ref_code: item.ref_code || '',
      supplier_name: item.supplier_name || '',
      cost: costText(item.manual_cost),
      fitments: item.fitments.map((f) => ({
        brand: f.brand, model: f.model, year_from: f.year_from ?? '', year_to: f.year_to ?? '',
      })),
      qty_reason: '',
      qty_note: '',
    });
    setMovements([]);
    setErrorMsg('');
    setShowForm(true);
    try {
      const res = await client.get(`/stock-items/${item.id}/movements`);
      setMovements(res.data);
    } catch {
      // ประวัติโหลดไม่ได้ไม่กระทบการแก้ไข
    }
  }

  function closeForm() {
    setShowForm(false);
    setEditingItem(null);
    setErrorMsg('');
  }

  async function handleSubmit(e) {
    e.preventDefault();
    if (formPositions.length > 0 && !formPositions.some((p) => (form.codes[p] || '').trim())) {
      setErrorMsg('กรุณากรอกรหัสอะไหล่ อย่างน้อยหนึ่งตำแหน่ง');
      return;
    }
    setSaving(true);
    setErrorMsg('');
    try {
      const payload = {
        category_id: Number(form.category_id),
        oem_code: form.oem_code,
        codes: Object.fromEntries(formPositions.map((p) => [p, form.codes[p] || ''])),
        description: form.description,
        min_stock: Number(form.min_stock),
        location: form.location,
        ref_code: form.ref_code,
        supplier_name: form.supplier_name,
        // sent only when typed or changed, so saving other fields never touches the cost
        cost: form.cost.trim() !== costText(editingItem?.manual_cost) ? form.cost.trim() : undefined,
        count_unit: form.has_sides ? undefined : form.count_unit || UNIT_KEY[unitOf(form.description)],
        // แถวที่ยังไม่กรอกยี่ห้อ/รุ่นเลย (กด "เพิ่มรุ่นรถ" ค้างไว้) ไม่ส่งไป
        fitments: form.fitments.filter((f) => f.brand.trim() || f.model.trim()),
      };
      if (editingItem) {
        if (qtyChanged && !form.qty_reason) {
          setErrorMsg('กรุณาเลือกเหตุผลที่แก้จำนวน');
          setSaving(false);
          return;
        }
        const note = form.qty_note;
        const reason = form.qty_reason;
        if (editingItem.positions.length > 0) {
          for (const { position, qty } of editingItem.positions) {
            const value = Number(form.stocks[position]);
            if (value !== qty) {
              await client.patch(`/stock-items/${editingItem.id}/qty`, { position, set_to: value, expected_qty: qty, reason, note });
            }
          }
        } else if (Number(form.stock_qty) !== editingItem.stock_qty) {
          await client.patch(`/stock-items/${editingItem.id}/qty`, { set_to: Number(form.stock_qty), expected_qty: editingItem.stock_qty, reason, note });
        }
        await client.put(`/stock-items/${editingItem.id}`, payload);
      } else {
        await client.post('/stock-items', {
          ...payload,
          has_sides: form.has_sides,
          has_axles: form.has_axles,
          has_levels: form.has_levels,
          stock_qty: Number(form.stock_qty),
          stocks: Object.fromEntries(
            positionsFor(form.has_sides, form.has_axles, form.has_levels).map((p) => [p, Number(form.stocks[p] || 0)])
          ),
        });
      }
      closeForm();
      await load();
    } catch (err) {
      if (err.response?.status === 409 && editingItem) {
        // someone received or paid this item out meanwhile: take the latest numbers as the new starting point,
        // keep what was typed, and say so until the person saves again
        try {
          const fresh = (await client.get('/stock-items')).data;
          setItems(fresh);
          const latest = fresh.find((i) => i.id === editingItem.id);
          if (latest) setEditingItem(latest);
          const now = latest
            ? (latest.positions.length > 0
              ? latest.positions.map((p) => `${positionLabel(p.position)} ${p.qty}`).join(', ')
              : String(latest.stock_qty))
            : '';
          setErrorMsg(`ยอดของรายการนี้เพิ่งเปลี่ยน (มีการรับเข้า/ตัดสต๊อกระหว่างที่แก้) — ยอดล่าสุดคือ ${now} ยังไม่ได้บันทึกอะไร ตรวจตัวเลขแล้วกดบันทึกอีกครั้ง`);
        } catch {
          setErrorMsg(err.response.data?.error || 'บันทึกไม่สำเร็จ');
        }
      } else {
        setErrorMsg(err.response?.data?.error || 'บันทึกไม่สำเร็จ');
      }
    } finally {
      setSaving(false);
    }
  }

  function updateFitment(index, field, value) {
    setForm((prev) => ({
      ...prev,
      fitments: prev.fitments.map((f, i) => (i === index ? { ...f, [field]: value } : f)),
    }));
  }

  function addFitment() {
    setForm((prev) => ({ ...prev, fitments: [...prev.fitments, { ...emptyFitment }] }));
  }

  function removeFitment(index) {
    setForm((prev) => ({ ...prev, fitments: prev.fitments.filter((_, i) => i !== index) }));
  }

  async function handleUnpair() {
    if (!window.confirm(`แยก "${editingItem.oem_code}" กลับเป็น 2 รายการ? ยอดของแต่ละข้างและประวัติจะกลับไปอยู่กับรายการของมัน`)) return;
    try {
      await client.post(`/stock-items/${editingItem.id}/unpair`);
      closeForm();
      load();
    } catch (err) {
      setErrorMsg(err.response?.data?.error || 'แยกคู่ไม่สำเร็จ');
    }
  }

  async function handleHide() {
    if (!editingItem) return;
    if (!window.confirm(`ซ่อนรายการ "${editingItem.oem_code}" ออกจากสต๊อก?\n(ประวัติยังเก็บไว้ ไม่ได้ลบจริง)`)) return;
    try {
      await client.delete(`/stock-items/${editingItem.id}`);
      closeForm();
      await load();
    } catch (err) {
      setErrorMsg(err.response?.data?.error || 'ลบรายการไม่สำเร็จ');
    }
  }

  async function handleAddCategory() {
    const name = window.prompt('ชื่อหมวดหมู่ใหม่');
    if (!name || !name.trim()) return;
    try {
      const res = await client.post('/stock-items/categories', { name });
      await load();
      setActiveTab(res.data.id);
    } catch (err) {
      alert(err.response?.data?.error || 'เพิ่มหมวดหมู่ไม่สำเร็จ');
    }
  }

  async function handleRenameCategory() {
    if (!activeCategory) return;
    const name = window.prompt('แก้ชื่อหมวดหมู่', activeCategory.name);
    if (!name || !name.trim() || name.trim() === activeCategory.name) return;
    try {
      await client.put(`/stock-items/categories/${activeCategory.id}`, { name });
      await load();
    } catch (err) {
      alert(err.response?.data?.error || 'แก้ชื่อหมวดหมู่ไม่สำเร็จ');
    }
  }

  if (loading) return <div className="loading container">กำลังโหลด...</div>;

  return (
    <div className="office-dashboard container">
      <div className="dashboard-header">
        <h2>สต๊อกรวม <span className="dashboard-header-sub">— แยกตามหมวดหมู่ ค้นด้วยรหัสอะไหล่</span></h2>
        <div className="header-actions">
          {!selectMode ? (
            <>
              <button type="button" onClick={toggleSelectMode}>🖨️ พิมพ์ป้าย QR หลายชิ้น</button>
              <StockPairButton onClick={() => setShowPair(true)} />
              <StockExcelButtons canImport={mayEditQty} onImported={load} onError={setErrorMsg} />
              {mayEditStock && <button className="btn-primary" onClick={openAdd} disabled={categories.length === 0}>+ เพิ่มอะไหล่เข้าสต๊อก</button>}
            </>
          ) : (
            <>
              <button type="button" onClick={() => setSelectedIds(visibleItems.map((i) => i.id))}>เลือกทั้งหมดที่เห็น</button>
              <button type="button" onClick={() => setSelectedIds([])}>ล้างที่เลือก</button>
              <button type="button" className="btn-primary" disabled={selectedIds.length === 0 || printLoading}
                onClick={handlePrintSelected}>
                {printLoading ? 'กำลังโหลด...' : `พิมพ์ QR ที่เลือก (${selectedIds.length})`}
              </button>
              <button type="button" onClick={toggleSelectMode}>ยกเลิก</button>
            </>
          )}
        </div>
      </div>

      <div className="stock-all-tabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === ALL_TAB}
          className={`stock-all-tab${activeTab === ALL_TAB ? ' stock-all-tab--active' : ''}`}
          onClick={() => setActiveTab(ALL_TAB)}
        >
          ทั้งหมด <span className="stock-all-tab-count">{items.length}</span>
        </button>
        {categories.map((c) => (
          <button
            key={c.id}
            type="button"
            role="tab"
            aria-selected={activeTab === c.id}
            className={`stock-all-tab${activeTab === c.id ? ' stock-all-tab--active' : ''}`}
            onClick={() => setActiveTab(c.id)}
          >
            {c.name} <span className="stock-all-tab-count">{countsByCategory[c.id] || 0}</span>
          </button>
        ))}
        {mayEditStock && <button type="button" className="stock-all-tab stock-all-tab--add" onClick={handleAddCategory}>+ หมวดใหม่</button>}
        {activeCategory && (
          <button type="button" className="stock-all-tab stock-all-tab--add" onClick={handleRenameCategory}>✏️ แก้ชื่อหมวด</button>
        )}
      </div>

      <div className="search-bar">
        <input
          type="text"
          placeholder={activeCategory ? `ค้นหาในหมวด ${activeCategory.name} (รหัสอะไหล่ / รายละเอียด / รุ่นรถ)...` : 'ค้นหาในทุกหมวด (รหัสอะไหล่ / รายละเอียด / รุ่นรถ)...'}
          value={searchTerm}
          onChange={(e) => setSearchTerm(e.target.value)}
        />
        {searchTerm && (
          <button type="button" className="search-clear" onClick={() => setSearchTerm('')} aria-label="ล้างคำค้นหา">✕</button>
        )}
      </div>

      <div className="stock-all-filters">
        <span className="stock-all-filters-label">กรอง:</span>
        <button type="button" className={`stock-all-chip${stockFilter === 'low' ? ' stock-all-chip--active' : ''}`}
          onClick={() => setStockFilter(stockFilter === 'low' ? '' : 'low')}>⚠️ ใกล้หมด</button>
        <button type="button" className={`stock-all-chip${stockFilter === 'out' ? ' stock-all-chip--active' : ''}`}
          onClick={() => setStockFilter(stockFilter === 'out' ? '' : 'out')}>❌ หมด</button>
        <select className={`stock-all-supplier${supplierFilter ? ' stock-all-supplier--active' : ''}`}
          value={supplierFilter} onChange={(e) => setSupplierFilter(e.target.value)} aria-label="กรองตามผู้ขาย">
          <option value="">🏪 ผู้ขาย: ทั้งหมด</option>
          {supplierOptions.map((s) => <option key={s.key} value={s.key}>{s.label} ({s.count})</option>)}
        </select>
        {supplierSummary && (
          <span className="stock-all-supplier-summary">
            {supplierSummary.total} รายการ · มีของ {supplierSummary.inStock} · หมด {supplierSummary.out}
          </span>
        )}
      </div>

      {(loadError || errorMsg) && !showForm && <p className="error-text">{loadError || errorMsg}</p>}

      <div className="table-wrapper">
        <table className="rack-table">
          <thead>
            <tr>
              {selectMode && <th></th>}
              {showCategoryColumn && <th>หมวด</th>}
              <th>รหัสอะไหล่</th>
              <th>รายละเอียด</th>
              <th>ใช้กับรถ</th>
              <th>จำนวน</th>
              <th>จัดการ</th>
            </tr>
          </thead>
          <tbody>
            {visibleItems.map((item) => (
              <tr key={item.id}>
                {selectMode && (
                  <td data-label="เลือก">
                    <input type="checkbox" checked={selectedIds.includes(item.id)} onChange={() => toggleSelectOne(item.id)} />
                  </td>
                )}
                {showCategoryColumn && <td data-label="หมวด">{item.category_name}</td>}
                <td data-label="รหัสอะไหล่">
                  {item.positions.length === 0 ? (
                    <strong className="stock-all-code">{item.oem_code}</strong>
                  ) : item.positions.map(({ position, oem_code: code }) => (
                    <div key={position} className="stock-all-pos-row">
                      <PositionChip position={position} />
                      <span className="stock-all-code" style={{ color: POSITION_COLOR[position]?.fg }}>
                        {code || '—'}
                      </span>
                    </div>
                  ))}
                  {item.location && <div className="stock-all-location">📍 {item.location}</div>}
                  {item.ref_code && <div className="stock-all-location">อ้างอิง: {item.ref_code}</div>}
                  {item.supplier_name && <div className="stock-all-location">ผู้ขาย: {item.supplier_name}</div>}
                  {item.avg_cost !== null && item.avg_cost !== undefined
                    ? <div className="stock-all-location">ทุน: ฿{Number(item.avg_cost).toLocaleString('th-TH')}/{item.unit || 'ชิ้น'}</div>
                    : <div className="stock-all-location stock-all-nocost">ยังไม่มีต้นทุน</div>}
                </td>
                <td data-label="รายละเอียด">{item.description || '—'}</td>
                <td data-label="ใช้กับรถ">
                  {item.fitments.length === 0 ? '—' : (
                    <div className="stock-all-fitments">
                      {item.fitments.slice(0, 2).map((f, i) => <div key={i}>{formatFitment(f)}</div>)}
                      {item.fitments.length > 2 && (
                        <button type="button" className="stock-all-more" onClick={() => openEdit(item)}>
                          +{item.fitments.length - 2} รุ่น
                        </button>
                      )}
                    </div>
                  )}
                </td>
                <td data-label="จำนวน">
                  {item.positions.length === 0 ? (
                    <QtyBadge qty={item.stock_qty} minStock={item.min_stock} unit={item.unit} />
                  ) : item.positions.map(({ position, qty }) => (
                    <div key={position} className="stock-all-pos-row">
                      <PositionChip position={position} />
                      <QtyBadge qty={qty} minStock={item.min_stock} unit={item.unit} />
                    </div>
                  ))}
                </td>
                <td data-label="จัดการ" className="stock-all-actions">
                  <div className="stock-all-actions-row">
                    <button type="button" className="stock-all-qr-btn" onClick={() => handleShowQr(item)}
                      aria-label={`ดู QR ของ ${item.oem_code}`}>
                      <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                        <rect x="3" y="3" width="7" height="7" rx="1" /><rect x="14" y="3" width="7" height="7" rx="1" />
                        <rect x="3" y="14" width="7" height="7" rx="1" /><path d="M14 14h3v3h-3zM19 19h2M14 21h1" />
                      </svg>
                      ป้าย QR
                    </button>
                    {mayEditStock && <button type="button" onClick={() => openEdit(item)}>แก้ไข</button>}
                  </div>
                </td>
              </tr>
            ))}
            {visibleItems.length === 0 && (
              <tr>
                <td colSpan={(showCategoryColumn ? 6 : 5) + (selectMode ? 1 : 0)} className="no-result-text">
                  {items.length === 0 ? 'ยังไม่มีรายการ กด "+ เพิ่มอะไหล่เข้าสต๊อก" เพื่อเริ่มกรอก' : 'ไม่พบรายการที่ตรงเงื่อนไข'}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {/* ── พื้นที่พิมพ์ป้าย QR (ซ่อนบนจอ แสดงเฉพาะตอนพิมพ์ — ดู #qr-print-area ใน app.css) ── */}
      <div id="qr-print-area">
        {printQueue.map((label) => (
          <div className="qr-print-label" key={`${label.item_id}-${label.position || 'one'}`}>
            <img src={label.qrcode} alt={label.code} />
            <div className="qr-print-text">
              <div className="qr-print-code">{label.code}</div>
              <div className="qr-print-name">{label.name}</div>
            </div>
          </div>
        ))}
      </div>

      {qrView && (
        <div className="modal-backdrop" onClick={() => setQrView(null)}>
          <div className="modal-card stock-all-qr-modal" role="dialog" aria-modal="true"
            aria-label={`QR ของ ${qrView.item.oem_code}`} onClick={(e) => e.stopPropagation()}>
            <h3 className="modal-title">QR Code</h3>
            <p className="stock-all-qr-desc">{qrView.item.category_name} · {qrView.item.description || qrView.item.oem_code}</p>

            {qrView.loading && <p className="stock-all-qr-note">กำลังโหลด...</p>}
            {qrView.error && <p className="error-text">{qrView.error}</p>}

            <div className="stock-all-qr-grid">
              {qrView.labels.map((label) => (
                <figure className="stock-all-qr-card" key={`${label.item_id}-${label.position || 'one'}`}>
                  {label.position && <PositionChip position={label.position} />}
                  <img src={label.qrcode} alt={`QR ${label.code}`} />
                  <figcaption>{label.code}</figcaption>
                </figure>
              ))}
            </div>

            <div className="modal-actions">
              {qrView.labels.length > 0 && (
                <button type="button" className="btn-primary" onClick={() => setPrintQueue(qrView.labels)}>
                  🖨️ พิมพ์ป้ายนี้
                </button>
              )}
              <button type="button" onClick={() => setQrView(null)}>ปิด</button>
            </div>
          </div>
        </div>
      )}

      {showForm && (
        <div className="modal-backdrop" onClick={closeForm}>
          <div className="modal-card" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
            <h3 className="modal-title">{editingItem ? '✏️ แก้ไขรายการ' : '➕ เพิ่มรายการใหม่'}</h3>
            <form onSubmit={handleSubmit} className="modal-form">
              <label>หมวดหมู่</label>
              <select value={form.category_id} onChange={(e) => setForm({ ...form, category_id: e.target.value })} required>
                {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>

              <label className="stock-all-check">
                <input
                  type="checkbox"
                  checked={form.has_sides}
                  disabled={Boolean(editingItem)}
                  onChange={(e) => setForm({ ...form, has_sides: e.target.checked })}
                />
                ชิ้นนี้แยกซ้าย / ขวา{editingItem ? ' (เปลี่ยนหลังสร้างไม่ได้)' : ''}
              </label>
              <label className="stock-all-check">
                <input
                  type="checkbox"
                  checked={form.has_axles}
                  disabled={Boolean(editingItem)}
                  onChange={(e) => setForm({ ...form, has_axles: e.target.checked })}
                />
                ชิ้นนี้แยกหน้า / หลัง (เช่น โช๊ค){editingItem ? ' (เปลี่ยนหลังสร้างไม่ได้)' : ''}
              </label>
              <label className="stock-all-check">
                <input
                  type="checkbox"
                  checked={form.has_levels}
                  disabled={Boolean(editingItem)}
                  onChange={(e) => setForm({ ...form, has_levels: e.target.checked })}
                />
                ชิ้นนี้แยกบน / ล่าง (เช่น ปีกนกบน-ล่าง){editingItem ? ' (เปลี่ยนหลังสร้างไม่ได้)' : ''}
              </label>

              {formPositions.length === 0 && (
                <>
                  <label>รหัสอะไหล่</label>
                  <input
                    placeholder="เช่น 45510-0K010"
                    value={form.oem_code}
                    maxLength={100}
                    onChange={(e) => setForm({ ...form, oem_code: e.target.value })}
                    required
                    autoFocus
                  />
                </>
              )}

              <label>รายละเอียดสินค้า</label>
              <input
                placeholder="เช่น แร็คพวงมาลัย TOYOTA VIGO 2WD"
                value={form.description}
                maxLength={500}
                onChange={(e) => setForm({ ...form, description: e.target.value })}
              />

              {formPositions.length > 0 ? (
                <div className="stock-all-pos-form">
                  <div className="stock-all-pos-form-head">
                    <span />
                    <span>รหัสอะไหล่ ของตำแหน่งนี้</span>
                    <span>จำนวน ({formUnit})</span>
                  </div>
                  {formPositions.map((position) => (
                    <div key={position} className="stock-all-pos-form-row">
                      <PositionChip position={position} />
                      <input
                        placeholder="รหัสอะไหล่"
                        value={form.codes[position] ?? ''}
                        maxLength={100}
                        onChange={(e) => setForm({ ...form, codes: { ...form.codes, [position]: e.target.value } })}
                      />
                      <input type="number" min="0" step="1" value={form.stocks[position] ?? 0} disabled={!mayEditQty}
                        onChange={(e) => setForm({ ...form, stocks: { ...form.stocks, [position]: e.target.value } })} required />
                    </div>
                  ))}
                </div>
              ) : (
                <>
                  <label>จำนวนคงเหลือ ({formUnit})</label>
                  <input type="number" min="0" step="1" value={form.stock_qty} disabled={!mayEditQty}
                    onChange={(e) => setForm({ ...form, stock_qty: e.target.value })} required />
                </>
              )}
              <StockUnitPicker description={form.description} split={form.has_sides} value={form.count_unit} disabled={Boolean(editingItem) && !mayEditQty}
                onChange={(count_unit) => setForm((f) => ({ ...f, count_unit }))} />
              {editingItem && !form.has_sides && form.count_unit !== UNIT_KEY[editingItem.unit] && (
                <p className="stock-all-qty-hint">เปลี่ยนหน่วยแล้วจำนวนไม่เปลี่ยนตาม — นับของบนชั้นใหม่ แล้วแก้จำนวนให้ตรง</p>
              )}
              {!mayEditQty && (
                <p className="stock-all-qty-hint">
                  {editingItem
                    ? 'จำนวนแก้ไม่ได้ที่นี่ — ของเข้าให้รับผ่านบิลที่หน้านำเข้าสินค้า ของออกให้ตัดสต๊อก ถ้ายอดไม่ตรงให้แจ้งผู้จัดการเปิด "นับสต๊อก"'
                    : 'รายการใหม่เริ่มที่ 0 — ของที่มีให้รับเข้าผ่านบิลร้านอะไหล่ที่หน้านำเข้าสินค้า'}
                </p>
              )}
              {mayEditQty && qtyChanged && (
                <div className="stock-all-qty-reason">
                  <label>เหตุผลที่แก้จำนวน (บันทึกในประวัติ)</label>
                  <select value={form.qty_reason} onChange={(e) => setForm({ ...form, qty_reason: e.target.value })} required>
                    <option value="">— เลือกเหตุผล —</option>
                    {QTY_REASONS.map(([key, label]) => <option key={key} value={key}>{label}</option>)}
                  </select>
                  <input placeholder={form.qty_reason === 'other' ? 'รายละเอียด (ต้องกรอก)' : 'รายละเอียดเพิ่มเติม (ถ้ามี)'} value={form.qty_note} maxLength={200}
                    required={form.qty_reason === 'other'} onChange={(e) => setForm({ ...form, qty_note: e.target.value })} />
                </div>
              )}

              <label>ที่เก็บ (เช่น ชั้น A-3) — ใบหยิบจะเรียงตามที่เก็บ</label>
              <input placeholder="เช่น A-3" value={form.location} maxLength={30}
                onChange={(e) => setForm({ ...form, location: e.target.value })} />

              <label>รหัสอ้างอิง</label>
              <input placeholder="เช่น รหัสของร้านที่ซื้อ" value={form.ref_code} maxLength={100}
                onChange={(e) => setForm({ ...form, ref_code: e.target.value })} />

              <label>ผู้ขาย (ร้านที่ซื้อของนี้)</label>
              <input placeholder="เช่น BBTECT, รัตนา — พิมพ์ชื่อใหม่ได้" value={form.supplier_name} maxLength={150}
                list="stock-all-suppliers" onChange={(e) => setForm({ ...form, supplier_name: e.target.value })} />
              <datalist id="stock-all-suppliers">
                {suppliers.map((name) => <option key={name} value={name} />)}
              </datalist>

              <label>ต้นทุนต่อ{formUnit} (บาท) — ยังไม่ทราบ เว้นว่างไว้ก่อนได้</label>
              <input type="number" inputMode="decimal" min="0" step="0.01" placeholder="เช่น 850" value={form.cost}
                onChange={(e) => setForm({ ...form, cost: e.target.value })} />
              {editingItem && editingItem.avg_cost !== null && costText(editingItem.avg_cost) !== form.cost.trim() && (
                <p className="stock-all-cost-note">ต้นทุนเฉลี่ยรวมบิลรับเข้า ฿{Number(editingItem.avg_cost).toLocaleString('th-TH')}/{formUnit}</p>
              )}

              <label>แจ้งเตือนเมื่อต่ำกว่าหรือเท่ากับ</label>
              <input type="number" min="0" step="1" value={form.min_stock}
                onChange={(e) => setForm({ ...form, min_stock: e.target.value })} required />

              <label>ใช้กับรถรุ่นไหน / ปีอะไร (ปี ค.ศ.)</label>
              <div className="stock-all-fit-list">
                {form.fitments.map((f, index) => (
                  <div key={index} className="stock-all-fit-row">
                    <input placeholder="ยี่ห้อ" list="stock-all-brands" value={f.brand} maxLength={100}
                      onChange={(e) => updateFitment(index, 'brand', e.target.value)} />
                    <input placeholder="รุ่น" list="stock-all-models" value={f.model} maxLength={100}
                      onChange={(e) => updateFitment(index, 'model', e.target.value)} />
                    <input type="number" placeholder="ปีเริ่ม" min="1950" max="2100" value={f.year_from}
                      onChange={(e) => updateFitment(index, 'year_from', e.target.value)} />
                    <input type="number" placeholder="ถึงปี" min="1950" max="2100" value={f.year_to}
                      onChange={(e) => updateFitment(index, 'year_to', e.target.value)} />
                    <button type="button" className="stock-all-fit-remove" onClick={() => removeFitment(index)}
                      aria-label="ลบรุ่นรถนี้">✕</button>
                  </div>
                ))}
                <button type="button" className="stock-all-tab stock-all-tab--add" onClick={addFitment}>+ เพิ่มรุ่นรถ</button>
              </div>
              <datalist id="stock-all-brands">{brandOptions.map((b) => <option key={b} value={b} />)}</datalist>
              <datalist id="stock-all-models">{modelOptions.map((m) => <option key={m} value={m} />)}</datalist>

              {errorMsg && <p className="error-text">{errorMsg}</p>}

              <div className="modal-actions">
                <button type="submit" className="btn-primary" disabled={saving}>
                  {saving ? 'กำลังบันทึก...' : editingItem ? 'บันทึกการแก้ไข' : 'เพิ่มรายการ'}
                </button>
                <button type="button" onClick={closeForm}>ยกเลิก</button>
              </div>
            </form>

            {editingItem && (
              <>
                <div className="stock-all-history">
                  <h4>ประวัติการเปลี่ยนจำนวน</h4>
                  {movements.length === 0 ? (
                    <p className="stock-all-history-empty">ยังไม่มีประวัติ</p>
                  ) : (
                    <ul>
                      {movements.map((m) => (
                        <li key={m.id}>
                          <span>{formatDateTime(m.created_at)} · {m.user_name}</span>
                          <span>{REASON_LABEL[m.reason] || m.reason}{m.position ? ` (${positionLabel(m.position)})` : ''}: {m.qty_before} → <strong>{m.qty_after}</strong></span>
                          {m.note && <em>{m.note}</em>}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
                <div className="modal-delete-zone">
                  <hr />
                  {editingItem?.paired_from_id && (
                    <button className="btn-full" type="button" onClick={handleUnpair}>แยกคู่กลับเป็น 2 รายการ</button>
                  )}
                  <button className="btn-danger btn-full" type="button" onClick={handleHide}>🗑️ ซ่อนรายการนี้</button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
      {showPair && <StockPairModal onClose={() => setShowPair(false)} onChanged={load} />}
    </div>
  );
}
