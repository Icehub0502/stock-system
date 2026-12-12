import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import client from '../../api/client';
import useRealtimeEvent from '../../hooks/useRealtimeEvent';
import { THAI_PROVINCES } from '../../utils/thaiProvinces';
import { CAR_BRANDS } from '../../utils/carBrands';

// Facebook page inbox — Beta, dev accounts only. Chats come in through Meta's webhook; the right-hand card holds
// the appointment details read from the chat, and nothing becomes an appointment until someone presses confirm.

const REPLY_MAX = 2000;
const TIME_BLANK = '[ใส่เวลา]';
const FIELD_LABEL = {
  customer_name: 'ชื่อลูกค้า', vehicle_brand: 'ยี่ห้อ', vehicle_model: 'รุ่นรถ', appointment_date: 'วันนัด',
};
const ATTACHMENT_LABEL = { image: 'รูปภาพ', video: 'วิดีโอ', audio: 'เสียง', file: 'ไฟล์', sticker: 'สติกเกอร์' };
const EMPTY_FORM = {
  customer_name: '', phone: '', vehicle_brand: '', vehicle_model: '', plate: '', plate_province: '', appointment_date: '', appointment_time: '',
};

// fb_* times are stored as UTC 'YYYY-MM-DD HH:MM:SS'
const fbDate = (value) => (value ? new Date(`${String(value).replace(' ', 'T')}Z`) : null);

function shortTime(value) {
  const d = fbDate(value);
  if (!d) return '';
  const sameDay = d.toDateString() === new Date().toDateString();
  return sameDay
    ? d.toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleDateString('th-TH', { day: 'numeric', month: 'short' });
}

const fullTime = (value) => fbDate(value)?.toLocaleString('th-TH', { dateStyle: 'medium', timeStyle: 'short' }) || '';

// 'YYYY-MM-DD' → "วันอาทิตย์ที่ 13 ธันวาคม 2569" (long) or "อา. 13 ธ.ค. 2569" (short)
function thaiDate(ymd, long = false) {
  if (!ymd) return '';
  const d = new Date(`${String(ymd).slice(0, 10)}T00:00:00`);
  return long
    ? d.toLocaleDateString('th-TH', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })
    : d.toLocaleDateString('th-TH', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
}

function windowText(win, elapsedSec) {
  const left = (win?.remaining_seconds || 0) - elapsedSec;
  if (!win?.open || left <= 0) return { open: false, text: 'เกิน 24 ชม. แล้ว — ตอบจากระบบไม่ได้ จนกว่าลูกค้าจะทักมาใหม่' };
  const h = Math.floor(left / 3600);
  const m = Math.floor((left % 3600) / 60);
  return { open: true, text: `ตอบได้อีก ${h > 0 ? `${h} ชม. ` : ''}${m} นาที`, warn: left < 3600 };
}

// "ยืนยันนัด..." message the dev can still edit before sending; a missing time is left as a blank to fill
function confirmTemplate(f) {
  const when = [thaiDate(f.appointment_date, true), `เวลา ${f.appointment_time || TIME_BLANK} น.`].filter(Boolean).join(' ');
  const car = [f.vehicle_brand, f.vehicle_model].filter(Boolean).join(' ');
  const plate = [f.plate, f.plate_province].filter(Boolean).join(' ');
  const carLine = [car && `รถ ${car}`, plate && `ทะเบียน ${plate}`].filter(Boolean).join(' ');
  const name = f.customer_name ? `คุณ${f.customer_name.replace(/^คุณ\s*/, '')} ` : '';
  return [
    `ยืนยันนัดเข้าร้าน ${name}${when}`.trim(),
    carLine,
    'ถ้าติดธุระหรือต้องการเลื่อนนัด ทักแจ้งได้เลยครับ ขอบคุณครับ',
  ].filter(Boolean).join('\n');
}

function draftToForm(draft) {
  if (!draft) return EMPTY_FORM;
  return Object.fromEntries(Object.keys(EMPTY_FORM).map((k) => [k, draft[k] || '']));
}

// What must be filled before an appointment can be made (same rules as the server):
// a date always; name + brand + model only when the plate is not a car the shop already has
function requiredMissing(form, matched) {
  const keys = matched ? ['appointment_date'] : ['customer_name', 'vehicle_brand', 'vehicle_model', 'appointment_date'];
  return keys.filter((k) => !String(form[k] || '').trim());
}

export default function FbInboxPage() {
  const [enabled, setEnabled] = useState(null);
  const [list, setList] = useState([]);
  const [listError, setListError] = useState('');
  const [selectedId, setSelectedId] = useState(null);
  const [detail, setDetail] = useState(null);
  const [detailError, setDetailError] = useState('');
  const [form, setForm] = useState(EMPTY_FORM);
  const [formDirty, setFormDirty] = useState(false);
  const [showMissing, setShowMissing] = useState(false);
  const [reply, setReply] = useState('');
  const [replyError, setReplyError] = useState('');
  const [busy, setBusy] = useState('');
  const [notice, setNotice] = useState(null); // card message: { type: 'ok' | 'error', text }
  const [loadedAt, setLoadedAt] = useState(Date.now());
  const [now, setNow] = useState(Date.now());
  const messagesEnd = useRef(null);
  const replyBox = useRef(null);
  const cardRef = useRef(null);
  const selectedRef = useRef(null);
  selectedRef.current = selectedId;

  const loadList = useCallback(() => {
    client.get('/dev/fb-inbox/conversations')
      .then((res) => { setList(res.data.data); setListError(''); })
      .catch((err) => setListError(err.response?.data?.error || 'โหลดรายการแชทไม่สำเร็จ'));
  }, []);

  const loadDetail = useCallback((id, { keepForm = false } = {}) => {
    if (!id) return;
    client.get(`/dev/fb-inbox/conversations/${id}`)
      .then((res) => {
        if (selectedRef.current !== id) return;
        setDetail(res.data);
        setDetailError('');
        setLoadedAt(Date.now());
        if (!keepForm) { setForm(draftToForm(res.data.draft)); setFormDirty(false); setShowMissing(false); }
        if (res.data.conversation.unread_count > 0) {
          client.post(`/dev/fb-inbox/conversations/${id}/read`).then(loadList).catch(() => {});
        }
      })
      .catch((err) => setDetailError(err.response?.data?.error || 'โหลดแชทไม่สำเร็จ'));
  }, [loadList]);

  useEffect(() => {
    loadList();
    client.get('/dev/fb-inbox/settings').then((res) => setEnabled(res.data.enabled)).catch(() => {});
  }, [loadList]);

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);

  useEffect(() => { messagesEnd.current?.scrollIntoView({ block: 'end' }); }, [detail?.messages?.length, selectedId]);

  useRealtimeEvent(['fbinbox:message', 'fbinbox:draft'], (payload) => {
    loadList();
    // a new message reloads the open chat; the card keeps what the dev is typing
    if (payload?.conversationId && payload.conversationId === selectedRef.current) loadDetail(payload.conversationId, { keepForm: formDirty });
  });

  const openConversation = (id) => {
    setSelectedId(id);
    setDetail(null);
    setReply('');
    setReplyError('');
    setNotice(null);
    setFormDirty(false);
    setShowMissing(false);
    loadDetail(id);
  };

  const toggleEnabled = async () => {
    const next = !enabled;
    if (!next && !window.confirm('ปิดรับข้อความจาก Facebook? ระหว่างปิด ข้อความใหม่จะไม่ถูกบันทึก')) return;
    try {
      const res = await client.put('/dev/fb-inbox/settings', { enabled: next });
      setEnabled(res.data.enabled);
    } catch (err) {
      setListError(err.response?.data?.error || 'เปลี่ยนการตั้งค่าไม่สำเร็จ');
    }
  };

  const setField = (key, value) => { setForm((f) => ({ ...f, [key]: value })); setFormDirty(true); };

  const sendReply = async () => {
    const text = reply.trim();
    if (!text || !selectedId) return;
    if (text.includes(TIME_BLANK)) {
      setReplyError(`แก้ ${TIME_BLANK} เป็นเวลานัดก่อนส่ง`);
      replyBox.current?.focus();
      return;
    }
    setBusy('reply');
    setReplyError('');
    try {
      await client.post(`/dev/fb-inbox/conversations/${selectedId}/reply`, { text });
      setReply('');
      loadDetail(selectedId, { keepForm: true });
      loadList();
    } catch (err) {
      setReplyError(err.response?.data?.error || 'ส่งข้อความไม่สำเร็จ ลองใหม่อีกครั้ง');
    } finally {
      setBusy('');
    }
  };

  // the car found by the chat's plate counts only while the card still has that plate (the server checks again on confirm)
  const matched = detail?.matched_vehicle && form.plate.replace(/[\s-]/g, '') === detail.matched_vehicle.license_plate
    ? detail.matched_vehicle : null;
  const missingNow = requiredMissing(form, matched);
  const missingSet = new Set(showMissing ? missingNow : []);

  const confirmDraft = async () => {
    if (!detail?.draft) return;
    if (missingNow.length > 0) {
      setShowMissing(true);
      setNotice({ type: 'error', text: `กรอกให้ครบก่อน: ${missingNow.map((k) => FIELD_LABEL[k]).join(', ')}` });
      return;
    }
    const who = matched ? `ลูกค้าเก่า ${matched.customer_name}` : `ลูกค้าใหม่ ${form.customer_name}`;
    const car = matched ? `${matched.brand} ${matched.model}` : `${form.vehicle_brand} ${form.vehicle_model}`;
    const lines = [
      `สร้างนัด ${who}`,
      `วัน${thaiDate(form.appointment_date)}${form.appointment_time ? ` เวลา ${form.appointment_time} น.` : ' (ไม่ระบุเวลา)'}`,
      `รถ ${car}${form.plate ? ` ทะเบียน ${form.plate}` : ''}`,
    ];
    if (!window.confirm(lines.join('\n'))) return;
    setBusy('confirm');
    setNotice(null);
    try {
      const res = await client.post(`/dev/fb-inbox/drafts/${detail.draft.id}/confirm`, form);
      setNotice({ type: 'ok', text: `สร้างนัด ${res.data.quotation_no} แล้ว` });
      setFormDirty(false);
      loadDetail(selectedId);
      loadList();
    } catch (err) {
      setNotice({ type: 'error', text: err.response?.data?.error || 'สร้างนัดไม่สำเร็จ' });
      if (err.response?.status === 409) loadDetail(selectedId);
    } finally {
      setBusy('');
    }
  };

  const dismissDraft = async () => {
    if (!detail?.draft || !window.confirm('ปัดข้อมูลนัดนี้ทิ้ง? (แชทยังอยู่ครบ)')) return;
    setBusy('dismiss');
    setNotice(null);
    try {
      await client.post(`/dev/fb-inbox/drafts/${detail.draft.id}/dismiss`);
      setNotice({ type: 'ok', text: 'ปัดข้อมูลนัดทิ้งแล้ว' });
      loadDetail(selectedId);
      loadList();
    } catch (err) {
      setNotice({ type: 'error', text: err.response?.data?.error || 'ปัดทิ้งไม่สำเร็จ' });
    } finally {
      setBusy('');
    }
  };

  const readAgain = async () => {
    setBusy('extract');
    setNotice(null);
    try {
      const res = await client.post(`/dev/fb-inbox/conversations/${selectedId}/extract`);
      setNotice(res.data.draft_id
        ? { type: 'ok', text: 'พบข้อมูลนัดในแชท' }
        : { type: 'error', text: 'อ่านแชทแล้ว ยังไม่พบวันนัด ชื่อ รุ่นรถ หรือทะเบียน' });
      loadDetail(selectedId);
      loadList();
    } catch (err) {
      setNotice({ type: 'error', text: err.response?.data?.error || 'อ่านแชทไม่สำเร็จ' });
    } finally {
      setBusy('');
    }
  };

  const fillConfirmMessage = () => {
    const source = matched
      ? { ...form, customer_name: matched.customer_name, vehicle_brand: matched.brand, vehicle_model: matched.model }
      : form;
    setReply(confirmTemplate(source));
    setReplyError('');
    // the reply box may be far from the card (or above it on a phone): bring it into view
    requestAnimationFrame(() => {
      replyBox.current?.scrollIntoView({ block: 'center', behavior: 'smooth' });
      replyBox.current?.focus({ preventScroll: true });
    });
  };

  const win = useMemo(
    () => windowText(detail?.conversation?.reply_window, Math.floor((now - loadedAt) / 1000)),
    [detail, now, loadedAt]
  );
  const booking = detail?.last_booking;

  return (
    <div className={`fbi ${selectedId ? 'fbi-has-selection' : ''}`}>
      <div className="fbi-head">
        <h2>กล่องข้อความ Facebook <span className="fbi-beta">Beta</span></h2>
        {enabled !== null && (
          <label className="fbi-switch">
            <input type="checkbox" checked={enabled} onChange={toggleEnabled} />
            {enabled ? 'กำลังรับข้อความ' : 'ปิดรับข้อความอยู่'}
          </label>
        )}
      </div>
      {enabled === false && (
        <div className="fbi-off" role="alert">ปิดรับข้อความอยู่ — ข้อความใหม่จากลูกค้าจะไม่ถูกบันทึก ติ๊ก "ปิดรับข้อความอยู่" ด้านบนเพื่อเปิด</div>
      )}

      <div className="fbi-panes">
        {/* left: chats */}
        <aside className="fbi-list" aria-label="รายการแชท">
          {listError && <div className="error-message">{listError}</div>}
          {!listError && list.length === 0 && <p className="fbi-empty">ยังไม่มีแชท</p>}
          {list.map((c) => (
            <button
              key={c.id}
              type="button"
              className={`fbi-conv ${c.id === selectedId ? 'active' : ''}`}
              onClick={() => openConversation(c.id)}
            >
              <span className="fbi-conv-top">
                {c.unread_count > 0 && <span className="fbi-dot" aria-label={`ยังไม่อ่าน ${c.unread_count}`} />}
                <span className="fbi-conv-name">{c.display_name || 'ลูกค้า Facebook'}</span>
                <span className="fbi-conv-time">{shortTime(c.last_message_at)}</span>
              </span>
              <span className="fbi-conv-text">{c.last_message_text || ''}</span>
              {c.has_pending_draft && <span className="fbi-badge">มีข้อมูลนัด</span>}
              {!c.has_pending_draft && c.has_booking && <span className="fbi-badge booked">สร้างนัดแล้ว</span>}
            </button>
          ))}
        </aside>

        {/* middle: messages + reply */}
        <section className="fbi-chat" aria-label="ข้อความ">
          {!selectedId && <p className="fbi-empty">เลือกแชททางซ้าย</p>}
          {selectedId && (
            <>
              <div className="fbi-chat-head">
                <button type="button" className="btn-secondary fbi-back" onClick={() => setSelectedId(null)}>‹ แชททั้งหมด</button>
                <strong>{detail?.conversation?.display_name || 'ลูกค้า Facebook'}</strong>
                {(detail?.draft || booking) && (
                  <button type="button" className="fbi-jump" onClick={() => cardRef.current?.scrollIntoView({ behavior: 'smooth' })}>
                    {detail?.draft ? 'ดูข้อมูลนัด ↓' : 'สร้างนัดแล้ว ↓'}
                  </button>
                )}
                {detail && <span className={`fbi-window ${win.open ? (win.warn ? 'warn' : '') : 'closed'}`}>{win.text}</span>}
              </div>
              {detailError && <div className="error-message">{detailError}</div>}
              <div className="fbi-messages">
                {detail?.messages?.map((m) => (
                  <div key={m.id} className={`fbi-msg ${m.direction}`}>
                    <div className="fbi-bubble">
                      {m.text && <div className="fbi-text">{m.text}</div>}
                      {(m.attachments || []).map((a, i) => (
                        a.url
                          ? <a key={i} href={a.url} target="_blank" rel="noopener noreferrer" className="fbi-att">[{ATTACHMENT_LABEL[a.type] || 'ไฟล์แนบ'}] เปิดดู</a>
                          : <span key={i} className="fbi-att">[{ATTACHMENT_LABEL[a.type] || 'ไฟล์แนบ'}]</span>
                      ))}
                    </div>
                    <div className="fbi-meta">
                      {fullTime(m.sent_at)}{m.direction === 'out' && m.sent_by_name ? ` · ${m.sent_by_name}` : ''}
                    </div>
                  </div>
                ))}
                <div ref={messagesEnd} />
              </div>
              <div className="fbi-reply">
                {replyError && <div className="error-message" role="alert">{replyError}</div>}
                <textarea
                  ref={replyBox}
                  value={reply}
                  onChange={(e) => { setReply(e.target.value); setReplyError(''); }}
                  maxLength={REPLY_MAX}
                  rows={3}
                  placeholder={win.open ? 'พิมพ์ข้อความตอบลูกค้า' : 'ตอบจากระบบไม่ได้ (เกิน 24 ชม.)'}
                  disabled={!win.open || busy === 'reply'}
                  aria-label="ข้อความตอบกลับ"
                />
                <div className="fbi-reply-bar">
                  <span className="fbi-count">{reply.length}/{REPLY_MAX}</span>
                  <button type="button" className="btn-primary" onClick={sendReply} disabled={!win.open || !reply.trim() || busy === 'reply'}>
                    {busy === 'reply' ? 'กำลังส่ง…' : 'ส่ง'}
                  </button>
                </div>
              </div>
            </>
          )}
        </section>

        {/* right: appointment card */}
        <aside className="fbi-card" aria-label="ข้อมูลนัด" ref={cardRef}>
          {selectedId && detail && (
            <>
              <h3>ข้อมูลนัด</h3>
              {notice && (
                <div className={notice.type === 'ok' ? 'info-message' : 'error-message'} role="status">{notice.text}</div>
              )}
              {booking && (
                <div className="fbi-booked">
                  <strong>สร้างนัดจากแชทนี้แล้ว{booking.quotation_no ? ` · ${booking.quotation_no}` : ''}</strong>
                  <span>
                    วัน{thaiDate(booking.appointment_date)}{booking.appointment_time ? ` เวลา ${booking.appointment_time} น.` : ''}
                  </span>
                  <span className="fbi-hint">
                    โดย {booking.confirmed_by_name || '-'} · {fullTime(booking.confirmed_at)}
                    {booking.quotation_id && !booking.quotation_no ? ' · นัดนี้ถูกลบไปแล้ว' : ''}
                  </span>
                  {booking.quotation_no && <Link to="/appointments">ดูในหน้านัดหมาย</Link>}
                </div>
              )}
              {!detail.draft && !booking && (
                <>
                  <p className="fbi-empty">ยังไม่มีข้อมูลนัดจากแชทนี้</p>
                  <button type="button" className="btn-secondary" onClick={readAgain} disabled={busy === 'extract'}>
                    {busy === 'extract' ? 'กำลังอ่าน…' : 'อ่านแชทหาข้อมูลนัดอีกครั้ง'}
                  </button>
                </>
              )}
              {!detail.draft && booking && (
                <p className="fbi-hint">ถ้าลูกค้าทักมาขอนัดใหม่ ระบบจะอ่านข้อความใหม่และขึ้นข้อมูลนัดให้อีกครั้ง</p>
              )}
              {detail.draft && (
                <>
                  {booking && <h4 className="fbi-subhead">ข้อมูลนัดใหม่จากข้อความหลังจากนั้น</h4>}
                  <div className={`fbi-cust ${matched ? 'old' : 'new'}`}>
                    {matched
                      ? <>ลูกค้าเก่า: <strong>{matched.customer_name}</strong> · {matched.brand} {matched.model}</>
                      : 'ลูกค้าใหม่ — สร้างลูกค้าและรถให้ตอนยืนยัน (ถ้าทะเบียนตรงกับรถในระบบ จะใช้คันเดิม)'}
                  </div>
                  {missingNow.length > 0 && (
                    <p className="fbi-missing">ยังขาด: {missingNow.map((k) => FIELD_LABEL[k]).join(', ')}</p>
                  )}
                  <div className="fbi-form">
                    <div className="fbi-row">
                      <label className={missingSet.has('customer_name') ? 'missing' : ''}>
                        ชื่อลูกค้า
                        <input value={form.customer_name} onChange={(e) => setField('customer_name', e.target.value)} maxLength={100} />
                      </label>
                      <label>
                        เบอร์โทร
                        <input
                          type="tel"
                          inputMode="tel"
                          value={form.phone}
                          onChange={(e) => setField('phone', e.target.value)}
                          placeholder="0812345678"
                          maxLength={14}
                          title={matched ? 'ลูกค้าเก่า: ใช้เติมเฉพาะตอนที่ในระบบยังไม่มีเบอร์' : undefined}
                        />
                      </label>
                    </div>
                    <div className="fbi-row">
                      <label className={missingSet.has('vehicle_brand') ? 'missing' : ''}>
                        ยี่ห้อ
                        <input value={form.vehicle_brand} onChange={(e) => setField('vehicle_brand', e.target.value)} list="fbi-brands" maxLength={60} />
                      </label>
                      <label className={missingSet.has('vehicle_model') ? 'missing' : ''}>
                        รุ่นรถ
                        <input value={form.vehicle_model} onChange={(e) => setField('vehicle_model', e.target.value)} maxLength={100} />
                      </label>
                    </div>
                    <div className="fbi-row">
                      <label>
                        ทะเบียน
                        <input value={form.plate} onChange={(e) => setField('plate', e.target.value)} placeholder="1กข2345" maxLength={12} />
                      </label>
                      <label>
                        จังหวัด
                        <input value={form.plate_province} onChange={(e) => setField('plate_province', e.target.value)} list="fbi-provinces" maxLength={40} />
                      </label>
                    </div>
                    <div className="fbi-row">
                      <label className={missingSet.has('appointment_date') ? 'missing' : ''}>
                        วันนัด
                        <input type="date" value={form.appointment_date} onChange={(e) => setField('appointment_date', e.target.value)} />
                      </label>
                      <label>
                        เวลา
                        <input type="time" value={form.appointment_time} onChange={(e) => setField('appointment_time', e.target.value)} />
                      </label>
                    </div>
                    {matched && <p className="fbi-hint">ทะเบียนนี้มีในระบบแล้ว นัดจะผูกกับลูกค้าและรถคันเดิม ชื่อ/ยี่ห้อ/รุ่นที่กรอกจะไม่ถูกใช้</p>}
                  </div>
                  <div className="fbi-actions">
                    <button type="button" className="btn-primary" onClick={confirmDraft} disabled={Boolean(busy)}>
                      {busy === 'confirm' ? 'กำลังสร้าง…' : 'ยืนยันสร้างนัด'}
                    </button>
                    <button type="button" className="btn-secondary" onClick={fillConfirmMessage} disabled={!win.open}>
                      ส่งข้อความยืนยันนัด
                    </button>
                    <button type="button" className="btn-danger" onClick={dismissDraft} disabled={Boolean(busy)}>ปัดทิ้ง</button>
                  </div>
                  <p className="fbi-hint">"ส่งข้อความยืนยันนัด" ใส่ข้อความลงช่องตอบให้แก้ก่อน ยังไม่ส่งจนกว่าจะกด "ส่ง"</p>
                </>
              )}
            </>
          )}
        </aside>
      </div>
      <datalist id="fbi-brands">{CAR_BRANDS.map((b) => <option key={b} value={b} />)}</datalist>
      <datalist id="fbi-provinces">{THAI_PROVINCES.map((p) => <option key={p} value={p} />)}</datalist>
    </div>
  );
}
