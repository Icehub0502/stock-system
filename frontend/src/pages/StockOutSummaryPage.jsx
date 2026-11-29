// สรุปสินค้าออก (menu รายงาน, managers and above): every part paid out over a day or a range with the car it went
// into, and the same grouped by car next to what the car's bills charged, so the owner sees per car what was billed
// and what left the stock. Saves as Excel (both views), PDF, or prints. Data: GET /api/reports/stock-out.
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import client from '../api/client';
import { formatDbTime, todayStr } from '../utils/format';
import { formatDateTh } from '../utils/dateGroups';
import { jobStatusLabel } from '../utils/jobStatus';
import { useAuth } from '../context/AuthContext';
import { canChange } from '../utils/roles';
import { useBranchIdentity } from '../hooks/useDocHeader';
import useRealtimeEvent from '../hooks/useRealtimeEvent';
import { StatCard, Section } from '../components/ReportBlocks';
import { exportElementAsPdf } from '../utils/exportReport';
import { DATE_RE, shiftDate, baht, printedAt, deductionCarText } from '../utils/reportFormat';
import '../styles/dailyReport.css';
import '../styles/stockOut.css';

const FLAG_TEXT = {
  no_stock: 'มีบิล แต่ยังไม่มีการตัดสต๊อก',
  no_bill: 'ตัดสต๊อก แต่ไม่มีบิลที่อนุมัติ',
};

function partText(row) {
  return `${row.part_name || '-'}${row.position_label ? ` (${row.position_label})` : ''}`;
}

function timeText(row) {
  return row.at ? formatDbTime(row.at) : 'ลงย้อนหลัง';
}

function rangeText(from, to, format = formatDateTh) {
  return from === to ? format(from) : `${format(from)} – ${format(to)}`;
}

function monthStart(date) {
  return `${date.slice(0, 7)}-01`;
}

// a short date for the stat card and the per-car tables: 29/11/2569
function shortDateTh(date) {
  const [y, m, d] = date.split('-').map(Number);
  return `${d}/${m}/${y + 543}`;
}

function DeductionTable({ rows, showDay }) {
  const hasNote = rows.some((r) => r.note);
  return (
    <div className="dr-table-wrap">
      <table className="dr-table">
        <thead>
          <tr>
            {showDay && <th>วันที่</th>}
            <th>เวลา</th><th>รหัส</th><th>ชื่อสินค้า</th><th className="num">จำนวน</th>{hasNote && <th>หมายเหตุ</th>}<th>ผู้เบิก</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id}>
              {showDay && <td>{shortDateTh(r.day)}</td>}
              <td>{timeText(r)}</td>
              <td>{r.part_code || '-'}</td>
              <td className="dr-wrap">{partText(r)}{r.matched_by_plate && <span className="so-tag">พิมพ์ทะเบียน</span>}</td>
              <td className="num">{r.qty}</td>
              {hasNote && <td className="dr-wrap">{r.note || '-'}</td>}
              <td>{r.user_name || '-'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function BillList({ bills }) {
  if (bills.length === 0) return <p className="dr-empty">ไม่มีบิลที่อนุมัติ</p>;
  return bills.map((b) => (
    <div className="so-bill" key={`${b.kind}-${b.doc_no}`}>
      <div className="so-bill-head">
        <strong>{b.kind === 'claim' ? `เคลม ${b.doc_no}` : b.doc_no}</strong>
        <span>{baht(b.total)}</span>
      </div>
      <ul className="so-bill-items">
        {b.items.map((i, idx) => (
          <li key={idx}>
            <span className="so-bill-name">{i.name}</span>
            <span className="so-bill-qty">× {i.qty}</span>
            <span className="so-bill-price">{i.unit_price > 0 ? baht(i.unit_price * i.qty) : 'ไม่คิดเงิน'}</span>
          </li>
        ))}
        {b.items.length === 0 && <li className="dr-empty">ไม่มีรายการ</li>}
      </ul>
    </div>
  ));
}

function CarCard({ car, multiDay }) {
  return (
    <article className="so-car" data-pdf-block>
      <header className="so-car-head">
        <span className="so-car-queue">{car.queue_no ? `คิว ${car.queue_no}` : 'ไม่มีคิว'}</span>
        <div className="so-car-title">
          <strong>{car.plate || 'ไม่มีทะเบียน'}</strong>
          <small>
            {[car.vehicle, car.customer_name, car.quotation_no, jobStatusLabel(car.status)].filter(Boolean).join(' · ')}
            {multiDay && ` · รับรถ ${shortDateTh(car.job_date)}`}
          </small>
        </div>
        <span className="so-car-qty">ตัด {car.deducted_qty} ชิ้น</span>
      </header>
      {car.flags.map((f) => <p key={f} className={`so-flag so-flag-${f}`}>⚠️ {FLAG_TEXT[f] || f}</p>)}
      <div className="so-car-cols">
        <div>
          <h3 className="so-col-title">ในบิล</h3>
          <BillList bills={car.bills} />
        </div>
        <div>
          <h3 className="so-col-title">ตัดสต๊อกจริง</h3>
          {car.deductions.length === 0 ? <p className="dr-empty">ยังไม่มีการตัดสต๊อก</p> : <DeductionTable rows={car.deductions} showDay={multiDay} />}
        </div>
      </div>
    </article>
  );
}

export default function StockOutSummaryPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const today = todayStr();
  const from = DATE_RE.test(searchParams.get('from') || '') ? searchParams.get('from') : today;
  const toParam = DATE_RE.test(searchParams.get('to') || '') ? searchParams.get('to') : from;
  const to = toParam < from ? from : toParam;
  const multiDay = from !== to;
  const { user } = useAuth();
  const canVoid = canChange(user, 'manager');
  const { branchCode } = useBranchIdentity();

  const [report, setReport] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [view, setView] = useState('cars'); // 'cars' | 'rows'
  const [busy, setBusy] = useState('');
  const captureRef = useRef(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await client.get('/reports/stock-out', { params: { from, to } });
      setReport(res.data.data);
    } catch (err) {
      setReport(null);
      setError(err.response?.data?.error || 'โหลดสรุปสินค้าออกไม่สำเร็จ');
    } finally {
      setLoading(false);
    }
  }, [from, to]);

  useEffect(() => { load(); }, [load]);
  // parts paid out or given back on another device show up without a reload
  useRealtimeEvent(['stock:tx-created', 'stock:tx-deleted'], () => { if (!busy) load(); });

  const setRange = (nextFrom, nextTo = nextFrom) => {
    if (!DATE_RE.test(nextFrom) || !DATE_RE.test(nextTo)) return;
    const [a, b] = nextTo < nextFrom ? [nextTo, nextFrom] : [nextFrom, nextTo];
    setSearchParams(a === today && b === today ? {} : { from: a, to: b });
  };

  const carsShown = useMemo(() => (report ? report.cars : []), [report]);
  const flagged = carsShown.filter((c) => c.flags.length > 0).length;

  const handleVoid = async (row) => {
    if (!window.confirm(`ยกเลิกการตัด "${partText(row)}" ${row.qty} ชิ้น?\nของจะถูกคืนเข้าสต๊อก`)) return;
    setBusy(row.id);
    try {
      await client.delete(row.source === 'stock_item' ? `/stock-deductions/movements/${row.movement_id}` : `/transactions/${row.movement_id}`);
      await load();
    } catch (err) {
      alert(err.response?.data?.error || 'ยกเลิกรายการไม่สำเร็จ');
    } finally {
      setBusy('');
    }
  };

  const fileName = `สรุปสินค้าออก-${branchCode || 'ร้าน'}-${from}${multiDay ? `_${to}` : ''}`;

  const handleExcel = async () => {
    if (!report) return;
    setBusy('excel');
    try {
      const XLSX = await import('xlsx');
      const all = [
        ['#', 'วันที่', 'เวลา', 'รหัส', 'ชื่อสินค้า', 'จำนวน', 'ทะเบียน / ใบงาน', 'ใบเสนอราคา', 'หมายเหตุ', 'ผู้เบิก'],
        ...report.rows.map((r, i) => [
          i + 1, r.day, r.at ? formatDbTime(r.at) : 'ลงย้อนหลัง', r.part_code || '', partText(r), r.qty,
          deductionCarText(r), r.car?.quotation_no || '', r.note || '', r.user_name || '',
        ]),
        ['', '', '', '', 'รวม', report.summary.qty, '', '', '', ''],
      ];
      const byCar = [['คิว', 'ทะเบียน', 'รุ่นรถ', 'ลูกค้า', 'วันที่รับรถ', 'ประเภท', 'เลขที่', 'รายการ', 'จำนวน', 'ราคา / รหัส', 'หมายเหตุ']];
      for (const c of report.cars) {
        const head = [c.queue_no || '', c.plate || '', c.vehicle || '', c.customer_name || '', c.job_date];
        const note = c.flags.map((f) => FLAG_TEXT[f] || f).join(', ');
        for (const b of c.bills) {
          for (const i of b.items) byCar.push([...head, 'ในบิล', b.doc_no, i.name, i.qty, i.unit_price * i.qty, note]);
        }
        for (const r of c.deductions) byCar.push([...head, 'ตัดสต๊อก', r.day, partText(r), r.qty, r.part_code || '', note]);
        if (c.bills.length === 0 && c.deductions.length === 0) byCar.push([...head, '', '', '', '', '', note]);
      }
      for (const g of report.typed) {
        for (const r of g.deductions) byCar.push(['', g.plate, '', '', '', 'ตัดสต๊อก (พิมพ์ทะเบียน)', r.day, partText(r), r.qty, r.part_code || '', r.note || '']);
      }
      for (const r of report.no_vehicle) byCar.push(['', '', '', '', '', 'ไม่ใช่ของรถ', r.day, partText(r), r.qty, r.part_code || '', r.note || '']);
      for (const r of report.unknown) byCar.push(['', '', r.vehicle_model || '', '', '', 'ไม่ระบุรถ', r.day, partText(r), r.qty, r.part_code || '', r.note || '']);

      const book = XLSX.utils.book_new();
      const sheetAll = XLSX.utils.aoa_to_sheet(all);
      sheetAll['!cols'] = [{ wch: 5 }, { wch: 11 }, { wch: 8 }, { wch: 18 }, { wch: 40 }, { wch: 7 }, { wch: 34 }, { wch: 14 }, { wch: 24 }, { wch: 14 }];
      const sheetCars = XLSX.utils.aoa_to_sheet(byCar);
      sheetCars['!cols'] = [{ wch: 6 }, { wch: 22 }, { wch: 18 }, { wch: 20 }, { wch: 11 }, { wch: 20 }, { wch: 14 }, { wch: 40 }, { wch: 7 }, { wch: 16 }, { wch: 30 }];
      XLSX.utils.book_append_sheet(book, sheetCars, 'แยกตามรถ');
      XLSX.utils.book_append_sheet(book, sheetAll, 'รายการทั้งหมด');
      XLSX.writeFile(book, `${fileName}.xlsx`);
    } catch (err) {
      console.error('Error exporting the stock-out report:', err);
      alert('ดาวน์โหลด Excel ไม่สำเร็จ');
    } finally {
      setBusy('');
    }
  };

  const handlePdf = async () => {
    if (!captureRef.current) return;
    setBusy('pdf');
    try {
      await exportElementAsPdf(captureRef.current, `${fileName}.pdf`);
    } catch (err) {
      console.error('Error exporting the stock-out report:', err);
      alert('บันทึก PDF ไม่สำเร็จ');
    } finally {
      setBusy('');
    }
  };

  const summary = report?.summary;

  return (
    <div className="dr-page so-page">
      <div className="dr-toolbar so-no-print">
        <h1 className="dr-title">สรุปสินค้าออก</h1>
        <div className="dr-export">
          <button type="button" className="btn btn-secondary" onClick={load} disabled={loading}>↻ โหลดใหม่</button>
          <button type="button" className="btn btn-danger" onClick={handleExcel} disabled={!report || Boolean(busy)}>
            {busy === 'excel' ? 'กำลังสร้าง…' : '⬇ ดาวน์โหลด Excel'}
          </button>
          <button type="button" className="btn btn-primary" onClick={handlePdf} disabled={!report || Boolean(busy)}>
            {busy === 'pdf' ? 'กำลังบันทึก…' : '📄 บันทึกเป็น PDF'}
          </button>
          <button type="button" className="btn btn-secondary" onClick={() => window.print()} disabled={!report}>🖨️ พิมพ์</button>
        </div>
      </div>

      <div className="so-filters so-no-print">
        <label className="so-field">
          <span>วันที่</span>
          <input type="date" value={from} max={today} onChange={(e) => setRange(e.target.value)} />
        </label>
        <label className="so-field">
          <span>ถึง (ช่วงวันที่)</span>
          <input type="date" value={to} min={from} max={today} onChange={(e) => setRange(from, e.target.value)} />
        </label>
        <div className="so-quick">
          {!multiDay && <button type="button" className="btn btn-secondary" onClick={() => setRange(shiftDate(from, -1))} aria-label="วันก่อนหน้า">◀</button>}
          {!multiDay && <button type="button" className="btn btn-secondary" onClick={() => setRange(shiftDate(from, 1))} disabled={from >= today} aria-label="วันถัดไป">▶</button>}
          <button type="button" className="btn btn-secondary" onClick={() => setRange(today)}>วันนี้</button>
          <button type="button" className="btn btn-secondary" onClick={() => setRange(shiftDate(today, -1))}>เมื่อวาน</button>
          <button type="button" className="btn btn-secondary" onClick={() => setRange(shiftDate(today, -6), today)}>7 วัน</button>
          <button type="button" className="btn btn-secondary" onClick={() => setRange(monthStart(today), today)}>เดือนนี้</button>
        </div>
      </div>

      {error && <div className="error-message">{error}</div>}
      {loading && !report && <p className="dr-loading">กำลังโหลด…</p>}

      {report && (
        <div className={`dr-report so-print${loading ? ' dr-report-loading' : ''}`} ref={captureRef}>
          <header className="dr-header" data-pdf-block>
            <div>
              <div className="dr-header-shop">Champpower{branchCode}</div>
              <div className="dr-header-title">สรุปสินค้าออก</div>
              <div className="dr-header-date">{rangeText(report.from, report.to)}</div>
            </div>
            <div className="dr-header-printed">พิมพ์เมื่อ {printedAt()}</div>
          </header>

          <div className="dr-stats" data-pdf-block>
            <StatCard label={multiDay ? 'ช่วงวันที่' : 'วันที่'} value={rangeText(report.from, report.to, shortDateTh)} />
            <StatCard label="จำนวนครั้งที่ออก" value={summary.movements} />
            <StatCard label="สินค้า (ชนิด)" value={summary.kinds} />
            <StatCard label="รวมจำนวนชิ้น" value={summary.qty} />
            <StatCard label="รถที่ตัดอะไหล่" value={`${summary.cars} คัน`} />
            {flagged > 0 && <StatCard label="รถที่ควรตรวจ" value={`${flagged} คัน`} sub="บิลกับการตัดสต๊อกไม่ตรงกัน" tone="warn" />}
            {summary.without_car > 0 && <StatCard label="ไม่ระบุรถ" value={`${summary.without_car} รายการ`} sub="ตัดก่อนเริ่มบังคับเลือกรถ" tone="bad" />}
          </div>

          <div className="so-tabs so-no-print" role="tablist">
            <button type="button" role="tab" aria-selected={view === 'cars'} className={`so-tab${view === 'cars' ? ' is-on' : ''}`} onClick={() => setView('cars')}>
              แยกตามรถ (เทียบกับบิล)
            </button>
            <button type="button" role="tab" aria-selected={view === 'rows'} className={`so-tab${view === 'rows' ? ' is-on' : ''}`} onClick={() => setView('rows')}>
              รายการสินค้าออกทั้งหมด
            </button>
          </div>

          {view === 'cars' && (
            <>
              {report.cars.length === 0 && report.typed.length === 0 && report.no_vehicle.length === 0 && report.unknown.length === 0 && (
                <p className="dr-empty">ไม่มีสินค้าออกและไม่มีรถที่อนุมัติในช่วงนี้</p>
              )}
              {report.cars.map((c) => <CarCard key={c.job_id} car={c} multiDay={multiDay} />)}
              {report.typed.map((g) => (
                <Section key={g.plate} title={`ทะเบียน ${g.plate} (พิมพ์เอง ไม่พบในกระดานงาน)`} count={`${g.deductions.reduce((s, r) => s + r.qty, 0)} ชิ้น`}>
                  <DeductionTable rows={g.deductions} showDay={multiDay} />
                </Section>
              ))}
              {report.no_vehicle.length > 0 && (
                <Section title="ไม่ใช่ของรถ (ใช้ในร้าน / อื่นๆ)" count={`${report.no_vehicle.length} รายการ`}>
                  <DeductionTable rows={report.no_vehicle} showDay={multiDay} />
                </Section>
              )}
              {report.unknown.length > 0 && (
                <Section title="ไม่ระบุรถ (ตัดก่อนเริ่มบังคับเลือกรถ)" count={`${report.unknown.length} รายการ`}>
                  <DeductionTable rows={report.unknown} showDay={multiDay} />
                </Section>
              )}
            </>
          )}

          {view === 'rows' && (
            <Section title="รายการสินค้าออกทั้งหมด" count={`${report.rows.length} รายการ`}>
              {report.rows.length === 0 ? <p className="dr-empty">ไม่มีสินค้าออกในช่วงนี้</p> : (
                <div className="dr-table-wrap">
                  <table className="dr-table">
                    <thead>
                      <tr>
                        <th>#</th><th>วันที่</th><th>เวลา</th><th>รหัส</th><th>ชื่อสินค้า</th><th className="num">จำนวน</th>
                        <th>ทะเบียน / ใบงาน</th><th>หมายเหตุ</th><th>ผู้เบิก</th>
                        {canVoid && <th className="so-no-print" data-html2canvas-ignore />}
                      </tr>
                    </thead>
                    <tbody>
                      {report.rows.map((r, i) => (
                        <tr key={r.id}>
                          <td>{i + 1}</td>
                          <td>{shortDateTh(r.day)}</td>
                          <td>{timeText(r)}</td>
                          <td>{r.part_code || '-'}</td>
                          <td className="dr-wrap">{partText(r)}</td>
                          <td className="num">{r.qty}</td>
                          <td className="dr-wrap">
                            {deductionCarText(r)}
                            {r.car?.quotation_no && <div className="dr-sub">{r.car.quotation_no}</div>}
                          </td>
                          <td className="dr-wrap">{r.note || '-'}</td>
                          <td>{r.user_name || '-'}</td>
                          {canVoid && (
                            <td className="so-no-print" data-html2canvas-ignore>
                              <button type="button" className="btn btn-secondary so-void" disabled={busy === r.id} onClick={() => handleVoid(r)}>
                                {busy === r.id ? '…' : 'ลบ'}
                              </button>
                            </td>
                          )}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </Section>
          )}
        </div>
      )}

      <p className="dr-sub so-no-print">
        ปุ่ม "ลบ" = ยกเลิกการตัดและคืนของเข้าสต๊อก · ประวัติแบบเดิมดูได้ที่ <Link to="/stock-usage-report">ประวัติการตัดสต๊อก</Link>
      </p>
    </div>
  );
}
