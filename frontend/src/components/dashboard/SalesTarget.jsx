import React, { useCallback, useEffect, useState } from 'react';
import client from '../../api/client';
import useRealtimeEvent from '../../hooks/useRealtimeEvent';
import { baht, count, thaiDay } from './dashFormat';

const THAI_MONTHS = ['มกราคม', 'กุมภาพันธ์', 'มีนาคม', 'เมษายน', 'พฤษภาคม', 'มิถุนายน', 'กรกฎาคม', 'สิงหาคม', 'กันยายน', 'ตุลาคม', 'พฤศจิกายน', 'ธันวาคม'];
const monthLabel = (ym) => {
  const [y, m] = ym.split('-').map(Number);
  return `${THAI_MONTHS[m - 1]} ${y + 543}`;
};

// The same dates a year earlier (from GET /api/dashboard/yearly vs_last_year) — shown once the system has bills for them
function LastYearLine({ cmp, label }) {
  if (!cmp || !cmp.available) return null;
  const c = cmp.change_pct;
  return (
    <div className="dsh-target-ly">
      {label} {baht(cmp.prev.revenue)}
      {c !== null && (
        <span className={`dsh-delta ${c > 0 ? 'dsh-delta--good' : c < 0 ? 'dsh-delta--bad' : ''}`}>
          {c === 0 ? '• เท่าเดิม' : `${c > 0 ? '▲' : '▼'} ${Math.abs(c).toLocaleString('en-US')}%`}
        </span>
      )}
    </div>
  );
}

// Where this month's sales are heading at the current pace (backend utils/dashboardForecast.js monthSales)
function ForecastLine({ data }) {
  const f = data.forecast;
  if (!f) {
    return <div className="dsh-forecast dsh-forecast--none">คาดการณ์สิ้นเดือน: ต้องมีบิลอย่างน้อย 14 วันก่อน ระบบถึงจะคาดการณ์ได้</div>;
  }
  const short = f.gap_to_target !== null && f.gap_to_target < 0;
  return (
    <div className={`dsh-forecast ${short ? 'dsh-forecast--short' : f.gap_to_target !== null ? 'dsh-forecast--ok' : ''}`}>
      <div>
        <span className="dsh-forecast-k">คาดการณ์ยอดสิ้นเดือน</span>{' '}
        <strong>≈ {baht(f.amount)}</strong>
        {f.pct_of_target !== null && <> · {f.pct_of_target.toLocaleString('en-US')}% ของเป้า</>}
        {f.gap_to_target !== null && (
          <span className="dsh-forecast-gap">
            {short ? ` — ถ้าขายแบบนี้ต่อ จะขาดเป้าราว ${baht(-f.gap_to_target)}` : ' — ถ้าขายแบบนี้ต่อ น่าจะถึงเป้า'}
          </span>
        )}
      </div>
      <div className="dsh-forecast-how">
        {f.method === 'pace_and_last_year'
          ? 'คิดจากยอดเฉลี่ยของแต่ละวันที่ร้านเปิด (จันทร์–เสาร์) ช่วง 8 สัปดาห์ที่ผ่านมา เฉลี่ยกับจังหวะยอดขายเดือนเดียวกันของปีที่แล้ว'
          : 'คิดจากยอดเฉลี่ยของแต่ละวันที่ร้านเปิด (จันทร์–เสาร์) ช่วง 8 สัปดาห์ที่ผ่านมา กับวันที่เหลือของเดือน ไม่นับวันอาทิตย์ เป็นการประมาณ ไม่ใช่ตัวเลขจริง'}
      </div>
    </div>
  );
}

function BillsStrip({ data }) {
  return (
    <div className="dsh-bills">
      <div><span>บิลวันนี้</span><strong>{count(data.today_bills)}</strong></div>
      <div><span>บิลเดือนนี้</span><strong>{count(data.month_bills)}</strong></div>
      <div><span>เฉลี่ยต่อวัน (ไม่นับวันอาทิตย์)</span><strong>{data.avg_bills_per_day.toLocaleString('en-US')}</strong></div>
    </div>
  );
}

// Top of the dashboard (GET/PUT /api/dashboard/target), always the running month whatever period is picked below:
//   roles that see money: this month's target, sales today / this month (with the same dates last year once there is
//   data for them), what is still missing, % reached, what must be sold per day, and the bills
//   office: the bills only (today, this month, per day)
export default function SalesTarget({ yearly }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');

  const load = useCallback(() => client.get('/dashboard/target')
    .then((res) => { setData(res.data.data); setError(''); })
    .catch((err) => setError(err.response?.data?.error || 'โหลดเป้ายอดขายไม่สำเร็จ')), []);

  useEffect(() => { load(); }, [load]);
  useRealtimeEvent(['receipt:created', 'receipt:updated', 'receipt:deleted'], () => load());

  const startEdit = () => {
    setDraft(data?.target ? String(data.target) : '');
    setSaveError('');
    setEditing(true);
  };

  const save = async (e) => {
    e.preventDefault();
    const amount = Number(String(draft).replace(/,/g, ''));
    if (!Number.isFinite(amount) || amount <= 0) {
      setSaveError('ใส่เป้าเป็นตัวเลขมากกว่า 0');
      return;
    }
    setSaving(true);
    try {
      await client.put('/dashboard/target', { month: data.month, amount });
      setEditing(false);
      await load();
    } catch (err) {
      setSaveError(err.response?.data?.error || 'บันทึกเป้าไม่สำเร็จ');
    } finally {
      setSaving(false);
    }
  };

  if (error) return <div className="dash-panel dsh-error" role="alert">{error}</div>;
  if (!data) return <div className="dash-panel dsh-target"><div className="loading">กำลังโหลด...</div></div>;

  if (!data.can_see_money) {
    return (
      <div className="dash-panel">
        <div className="dash-panel-title">บิลวันนี้ ({thaiDay(data.today, true)})</div>
        <BillsStrip data={data} />
      </div>
    );
  }
  const ly = yearly?.vs_last_year;

  const hasTarget = data.target !== null;
  const reached = hasTarget && data.remaining === 0;
  const pctWidth = hasTarget ? Math.min(100, data.pct) : 0;

  return (
    <div className="dash-panel dsh-target">
      <div className="dsh-target-head">
        <div>
          <div className="dsh-target-label">เป้ายอดขายเดือน{monthLabel(data.month)}</div>
          <div className="dsh-target-amount">
            {hasTarget ? baht(data.target) : 'ยังไม่ได้ตั้งเป้า'}
            {hasTarget && <span className={`dsh-target-pct ${reached ? 'dsh-target-pct--done' : ''}`}>{data.pct.toLocaleString('en-US')}%</span>}
          </div>
        </div>
        {data.can_set && !editing && (
          <button type="button" className="dsh-link-btn" onClick={startEdit}>{hasTarget ? 'แก้เป้า' : 'ตั้งเป้าเดือนนี้'}</button>
        )}
      </div>

      {editing && (
        <form className="dsh-target-form" onSubmit={save}>
          <label>
            เป้ายอดขายเดือน{monthLabel(data.month)} (บาท)
            <input
              type="text"
              inputMode="numeric"
              value={draft}
              onChange={(e) => setDraft(e.target.value.replace(/[^\d,]/g, ''))}
              placeholder="เช่น 1500000"
              autoFocus
            />
          </label>
          <button type="submit" className="dsh-period-apply" disabled={saving}>{saving ? 'กำลังบันทึก...' : 'บันทึก'}</button>
          <button type="button" className="dsh-link-btn" onClick={() => setEditing(false)} disabled={saving}>ยกเลิก</button>
          {saveError && <span className="dsh-period-error">{saveError}</span>}
        </form>
      )}

      {hasTarget && (
        <div
          className="dsh-target-bar"
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(pctWidth)}
          aria-label={`ทำได้ ${data.pct}% ของเป้า`}
        >
          <span className={reached ? 'done' : ''} style={{ width: `${pctWidth}%` }} />
        </div>
      )}

      <ForecastLine data={data} />

      <div className="dsh-target-grid">
        <div>
          <div className="dsh-target-k">ยอดขายวันนี้</div>
          <div className="dsh-target-v">{baht(data.today_revenue)}</div>
          <div className="dsh-target-s">{count(data.today_bills)} บิล</div>
          <LastYearLine cmp={ly?.today} label="วันนี้ปีที่แล้ว" />
        </div>
        <div>
          <div className="dsh-target-k">ยอดขายเดือนนี้</div>
          <div className="dsh-target-v">{baht(data.month_revenue)}</div>
          <div className="dsh-target-s">{count(data.month_bills)} บิล</div>
          <LastYearLine cmp={ly?.month_to_date} label="ช่วงเดียวกันปีที่แล้ว" />
        </div>
        <div>
          <div className="dsh-target-k">{reached ? 'ถึงเป้าแล้ว' : 'ขาดอีก'}</div>
          <div className={`dsh-target-v ${hasTarget && !reached ? 'dsh-target-v--bad' : ''} ${reached ? 'dsh-target-v--good' : ''}`}>
            {!hasTarget ? '-' : reached ? `เกิน ${baht(data.month_revenue - data.target)}` : baht(data.remaining)}
          </div>
          <div className="dsh-target-s">{hasTarget ? `ทำได้ ${data.pct.toLocaleString('en-US')}% ของเป้า` : 'ตั้งเป้าเพื่อดูยอดที่ขาด'}</div>
        </div>
        <div>
          <div className="dsh-target-k">ต้องขายวันละ</div>
          <div className="dsh-target-v">{hasTarget && !reached && data.need_per_day !== null ? baht(data.need_per_day) : '-'}</div>
          <div className="dsh-target-s">เหลือ {count(data.days_left)} วัน ({data.open_today ? 'รวมวันนี้ ' : ''}ไม่นับวันอาทิตย์)</div>
        </div>
      </div>
      <BillsStrip data={data} />
      {!hasTarget && !data.can_set && <p className="dsh-footnote">ผู้จัดการหรือเจ้าของร้านเป็นคนตั้งเป้าเดือนนี้</p>}
    </div>
  );
}
