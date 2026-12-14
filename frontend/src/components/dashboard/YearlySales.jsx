import React from 'react';
import StatTile from './StatTile';
import DailyBars from './DailyBars';
import RankList from './RankList';
import { baht, count, thaiDay, thaiRange } from './dashFormat';

const MONTHS_SHORT = ['ม.ค.', 'ก.พ.', 'มี.ค.', 'เม.ย.', 'พ.ค.', 'มิ.ย.', 'ก.ค.', 'ส.ค.', 'ก.ย.', 'ต.ค.', 'พ.ย.', 'ธ.ค.'];
const be = (y) => y + 543; // Buddhist-era year

// Sales per year (GET /api/dashboard/yearly): this year so far against last year to the same day, each month against the
// same month last year, and today / this month / last month against the same dates a year earlier. Comparisons with
// last year show by themselves once the system has bills for those dates; until then the page says from when.
export default function YearlySales({ yearly }) {
  const y = yearly;
  const ly = y.vs_last_year;
  const startNote = y.first_sale ? `ระบบเริ่มมีบิลตั้งแต่ ${thaiDay(y.first_sale, true)}` : 'ยังไม่มีบิลในระบบ';

  const cmpTile = (cmp, label, rangeText) => (
    <StatTile
      label={label}
      value={baht(cmp.revenue)}
      changePct={cmp.available ? cmp.change_pct : undefined}
      prevText={cmp.available
        ? `ปีที่แล้ว (${thaiRange(cmp.prev_from, cmp.prev_to)}): ${baht(cmp.prev.revenue)}`
        : `ยังไม่มีข้อมูลปีที่แล้วของ${rangeText} — ${startNote}`}
      note={`${count(cmp.bills)} บิล${cmp.available ? ` · ปีที่แล้ว ${count(cmp.prev.bills)} บิล` : ''}`}
    />
  );

  const monthRows = y.months.map((m) => ({ ...m, key: String(m.month) }));
  const series = [{ key: 'revenue', label: `ปี ${be(y.year)}`, color: '#257de0' }];
  if (y.has_prev_year) series.push({ key: 'prev_revenue', label: `ปี ${be(y.prev_year)}`, color: '#f47230' });

  return (
    <section className="dsh-section">
      <h2 className="dsh-section-title">ยอดขายรายปี เทียบกับปีที่แล้ว</h2>
      <div className="dsh-tiles">
        <StatTile
          label={`ยอดขายปี ${be(y.year)} (ถึงวันนี้)`}
          value={baht(y.ytd.revenue)}
          tone="strong"
          changePct={y.prev_ytd.revenue > 0 ? y.change_pct : undefined}
          prevText={y.prev_ytd.revenue > 0
            ? `ปี ${be(y.prev_year)} ถึง ${thaiDay(y.prev_same_day)}: ${baht(y.prev_ytd.revenue)}`
            : `ยังไม่มีข้อมูลปี ${be(y.prev_year)} — ${startNote}`}
          note={`${count(y.ytd.bills)} บิล${y.prev_full ? ` · ทั้งปี ${be(y.prev_year)}: ${baht(y.prev_full.revenue)}` : ''}`}
        />
        {cmpTile(ly.today, 'วันนี้ เทียบวันเดียวกันปีที่แล้ว', 'วันนี้')}
        {cmpTile(ly.month_to_date, 'เดือนนี้ (ถึงวันนี้) เทียบปีที่แล้ว', 'เดือนนี้')}
        {cmpTile(ly.last_month, 'เดือนที่แล้ว เทียบเดือนเดียวกันปีที่แล้ว', 'เดือนที่แล้ว')}
      </div>
      <div className="dsh-rank-grid">
        <DailyBars
          title={`ยอดขายรายเดือน ปี ${be(y.year)}${y.has_prev_year ? ` เทียบ ${be(y.prev_year)}` : ''}`}
          series={series}
          rows={monthRows}
          format={baht}
          keyOf={(r) => r.key}
          labelOf={(r) => MONTHS_SHORT[r.month - 1]}
          titleOf={(r) => `${MONTHS_SHORT[r.month - 1]} ${be(y.year)}${y.has_prev_year ? ` / ${be(y.prev_year)}` : ''}`}
          note={y.has_prev_year ? undefined : `แท่งปี ${be(y.prev_year)} จะขึ้นเองเมื่อมีข้อมูลปีที่แล้ว`}
        />
        <RankList
          title="ยอดขายแต่ละปี"
          ranked={false}
          items={[...y.years].reverse().map((r) => ({
            key: String(r.year), primary: `ปี ${be(r.year)}${r.year === y.year ? ' (ถึงวันนี้)' : ''}`,
            value: r.revenue, valueText: baht(r.revenue), secondary: `${count(r.bills)} บิล`,
          }))}
          emptyText="ยังไม่มีบิลในระบบ"
          note={startNote}
        />
      </div>
    </section>
  );
}
