// The Excel file of the สต๊อกรวม page. The server makes the rows and decides what a changed file does
// (backend/src/utils/stockImport.js); this only writes them to a workbook and reads them back.
//   สต๊อก        what people edit, one row per item or per position
//   วิธีใช้       how to fill it in + the categories
//   ต้นฉบับ       hidden copy of the exported values, so the import knows which cells were changed
const SHEET = 'สต๊อก';
const GUIDE = 'วิธีใช้';
const BASE = 'ต้นฉบับ (ห้ามแก้)';

const COLUMNS = [
  { field: 'id', title: 'เลขรายการ (ห้ามแก้)', width: 12 },
  { field: 'category', title: 'หมวด', width: 20 },
  { field: 'position', title: 'ตำแหน่ง', width: 12 },
  { field: 'code', title: 'รหัสอะไหล่', width: 22 },
  { field: 'description', title: 'รายละเอียด', width: 42 },
  { field: 'qty', title: 'จำนวน', width: 9 },
  { field: 'min_stock', title: 'แจ้งเตือนเมื่อเหลือ', width: 16 },
  { field: 'location', title: 'ที่เก็บ', width: 12 },
  // added later: a file exported before these columns existed still imports (they read as empty)
  { field: 'ref_code', title: 'รหัสอ้างอิง', width: 18, optional: true },
  { field: 'supplier', title: 'ผู้ขาย', width: 18, optional: true },
  { field: 'fitments', title: 'ใช้กับรถ', width: 60 },
];
const NUMBER_FIELDS = new Set(['qty', 'min_stock']);
const TEXT_ROWS_BELOW = 500; // empty rows that already keep codes as text

const GUIDE_TEXT = [
  ['วิธีแก้สต๊อกด้วยไฟล์นี้'],
  ['1. แก้ในแผ่น "สต๊อก" แล้วบันทึกไฟล์ จากนั้นกด "นำเข้า Excel" ที่หน้าสต๊อกรวม ระบบจะสรุปให้ตรวจก่อนบันทึกจริง'],
  ['2. ช่องที่ไม่ได้แก้ จะไม่ถูกเปลี่ยนในระบบ'],
  ['3. เพิ่มรายการใหม่: พิมพ์ต่อท้ายตาราง และเว้นช่อง "เลขรายการ" ว่างไว้'],
  ['4. ของที่แยกซ้าย/ขวา ใช้แถวละตำแหน่ง ต่อกัน เช่น แถวแรก "ซ้าย" แถวถัดไป "ขวา" (ใช้ได้: ซ้าย ขวา หน้า หลัง บน ล่าง หรือรวมกัน เช่น หน้าซ้าย)'],
  ['5. ลบแถวออกจากไฟล์ ไม่ได้ลบรายการในระบบ ถ้าจะลบให้ลบที่หน้าสต๊อกรวม'],
  ['6. ช่อง "ใช้กับรถ" พิมพ์แบบ TOYOTA | VIGO | 2005-2015 ถ้ามีหลายรุ่นคั่นด้วย ; (ปี ค.ศ. ไม่ใส่ก็ได้)'],
  ['7. ถ้ายอดในระบบเปลี่ยนหลัง Export เช่น มีการเบิกของ ระบบจะไม่เขียนทับยอดนั้น และแจ้งให้เห็น'],
  ['8. Export ไฟล์ใหม่ทุกครั้งก่อนแก้ อย่าใช้ไฟล์เก่าที่ค้างไว้หลายวัน'],
  ['9. ช่อง "ผู้ขาย" พิมพ์ชื่อร้านที่ซื้อของนี้ เช่น BBTECT หรือ รัตนา ถ้าเป็นชื่อใหม่ ระบบจะเพิ่มร้านนั้นให้เอง'],
  [],
  ['หมวดที่ใช้ได้ (พิมพ์ให้ตรง)'],
];

function cellFor(field, value) {
  if (NUMBER_FIELDS.has(field) && value !== '') return { t: 'n', v: Number(value) };
  return { t: 's', v: value, ...(field === 'code' || field === 'ref_code' ? { z: '@' } : {}) };
}

function rowsToSheet(XLSX, rows, emptyRows = 0) {
  const sheet = {};
  COLUMNS.forEach(({ field, title }, c) => {
    sheet[XLSX.utils.encode_cell({ r: 0, c })] = { t: 's', v: title };
    rows.forEach((row, i) => { sheet[XLSX.utils.encode_cell({ r: i + 1, c })] = cellFor(field, row[field]); });
  });
  // Excel turns a code like 10-12 into a date unless its cell is already marked as text
  const codeColumn = COLUMNS.findIndex(({ field }) => field === 'code');
  for (let i = 0; i < emptyRows; i += 1) {
    sheet[XLSX.utils.encode_cell({ r: rows.length + 1 + i, c: codeColumn })] = cellFor('code', '');
  }
  sheet['!ref'] = XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: rows.length + emptyRows, c: COLUMNS.length - 1 } });
  sheet['!autofilter'] = { ref: XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: rows.length, c: COLUMNS.length - 1 } }) };
  sheet['!cols'] = COLUMNS.map(({ width }) => ({ wch: width }));
  return sheet;
}

export function buildStockWorkbook(XLSX, { rows, categories }) {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, rowsToSheet(XLSX, rows, TEXT_ROWS_BELOW), SHEET);
  const guide = XLSX.utils.aoa_to_sheet([...GUIDE_TEXT, ...categories.map((name) => [name])]);
  guide['!cols'] = [{ wch: 130 }];
  XLSX.utils.book_append_sheet(book, guide, GUIDE);
  XLSX.utils.book_append_sheet(book, rowsToSheet(XLSX, rows), BASE);
  book.Workbook = { Sheets: [{ Hidden: 0 }, { Hidden: 0 }, { Hidden: 1 }] };
  return book;
}

export async function downloadStockExcel(data, fileName) {
  const XLSX = await import('xlsx');
  XLSX.writeFile(buildStockWorkbook(XLSX, data), fileName, { compression: true });
}

// A sheet → [{ row (line number in Excel), ...fields as text }]; null when the header row is not there
function readSheet(XLSX, sheet) {
  if (!sheet || !sheet['!ref']) return null;
  const range = XLSX.utils.decode_range(sheet['!ref']);
  const cellAt = (r, c) => sheet[XLSX.utils.encode_cell({ r, c })];
  const text = (cell) => (cell && cell.v !== undefined && cell.v !== null ? String(cell.v).trim() : '');

  let header = -1;
  let columnOf = {};
  for (let r = range.s.r; r <= Math.min(range.e.r, range.s.r + 10) && header < 0; r += 1) {
    const found = {};
    for (let c = range.s.c; c <= range.e.c; c += 1) {
      const column = COLUMNS.find(({ title }) => title === text(cellAt(r, c)));
      if (column) found[column.field] = c;
    }
    if (found.code !== undefined) { header = r; columnOf = found; }
  }
  if (header < 0) return null;
  const missing = COLUMNS.filter(({ field, optional }) => !optional && columnOf[field] === undefined);
  if (missing.length > 0) throw new Error(`ไฟล์นี้ไม่มีคอลัมน์ ${missing.map((m) => m.title).join(', ')} — ใช้ไฟล์จากปุ่ม Export Excel`);

  const rows = [];
  for (let r = header + 1; r <= range.e.r; r += 1) {
    const row = { row: r + 1 };
    COLUMNS.forEach(({ field }) => {
      if (columnOf[field] === undefined) { row[field] = ''; return; }
      const cell = cellAt(r, columnOf[field]);
      if (cell?.t === 'e') throw new Error(`แถว ${r + 1}: ช่อง "${COLUMNS.find((c) => c.field === field).title}" มีสูตรที่คำนวณไม่ได้`);
      if (field === 'code' && cell?.t === 'n' && XLSX.SSF.is_date(cell.z || '')) {
        throw new Error(`แถว ${r + 1}: Excel เปลี่ยนรหัสอะไหล่เป็นวันที่ (${cell.w}) — ตั้งช่องนั้นเป็น "ข้อความ" แล้วพิมพ์รหัสใหม่`);
      }
      row[field] = text(cell);
    });
    if (COLUMNS.some(({ field }) => row[field] !== '')) rows.push(row);
  }
  return rows;
}

export function parseStockWorkbook(XLSX, data) {
  let book;
  try {
    book = XLSX.read(data, { type: 'array', cellNF: true });
  } catch {
    throw new Error('เปิดไฟล์ไม่ได้ — ใช้ไฟล์ Excel (.xlsx) ที่ไม่ได้ตั้งรหัสผ่าน');
  }
  const names = book.SheetNames.filter((name) => name !== BASE && name !== GUIDE);
  const ordered = names.includes(SHEET) ? [SHEET, ...names.filter((n) => n !== SHEET)] : names;
  for (const name of ordered) {
    const rows = readSheet(XLSX, book.Sheets[name]);
    if (rows) return { rows, base: readSheet(XLSX, book.Sheets[BASE]) || [] };
  }
  throw new Error('ไม่พบตารางสต๊อกในไฟล์นี้ — ใช้ไฟล์จากปุ่ม Export Excel');
}

export async function readStockExcel(file) {
  const XLSX = await import('xlsx');
  return parseStockWorkbook(XLSX, await file.arrayBuffer());
}
