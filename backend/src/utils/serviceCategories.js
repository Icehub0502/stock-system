// The standard categories of sale / service items (service_items.category), in display order.
// The same list lives in frontend/src/utils/serviceCategories.js: change both together.

// Always shown as chips in the item picker
const MAIN_SERVICE_CATEGORIES = [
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
const SECONDARY_SERVICE_CATEGORIES = [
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

const SERVICE_CATEGORIES = [...MAIN_SERVICE_CATEGORIES, ...SECONDARY_SERVICE_CATEGORIES];

// An item whose category is not in the list is counted under this one
const FALLBACK_SERVICE_CATEGORY = 'อื่นๆ';

// Zero-width characters that slipped into some old names and categories
const INVISIBLE_CHARS = /[​‌‍﻿]/g;

// the text without zero-width characters (spaces kept as they are)
function stripInvisible(value) {
  return String(value ?? '').replace(INVISIBLE_CHARS, '');
}

function cleanCategoryText(value) {
  return stripInvisible(value).trim();
}

function isServiceCategory(value) {
  return typeof value === 'string' && SERVICE_CATEGORIES.includes(value);
}

module.exports = {
  MAIN_SERVICE_CATEGORIES,
  SECONDARY_SERVICE_CATEGORIES,
  SERVICE_CATEGORIES,
  FALLBACK_SERVICE_CATEGORY,
  cleanCategoryText,
  stripInvisible,
  isServiceCategory,
};
