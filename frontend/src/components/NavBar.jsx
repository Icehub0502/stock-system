// components/NavBar.jsx
import React, { useEffect, useRef, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { useAuth } from "../context/AuthContext";
import ChangePasswordModal from "./ChangePasswordModal";
import { canMoveStock, hasRole, isOwnerView, isReadOnly, isStockman, ROLE_LABEL } from "../utils/roles";
import { BranchSwitcher } from "./BranchSwitcher";
import { useBranchIdentity } from "../hooks/useDocHeader";
import { PARTS_FLOW } from "../utils/features";
import useStockDeduction from "../hooks/useStockDeduction";
import client from "../api/client";

// the stockman sees only the stock pages of their work (the server refuses the rest)
const STOCKMAN_PAGES = ["/stock-all", "/receipts", "/stock-count"];
function navCategoriesFor(user) {
  if (!isStockman(user)) return NAV_CATEGORIES;
  return NAV_CATEGORIES.filter((c) => c.key === "stock")
    .map((c) => ({ ...c, items: c.items.filter((it) => STOCKMAN_PAGES.includes(it.to)) }));
}

const NAV_CATEGORIES = [
  {
    key: "stock",
    label: "สต๊อกสินค้า",
    items: [
      { to: "/stock-all", label: "สต๊อกรวม" },
      { to: "/stock-deduction", label: "ตัดสต๊อก", movesStock: true, deduction: true },
      { to: "/stock-count", label: "นับสต๊อก", movesStock: true },
      // the parts flow's switch: utils/features.js
      ...(PARTS_FLOW ? [
        { to: "/parts-orders", label: "ต้องสั่ง", movesStock: true, notFor: ["stockman"] },
      ] : []),
      { to: "/receipts", label: "บิลรับของเข้า", notFor: ["sales"] },
      { to: "/product-costs", label: "ต้นทุนสินค้า", min: "manager" },
      { to: "/stock-costs", label: "กรอกต้นทุนที่ยังขาด", movesStock: true },
      { to: "/suppliers", label: "ร้านอะไหล่", min: "manager", notFor: ["accountant"] },
    ],
  },
  {
    key: "customers",
    label: "ลูกค้า",
    items: [
      { to: "/customers", label: "ลูกค้า" },
      { to: "/vehicles", label: "รถลูกค้า" },
      { to: "/warranties", label: "การรับประกัน", notFor: ["accountant"] },
      { to: "/claims", label: "เคสแก้งาน / เคลม" },
      { to: "/follow-ups", label: "ติดตามผล", notFor: ["accountant"] },
      { to: "/customers/found-via", label: "ช่องทางที่ลูกค้าเจอเรา", notFor: ["accountant"] },
    ],
  },
  {
    key: "queue",
    label: "คิวรับรถ",
    items: [
      { to: "/jobs", label: "คิวรถวันนี้ / เพิ่มคิว" },
      { to: "/board", label: "จอแสดงคิวหน้าร้าน" },
      { to: "/jobs/pending-delivery", label: "รถที่รอส่งมอบ" },
    ],
  },
  {
    key: "sales",
    label: "งานขาย",
    items: [
      { to: "/receipt-list", label: "ใบเสร็จรับเงิน" },
      { to: "/quotations", label: "ใบเสนอราคา" },
      { to: "/price-list", label: "ราคาขาย" },
      { to: "/claim-documents", label: "ใบเคลม" },
      { to: "/warranty-register", label: "ทะเบียนประกัน" },
      { to: "/warranty-numbers", label: "เลขประกันแร็ค (SPK/PKS)" },
      { to: "/vehicle-history", label: "ประวัติรถ" },
      { to: "/appointments", label: "ลูกค้าที่นัดหมาย", notFor: ["accountant"] },
      { to: "/quotations/declined-summary", label: "ลูกค้าที่ไม่ได้ทำ (สรุปเหตุผล)" },
      { to: "/service-items", label: "รายการขาย/บริการ (ใช้ทำใบเสนอราคา)", notFor: ["accountant"] },
      { to: "/model-prices", label: "ราคามาตรฐานตามรุ่นรถ", min: "manager", notFor: ["accountant"] },
    ],
  },
  {
    key: "reports",
    label: "รายงาน",
    items: [
      { to: "/history", label: "ประวัติรับ-จ่ายสต๊อกทั้งหมด", notFor: ["sales"] },
      { to: "/stock-usage-report", label: "ประวัติการตัดสต๊อก", notFor: ["sales"] },
      { to: "/reports/daily", label: "รายงานผลประจำวัน", min: "manager" },
      { to: "/reports/stock-out", label: "สรุปสินค้าออก (แยกตามรถ)", min: "manager" },
      { to: "/daily-summary", label: "สรุปยอดขายรายวัน", min: "manager" },
    ],
  },
];

export default function NavBar() {
  const { user, logout } = useAuth();
  const { enabled: deductionOn } = useStockDeduction();
  const { branchCode, shopCode } = useBranchIdentity();
  const navigate = useNavigate();
  const location = useLocation();
  const [menuOpen, setMenuOpen] = useState(false);
  const [openCategory, setOpenCategory] = useState(null);
  const [showChangePassword, setShowChangePassword] = useState(false);
  const navRef = useRef(null);
  // POs waiting for this manager's signature (supply orders, routes/supplyOrders.routes.js)
  const [poToSign, setPoToSign] = useState(0);
  const signsPo = hasRole(user, "manager") && !isReadOnly(user);

  useEffect(() => {
    if (!signsPo) return undefined;
    let alive = true;
    const refresh = () => client.get("/supply-orders/pending-count")
      .then((res) => { if (alive) setPoToSign(res.data.data.count); })
      .catch(() => {});
    refresh();
    window.addEventListener("supply-orders-changed", refresh);
    return () => { alive = false; window.removeEventListener("supply-orders-changed", refresh); };
  }, [signsPo, location.pathname]);

  useEffect(() => {
    function handleClickOutside(e) {
      if (navRef.current && !navRef.current.contains(e.target)) {
        setOpenCategory(null);
      }
    }
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, []);

  useEffect(() => {
    setMenuOpen(false);
    setOpenCategory(null);
  }, [location.pathname]);

  // Lets BottomNav's "เมนู" tab (a sibling component with no shared state)
  // open this same drawer instead of duplicating the nav-links markup/data.
  useEffect(() => {
    const openDrawer = () => setMenuOpen(true);
    window.addEventListener('open-nav-drawer', openDrawer);
    return () => window.removeEventListener('open-nav-drawer', openDrawer);
  }, []);

  useEffect(() => {
    if (branchCode) document.title = `Champpower${branchCode}`;
  }, [branchCode]);

  if (!user) return null;

  // with paying out switched off for the branch, only a manager still sees the page (to switch it back on)
  const showItem = (it) => !it.deduction || deductionOn || hasRole(user, "manager");
  const itemLabel = (it) => (it.deduction && !deductionOn ? `${it.label} (ปิดอยู่)` : it.label);

  const handleLogout = () => {
    logout();
    navigate("/login");
  };

  const close = () => {
    setMenuOpen(false);
    setOpenCategory(null);
  };

  const toggleCategory = (key) => {
    setOpenCategory((cur) => (cur === key ? null : key));
  };

  const isCategoryActive = (items) => items.some((it) => location.pathname === it.to);

  return (
    <nav className="navbar" ref={navRef}>
      <div className="navbar-brand">
        <div className="navbar-title navbar-brand-text">
          <span className="brand-champ">Champ</span><span className="brand-power">power</span><span className="brand-spk">{branchCode}</span>
        </div>
        <button
          className="navbar-hamburger"
          onClick={() => setMenuOpen((o) => !o)}
          aria-label="เมนู"
        >
          {menuOpen ? "✕" : "☰"}
        </button>
      </div>

      {menuOpen && <div className="navbar-drawer-backdrop" onClick={close} />}

      <div className={`navbar-links ${menuOpen ? "open" : ""}`}>
        {isOwnerView(user) && (
          <Link to="/owner" className={`navbar-standalone-link ${location.pathname === "/owner" ? "active" : ""}`} onClick={close}>ภาพรวม</Link>
        )}
        {hasRole(user, "office") && (
          <Link
            to="/dashboard"
            className={`navbar-standalone-link ${location.pathname === "/dashboard" ? "active" : ""}`}
            onClick={close}
          >
            แดชบอร์ด
          </Link>
        )}
        {hasRole(user, "office") && (
          <Link
            to="/supply-orders"
            className={`navbar-standalone-link ${location.pathname === "/supply-orders" ? "active" : ""}`}
            onClick={close}
          >
            สั่งของใช้ (PO)
            {poToSign > 0 && <span className="navbar-count-badge" aria-label={`รอคุณเซ็น ${poToSign} ใบ`}>{poToSign}</span>}
          </Link>
        )}
        {hasRole(user, "office") && !isOwnerView(user) &&
          navCategoriesFor(user).map((cat) => (
            <div
              className={`navbar-category ${openCategory === cat.key ? "open" : ""} ${isCategoryActive(cat.items) ? "active" : ""}`}
              key={cat.key}
            >
              <button
                type="button"
                className="navbar-category-trigger"
                onClick={() => toggleCategory(cat.key)}
              >
                {cat.label}
                <span className="navbar-category-caret">▾</span>
              </button>
              <div className="navbar-category-menu">
                {cat.items.filter((it) => (!it.min || hasRole(user, it.min)) && (!it.movesStock || canMoveStock(user)) && !it.notFor?.includes(user?.role) && showItem(it)).map((it) => (
                  <Link
                    key={it.to}
                    to={it.to === "/board" && shopCode ? `/board?shop=${shopCode}` : it.to}
                    className={location.pathname === it.to ? "active" : ""}
                    onClick={close}
                  >
                    {itemLabel(it)}
                  </Link>
                ))}
              </div>
            </div>
          ))}

        {!isOwnerView(user) && canMoveStock(user) && <Link to="/scan" className="navbar-standalone-link" onClick={close}>{hasRole(user, "office") ? "นำเข้าสินค้า" : "สแกน QR"}</Link>}
        {hasRole(user, "manager") && !isOwnerView(user) && (
          <Link to="/manager" className={`navbar-standalone-link ${location.pathname === "/manager" ? "active" : ""}`} onClick={close}>หน้าผู้จัดการ</Link>
        )}
        {hasRole(user, "owner") && (
          <Link to="/owner/overview" className={`navbar-standalone-link ${location.pathname === "/owner/overview" ? "active" : ""}`} onClick={close}>{isOwnerView(user) ? "เทียบสาขา" : "ภาพรวมทุกสาขา"}</Link>
        )}
        {hasRole(user, "dev") && (
          <Link to="/dev" className={`navbar-standalone-link ${location.pathname.startsWith("/dev") ? "active" : ""}`} onClick={close}>🛠️ จัดการระบบ</Link>
        )}
        {/* ผู้จัดการขึ้นไป — backend บังคับสิทธิ์จริงอีกชั้น (requireManager) ปุ่มนี้แค่ซ่อนไม่ให้คนอื่นเห็น */}
        {hasRole(user, "manager") && !isReadOnly(user) && (
          <Link to="/settings" className="navbar-standalone-link" onClick={close}>⚙️ ตั้งค่า</Link>
        )}

        <BranchSwitcher />

        <div className="navbar-user-row">
          <span className="navbar-user">
            {user.full_name}
            <span className="navbar-role">
              ({ROLE_LABEL[user.role] || user.role})
            </span>
          </span>
          <button className="btn-change-password" onClick={() => setShowChangePassword(true)}>
            เปลี่ยนรหัสผ่าน
          </button>
          <button className="btn-logout" onClick={handleLogout}>
            ออกจากระบบ
          </button>
        </div>
      </div>

      {showChangePassword && (
        <ChangePasswordModal onClose={() => setShowChangePassword(false)} />
      )}
    </nav>
  );
}
