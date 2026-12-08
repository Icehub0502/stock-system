// The standard categories of sale / service items (service_items.category), in display order.
// The same list lives in backend/src/utils/serviceCategories.js (the API refuses any other category): change both together.

// Always shown as chips in the item picker
export const MAIN_SERVICE_CATEGORIES = [
  'ช่วงล่างหน้า',
  'ช่วงล่างหลัง',
  'โช๊คอัพ',
  'แร็คพวงมาลัย',
  'ระบบบังคับเลี้ยว',
  'ระบบขับเคลื่อน',
  'ล้อ',
  'ระบบเบรก',
  'ชุดโปรช่วงล่าง',
  'งานบริการ',
  'ค่าใช้จ่าย',
  'ส่วนลด',
];

// Folded under "หมวดอื่น ▾" in the item picker
export const SECONDARY_SERVICE_CATEGORIES = [
  'เครื่องยนต์',
  'น้ำมันและของเหลว',
  'กรอง',
  'หม้อน้ำ',
  'เกียร์',
  'ระบบแอร์',
  'แบตเตอรี่',
  'ท่อไอเสีย',
  'การ์ดใต้ท้องรถ',
  'อื่นๆ',
];

export const SERVICE_CATEGORIES = [...MAIN_SERVICE_CATEGORIES, ...SECONDARY_SERVICE_CATEGORIES];

// An item whose category is not in the list is counted under this one
export const FALLBACK_SERVICE_CATEGORY = 'อื่นๆ';

const INVISIBLE_CHARS = /[​‌‍﻿]/g;

// The standard category an item belongs to (old spellings and stray zero-width characters land in "อื่นๆ")
export function serviceCategoryOf(category) {
  const clean = String(category ?? '').replace(INVISIBLE_CHARS, '').trim();
  return SERVICE_CATEGORIES.includes(clean) ? clean : FALLBACK_SERVICE_CATEGORY;
}
