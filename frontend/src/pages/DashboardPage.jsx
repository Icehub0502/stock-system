import React, { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import client from "../api/client";
import { useAuth } from "../context/AuthContext";
import { hasRole, isStockman } from "../utils/roles";
import PartsTodoTiles from "../components/PartsTodoTiles";
import ExportAllExcelButton from "../components/ExportAllExcelButton";
import { PARTS_FLOW } from "../utils/features";
import { BOOKING_CHANNELS, channelShort } from "../utils/bookingChannels";
import useRealtimeEvent from "../hooks/useRealtimeEvent";
import PeriodPicker, { presetRange } from "../components/dashboard/PeriodPicker";
import StatTile from "../components/dashboard/StatTile";
import DailyBars from "../components/dashboard/DailyBars";
import { BILL_LEVELS, REVENUE_LEVELS, compareWithAverage } from "../components/dashboard/dayLevels";
import RankList from "../components/dashboard/RankList";
import SalesTarget from "../components/dashboard/SalesTarget";
import YearlySales from "../components/dashboard/YearlySales";
import CarsAhead from "../components/dashboard/CarsAhead";
import { baht, count, shortBaht, thaiRange, todayYmd } from "../components/dashboard/dashFormat";

// Dashboard (GET /api/dashboard/stats — backend/src/routes/dashboard.routes.js), one page cut by role:
// order (owner 12-12): this month's target + bills on top (office: bills only), then yearly comparison after sales, then sales + best sellers, then appointments, then cars in / worked / left overnight, then top cars
//   office: appointments + cars only (no money)
//   sales, manager, accountant, owner, dev: everything
//   stockman: the stock that is low or out (the stock is not shown to anyone else — they open สต๊อกรวม)

const SERIES_BOOKED = [
  { key: "booked", label: "นัด", color: "#257de0" },
  { key: "arrived", label: "มาจริง", color: "#f47230" },
];
const SERIES_CARS = [
  { key: "arrived", label: "รถเข้า", color: "#257de0" },
  { key: "worked", label: "ทำจริง", color: "#00b894" },
  { key: "pending", label: "ค้าง", color: "#f47230" },
];
const SERIES_REVENUE = [{ key: "revenue", label: "ยอดขาย", color: "#257de0" }];
const SERIES_REVENUE_LY = [
  { key: "revenue", label: "ปีนี้", color: "#257de0" },
  { key: "revenue_last_year", label: "ปีที่แล้ว", color: "#9ca3af" },
];
const SERIES_BILLS = [{ key: "bills", label: "บิล", color: "#257de0" }];
// every car that came in, done or not, by the day it came in (owner 2026-12-18)
const SERIES_CAME_IN = [
  { key: "came_in", label: "รถเข้า", color: "#257de0" },
  { key: "not_done", label: "ไม่ทำ", color: "#9ca3af" },
];
const formatCars = (v) => `${(Math.round(v * 10) / 10).toLocaleString("en-US")} คัน`;
const formatBills = (v) => `${(Math.round(v * 10) / 10).toLocaleString("en-US")} บิล`;
const CHANNEL_LABEL = Object.fromEntries(BOOKING_CHANNELS.map((c) => [c.value, c.label]));

const PERIOD_KEY = "dashboard.period";

function loadPeriod() {
  const saved = localStorage.getItem(PERIOD_KEY);
  // presets are worked out again from today; a custom range is not kept (it would go stale)
  if (saved && saved !== "custom") return { preset: saved, ...presetRange(saved) };
  return { preset: "month", ...presetRange("month") };
}

export default function DashboardPage() {
  const { user } = useAuth();
  if (isStockman(user)) return <StockmanDashboard />;
  return <StaffDashboard user={user} />;
}

// roles that see money (same rule as backend dashboard.routes.js canSeeMoney)
const canSeeMoney = (user) => user?.role === "sales" || hasRole(user, "manager");

function StaffDashboard({ user }) {
  // the full export holds every customer's phone number: owner and managers only, not the accountant
  const canExportAll = hasRole(user, "manager") && user?.role !== "accountant";
  const [period, setPeriod] = useState(loadPeriod);
  const [stats, setStats] = useState(null);
  const [statsError, setStatsError] = useState("");
  const [loadingStats, setLoadingStats] = useState(true);
  const [todayAppointments, setTodayAppointments] = useState([]);
  const [yearly, setYearly] = useState(null);
  const withMoney = canSeeMoney(user);

  const changePeriod = (next) => {
    setPeriod(next);
    localStorage.setItem(PERIOD_KEY, next.preset);
  };

  const fetchStats = useCallback(() => {
    setLoadingStats(true);
    setStatsError("");
    return client.get("/dashboard/stats", { params: { from: period.from, to: period.to } })
      .then((res) => setStats(res.data.data))
      .catch((err) => setStatsError(err.response?.data?.error || "โหลดสถิติไม่สำเร็จ"))
      .finally(() => setLoadingStats(false));
  }, [period.from, period.to]);

  const fetchToday = useCallback(() => {
    const today = todayYmd();
    return client.get("/quotations")
      .then((res) => {
        const rows = (res.data.data || []).filter((q) => q.status === "scheduled" && q.scheduled_date === today);
        rows.sort((a, b) => (a.scheduled_time || "99").localeCompare(b.scheduled_time || "99"));
        setTodayAppointments(rows);
      })
      .catch(() => setTodayAppointments([]));
  }, []);

  useEffect(() => { fetchStats(); }, [fetchStats]);
  useEffect(() => {
    if (!withMoney) return;
    client.get("/dashboard/yearly").then((res) => setYearly(res.data.data)).catch(() => setYearly(null));
  }, [withMoney]);
  useEffect(() => { fetchToday(); }, [fetchToday]);
  useRealtimeEvent(["quotation:created", "quotation:updated", "quotation:deleted"], () => fetchToday());

  return (
    <div className="quotation-page dsh-page">
      <div className="quotation-header">
        <div>
          <h1>แดชบอร์ด</h1>
          <p className="subtitle">
            {stats?.can_see_money ? "ยอดขาย สินค้าขายดี นัดหมาย และรถเข้า" : "นัดหมายและรถเข้า"}
          </p>
        </div>
        {canExportAll && (
          <div className="quotation-actions">
            <ExportAllExcelButton />
          </div>
        )}
      </div>

      <SalesTarget yearly={yearly} />

      <PeriodPicker value={period} onChange={changePeriod} />

      {statsError ? (
        <div className="dash-panel dsh-error" role="alert">
          {statsError}
          <button type="button" className="dsh-link-btn" onClick={fetchStats}>ลองใหม่</button>
        </div>
      ) : !stats ? (
        <div className="loading">กำลังโหลด...</div>
      ) : (
        <div className={`dsh-sections ${loadingStats ? "dsh-stale" : ""}`} aria-busy={loadingStats}>
          <p className="dsh-range-note">
            {thaiRange(stats.range.from, stats.range.to)} ({stats.range.open_days < stats.range.days ? `ร้านเปิด ${stats.range.open_days} วัน ไม่นับวันหยุด` : `${stats.range.days} วัน`}) · เทียบกับ {thaiRange(stats.range.prev_from, stats.range.prev_to)}
          </p>
          {stats.money && <SalesSection stats={stats} />}
          {stats.money && yearly && <YearlySales yearly={yearly} />}
          {!stats.money && stats.range.days > 1 && (
            <DailyBars title="จำนวนบิลรายวัน" series={SERIES_BILLS} rows={stats.daily} format={formatBills}
              compare={compareWithAverage(stats.daily, "bills", BILL_LEVELS)} />
          )}
          <AppointmentSection stats={stats} todayAppointments={todayAppointments} />
          <CarsAhead />
          {PARTS_FLOW && <PartsTodoTiles />}
          <CarsSection stats={stats} />
          {stats.top && <TopCarsSection top={stats.top} insights={stats.insights} />}
          {stats.insights && <PromoPlanningSection insights={stats.insights} range={stats.range} />}
        </div>
      )}
    </div>
  );
}

function TodayAppointments({ appointments }) {
  return (
    <div className={`dash-panel ${appointments.length ? "dash-panel-alert" : ""}`}>
      <div className="dsh-chart-head">
        <div className="dash-panel-title">นัดวันนี้ ({appointments.length} คัน)</div>
        <Link to="/appointments" className="dsh-link-btn">ดูตารางนัด ›</Link>
      </div>
      {appointments.length === 0 ? (
        <div className="dash-empty">วันนี้ไม่มีนัด</div>
      ) : (
        <ul className="dsh-appt">
          {appointments.map((q) => (
            <li key={q.id}>
              <Link to="/appointments" className="dsh-appt-row">
                <span className="dsh-appt-time">{q.scheduled_time || "ไม่ระบุเวลา"}</span>
                <span className="dsh-appt-who">
                  {q.customer_name || "-"}
                  <span className="dsh-appt-car">
                    {[q.license_plate, [q.brand, q.model].filter(Boolean).join(" ")].filter(Boolean).join(" · ")}
                  </span>
                </span>
                <span className="dsh-appt-tags">
                  {channelShort(q.booking_channel) && (
                    <span className={`apc-tag apc-tag--${q.booking_channel}`}>{channelShort(q.booking_channel)}</span>
                  )}
                  {Number(q.deposit_amount) > 0 && <span className="apc-tag apc-tag--deposit">มัดจำ</span>}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

const prevOf = (range) => `ช่วงก่อน ${thaiRange(range.prev_from, range.prev_to)}`;

// 1. sales first: revenue, profit, bills, best sellers (a promo set = one product), revenue per day
function SalesSection({ stats }) {
  const { money, top, range, daily } = stats;
  const prevLabel = prevOf(range);
  return (
    <section className="dsh-section">
      <h2 className="dsh-section-title">ยอดขายและกำไร</h2>
      <div className="dsh-tiles">
        <StatTile label="ยอดขาย" value={baht(money.revenue)} changePct={money.revenue_change_pct}
          prevText={`${prevLabel}: ${baht(money.prev.revenue)}`} tone="strong"
          note={stats.last_year ? `ช่วงเดียวกันปีที่แล้ว: ${baht(stats.last_year.revenue)}${
            stats.last_year.change_pct !== null ? ` (${stats.last_year.change_pct > 0 ? "▲" : stats.last_year.change_pct < 0 ? "▼" : ""}${Math.abs(stats.last_year.change_pct)}%)` : ""}${
            stats.last_year.partial ? " · ปีที่แล้วมีข้อมูลไม่ครบช่วง" : ""}` : undefined} />
        <StatTile label="กำไรขั้นต้น" value={baht(money.gross_profit)} changePct={money.profit_change_pct}
          prevText={`${prevLabel}: ${baht(money.prev.gross_profit)}`} note={profitNote(money)} />
        <StatTile label="จำนวนบิล" value={`${count(money.bills)} บิล`}
          prevText={`${prevLabel}: ${count(money.prev.bills)}`} />
        <StatTile label="เฉลี่ยต่อบิล" value={baht(money.avg_bill)}
          prevText={`${prevLabel}: ${baht(money.prev.avg_bill)}`} />
      </div>
      <div className="dsh-rank-grid">
        <RankList
          title={`สินค้าขายดี · ${range.days === 1 && range.from === todayYmd() ? "วันนี้ " : ""}${thaiRange(range.from, range.to)}`}
          emptyText="ยังไม่มีการขายในช่วงนี้"
          items={top.products.map((p) => ({
            key: p.name,
            primary: <>{p.name}{p.is_promo && <span className="apc-tag apc-tag--promo">โปรโมชั่น</span>}</>,
            value: p.bills,
            valueText: `${count(p.bills)} บิล`,
            secondary: `ยอด ${baht(p.revenue)}`,
          }))}
        />
        {range.days > 1
          ? (
            <div className="dsh-stack">
              <DailyBars title={stats.last_year ? "ยอดขายรายวัน เทียบวันเดียวกันปีที่แล้ว" : "ยอดขายรายวัน"}
                series={stats.last_year ? SERIES_REVENUE_LY : SERIES_REVENUE} rows={daily} format={baht}
                compare={compareWithAverage(daily, "revenue", REVENUE_LEVELS)}
                note="ค่าเฉลี่ยนับเฉพาะวันที่ร้านเปิด ไม่นับวันนี้ที่ยังขายไม่จบ (แท่งสีจาง)" />
              <DailyBars title="รถเข้ารายวัน" series={SERIES_CAME_IN} rows={daily} format={formatCars}
                compare={compareWithAverage(daily, "came_in", BILL_LEVELS)}
                note="นับทุกคันที่เข้ามา ไม่ว่าจะทำหรือไม่ · รถที่ดึงข้ามวันนับในวันที่เข้ามาครั้งแรก · ค่าเฉลี่ยนับเฉพาะวันที่ร้านเปิด" />
            </div>
          )
          : <div className="dash-panel"><div className="dash-panel-title">ยอดขายรายวัน</div><div className="dash-empty">เลือกช่วงหลายวันเพื่อดูกราฟรายวัน</div></div>}
      </div>
      {range.days > 1 && (
        <DailyBars title="จำนวนบิลรายวัน" series={SERIES_BILLS} rows={daily} format={formatBills}
          compare={compareWithAverage(daily, "bills", BILL_LEVELS)}
          note={`รวม ${count(money.bills)} บิล · ค่าเฉลี่ยนับเฉพาะวันที่ร้านเปิด ไม่นับวันนี้ที่ยังขายไม่จบ (แท่งสีจาง)`} />
      )}
      <p className="dsh-footnote">สินค้าขายดีนับจากจำนวนบิล ชุดโปรนับเป็น 1 สินค้า (ไม่นับรายการย่อยในชุด) ไม่นับค่าแรงและส่วนลด</p>
      {stats.insights && (
        <div className="dsh-rank-grid">
          <CategoryTable categories={stats.insights.categories} range={range} />
          <CustomerMix mix={stats.insights.customers} range={range} />
        </div>
      )}
    </section>
  );
}

// 2. appointments: today's list, booked / came / did not come, booked vs came per day, channels
function AppointmentSection({ stats, todayAppointments }) {
  const { cars, range, daily } = stats;
  const channelItems = cars.by_channel.map((c) => ({
    key: c.channel,
    primary: c.channel === "unknown" ? "ไม่ได้ระบุช่องทาง" : (CHANNEL_LABEL[c.channel] || c.channel),
    value: c.count,
    valueText: `${count(c.count)} คัน · ${cars.booked > 0 ? Math.round((c.count / cars.booked) * 100) : 0}%`,
  }));
  return (
    <section className="dsh-section">
      <h2 className="dsh-section-title">ลูกค้านัดหมาย</h2>
      <TodayAppointments appointments={todayAppointments} />
      <div className="dsh-tiles dsh-tiles--3">
        <StatTile label="นัดไว้" value={`${count(cars.booked)} คัน`} changePct={cars.booked_change_pct}
          prevText={`${prevOf(range)}: ${count(cars.prev.booked)}`} />
        <StatTile label="มาตามนัด" value={cars.show_rate === null ? "-" : `${cars.show_rate}%`}
          note={cars.show_rate === null ? "ยังไม่มีนัดที่ถึงวัน" : `มาแล้ว ${count(cars.came)} คัน`} />
        <StatTile label="ไม่มาตามนัด" value={`${count(cars.no_show)} คัน`} tone={cars.no_show > 0 ? "bad" : undefined}
          note="เลยวันนัดแล้วยังไม่เปิดคิว" />
      </div>
      <div className="dsh-rank-grid">
        {range.days > 1
          ? <DailyBars title="นัด เทียบกับ รถที่มาจริง รายวัน" series={SERIES_BOOKED} rows={daily} format={(v) => `${count(v)} คัน`} />
          : <div className="dash-panel"><div className="dash-panel-title">นัด เทียบกับ รถที่มาจริง</div><div className="dash-empty">เลือกช่วงหลายวันเพื่อดูกราฟรายวัน</div></div>}
        {stats.insights
          ? <ChannelResults channels={stats.insights.channels} />
          : <RankList title="นัดมาจากช่องทางไหน" items={channelItems} emptyText="ยังไม่มีนัดในช่วงนี้" />}
      </div>
    </section>
  );
}

// 3. cars in per day, really worked on, left in the shop overnight
function CarsSection({ stats }) {
  const { cars, range, daily } = stats;
  const notWorked = cars.arrived - cars.worked;
  return (
    <section className="dsh-section">
      <h2 className="dsh-section-title">รถเข้า ทำจริง และรถค้าง</h2>
      <div className="dsh-tiles">
        <StatTile label="รถเข้าร้าน" value={`${count(cars.arrived)} คัน`} changePct={cars.arrived_change_pct}
          prevText={`${prevOf(range)}: ${count(cars.prev.arrived)}`}
          note={range.days > 1 ? `เฉลี่ย ${cars.arrived_per_day.toLocaleString("en-US")} คัน/วัน (เฉพาะวันที่ร้านเปิด)` : undefined} />
        <StatTile label="ทำจริง" value={`${count(cars.worked)} คัน`} changePct={cars.worked_change_pct}
          prevText={`${prevOf(range)}: ${count(cars.prev.worked)}`}
          note={cars.arrived > 0 ? `${Math.round((cars.worked / cars.arrived) * 100)}% ของรถที่เข้า` : undefined} />
        <StatTile label="ไม่ได้ทำ" value={`${count(notWorked)} คัน`}
          note="มาเช็ค / ไม่อนุมัติ / นัดมาทำทีหลัง / ยังรอตัดสินใจ" />
        <StatTile label="รถค้าง (ไม่เสร็จในวันที่เข้า)" value={`${count(cars.pending)} คัน`}
          tone={cars.pending > 0 ? "warn" : undefined}
          note={cars.worked > 0 ? `${Math.round((cars.pending / cars.worked) * 100)}% ของรถที่ทำ` : undefined} />
      </div>
      {range.days > 1 && (
        <DailyBars title="รถเข้า ทำจริง และรถค้าง รายวัน" series={SERIES_CARS} rows={daily} format={(v) => `${count(v)} คัน`} />
      )}
      <p className="dsh-footnote">
        ทำจริง = ลูกค้าอนุมัติให้ทำ · รถค้าง = รถที่ทำแต่ยังไม่ได้ส่งคืนภายในวันที่เข้า (ค้างข้ามวัน)
      </p>
    </section>
  );
}

// 4. which brands / models / cars came in most
function TopCarsSection({ top, insights }) {
  return (
    <section className="dsh-section">
      <h2 className="dsh-section-title">รถที่เข้าเยอะที่สุด</h2>
      <div className="dsh-rank-grid">
        <RankList
          title="ยี่ห้อ"
          items={top.brands.map((b) => ({
            key: b.brand, primary: b.brand, value: b.visits,
            valueText: `${count(b.visits)} ครั้ง`, secondary: `${count(b.cars)} คัน`,
          }))}
        />
        <RankList
          title="รุ่น"
          items={top.models.map((m) => ({
            key: `${m.brand}|${m.model}`, primary: `${m.brand} ${m.model}`, value: m.visits,
            valueText: `${count(m.visits)} ครั้ง`, secondary: `${count(m.cars)} คัน`,
          }))}
        />
      </div>
      <RankList
        title="รถที่เข้าบ่อยที่สุด (รายคัน)"
        items={top.vehicles.map((v) => ({
          key: String(v.id),
          primary: [v.license_plate, v.province].filter(Boolean).join(" ") || "ไม่มีทะเบียน",
          secondary: [`${v.brand} ${v.model}`, v.customer_name].filter(Boolean).join(" · "),
          value: v.visits,
          valueText: `${count(v.visits)} ครั้ง · ${shortBaht(v.revenue)}`,
        }))}
      />
      {insights && (
        <RankList
          title="รุ่นที่เข้าบ่อย แต่ยังไม่เคยซื้อชุดโปร"
          emptyText="รถทุกคันที่เข้าช่วงนี้เคยซื้อชุดโปรแล้ว"
          note="นับรถที่เข้าร้านในช่วงนี้ แล้วดูว่าคันนั้นเคยมีชุดโปรในบิลหรือไม่ (ทุกช่วงเวลา) — รุ่นบนสุดเหมาะทำชุดโปรเฉพาะรุ่น"
          items={insights.models_without_promo.map((m) => ({
            key: `${m.brand}|${m.model}`,
            primary: `${m.brand} ${m.model}`,
            value: m.without_promo,
            valueText: `${count(m.without_promo)} คันยังไม่เคยซื้อ`,
            secondary: `เข้า ${count(m.cars)} คัน · ซื้อชุดโปรแล้ว ${count(m.with_promo)} คัน`,
          }))}
        />
      )}
    </section>
  );
}

function pctChange(change) {
  if (change === null || change === undefined) return null;
  if (change === 0) return <span className="dsh-delta">• เท่าเดิม</span>;
  return (
    <span className={`dsh-delta ${change > 0 ? "dsh-delta--good" : "dsh-delta--bad"}`}>
      {change > 0 ? "▲" : "▼"} {Math.abs(change).toLocaleString("en-US")}%
    </span>
  );
}

// revenue per category of item, against the previous period
function CategoryTable({ categories, range }) {
  return (
    <div className="dash-panel">
      <div className="dash-panel-title">ยอดขายแยกหมวด</div>
      {categories.length === 0 ? (
        <div className="dash-empty">ยังไม่มีการขายในช่วงนี้</div>
      ) : (
        <div className="dsh-table-wrap">
          <table className="dsh-table">
            <thead>
              <tr><th>หมวด</th><th>ยอดขาย</th><th>ช่วงก่อน</th><th>เปลี่ยน</th></tr>
            </thead>
            <tbody>
              {categories.map((c) => (
                <tr key={c.category}>
                  <td>{c.category}</td>
                  <td>{baht(c.revenue)}</td>
                  <td className="dsh-muted">{baht(c.prev_revenue)}</td>
                  <td>{pctChange(c.change_pct) || <span className="dsh-muted">{c.revenue > 0 ? "ใหม่" : "-"}</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="dsh-footnote dsh-panel-note">
        เทียบกับ {thaiRange(range.prev_from, range.prev_to)} · หมวดดูจากชื่อรายการในบิลเทียบกับรายการสินค้า/บริการ ไม่นับส่วนลด
      </p>
    </div>
  );
}

// paying customers: new (first bill ever) vs came back
function CustomerMix({ mix, range }) {
  const share = (n) => (mix.customers > 0 ? Math.round((n / mix.customers) * 100) : 0);
  return (
    <div className="dash-panel">
      <div className="dash-panel-title">ลูกค้าใหม่ เทียบกับ ลูกค้าเก่าที่กลับมา</div>
      {mix.customers === 0 ? (
        <div className="dash-empty">ยังไม่มีบิลในช่วงนี้</div>
      ) : (
        <div className="dsh-mix">
          <div className="dsh-mix-bar" aria-hidden="true">
            <span style={{ width: `${share(mix.new_customers)}%`, background: "#257de0" }} />
            <span style={{ width: `${share(mix.returning_customers)}%`, background: "#f47230" }} />
          </div>
          <div className="dsh-mix-rows">
            <div>
              <span className="dsh-legend-swatch" style={{ background: "#257de0" }} />
              ลูกค้าใหม่ <strong>{count(mix.new_customers)} คน</strong> ({share(mix.new_customers)}%) · {baht(mix.new_revenue)}
            </div>
            <div>
              <span className="dsh-legend-swatch" style={{ background: "#f47230" }} />
              ลูกค้าเก่ากลับมา <strong>{count(mix.returning_customers)} คน</strong> ({share(mix.returning_customers)}%) · {baht(mix.returning_revenue)}
            </div>
          </div>
          <p className="dsh-footnote">
            ช่วงก่อน ({thaiRange(range.prev_from, range.prev_to)}): ใหม่ {count(mix.prev.new_customers)} · เก่า {count(mix.prev.returning_customers)} คน
            · "ใหม่" = บิลแรกในระบบ (ระบบเริ่มเก็บ ส.ค. 69 ลูกค้าเก่าก่อนนั้นจะนับเป็นใหม่ครั้งแรก)
          </p>
        </div>
      )}
    </div>
  );
}

// per booking channel: booked → came → bought, and the bills
function ChannelResults({ channels }) {
  return (
    <div className="dash-panel">
      <div className="dash-panel-title">ช่องทางไหนปิดการขายได้จริง</div>
      {channels.length === 0 ? (
        <div className="dash-empty">ยังไม่มีนัดในช่วงนี้</div>
      ) : (
        <div className="dsh-table-wrap">
          <table className="dsh-table">
            <thead>
              <tr><th>ช่องทาง</th><th>นัด</th><th>มาจริง</th><th>ซื้อ</th><th>ยอด</th></tr>
            </thead>
            <tbody>
              {channels.map((c) => (
                <tr key={c.channel}>
                  <td>{c.channel === "unknown" ? "ไม่ได้ระบุ" : (CHANNEL_LABEL[c.channel] || c.channel)}</td>
                  <td>{count(c.booked)}</td>
                  <td>{count(c.came)}</td>
                  <td>{count(c.closed)}{c.booked > 0 && <span className="dsh-muted"> ({Math.round((c.closed / c.booked) * 100)}%)</span>}</td>
                  <td>{baht(c.revenue)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="dsh-footnote dsh-panel-note">ซื้อ = ใบเสนอราคาของนัดนั้นอนุมัติแล้ว · ยอด = บิลที่ออกจากใบเสนอราคานั้น</p>
    </div>
  );
}

// quotations answered / declined and why; which weekdays sell least
function PromoPlanningSection({ insights, range }) {
  const q = insights.quotations;
  const days = insights.weekdays;
  const withDays = days.filter((d) => d.days > 0);
  const quietest = withDays.length ? withDays.reduce((a, b) => (b.avg_revenue < a.avg_revenue ? b : a)) : null;
  const busiest = withDays.length ? withDays.reduce((a, b) => (b.avg_revenue > a.avg_revenue ? b : a)) : null;
  const closeDelta = q.close_rate !== null && q.prev_close_rate !== null ? q.close_rate - q.prev_close_rate : null;
  return (
    <section className="dsh-section">
      <h2 className="dsh-section-title">ข้อมูลวางโปรโมชัน</h2>
      <div className="dsh-tiles dsh-tiles--3">
        <StatTile
          label="ปิดการขายใบเสนอราคา"
          value={q.close_rate === null ? "-" : `${q.close_rate}%`}
          note={`อนุมัติ ${count(q.approved)} · ไม่ทำ ${count(q.declined)} · ยังไม่ตอบ ${count(q.open)} ใบ${
            closeDelta !== null ? ` · ช่วงก่อน ${q.prev_close_rate}%` : ""}`}
        />
        <StatTile label="มูลค่าที่ลูกค้าไม่ทำ" value={baht(q.declined_value)} tone={q.declined_value > 0 ? "warn" : undefined}
          note="ยอดในใบเสนอราคาที่ลูกค้าปฏิเสธ — โอกาสทำโปรดึงกลับ" />
        <StatTile label="วันที่ขายน้อยที่สุด" value={quietest ? quietest.weekday : "-"}
          note={quietest && busiest ? `เฉลี่ย ${baht(quietest.avg_revenue)}/วัน · วันขายดีสุด ${busiest.weekday} ${baht(busiest.avg_revenue)}/วัน` : undefined} />
      </div>
      <div className="dsh-rank-grid">
        <RankList
          title="เหตุผลที่ลูกค้าไม่ทำ"
          emptyText="ช่วงนี้ไม่มีใบเสนอราคาที่ลูกค้าไม่ทำ"
          note="ถ้า &quot;ราคาสูงไป&quot; หรือ &quot;งบไม่พอ&quot; เยอะ ลองทำชุดโปรราคาพิเศษ/ผ่อนชำระ"
          items={q.decline_reasons.map((r) => ({
            key: r.reason, primary: r.reason, value: r.count,
            valueText: `${count(r.count)} ใบ`, secondary: `มูลค่า ${baht(r.value)}`,
          }))}
        />
        <RankList
          title="ยอดขายเฉลี่ยตามวันในสัปดาห์"
          ranked={false}
          note={`เฉลี่ยต่อวันใน ${thaiRange(range.from, range.to)} (วันที่ไม่มีบิลนับเป็น 0 ไม่รวมวันที่ร้านปิด) · วันที่เงียบเหมาะจัดโปรเฉพาะวัน`}
          items={days.map((d) => ({
            key: d.weekday, primary: d.weekday, value: d.avg_revenue,
            valueText: d.days > 0 ? baht(d.avg_revenue) : "-",
            secondary: d.days > 0 ? `บิล ${d.avg_bills.toLocaleString("en-US")} · รถเข้า ${d.avg_cars.toLocaleString("en-US")} คัน/วัน` : "ไม่มีวันนี้ในช่วงที่เลือก",
          }))}
        />
      </div>
    </section>
  );
}

function profitNote(money) {
  const margin = money.margin_pct === null ? "" : `กำไร ${money.margin_pct}% ของยอดขาย`;
  if (money.cost_coverage_pct === null) return margin || "ช่วงนี้ไม่มีการเบิกอะไหล่";
  if (money.cost_coverage_pct < 100) {
    return `${margin}${margin ? " · " : ""}อะไหล่ที่เบิกมีต้นทุน ${money.cost_coverage_pct}% — ตัวเลขจริงอาจต่ำกว่านี้`;
  }
  return margin;
}

// ── stockman: only the stock that is low or out ─────────────────────────────

const STOCKMAN_ROWS = 20;

function StockmanDashboard() {
  const [items, setItems] = useState(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let cancelled = false;
    client.get("/stock-items")
      .then((res) => {
        if (cancelled) return;
        // low = total on hand at or below the item's minimum
        const low = (res.data || [])
          .filter((r) => Number(r.stock_qty) <= Number(r.min_stock))
          .map((r) => ({ ...r, kind: r.category_name, name: r.description || r.oem_code }))
          .sort((a, b) => Number(a.stock_qty) - Number(b.stock_qty));
        setItems(low);
      })
      .catch(() => { if (!cancelled) setError("โหลดสต๊อกไม่สำเร็จ"); });
    return () => { cancelled = true; };
  }, []);

  const outCount = items ? items.filter((i) => Number(i.stock_qty) <= 0).length : 0;

  return (
    <div className="quotation-page dsh-page">
      <div className="quotation-header">
        <div>
          <h1>แดชบอร์ด</h1>
          <p className="subtitle">สต๊อกที่ใกล้หมดและหมดแล้ว</p>
        </div>
      </div>
      {error ? (
        <div className="dash-panel dsh-error" role="alert">{error}</div>
      ) : !items ? (
        <div className="loading">กำลังโหลด...</div>
      ) : (
        <>
          <div className="dsh-tiles">
            <StatTile label="หมดแล้ว" value={`${count(outCount)} รายการ`} tone={outCount > 0 ? "bad" : undefined} />
            <StatTile label="ใกล้หมด" value={`${count(items.length - outCount)} รายการ`} />
          </div>
          <div className="dash-panel">
            <div className="dsh-chart-head">
              <div className="dash-panel-title">รายการสต๊อกใกล้หมด/หมด ({items.length})</div>
              <Link to="/stock-all" state={{ stockFilter: "low" }} className="dsh-link-btn">เปิดในสต๊อกรวม ›</Link>
            </div>
            {items.length === 0 ? (
              <div className="dash-empty">สต๊อกทุกรายการยังเพียงพอ</div>
            ) : (
              <div className="dash-rank-grid">
                {items.slice(0, STOCKMAN_ROWS).map((item) => (
                  <div key={item.id} className="dash-list-row">
                    <div>
                      <span className="dash-list-code">{item.kind}</span>
                      <span className="dash-list-name">{item.name || item.product_name}</span>
                    </div>
                    <span className={`dash-qty-badge ${Number(item.stock_qty) <= 0 ? "zero" : ""}`} title="คงเหลือ/ขั้นต่ำ">
                      {item.stock_qty}/{item.min_stock}
                    </span>
                  </div>
                ))}
              </div>
            )}
            {items.length > STOCKMAN_ROWS && (
              <p className="dsh-more">
                แสดง {STOCKMAN_ROWS} รายการที่เหลือน้อยที่สุด ·{" "}
                <Link to="/stock-all" state={{ stockFilter: "low" }} className="dsh-link-btn">ดูทั้งหมด {count(items.length)} รายการในสต๊อกรวม ›</Link>
              </p>
            )}
          </div>
        </>
      )}
    </div>
  );
}

