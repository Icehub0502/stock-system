// Two roles that do not fit the "higher role can do everything lower ones can" ladder of auth.js. They sit on the ladder
// for what they may open, and this file takes away what they must not do, checked on every signed-in request.
//
// accountant (บัญชี): sees everything a manager sees and changes nothing. Anything not listed here is refused, so a new
//   route is safe by default.
// sales (ฝ่ายขาย): daily sales work like office (customers, quotations, receipts, queue, claims), but does not move stock
//   or see what parts cost.

const READ_METHODS = ['GET', 'HEAD', 'OPTIONS'];

// every staff role confirms it has read a release note (routes/releases.routes.js)
const RELEASE_ACK = /^\/api\/releases\/[^/]+\/acknowledge$/;

// anyone may order things the shop uses (owner 2026-12-29); signing it stays a manager's (routes/supplyOrders.routes.js)
const SUPPLY_ORDER = /^\/api\/supply-orders\/items$/;

const ACCOUNTANT_MAY_WRITE = [
  RELEASE_ACK,
  SUPPLY_ORDER,
  /^\/api\/auth\/change-password$/,
  /^\/api\/(receipts|quotations)\/\d+\/mark-printed$/, // printing a document only records that it was printed
];

const SALES_MAY_NOT_WRITE = [
  /^\/api\/stock-items(\/|$)/,
  /^\/api\/stock-receive(\/|$)/,
  /^\/api\/stock-deductions(\/|$)/,
  /^\/api\/transactions(\/|$)/,
  /^\/api\/suppliers(\/|$)/,
  /^\/api\/stock-counts(\/|$)/,
  /^\/api\/job-parts(\/|$)/,
  /^\/api\/pick-slips(\/|$)/,
  /^\/api\/claims\/\d+\/parts\/deduct$/,
];

const SALES_MAY_NOT_READ = [
  /^\/api\/stock-receive\/costs(\/|$)/,
  /^\/api\/suppliers(\/|$)/,
];

// stockman (สต๊อกแมน): receives, pays parts out on pick slips, counts and looks after the shelf. Sits beside office for
//   the stock pages; sees nothing of sales, customers, costs or reports, and changes nothing but the stock flow.
const STOCKMAN_MAY_WRITE = [
  RELEASE_ACK,
  SUPPLY_ORDER,
  /^\/api\/auth\//,
  /^\/api\/stock-receive(\/|$)/,
  /^\/api\/stock-deductions(\/|$)/,
  /^\/api\/stock-counts\/\d+\/(lines|submit)$/,
  /^\/api\/transactions\/receipt-session(s)?(\/|$)/,
  /^\/api\/suppliers$/,
  /^\/api\/stock-items\/\d+$/, // codes, name, shelf of an item (quantities stay a manager's)
  /^\/api\/stock-items$/, // a new item, at 0
  /^\/api\/pick-slips\/\d+\/pick$/,
];

const STOCKMAN_MAY_NOT_READ = [
  /^\/api\/(receipts|quotations|quotation-customers|customers|reports|owner|owner-stats|dashboard|manager|product-costs|model-prices|price-list|claims|warranties|warranty-register|users|vehicle-history|receipt-reissues|dev)(\/|$)/,
  /^\/api\/stock-receive\/costs(\/|$)/,
];

// Returns the message to refuse with, or null when the role may make this request
function roleRefusal(role, method, url) {
  const path = String(url).split('?')[0].replace(/\/+$/, '');
  const reading = READ_METHODS.includes(method);
  // technician accounts were closed (owner 2026-12-04); a token signed before that does nothing
  if (role === 'technician') return 'บัญชีช่างปิดใช้งานแล้ว — ติดต่อผู้จัดการ';
  if (role === 'accountant' && !reading && !ACCOUNTANT_MAY_WRITE.some((re) => re.test(path))) {
    return 'บัญชีดูข้อมูลได้อย่างเดียว ไม่สามารถแก้ไขได้';
  }
  if (role === 'stockman') {
    const allowed = reading ? !STOCKMAN_MAY_NOT_READ.some((re) => re.test(path)) : STOCKMAN_MAY_WRITE.some((re) => re.test(path));
    if (!allowed) return 'สต๊อกแมนทำได้เฉพาะงานสต๊อก (รับของ หยิบของตามใบหยิบ นับสต๊อก)';
  }
  if (role === 'sales') {
    const rules = reading ? SALES_MAY_NOT_READ : SALES_MAY_NOT_WRITE;
    if (rules.some((re) => re.test(path))) return 'ฝ่ายขายไม่มีสิทธิ์ทำรายการสต๊อก';
  }
  return null;
}

module.exports = { roleRefusal };
