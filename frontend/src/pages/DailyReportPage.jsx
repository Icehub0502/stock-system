// รายงานผลประจำวัน: the day's summary the shop sends to the owner — what became of the cars of the day (done / not
// done and why / appointment / deciding) with percentages, the day's sales, that day's cars not delivered yet, stock
// paid out and received, and the 14-day trend. Any past day can be opened (?date=YYYY-MM-DD), and the report saves as
// a picture or an A4 PDF. Everything comes from GET /reports/daily in one request.
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import client from '../api/client';
import { formatMoney, formatDbTime, todayStr } from '../utils/format';
import { jobStatusLabel } from '../utils/jobStatus';
import { useBranchIdentity } from '../hooks/useDocHeader';
import { HBarChart, VBarChart, StackedBar } from '../components/charts/BarChart';
import { exportElementAsPng, exportElementAsPdf } from '../utils/exportReport';
import { StatCard, Section } from '../components/ReportBlocks';
import { DATE_RE, shiftDate, thaiLongDate, baht, printedAt, deductionCarText } from '../utils/reportFormat';
import '../styles/dailyReport.css';

const OUTCOMES = {
  done: { label: 'ทำ', color: '#16a34a' },
  declined: { label: 'ไม่ทำ', color: '#dc2626' },
  appointment: { label: 'นัดวันมาทำ', color: '#2563eb' },
  waiting: { label: 'รอตัดสินใจ', color: '#f59e0b' },
  not_quoted: { label: 'ยังไม่ได้เสนอราคา', color: '#9ca3af' },
  comeback: { label: 'กลับมาแก้งาน/เคลม', color: '#7c3aed' },
};

const METHOD_COLORS = ['#0ea5e9', '#16a34a', '#f59e0b', '#8b5cf6', '#ef4444', '#14b8a6', '#64748b'];

function shortDay(date) {
  const d = new Date(`${date}T00:00:00`);
  return { label: `${d.getDate()}/${d.getMonth() + 1}`, weekday: d.toLocaleDateString('th-TH', { weekday: 'short' }) };
}

const compactBaht = (v) => (v >= 1000 ? `${Math.round(v / 100) / 10}k` : String(Math.round(v)));

function plateOf(row) {
  return [row.license_plate, row.province].filter(Boolean).join(' ') || '-';
}

function carOf(row) {
  return [row.brand, row.model].filter(Boolean).join(' ') || '-';
}

function OutcomeBadge({ outcome }) {
  const def = OUTCOMES[outcome] || { label: outcome, color: '#6b7280' };
  return (
    <span className="dr-badge" style={{ color: def.color }}>
      <span className="dr-badge-dot" style={{ background: def.color }} />{def.label}
    </span>
  );
}

// สต๊อกผิดปกติวันนี้: what the manager should clear the same evening (backend reports.routes.js loadStockAlerts)
function StockAlerts({ alerts }) {
  const openSlips = alerts.open_slips || [];
  const total = alerts.edits.length + alerts.delivered.length + alerts.no_bill.length + alerts.no_stock.length + openSlips.length;
  return (
    <Section title="สต๊อกผิดปกติวันนี้ (ตรวจและแก้ให้ตรงภายในวัน)" count={total === 0 ? 'ไม่มี' : `${total} เรื่อง`} className={total > 0 ? 'dr-alerts' : ''}>
      {total === 0 && alerts.counts.length === 0 ? <p className="dr-empty">วันนี้ไม่มีเรื่องผิดปกติเรื่องสต๊อก 👍</p> : (
        <>
          {openSlips.length > 0 && (
            <>
              <h3 className="dr-alert-title">🧾 ใบหยิบที่สต๊อกยังหยิบไม่ครบ ({openSlips.length} ใบ)</h3>
              <ul className="dr-alert-list">
                {openSlips.map((s) => <li key={s.id}><Link to={`/pick-slips/${s.id}`}>{s.slip_no}</Link> — {s.car} · ยังไม่จ่าย {s.left_qty} ชิ้น</li>)}
              </ul>
            </>
          )}
          {alerts.no_stock.length > 0 && (
            <>
              <h3 className="dr-alert-title">🚗 ส่งรถแล้ว มีอะไหล่ในบิล แต่ไม่ได้ตัดสต๊อกเลย ({alerts.no_stock.length} คัน)</h3>
              <ul className="dr-alert-list">
                {alerts.no_stock.map((c) => <li key={c.job_id}><Link to={`/jobs/${c.job_id}`}>{c.car}</Link> — {c.parts.join(', ')}</li>)}
              </ul>
            </>
          )}
          {alerts.delivered.length > 0 && (
            <>
              <h3 className="dr-alert-title">✍️ ส่งรถทั้งที่อะไหล่ยังไม่ได้ตัดสต๊อก ({alerts.delivered.length} คัน)</h3>
              <ul className="dr-alert-list">
                {alerts.delivered.map((d) => <li key={d.job_id}><Link to={`/jobs/${d.job_id}`}>{d.car}</Link> — {d.note.replace(/^ส่งรถโดยอะไหล่ยังไม่ตัดสต๊อก /, '')} <span className="dr-sub">({d.user_name || '-'})</span></li>)}
              </ul>
            </>
          )}
          {alerts.no_bill.length > 0 && (
            <>
              <h3 className="dr-alert-title">📦 ตัดอะไหล่ให้รถที่ไม่มีบิลอนุมัติ ({alerts.no_bill.length} คัน)</h3>
              <ul className="dr-alert-list">
                {alerts.no_bill.map((c) => <li key={c.job_id}><Link to={`/jobs/${c.job_id}`}>{c.car}</Link> — {c.deducted_qty} ชิ้น</li>)}
              </ul>
            </>
          )}
          {alerts.edits.length > 0 && (
            <>
              <h3 className="dr-alert-title">✏️ แก้ยอดสต๊อกเอง / ยกเลิกรายการ ({alerts.edits.length} ครั้ง)</h3>
              <div className="dr-table-wrap">
                <table className="dr-table">
                  <thead><tr><th>เวลา</th><th>รหัส</th><th>รายการ</th><th className="num">จาก → เป็น</th><th>เหตุผล</th><th>ผู้แก้</th></tr></thead>
                  <tbody>
                    {alerts.edits.map((e) => (
                      <tr key={e.id}>
                        <td>{formatDbTime(e.at)}</td>
                        <td>{e.part_code || '-'}</td>
                        <td className="dr-wrap">{e.part_name || '-'}</td>
                        <td className="num">{e.qty_before} → {e.qty_after}</td>
                        <td className="dr-wrap">{e.note || 'ไม่ระบุเหตุผล'}</td>
                        <td>{e.user_name || '-'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
          {alerts.counts.length > 0 && (
            <>
              <h3 className="dr-alert-title">🔢 นับสต๊อกและปรับยอดวันนี้</h3>
              <ul className="dr-alert-list">
                {alerts.counts.map((c) => <li key={c.id}><Link to={`/stock-count/${c.id}`}>รอบ #{c.id} {c.title}</Link> — ปรับ {c.changed} ตำแหน่ง (เพิ่ม {c.plus} ลด {c.minus} ชิ้น) · {c.user_name || '-'}</li>)}
              </ul>
            </>
          )}
        </>
      )}
    </Section>
  );
}

export default function DailyReportPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const paramDate = searchParams.get('date');
  const date = paramDate && DATE_RE.test(paramDate) ? paramDate : todayStr();
  const { branchCode } = useBranchIdentity();

  const [report, setReport] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [exporting, setExporting] = useState('');
  const captureRef = useRef(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await client.get('/reports/daily', { params: { date } });
      setReport(res.data.data);
    } catch (err) {
      setReport(null);
      setError(err.response?.data?.error || 'โหลดรายงานไม่สำเร็จ');
    } finally {
      setLoading(false);
    }
  }, [date]);

  useEffect(() => { load(); }, [load]);

  const goTo = useCallback((next) => {
    if (!next || !DATE_RE.test(next)) return;
    setSearchParams(next === todayStr() ? {} : { date: next });
  }, [setSearchParams]);

  const isToday = date === todayStr();

  const declinedJobs = useMemo(() => (report ? report.jobs.filter((j) => j.outcome === 'declined') : []), [report]);

  const topParts = useMemo(() => {
    if (!report) return [];
    const byPart = new Map();
    for (const d of report.deductions) {
      const key = d.part_name || d.part_code || '-';
      byPart.set(key, (byPart.get(key) || 0) + Number(d.qty || 0));
    }
    return [...byPart.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([label, value]) => ({ key: label, label, value, color: '#0ea5e9', display: `${value} ชิ้น` }));
  }, [report]);

  const receivedBills = useMemo(() => {
    if (!report) return 0;
    return new Set(report.received.map((r) => r.session_id || r.invoice_no || r.id)).size;
  }, [report]);

  const handleExport = async (kind) => {
    if (!captureRef.current || exporting) return;
    setExporting(kind);
    const name = `รายงานประจำวัน-${branchCode || 'ร้าน'}-${date}`;
    try {
      if (kind === 'png') await exportElementAsPng(captureRef.current, `${name}.png`);
      else await exportElementAsPdf(captureRef.current, `${name}.pdf`);
    } catch (err) {
      console.error('Error exporting daily report:', err);
      alert(kind === 'png' ? 'บันทึกรูปภาพไม่สำเร็จ' : 'บันทึก PDF ไม่สำเร็จ');
    } finally {
      setExporting('');
    }
  };

  const counts = report?.counts;
  const rates = report?.rates;

  return (
    <div className="dr-page">
      <div className="dr-toolbar">
        <h1 className="dr-title">รายงานผลประจำวัน</h1>
        <div className="dr-date-controls">
          <button type="button" className="btn btn-secondary" onClick={() => goTo(shiftDate(date, -1))} aria-label="วันก่อนหน้า">◀ วันก่อน</button>
          <input
            type="date"
            value={date}
            max={todayStr()}
            onChange={(e) => goTo(e.target.value)}
            aria-label="เลือกวันที่"
          />
          <button type="button" className="btn btn-secondary" onClick={() => goTo(shiftDate(date, 1))} disabled={isToday} aria-label="วันถัดไป">วันถัดไป ▶</button>
          {!isToday && <button type="button" className="btn btn-secondary" onClick={() => goTo(todayStr())}>วันนี้</button>}
        </div>
        <div className="dr-export">
          <button type="button" className="btn btn-secondary" onClick={load} disabled={loading}>↻ โหลดใหม่</button>
          <button type="button" className="btn btn-primary" onClick={() => handleExport('png')} disabled={!report || Boolean(exporting)}>
            {exporting === 'png' ? 'กำลังบันทึก…' : '🖼️ บันทึกเป็นรูป'}
          </button>
          <button type="button" className="btn btn-primary" onClick={() => handleExport('pdf')} disabled={!report || Boolean(exporting)}>
            {exporting === 'pdf' ? 'กำลังบันทึก…' : '📄 บันทึกเป็น PDF'}
          </button>
        </div>
      </div>

      {error && <div className="error-message">{error}</div>}
      {loading && !report && <p className="dr-loading">กำลังโหลดรายงาน…</p>}

      {report && (
        <div className={`dr-report${loading ? ' dr-report-loading' : ''}`} ref={captureRef}>
          <header className="dr-header" data-pdf-block>
            <div>
              <div className="dr-header-shop">Champpower{branchCode}</div>
              <div className="dr-header-title">รายงานผลประจำวัน</div>
              <div className="dr-header-date">{thaiLongDate(report.date)}</div>
            </div>
            <div className="dr-header-printed">
              พิมพ์เมื่อ {printedAt()}
            </div>
          </header>

          <div className="dr-stats" data-pdf-block>
            <StatCard label="รถเข้าทั้งหมด" value={`${counts.total} คัน`} sub={counts.comeback ? `รวมกลับมาแก้งาน/เคลม ${counts.comeback} คัน` : null} />
            <StatCard label="ขอใบเสนอราคา" value={`${counts.quoted} คัน`} sub={counts.not_quoted ? `ยังไม่ได้เสนอราคา ${counts.not_quoted} คัน` : null} />
            <StatCard label="ทำ" value={`${counts.done} คัน`} sub={`${rates.done}% ของที่เสนอราคา`} tone="good" />
            <StatCard label="ไม่ทำ" value={`${counts.declined} คัน`} sub={`${rates.declined}% ของที่เสนอราคา`} tone="bad" />
            <StatCard label="นัดวันมาทำ" value={`${counts.appointment} คัน`} sub={`${rates.appointment}%`} tone="info" />
            <StatCard label="รอตัดสินใจ" value={`${counts.waiting} คัน`} sub={`${rates.waiting}%`} tone="warn" />
            <StatCard label="ยอดขายรวม" value={baht(report.sales.total)} sub={`${report.sales.bill_count} บิล`} tone="money" />
            <StatCard label="รถค้าง (ของวันนี้)" value={`${report.pending.length} คัน`} sub="อนุมัติแล้ว ยังไม่ส่งมอบ" />
          </div>

          <div className="dr-grid-2">
            <Section title="ผลการเสนอราคาของวันนี้">
              <StackedBar
                parts={['done', 'declined', 'appointment', 'waiting'].map((k) => ({ key: k, label: OUTCOMES[k].label, value: counts[k], color: OUTCOMES[k].color }))}
                emptyText="วันนี้ยังไม่มีรถที่เสนอราคา"
              />
            </Section>
            <Section title="เหตุผลที่ลูกค้าไม่ทำ" count={`${counts.declined} คัน`}>
              <HBarChart
                items={report.decline_reasons.map((r) => ({ key: r.label, label: r.label, value: r.count, color: OUTCOMES.declined.color, display: `${r.count} คัน` }))}
                emptyText="ไม่มีรถที่ลูกค้าไม่ทำ"
              />
            </Section>
          </div>

          <Section title="แนวโน้ม 14 วันล่าสุด: รถเข้า / ทำ / ไม่ทำ (กดที่วันเพื่อเปิดรายงานวันนั้น)">
            <VBarChart
              groups={report.trend.map((t) => {
                const d = shortDay(t.date);
                return { key: t.date, label: d.label, sublabel: d.weekday, highlight: t.date === report.date, onClick: () => goTo(t.date) };
              })}
              series={[
                { key: 'cars', label: 'รถเข้า', color: '#94a3b8' },
                { key: 'done', label: 'ทำ', color: OUTCOMES.done.color },
                { key: 'declined', label: 'ไม่ทำ', color: OUTCOMES.declined.color },
              ]}
              values={Object.fromEntries(report.trend.map((t) => [t.date, t]))}
            />
          </Section>

          <Section title="ยอดขาย 14 วันล่าสุด (บาท)">
            <VBarChart
              groups={report.trend.map((t) => {
                const d = shortDay(t.date);
                return { key: t.date, label: d.label, sublabel: d.weekday, highlight: t.date === report.date, onClick: () => goTo(t.date) };
              })}
              series={[{ key: 'sales_total', label: 'ยอดขาย', color: '#0ea5e9' }]}
              values={Object.fromEntries(report.trend.map((t) => [t.date, t]))}
              format={compactBaht}
            />
          </Section>

          <div className="dr-grid-2">
            <Section title="ยอดขายแยกตามช่องทางชำระ">
              <HBarChart
                items={Object.entries(report.sales.by_method)
                  .sort((a, b) => b[1].total - a[1].total)
                  .map(([method, v], i) => ({ key: method, label: `${method} (${v.bill_count} บิล)`, value: v.total, color: METHOD_COLORS[i % METHOD_COLORS.length], display: baht(v.total) }))}
                emptyText="วันนี้ยังไม่มียอดขาย"
              />
            </Section>
            <Section title="สรุปสต๊อกวันนี้">
              <div className="dr-mini-stats">
                <StatCard label="ตัดสต๊อก" value={`${report.deductions.reduce((s, d) => s + d.qty, 0)} ชิ้น`} sub={`${report.deductions.length} รายการ`} />
                <StatCard label="รับเข้าสต๊อก" value={`${report.received.reduce((s, r) => s + r.qty, 0)} ชิ้น`} sub={`${receivedBills} บิล · ${report.received.length} รายการ`} />
              </div>
            </Section>
          </div>

          <Section title="รถที่ลูกค้าไม่ทำ และเหตุผล" count={`${declinedJobs.length} คัน`}>
            {declinedJobs.length === 0 ? <p className="dr-empty">ไม่มีรถที่ลูกค้าไม่ทำ</p> : (
              <div className="dr-table-wrap">
                <table className="dr-table">
                  <thead>
                    <tr><th>คิว</th><th>ทะเบียน</th><th>รถ</th><th>ลูกค้า</th><th>รายการที่เสนอ</th><th className="num">ยอดเสนอราคา</th><th>เหตุผล</th></tr>
                  </thead>
                  <tbody>
                    {declinedJobs.map((j) => (
                      <tr key={j.id}>
                        <td>{j.queue_no || '-'}</td>
                        <td>{plateOf(j)}</td>
                        <td>{carOf(j)}</td>
                        <td>{j.customer_name || '-'}</td>
                        <td className="dr-wrap">{j.product_summary || '-'}</td>
                        <td className="num">{j.total_amount != null ? formatMoney(j.total_amount) : '-'}</td>
                        <td className="dr-wrap"><b>{j.decline_reason_label || 'ไม่ระบุเหตุผล'}</b>{j.decline_note ? ` · ${j.decline_note}` : ''}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Section>

          <Section title="รถทั้งหมดของวันนี้" count={`${report.jobs.length} คัน`}>
            {report.jobs.length === 0 ? <p className="dr-empty">วันนี้ไม่มีรถเข้า</p> : (
              <div className="dr-table-wrap">
                <table className="dr-table">
                  <thead>
                    <tr><th>คิว</th><th>ทะเบียน</th><th>รถ</th><th>ลูกค้า</th><th>ใบเสนอราคา</th><th className="num">ยอด</th><th>สถานะงาน</th><th>ผล</th></tr>
                  </thead>
                  <tbody>
                    {report.jobs.map((j) => (
                      <tr key={j.id}>
                        <td>{j.queue_no || '-'}</td>
                        <td>{plateOf(j)}</td>
                        <td>{carOf(j)}</td>
                        <td>{j.customer_name || '-'}</td>
                        <td>{j.quotation_no || '-'}</td>
                        <td className="num">{j.total_amount != null ? formatMoney(j.total_amount) : '-'}</td>
                        <td>{jobStatusLabel(j.status)}</td>
                        <td><OutcomeBadge outcome={j.outcome} /></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Section>

          <Section title="สรุปยอดรายวัน" count={`${report.sales.bill_count} บิล · ${baht(report.sales.total)}`}>
            {report.sales.bills.length === 0 ? <p className="dr-empty">วันนี้ยังไม่มีบิล</p> : (
              <div className="dr-table-wrap">
                <table className="dr-table">
                  <thead>
                    <tr><th>เลขที่</th><th>ลูกค้า</th><th>ทะเบียน / รถ</th><th>รายการ</th><th>ช่องทางชำระ</th><th className="num">ยอด</th></tr>
                  </thead>
                  <tbody>
                    {report.sales.bills.map((b) => (
                      <tr key={b.id} className={b.claim_no ? 'dr-row-claim' : undefined}>
                        <td>{b.receipt_no}{b.claim_no ? <div className="dr-sub">เคลม {b.claim_no}</div> : null}</td>
                        <td>{b.customer_name}</td>
                        <td>{b.license_plate || '-'}<div className="dr-sub">{carOf(b)}</div></td>
                        <td className="dr-wrap">{b.item_summary || '-'}</td>
                        <td>
                          {b.payments?.length > 0
                            ? b.payments.map((p) => `${p.method} ${formatMoney(p.amount)}`).join(', ')
                            : (b.payment_method || <span className="dr-unpaid">รอชำระ</span>)}
                        </td>
                        <td className="num">{formatMoney(b.total_amount)}</td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr><td colSpan={5}>รวม</td><td className="num">{formatMoney(report.sales.total)}</td></tr>
                  </tfoot>
                </table>
              </div>
            )}
          </Section>

          <Section title="รถค้างของวันนี้ (อนุมัติแล้ว ยังไม่ส่งมอบ)" count={`${report.pending.length} คัน`}>
            {report.pending.length === 0 ? <p className="dr-empty">ไม่มีรถค้างของวันนี้</p> : (
              <div className="dr-table-wrap">
                <table className="dr-table">
                  <thead>
                    <tr><th>คิว</th><th>ทะเบียน</th><th>รถ</th><th>ลูกค้า</th><th>สถานะ</th><th className="num">ยอดบิล</th><th className="num">มัดจำ</th></tr>
                  </thead>
                  <tbody>
                    {report.pending.map((j) => (
                      <tr key={j.id}>
                        <td>{j.queue_no || '-'}</td>
                        <td>{plateOf(j)}</td>
                        <td>{carOf(j)}</td>
                        <td>{j.customer_name || '-'}</td>
                        <td>{jobStatusLabel(j.status)}</td>
                        <td className="num">{j.total_amount != null ? formatMoney(j.total_amount) : '-'}</td>
                        <td className="num">{j.deposit_amount ? formatMoney(j.deposit_amount) : '-'}</td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr>
                      <td colSpan={5}>รวม</td>
                      <td className="num">{formatMoney(report.pending.reduce((s, j) => s + Number(j.total_amount || 0), 0))}</td>
                      <td className="num">{formatMoney(report.pending.reduce((s, j) => s + Number(j.deposit_amount || 0), 0))}</td>
                    </tr>
                  </tfoot>
                </table>
              </div>
            )}
          </Section>

          {report.stock_alerts && <StockAlerts alerts={report.stock_alerts} />}

          <Section title="อะไหล่ที่ตัดมากที่สุดวันนี้">
            <HBarChart items={topParts} emptyText="วันนี้ไม่มีการตัดสต๊อก" />
          </Section>

          <Section title="ประวัติการตัดสต๊อกวันนี้" count={`${report.deductions.length} รายการ`}>
            <p className="dr-sub" data-html2canvas-ignore>
              <Link to={`/reports/stock-out?from=${report.date}&to=${report.date}`}>ดูแยกตามรถเทียบกับบิล (สรุปสินค้าออก) →</Link>
            </p>
            {report.deductions.length === 0 ? <p className="dr-empty">วันนี้ไม่มีการตัดสต๊อก</p> : (
              <div className="dr-table-wrap">
                <table className="dr-table">
                  <thead>
                    <tr><th>เวลา</th><th>รหัส</th><th>รายการ</th><th>หมวด</th><th>รถ</th><th className="num">จำนวน</th><th>ผู้ตัด</th></tr>
                  </thead>
                  <tbody>
                    {report.deductions.map((d) => (
                      <tr key={d.id}>
                        <td>{d.at ? formatDbTime(d.at) : 'ลงย้อนหลัง'}</td>
                        <td>{d.part_code || '-'}</td>
                        <td className="dr-wrap">{d.part_name || '-'}</td>
                        <td>{d.category_name || '-'}</td>
                        <td className="dr-wrap">{deductionCarText(d)}</td>
                        <td className="num">{d.qty}</td>
                        <td>{d.user_name || '-'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Section>

          <Section title="ประวัติการรับเข้าสต๊อกวันนี้" count={`${report.received.length} รายการ`}>
            {report.received.length === 0 ? <p className="dr-empty">วันนี้ไม่มีการรับของเข้า</p> : (
              <div className="dr-table-wrap">
                <table className="dr-table">
                  <thead>
                    <tr><th>เวลา</th><th>เลขบิล</th><th>ร้านอะไหล่</th><th>รหัส</th><th>รายการ</th><th className="num">จำนวน</th><th>ผู้รับ</th></tr>
                  </thead>
                  <tbody>
                    {report.received.map((r) => (
                      <tr key={r.id}>
                        <td>{formatDbTime(r.at)}</td>
                        <td>{r.invoice_no || '-'}</td>
                        <td>{r.supplier_name || '-'}</td>
                        <td>{r.part_code || '-'}</td>
                        <td className="dr-wrap">{r.part_name || '-'}</td>
                        <td className="num">{r.qty}</td>
                        <td>{r.user_name || '-'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Section>
        </div>
      )}
    </div>
  );
}
