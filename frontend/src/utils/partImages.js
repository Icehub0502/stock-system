// Service item name -> small line drawing of the part, for the repair
// worksheet (RepairWorksheetPrintTemplate.jsx).
//
// Pictures live in public/part-thumbs/ (built by backend/scripts/build_part_thumbs.js).
// Quotation lines only carry the free-typed item name, so the part is guessed
// from words in the name. Shops spell the same part several ways (บูช/บูส,
// โช้ค/โช๊ค/โช็ค, กันโคลง/กันโครง, เบรก/เบรค, ซีล/ซีน), which the patterns allow for.
//
// RULES order matters: the first matching rule wins, so specific names come
// before general ones. A rule whose picture is null means "this must not get a
// picture" (a service, a discount, or a small piece we have no drawing of) —
// it stops the search so a broader rule further down (e.g. แร็ค, โช้ค) cannot
// hand it the picture of a different part.
//
// Pure function, no React: to add a picture later, drop the file into
// public/part-thumbs/ and point a rule at it here.

const THUMB_DIR = '/part-thumbs';

const SHOCK = 'โช[้๊็ี]?[คต]'; // โช้ค โช๊ค โช็ค โชีค โชค, typo โช๊ต
const SWAY = 'กันโ(คล|คร)ง'; // กันโคลง กันโครง
const BUSH = 'บ(ูช|ูส)'; // บูช บูส
const re = (source) => new RegExp(source);

const RULES = [
  // Services, discounts, promo sets — never a part picture.
  [/^(ค่า|ส่วนลด|ถ่วงล้อ|เช็ค|ตรวจ|ไล่|เจีย|ชุดโปร|ไม่มี)/, null],

  // Small pieces named after a bigger part: no drawing of them yet.
  [/(สายพาน|บ(ูช|ูส)|ยางหุ้ม|ยางรัด|ยางกันฝุ่น)แร็ค/, null],
  [/เสื้อเพลา/, null], // axle housing
  [/(ยางหุ้ม|(ยาง)?กันฝุ่น)เพลา/, 'ยางหุ้มเพลา'], // drive-shaft (CV) boot
  [/^(ยาง)?กันฝุ่น/, 'ยางกันฝุ่นโช้ค'], // "กันฝุ่น+กันกระแทก": the boot is named first
  [/กันกระแท|ยางตุ๊กตา/, 'ยางกันกระแทกโช้ค'], // bump stop (also กันกระแทค typo)
  [/^(เปลี่ยน)?ปั[๊้]ม/, null], // pumps ("ปั๊มติก+กรอง" is a fuel-pump job, not a filter)

  // Engine bay: mounts, oils, filters, seals (hand-drawn SVGs, Dec 2026).
  // Oils are matched only when the name STARTS with the oil ("น้ำมันเกียร์",
  // "ถ่ายน้ำมันเครื่อง", "Toyotaน้ำมันเกียร์", typo "น้ำเครื่อง"), so "แร็ค…รวมน้ำมันพาวเวอร์",
  // "อ่างน้ำมันเครื่อง" (oil pan) or "สวิตช์แรงดันน้ำมันเครื่อง" keep their own
  // picture or none. Brake and clutch fluid are left without a picture.
  [/แท่น(เครื่อง|เกียร์)/, 'แท่นเครื่อง'],
  // Belts and pulleys. A line that starts with the pulley is a pulley job even
  // when it says "…สายพาน" ("ชุดลูกรอกสายพาน"); otherwise the belt is named first.
  [/^(ชุด|เปลี่ยน)?(ลูก[รล]อก|ตัวดันสายพาน)/, 'ลูกรอกสายพาน'],
  [/สายพาน|สานพาน/, 'สายพาน'], // "สายพานแร็ค" is stopped above
  [/^[a-z]*(ถ่าย|เปลี่ยน)?น้ำ(มัน)?(เครื่อง|เกียร์|เฟืองท้าย|พาวเวอร์|power|พวงมาลัย)/i, 'น้ำมันเครื่อง'],
  [/^[a-z0-9%]*engineoil(?!filter)/i, 'น้ำมันเครื่อง'], // "100% Fully Synthetic Engine Oil"
  [/กรอง(อากาศ|แอร์)|airfilter/i, 'กรองอากาศ'],
  // Spin-on filters: oil, fuel (โซล่า/ดีเซล), gearbox. A bare "กรองแท้" does not
  // say which filter it is, so it gets no picture rather than a wrong one.
  [/กรอง(น้ำ|โซ|ดีเซล|เชื้อเพลิง|เกียร์)|^กองเกียร์|oilfilter/i, 'กรองน้ำมันเครื่อง'],
  // Any oil seal / O-ring / valve-cover rubber: one lip-seal drawing. Only when
  // the name starts with it, so "เพลาขับมือสอง ซีลเพลา" stays a drive shaft.
  // A leak job round the car or the engine (owner 2026-12-22): the whole seal set, drive-shaft seals included.
  [/^(งาน)?(เก็บ|ซ่อม)(รอย)?รั่ว|^(ชุด)?ซี[ลน](เก็บรั่ว|รอบเครื่อง|รอบคัน|ทั้งคัน)/, 'ชุดซีลเก็บรั่ว'],
  [/^(เปลี่ยน|ชุด)?(ซี[ลน]|โอริง|ยาง(ฝาวา|เบ้าหัวฉีด))/, 'ซีลเฟืองท้าย'],

  // Sway bar. The link bolt with its rubbers (สกรูกันโคลง) only when the line starts with it: in
  // "บูสคานหลังทุกตัว + สกรูกันโครงหลัง + …" the bushing is the job.
  [re(`^(ชุด|เปลี่ยน)?(สกรู|สลัก|น็อต)${SWAY}`), 'สกรูกันโคลง'],
  [re(`ลูกหมาก${SWAY}หลัง`), 'ลูกหมากกันโคลงหลัง'],
  [re(`ลูกหมาก${SWAY}`), 'ลูกหมากกันโคลงหน้า'],
  [re(`(ยางรัด|ยาง|ลูกยาง|${BUSH}|${BUSH}เหล็ก)${SWAY}หลัง`), 'ยางรัดกันโคลงหลัง'],
  [re(`(ยางรัด|ยาง|ลูกยาง|${BUSH}|${BUSH}เหล็ก)${SWAY}`), 'ยางรัดกันโคลงหน้า'],
  [re(`(เหล็ก|ก้าน)${SWAY}หลัง`), 'เหล็กกันโคลงหลัง'],
  [re(`เหล็ก${SWAY}`), 'เหล็กกันโคลงหน้า'],

  // Steering: inner/outer tie rod ends, then the rack itself
  [/ลูกหมาก(คันชัก|กันชัก)?ใน|ลูกหมากแร็ค/, 'ลูกหมากแร็ค-ปลายแร็คใน'],
  [/ลูกหมาก(คันชัก|คัน)?นอก|ลูกหมากปลาย|ลูกหมากคันชัก/, 'ลูกหมากคันชักนอก'],
  [/^คันชักใน/, 'ลูกหมากแร็ค-ปลายแร็คใน'],
  [/^คันชัก/, 'ลูกหมากคันชักนอก'],
  [/กระปุก/, 'กระปุกพวงมาลัย'],

  // Control arms: ball joints, bushings, arms
  [/ลูกหมากปีกนกหลัง/, 'ลูกหมากปีกนกหลัง'],
  [/ลูกหมากปีกนกบน/, 'ลูกหมากปีกนกบน'],
  [/ลูกหมากปีกนก|ลูกหมากล่าง/, 'ลูกหมากปีกนกล่าง'],
  [re(`${BUSH}ปีกนกหลัง`), 'บูชปีกนกหลัง-ทุกจุด'],
  [re(`${BUSH}ปีกนกบน`), 'บูชปีกนกบน'],
  [re(`${BUSH}ปีกน[กห](ล่าง)?(ตัว)?เล็ก`), 'บูชปีกนกล่าง-ตัวเล็ก'], // typo ปีกนห
  [re(`${BUSH}ปีกนก`), 'บูชปีกนกล่าง-ตัวใหญ่'],
  [re(`${BUSH}คาน?หลัง`), 'บูชคานหลัง'], // typo บูชคาหลัง
  [/คานหลัง|คานบิด/, 'คานบิดหลัง-ทอร์ชั่นบีม'],
  [re(`${BUSH}ซับเฟรม`), 'บูชซับเฟรม'],
  [/ซับเฟรม/, 'ซับเฟรมหลัง'],
  [/ปีกนกหลังบน/, 'ปีกนกหลังบน'],
  [/ปีกนกหลัง/, 'ปีกนกหลังล่าง'],
  [/ปีกนกบน/, 'ปีกนกบนหน้า'],
  [/ปีกนก/, 'ปีกนกล่างหน้า'],
  [/แขนปรับแคมเบอร์/, 'แขนปรับแคมเบอร์หลัง'],
  [/แขนปรับโท/, 'แขนปรับโทว์หลัง'],
  [/เทรลลิ่ง/, 'เทรลลิ่งอาร์มหลัง'],
  [/น็อตปรับแคมเบอร์/, 'น็อตปรับแคมเบอร์'],

  // Shock absorber and its parts
  [re(`ยางกันฝุ่น(${SHOCK}|หน้า|หลัง|กันกระแทก|$)`), 'ยางกันฝุ่นโช้ค'],
  [re(`ลูกปืน(เบ[้๊]?า)?${SHOCK}|ลูกปืนเบ[้๊]?าหน้า`), 'ลูกปืนเบ้าโช้ค'],
  [/^เบ[้๊]?าลูกปืน/, null], // bearing housing, not the strut mount
  [/^เบ[้๊]?า|ยาง(รอง)?เบ[้๊]?า/, 'เบ้าโช้ค'], // strut top mount
  // Strut fitting parts, each with its own picture; the whole kit gets the kit
  // picture (shock + kit lines are handled by KIT_RULES below).
  [re(`^(ชุด)?อุปกรณ์${SHOCK}.*หลัง`), 'อุปกรณ์โช้คหลัง'],
  [re(`^(ชุด)?อุปกรณ์${SHOCK}`), 'อุปกรณ์โช้ค'],
  [re(`(ยาง|ลูกยาง)(หู|บน)${SHOCK}`), 'ยางหูโช้ค'],
  [re(`ฝา.*ปิด${SHOCK}|^แผ่นปิดฝา|ฝาล็อคสปริง`), 'ฝาปิดโช้ค'],
  [/^แป้นล่าง/, 'แป้นรองสปริง'],
  [re(`^แป้น|หู${SHOCK}`), null], // แป้นไขว้ (unclear part), ซ่อมหูโช๊ค (a repair)
  [re(`น็อตยึด${SHOCK}`), 'น็อตยึดโช้คบน-ล่าง'],
  [/ยางรองสปริง.*บน/, 'ยางรองสปริงบน'],
  [/ยางรองสปริง/, 'ยางรองสปริงล่าง'],
  [/^สปริง.*หลัง/, 'สปริงคอยล์หลัง'], // "สปริงโช๊คหลัง" is a spring, not a shock
  [/^สปริง/, 'สปริงคอยล์หน้า'],
  [re(`${SHOCK}.*หลัง`), 'โช้คอัพหลัง'],
  [re(SHOCK), 'โช้คอัพหน้า'],
  [/สปริง.*หลัง/, 'สปริงคอยล์หลัง'],
  [/สปริง/, 'สปริงคอยล์หน้า'],

  // Steering column coupling (owner 2026-12-26): "ซ่อมคอ" / "ซ่อมคอพวงมาลัย" / "เฟืองคอ…" = the EPS spider gear.
  // Not "ลานคอพวงมาลัย" (clock spring), "คอวาวล์น้ำ", "ซีลคอ…" (crank seals) or a bare "คอพวงมาลัย" (whole column).
  [/^(ซ่อม|ซ้อม)(เปลี่ยน)?คอ(พวงมาลัย|รวม|$)|เฟืองคอ/, 'เฟืองคอพวงมาลัย'],
  [/แร[็๊]ค|steeringrack/i, 'แร็คพวงมาลัย-ทั้งชุด'],
  [/เพลาขับ|หัวเพลา(นอก|ใน)/, 'เพลาขับหน้า-ซ้าย-ขวา'],

  // Wheels and brakes
  [/ลูกปืนล้อหลัง/, 'ลูกปืนล้อหลัง'],
  [/ลูกปืนล้อ/, 'ลูกปืนล้อหน้า'],
  [/ฝาครอบดุม/, 'ฝาครอบดุมล้อ'],
  [/ดุมล้อหลัง/, 'ดุมล้อหลัง'],
  [/ดุมล้อ/, 'ดุมล้อหน้า'],
  [/น็อตล้อ/, 'น็อตล้อ'],
  [/ผ้าเบร[กคด]หลัง/, 'ผ้าเบรกหลัง'],
  [/ผ้าเบร[กคด]/, 'ผ้าเบรกหน้า'],
  [/จานเบร[กค]หลัง/, 'จานเบรกหลัง'],
  [/จานเบร[กค]/, 'จานเบรกหน้า'],
  [/ชุดซ่อมคาลิปเปอร์/, 'ชุดซ่อมคาลิปเปอร์'],
  [/คาลิปเปอร์.*หลัง/, 'คาลิปเปอร์เบรกหลัง'],
  [/คาลิปเปอร์/, 'คาลิปเปอร์เบรกหน้า'],
  [/สายอ่อนเบร/, 'สายอ่อนเบรก'],
  [/หม้อลมเบร/, 'หม้อลมเบรก'],

  // Rear axle, leaf springs, air suspension
  [/ลูกปืนเฟืองท้าย/, 'ลูกปืนเฟืองท้าย'],
  [/ซี[ลน]เฟืองท้าย/, 'ซีลเฟืองท้าย'],
  [/สลักแหนบ/, 'สลักแหนบ'],
  [/คอมเพรสเซอร์ถุงลม/, 'คอมเพรสเซอร์ถุงลม'],
  [/ถังพักลม/, 'ถังพักลม'],
  [/วาล์วบล็อก/, 'วาล์วบล็อกถุงลม'],
];

// Shock WITH its fitting parts in one line ("โช๊คหน้า KYB รวมอุปกรณ์",
// "โช๊คหน้า + ลูกปืนเบ้าโช๊ค + เบ้าโช๊ค") gets the kit picture: the shock and
// its parts drawn together (owner's request, Dec 2026). Checked on the whole
// name before the "A + B" split, which would otherwise stop at the shock.
const FITTING = '(เบ[้๊]?า|กันฝุ่น|กันกระแท|ยางรอง|ยางหู)';
const KIT_RULES = [
  // Link bolt and sway bar clamp bush in one line, either named first: both pieces (owner 2026-12-22)
  [re(`^(ชุด|เปลี่ยน)?((สกรู|สลัก|น็อต)${SWAY}.*[+].*ยาง(รัด)?${SWAY}|(ยางรัด|ยาง)${SWAY}.*[+].*(สกรู|สลัก|น็อต)${SWAY}).*หลัง`), 'สกรูกันโคลง-ยางรัดหลัง'],
  [re(`^(ชุด|เปลี่ยน)?((สกรู|สลัก|น็อต)${SWAY}.*[+].*ยาง(รัด)?${SWAY}|(ยางรัด|ยาง)${SWAY}.*[+].*(สกรู|สลัก|น็อต)${SWAY})`), 'สกรูกันโคลง-ยางรัดหน้า'],
  [re(`^${SHOCK}[^+]*หลัง.*(รวมอุป|[+].*${FITTING})`), 'โช้คอัพหลัง-รวมอุปกรณ์'],
  [re(`^${SHOCK}.*(รวมอุป|[+].*${FITTING})`), 'โช้คอัพหน้า-รวมอุปกรณ์'],
  // Dust boot and bump stop sold as one line: both pieces in one picture.
  [/^(ยาง)?กันฝุ่น[+]?(ยาง)?กันกระแท/, 'ยางกันฝุ่น-กันกระแทก'],
];

// Wheel alignment (owner's request, Dec 2026): a line that includes the
// alignment and names no pictured part gets a drawing of the aligner, so the
// technician sees the car must go on the alignment rig. Most such lines are
// labour lines ("ประกอบติดตั้ง รวมตั้งศูนย์", "ค่าแรงตั้งศูนย์"), which the rules
// above leave without a picture — hence a fallback after RULES rather than a
// rule. A part line that also mentions it ("โช๊ค… รวมตั้งศูนย์") keeps the part.
// Not for discounts or "ตั้งศูนย์ไม่ได้" (could not be aligned).
const ALIGNMENT = /ตั้?งศูนย์|alignment/i;
const NOT_ALIGNMENT = /^ส่วนลด|ไม่ได้/;
const ALIGNMENT_KEY = 'เครื่องตั้งศูนย์';

// Invisible characters pasted in from LINE/Word (zero-width space/joiners, BOM).
const INVISIBLE = /[​-‍﻿]/g;

function clean(text) {
  return String(text).replace(INVISIBLE, '').replace(/\s+/g, '');
}

// { matched, key } for the first rule that matches, key may be null.
function firstRule(name) {
  for (const [pattern, key] of RULES) {
    if (pattern.test(name)) return { matched: true, key };
  }
  return { matched: false, key: null };
}

// Picture key (file name without .png) for an item name, or null.
export function partImageKey(productName) {
  if (!productName) return null;
  const name = clean(productName);
  // "A + B" lines: show the part named first ("บูชคานหลัง + ลูกหมากปีกนกหลัง"
  // is a bushing job). "L+R" / "หน้า+หลัง" split harmlessly: the left side
  // still names the part.
  const kit = KIT_RULES.find(([pattern]) => pattern.test(name));
  if (kit) return kit[1];
  const plus = name.indexOf('+');
  const first = plus > 0 ? firstRule(name.slice(0, plus)) : { matched: false };
  const key = first.matched ? first.key : firstRule(name).key;
  if (key) return key;
  return ALIGNMENT.test(name) && !NOT_ALIGNMENT.test(name) ? ALIGNMENT_KEY : null;
}

// Public URL of the picture for an item name, or null.
export function partImageFor(productName) {
  const key = partImageKey(productName);
  return key ? `${THUMB_DIR}/${key}.png` : null;
}

// service_items.part_type value meaning "this item has no picture" (a manager's choice; NULL means guess from the name)
export const NO_PICTURE = 'none';

// Name as a lookup key: invisible characters, spaces and case ignored (quotation lines keep the typed name).
export function partNameKey(name) {
  return clean(name || '').toLowerCase();
}

// The picture for a worksheet line: the part type a manager chose for the item wins, else the guess from the name.
export function partImageForItem(productName, partType) {
  if (partType === NO_PICTURE) return null;
  if (partType && PART_IMAGE_KEYS.includes(partType)) return `${THUMB_DIR}/${partType}.png`;
  return partImageFor(productName);
}

// Public URL of a picture key (the item page shows the chosen picture).
export function partTypeImage(key) {
  return key && key !== NO_PICTURE ? `${THUMB_DIR}/${key}.png` : null;
}

// For checks and the review page: every picture key a rule can return.
export const PART_IMAGE_KEYS = [
  ...new Set([...KIT_RULES, ...RULES].map(([, key]) => key).concat(ALIGNMENT_KEY).filter(Boolean)),
];
