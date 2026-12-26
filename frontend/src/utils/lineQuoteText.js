// คัดลอกข้อความลงคลิปบอร์ด — navigator.clipboard มีเฉพาะ secure context
// (HTTPS/localhost) เท่านั้น แต่พนักงานเปิดหน้าเว็บนี้บนมือถือผ่าน http://
// ในวงแลนของร้านด้วย ซึ่ง navigator.clipboard จะเป็น undefined ทั้งก้อน จึงต้อง
// มีทางสำรองแบบเก่า (textarea + execCommand) ไม่งั้นปุ่มคัดลอกจะพังเงียบ ๆ
// บนมือถือที่ใช้งานจริง
export async function copyTextToClipboard(text) {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // ตกไปใช้ทางสำรองด้านล่าง (เช่นโดนปฏิเสธสิทธิ์/ไม่มี user gesture)
    }
  }

  const textarea = document.createElement('textarea');
  textarea.value = text;
  // กันหน้าจอเลื่อน/กระพริบตอนแทรก element ชั่วคราว
  textarea.style.position = 'fixed';
  textarea.style.top = '-1000px';
  textarea.setAttribute('readonly', '');
  document.body.appendChild(textarea);
  try {
    textarea.select();
    textarea.setSelectionRange(0, textarea.value.length);
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    document.body.removeChild(textarea);
  }
}

// ตัวเลขในข้อความไลน์เขียนแบบเรียบ ๆ ไม่มีคอมมา และตัด .00 ทิ้งถ้าเป็นจำนวนเต็ม
// (ตามรูปแบบที่ร้านพิมพ์กันจริงในไลน์ เช่น "แร็คบิลด์รวมเทิร์น 6500") — ต่างจาก
// formatMoney ที่ใช้ในเอกสาร A4 ซึ่งต้องมีคอมมาและทศนิยม 2 ตำแหน่งเสมอ
function formatPlainAmount(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '';
  return Number.isInteger(n) ? String(n) : n.toFixed(2);
}

// dd/mm/yy พ.ศ. (2 หลัก) — ใช้กับข้อความคัดลอกไปวางในไลน์ ตามฟอร์แมตที่ร้านใช้จริง
function formatThaiDateShort(dateInput) {
  if (!dateInput) return '';
  const d = new Date(dateInput);
  if (Number.isNaN(d.getTime())) return '';
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const yy = String((d.getFullYear() + 543) % 100).padStart(2, '0');
  return `${dd}/${mm}/${yy}`;
}

// label (ก่อน ":") -> ค่าจากใบเสนอราคาที่จะพิมพ์ต่อท้าย — ตั้งใจ "ไม่" ใส่ label
// ของ "ช่องทางการชำระ" / "ลูกค้าชำระเงิน" ไว้ในนี้ เพราะสองบรรทัดนั้นให้พนักงานกรอกเอง
// ตอนวางในกลุ่มไลน์จริง ไม่ใช่ค่าที่ระบบรู้ล่วงหน้า
function buildFieldMap(quotation, totalAmount, depositAmount) {
  return {
    'ชื่อ': quotation.customer_name || '',
    'เบอโทรศัพท์': quotation.phone || '',
    'ยี่ห้อรถ': quotation.brand || quotation.car_brand || '',
    'รุ่นรถ': quotation.model || quotation.car_model || '',
    'ทะเบียนรถ': quotation.license_plate || '',
    'สีรถ': quotation.color || quotation.car_color || '',
    'เลขไมค์': quotation.mileage || quotation.vehicle_mileage || '',
    'อาการ': quotation.symptom || '',
    'ยอดรวม': totalAmount ? formatPlainAmount(totalAmount) : '',
    'มัดจำ': depositAmount ? formatPlainAmount(depositAmount) : '',
    'วันที่มัดจำ': formatThaiDateShort(quotation.deposit_date),
    'วันนัดหมาย': formatThaiDateShort(quotation.scheduled_date),
    'หมายเหตุ': quotation.remark || '',
  };
}

// สร้างข้อความสำเร็จรูปสำหรับคัดลอกไปวางในไลน์ — เดินตามเทมเพลตจริงที่เจ้าของร้าน
// ตั้งไว้ (line_template_blank ผ่าน GET /api/settings/line-template-blank) ทีละ
// บรรทัด แทนที่จะเขียนก็อปปี้ label/ลำดับฟิลด์แยกไว้เองแบบเดิม (ที่ผ่านมาสองจุดนี้
// เพี้ยนกันจนบอทอ่านไม่รู้จักบรรทัดที่เทมเพลตเปลี่ยนไปแล้วแต่ปุ่มนี้ไม่รู้) —
// `template` เป็น string ดิบจากเทมเพลตนั้น (บรรทัดแบบ "คิว {{queue_no}}" / "{{date}}"
// / "ชื่อ:" / "รายการ:" / เครื่องหมายคั่น เช่น "<--สิ้นสุดรายการ-->")
// `extraLines` (optional): { 'template label': ['line', ...] } — info the template has no label for (engine/gearbox,
// province), written right after that label's line, or before "รายการ:" when the template lacks the label. Their
// labels must not be ones the LINE bot reads (parseLineQueueMessage skips unknown lines), so pasting changes nothing there.
export function buildLineQuoteText(quotation, template, extraLines = {}) {
  const items = quotation.items || [];
  const itemLines = items.map((it) => {
    const name = it.product_name || it.product_name_snapshot || '';
    const qty = Number(it.quantity ?? it.qty ?? 1);
    const price = Number(it.unit_price ?? it.price ?? 0);
    const amount = qty * price;
    const label = qty > 1 ? `${name} x${qty}` : name;
    // แถวย่อยของ "ชุดโปร" ตั้งใจไม่ใส่ราคา (ราคารวมอยู่ที่บรรทัดชื่อชุดแล้ว) —
    // ไม่ต้องพิมพ์เลข 0 ต่อท้ายให้รกตา ปล่อยเป็นชื่อรายการเปล่า ๆ แต่รายการส่วนลด
    // (เช่น "ส่วนลด" ราคา -1000) ต้องยังพิมพ์ตัวเลขติดลบต่อท้ายด้วย ไม่งั้นส่วนลด
    // หายไปเงียบ ๆ ตอนคัดลอก (amount > 0 เดิมเข้าใจผิดว่าราคาติดลบ = แถวย่อยไม่มีราคา)
    return amount !== 0 ? `${label} ${formatPlainAmount(amount)}` : label;
  });

  const totalAmount = Number(
    quotation.total_amount ??
      items.reduce((sum, it) => sum + Number(it.quantity ?? it.qty ?? 0) * Number(it.unit_price ?? it.price ?? 0), 0)
  );
  const depositAmount = quotation.deposit_amount != null && quotation.deposit_amount !== ''
    ? Number(quotation.deposit_amount)
    : null;

  const fieldMap = buildFieldMap(quotation, totalAmount, depositAmount);

  const pending = new Map(Object.entries(extraLines).filter(([, add]) => add?.length));
  const lines = [];
  template.split('\n').forEach((rawLine) => {
    if (rawLine.includes('{{queue_no}}')) {
      lines.push(rawLine.replace('{{queue_no}}', quotation.queue_no || ''));
      return;
    }
    if (rawLine.trim() === '{{date}}') {
      lines.push(formatThaiDateShort(quotation.quotation_date));
      return;
    }
    if (rawLine === 'รายการ:') {
      pending.forEach((add) => lines.push(...add)); // labels the template lacks
      pending.clear();
      lines.push(rawLine, ...itemLines);
      return;
    }
    const labelMatch = rawLine.match(/^([^:{}]+):$/);
    if (labelMatch && Object.prototype.hasOwnProperty.call(fieldMap, labelMatch[1])) {
      lines.push(`${rawLine}${fieldMap[labelMatch[1]]}`);
      if (pending.has(labelMatch[1])) {
        lines.push(...pending.get(labelMatch[1]));
        pending.delete(labelMatch[1]);
      }
      return;
    }
    // บรรทัดอื่น ๆ (บรรทัดว่าง, "<--สิ้นสุดรายการ-->", "ช่องทางการชำระ...:" ที่ให้
    // พนักงานกรอกเอง, หรือ label แปลกที่เจ้าของร้านเพิ่มเองแต่ระบบยังไม่รู้ค่า) ปล่อยผ่านตามเทมเพลตเป๊ะ ๆ
    lines.push(rawLine);
  });

  pending.forEach((add) => lines.push(...add));
  return lines.join('\n');
}
