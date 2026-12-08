import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useLocation } from 'react-router-dom';
import client from '../api/client';
import { useAuth } from '../context/AuthContext';
import { formatDateTh } from '../utils/dateGroups';

// Release notes after a deploy (backend: routes/releases.routes.js, notes in backend/src/data/releases.json).
// Every signed-in staff member must read each note meant for them: the dialog covers every page, cannot be closed
// with Esc, a click outside or an X, and only "ตกลง" closes it — after the server has recorded the acknowledgement.
// Works beside UpdateBanner (new app version): that banner stays above this dialog so a refresh is always possible,
// and the notes are checked again as soon as the refreshed page opens.

// staff who already have the app open get a new note within this time, even if they never leave the page
const CHECK_EVERY_MS = 2 * 60 * 1000;
// public screens (waiting-room TV, the customer's own tracking page) and the login form never show it
const NO_NOTICE_PATHS = ['/board', '/track', '/login'];

const itemsOf = (list) => (Array.isArray(list) ? list : []);

function NoticeDialog({ release, total, onDone }) {
  const dialogRef = useRef(null);
  const bodyRef = useRef(null);
  const endRef = useRef(null);
  const [reachedEnd, setReachedEnd] = useState(false);
  const [checked, setChecked] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const imageCount = [...itemsOf(release.whats_new), ...itemsOf(release.how_to)].filter((i) => i.image).length;
  const [imagesSettled, setImagesSettled] = useState(0);
  const imageSettled = () => setImagesSettled((n) => n + 1);

  // The tick box opens once the end of the text has been on screen. Watching starts after the pictures have
  // loaded, so a box that only looks short before its pictures arrive does not open early. Short notes that need
  // no scrolling open straight away (the end is visible from the start).
  useEffect(() => {
    if (reachedEnd || imagesSettled < imageCount) return undefined;
    const box = bodyRef.current;
    const end = endRef.current;
    if (!box || !end) return undefined;
    if (typeof IntersectionObserver === 'undefined') {
      setReachedEnd(true);
      return undefined;
    }
    const observer = new IntersectionObserver(
      (entries) => { if (entries.some((e) => e.isIntersecting)) setReachedEnd(true); },
      { root: box, threshold: 1 }
    );
    observer.observe(end);
    return () => observer.disconnect();
  }, [reachedEnd, imagesSettled, imageCount]);

  // Esc must not close it (nor a dialog of the page underneath), and Tab stays inside it
  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        return;
      }
      if (e.key !== 'Tab' || !dialogRef.current) return;
      const focusable = [...dialogRef.current.querySelectorAll('button, input, [tabindex="0"]')].filter((el) => !el.disabled);
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const inside = dialogRef.current.contains(document.activeElement);
      if (e.shiftKey && (!inside || document.activeElement === first)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (!inside || document.activeElement === last)) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);

  useEffect(() => {
    bodyRef.current?.focus({ preventScroll: true });
    const { overflow } = document.body.style;
    document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = overflow; };
  }, []);

  const confirm = async () => {
    if (!checked || saving) return;
    setSaving(true);
    setError('');
    try {
      await client.post(`/releases/${encodeURIComponent(release.id)}/acknowledge`);
      onDone(release.id);
    } catch (err) {
      // the server no longer has this note for this person (taken out of the file): nothing left to confirm
      if (err.response?.status === 404) {
        onDone(release.id);
        return;
      }
      setError(err.response?.data?.error || 'บันทึกไม่สำเร็จ — เช็คอินเทอร์เน็ต แล้วกด “ตกลง” อีกครั้ง');
      setSaving(false);
    }
  };

  const renderItem = (item, i) => (
    <li key={i}>
      <span>{item.text}</span>
      {item.image && (
        <img src={item.image} alt="รูปประกอบ" onLoad={imageSettled} onError={imageSettled} />
      )}
    </li>
  );

  const titleId = `release-notice-title-${release.id}`;
  return (
    <div className="modal-backdrop release-notice-backdrop">
      <div className="release-notice" role="dialog" aria-modal="true" aria-labelledby={titleId} ref={dialogRef}>
        <div className="release-notice-head">
          <div className="release-notice-tag">
            📢 อัปเดตระบบ · {formatDateTh(`${release.date}T00:00:00`)}
            {total > 1 && <span className="release-notice-count">ค้างอ่าน {total} เรื่อง</span>}
          </div>
          <h2 id={titleId}>{release.title}</h2>
        </div>

        <div className="release-notice-body" ref={bodyRef} tabIndex={0} aria-label="เนื้อหาประกาศ">
          <h3>มีอะไรใหม่</h3>
          <ul>{itemsOf(release.whats_new).map(renderItem)}</ul>
          {itemsOf(release.how_to).length > 0 && (
            <>
              <h3>วิธีใช้</h3>
              <ol>{itemsOf(release.how_to).map(renderItem)}</ol>
            </>
          )}
          <div className="release-notice-end" ref={endRef}>— จบประกาศ —</div>
        </div>

        <div className="release-notice-foot">
          {!reachedEnd && <p className="release-notice-hint" role="status">⬇ เลื่อนอ่านให้ถึงท้ายก่อน จึงจะติ๊กได้</p>}
          <label className={`release-notice-check${reachedEnd ? '' : ' is-locked'}`}>
            <input
              type="checkbox"
              checked={checked}
              disabled={!reachedEnd || saving}
              onChange={(e) => setChecked(e.target.checked)}
            />
            <span>ข้าพเจ้าอ่านและเข้าใจการอัปเดตนี้แล้ว</span>
          </label>
          {error && <div className="error-message" role="alert">{error}</div>}
          <button type="button" className="btn btn-primary release-notice-ok" disabled={!checked || saving} onClick={confirm}>
            {saving ? 'กำลังบันทึก...' : 'ตกลง'}
          </button>
        </div>
      </div>
    </div>
  );
}

export default function ReleaseNotice() {
  const { user } = useAuth();
  const location = useLocation();
  const [queue, setQueue] = useState([]);
  const checking = useRef(false);
  // notes confirmed on this screen: a check that was already on its way when one was confirmed must not bring it back
  const confirmed = useRef(new Set());
  const userId = user?.id;
  // the platform administrator writes the notes and is never asked to read them
  const asked = Boolean(userId) && user?.role !== 'dev';

  const check = useCallback(async () => {
    if (!asked || checking.current || !navigator.onLine) return;
    checking.current = true;
    try {
      const res = await client.get('/releases/pending');
      const list = Array.isArray(res.data?.releases) ? res.data.releases : [];
      setQueue(list.filter((r) => !confirmed.current.has(r.id)));
    } catch {
      // keep what is on screen; the next check tries again
    } finally {
      checking.current = false;
    }
  }, [asked, userId]); // eslint-disable-line react-hooks/exhaustive-deps

  // on opening the app, after login / switching account, when the tab comes back, when the network comes back,
  // and every few minutes for someone who keeps one page open all day
  useEffect(() => {
    confirmed.current.clear(); // another person may sign in on the same screen
    if (!asked) {
      setQueue([]);
      return undefined;
    }
    check();
    const onVisible = () => { if (document.visibilityState === 'visible') check(); };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', check);
    window.addEventListener('online', check);
    const timer = setInterval(check, CHECK_EVERY_MS);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', check);
      window.removeEventListener('online', check);
      clearInterval(timer);
    };
  }, [asked, check]);

  const done = useCallback((id) => {
    confirmed.current.add(id);
    setQueue((q) => q.filter((r) => r.id !== id));
  }, []);

  if (!asked || queue.length === 0) return null;
  if (NO_NOTICE_PATHS.some((p) => location.pathname.startsWith(p))) return null;
  const current = queue[0];
  return createPortal(<NoticeDialog key={current.id} release={current} total={queue.length} onDone={done} />, document.body);
}
