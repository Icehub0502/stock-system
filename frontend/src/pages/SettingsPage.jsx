import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router-dom';
import client from '../api/client';
import { useAuth } from '../context/AuthContext';
import { hasRole, ROLE_LABEL } from '../utils/roles';
import { setPaymentMethodsCache } from '../hooks/usePaymentMethods';

// หน้า "ตั้งค่า" เฉพาะเจ้าของร้าน (username 'ice' — บังคับจริงฝั่ง backend ผ่าน
// requireOwner, หน้านี้แค่เป็นทางเข้า ป้องกันซ้ำอีกชั้นที่ ProtectedRoute ownerOnly)
// รวมส่วนที่กระจัดกระจาย/ไม่เคยมีมาก่อน: บัญชีผู้ใช้, ช่าง, เหตุผลที่ลูกค้าไม่ได้ทำ,
// บอทไลน์, ลิงก์ด่วนไปหน้าตั้งค่าอื่นที่มีอยู่แล้ว
export default function SettingsPage() {
  const { user } = useAuth();
  return (
    <div className="quotation-page">
      <div className="quotation-header">
        <div>
          <h1>ตั้งค่าระบบ</h1>
          <p className="subtitle">จัดการบัญชีผู้ใช้ (เจ้าของร้านขึ้นไป) ช่าง เหตุผลที่ลูกค้าไม่ทำ และบอทไลน์ — เห็นเฉพาะผู้จัดการขึ้นไป</p>
        </div>
      </div>
      {/* the other setting pages first, so the document header is found without scrolling a long page */}
      <QuickLinksSection />
      {hasRole(user, 'owner') && <UsersSection />}
      <TechniciansSection />
      <DeclineReasonsSection />
      <PaymentMethodsSection />
      <details className="settings-advanced">
        <summary>บอทไลน์และข้อความตอบกลับอัตโนมัติ (ขั้นสูง — กดเพื่อเปิด)</summary>
        <LineBotSection />
      </details>
    </div>
  );
}


function UsersSection() {
  const { user: me } = useAuth();
  const [users, setUsers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [showModal, setShowModal] = useState(false);
  const [editing, setEditing] = useState(null);
  const [form, setForm] = useState({ username: '', password: '', full_name: '', role: 'office' });

  const fetchUsers = async () => {
    try {
      setLoading(true);
      const res = await client.get('/users');
      setUsers(res.data || []);
    } catch (err) {
      setError(err.response?.data?.error || 'โหลดรายชื่อผู้ใช้ไม่สำเร็จ');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { fetchUsers(); }, []);

  const openAdd = () => {
    setEditing(null);
    setForm({ username: '', password: '', full_name: '', role: 'office' });
    setError('');
    setShowModal(true);
  };

  const openEdit = (u) => {
    setEditing(u);
    setForm({ username: u.username, password: '', full_name: u.full_name || '', role: u.role });
    setError('');
    setShowModal(true);
  };

  const closeModal = () => {
    setShowModal(false);
    setEditing(null);
    setError('');
  };

  const save = async (e) => {
    e.preventDefault();
    setError('');
    try {
      if (editing) {
        // แก้ไข: username เปลี่ยนไม่ได้ (ไม่มี endpoint รองรับ) ส่งแค่ full_name/role/password
        await client.put(`/users/${editing.id}`, {
          full_name: form.full_name,
          role: form.role,
          ...(form.password ? { password: form.password } : {}),
        });
      } else {
        if (!form.username.trim() || !form.password) {
          setError('กรุณากรอก username และ password');
          return;
        }
        await client.post('/users', form);
      }
      closeModal();
      fetchUsers();
    } catch (err) {
      setError(err.response?.data?.error || 'บันทึกไม่สำเร็จ');
    }
  };

  const remove = async (u) => {
    if (!window.confirm(`ลบบัญชี "${u.username}" หรือไม่?`)) return;
    try {
      await client.delete(`/users/${u.id}`);
      fetchUsers();
    } catch (err) {
      alert(err.response?.data?.error || 'ลบไม่สำเร็จ');
    }
  };

  return (
    <div className="dash-panel">
      <div className="dash-panel-title" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        บัญชีผู้ใช้
        <button type="button" className="btn btn-primary" onClick={openAdd}>+ เพิ่มบัญชี</button>
      </div>
      {error && !showModal && <div className="error-message">{error}</div>}
      {loading ? (
        <div className="loading">กำลังโหลด...</div>
      ) : (
        <div className="quotation-table-wrap">
          <table className="quotation-table">
            <thead>
              <tr>
                <th>ชื่อผู้ใช้ (ใช้ล็อกอิน)</th>
                <th>ชื่อ</th>
                <th>สิทธิ์</th>
                <th>จัดการ</th>
              </tr>
            </thead>
            <tbody>
              {users.map((u) => (
                <tr key={u.id}>
                  <td data-label="ชื่อผู้ใช้ (ใช้ล็อกอิน)">{u.username}</td>
                  <td data-label="ชื่อ">{u.full_name || '-'}</td>
                  <td data-label="สิทธิ์">{ROLE_LABEL[u.role] || u.role}</td>
                  <td className="actions" data-label="จัดการ">
                    <button type="button" onClick={() => openEdit(u)}>แก้ไข</button>
                    <button
                      type="button"
                      className="btn-danger"
                      disabled={me?.id === u.id}
                      title={me?.id === u.id ? 'ลบบัญชีตัวเองไม่ได้' : undefined}
                      onClick={() => remove(u)}
                    >
                      ลบ
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* rendered on <body>: the card around this section is animated on phones, which would otherwise
          pin the dialog to the card instead of the screen */}
      {showModal && createPortal(
        <div className="modal-backdrop" onClick={closeModal}>
          <div className="modal-card medium" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h2>{editing ? `แก้ไขบัญชี "${editing.username}"` : 'เพิ่มบัญชีใหม่'}</h2>
              <button type="button" className="btn-close" onClick={closeModal}>✕</button>
            </div>
            {error && <div className="error-message">{error}</div>}
            <form onSubmit={save} className="modal-form">
              {!editing && (
                <div className="form-group">
                  <label>ชื่อผู้ใช้ (ใช้ล็อกอิน)</label>
                  <input
                    type="text"
                    value={form.username}
                    onChange={(e) => setForm({ ...form, username: e.target.value })}
                    required
                  />
                </div>
              )}
              <div className="form-group">
                <label>ชื่อ-นามสกุล</label>
                <input
                  type="text"
                  value={form.full_name}
                  onChange={(e) => setForm({ ...form, full_name: e.target.value })}
                />
              </div>
              <div className="form-group">
                <label>สิทธิ์</label>
                <select value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value })}>
                  <option value="office">ออฟฟิศ</option>
                  <option value="sales">ฝ่ายขาย</option>
                  <option value="accountant">บัญชี</option>
                  <option value="stockman">สต๊อกแมน</option>
                  <option value="manager">ผู้จัดการ</option>
                  <option value="owner">เจ้าของร้าน</option>
                </select>
              </div>
              <div className="form-group">
                <label>{editing ? 'ตั้งรหัสผ่านใหม่ (เว้นว่างถ้าไม่เปลี่ยน)' : 'รหัสผ่าน (อย่างน้อย 8 ตัวอักษร)'}</label>
                <input
                  type="password"
                  value={form.password}
                  onChange={(e) => setForm({ ...form, password: e.target.value })}
                  autoComplete="new-password"
                />
              </div>
              <div className="modal-actions">
                <button type="submit" className="btn btn-primary">บันทึก</button>
                <button type="button" className="btn btn-secondary" onClick={closeModal}>ยกเลิก</button>
              </div>
            </form>
          </div>
        </div>,
        document.body
      )}
    </div>
  );
}

function TechniciansSection() {
  const [technicians, setTechnicians] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [newName, setNewName] = useState('');
  const [editingId, setEditingId] = useState(null);
  const [editingName, setEditingName] = useState('');

  const fetchTechnicians = async () => {
    try {
      setLoading(true);
      const res = await client.get('/technicians');
      setTechnicians(res.data.data || []);
    } catch (err) {
      setError(err.response?.data?.error || 'โหลดรายชื่อช่างไม่สำเร็จ');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { fetchTechnicians(); }, []);

  const add = async (e) => {
    e.preventDefault();
    if (!newName.trim()) return;
    setError('');
    try {
      await client.post('/technicians', { name: newName.trim() });
      setNewName('');
      fetchTechnicians();
    } catch (err) {
      setError(err.response?.data?.error || 'เพิ่มชื่อช่างไม่สำเร็จ');
    }
  };

  const startEdit = (t) => {
    setEditingId(t.id);
    setEditingName(t.name);
  };

  const saveEdit = async (id) => {
    if (!editingName.trim()) return;
    setError('');
    try {
      await client.put(`/technicians/${id}`, { name: editingName.trim() });
      setEditingId(null);
      fetchTechnicians();
    } catch (err) {
      setError(err.response?.data?.error || 'แก้ไขชื่อช่างไม่สำเร็จ');
    }
  };

  const remove = async (t) => {
    if (!window.confirm(`ลบช่าง "${t.name}" หรือไม่?`)) return;
    try {
      await client.delete(`/technicians/${t.id}`);
      fetchTechnicians();
    } catch (err) {
      alert(err.response?.data?.error || 'ลบไม่สำเร็จ');
    }
  };

  return (
    <div className="dash-panel">
      <div className="dash-panel-title">ช่าง</div>
      {error && <div className="error-message">{error}</div>}
      <form onSubmit={add} className="modal-actions" style={{ marginBottom: 12 }}>
        <input
          type="text"
          placeholder="ชื่อช่างใหม่"
          value={newName}
          onChange={(e) => setNewName(e.target.value)}
        />
        <button type="submit" className="btn btn-primary">+ เพิ่มช่าง</button>
      </form>
      {loading ? (
        <div className="loading">กำลังโหลด...</div>
      ) : technicians.length === 0 ? (
        <div className="dash-empty">ยังไม่มีรายชื่อช่าง</div>
      ) : (
        <div className="quotation-table-wrap">
          <table className="quotation-table">
            <thead>
              <tr><th>ชื่อช่าง</th><th>จัดการ</th></tr>
            </thead>
            <tbody>
              {technicians.map((t) => (
                <tr key={t.id}>
                  <td data-label="ชื่อช่าง">
                    {editingId === t.id ? (
                      <input
                        type="text"
                        value={editingName}
                        onChange={(e) => setEditingName(e.target.value)}
                        autoFocus
                      />
                    ) : (
                      t.name
                    )}
                  </td>
                  <td className="actions" data-label="จัดการ">
                    {editingId === t.id ? (
                      <>
                        <button type="button" onClick={() => saveEdit(t.id)}>บันทึก</button>
                        <button type="button" className="btn-secondary" onClick={() => setEditingId(null)}>ยกเลิก</button>
                      </>
                    ) : (
                      <>
                        <button type="button" onClick={() => startEdit(t)}>แก้ไข</button>
                        <button type="button" className="btn-danger" onClick={() => remove(t)}>ลบ</button>
                      </>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

// เหตุผลที่ลูกค้าไม่ได้ทำ — เดิมเป็นลิสต์ตายตัวในโค้ด ต้องแก้พร้อมกัน 2-3 ที่
// (frontend/src/utils/declineReasons.js + DECLINE_REASON_VALUES ใน
// quotations.routes.js) ย้ายมาเป็นตารางที่แก้จากตรงนี้ที่เดียว — โครงเดียวกับ
// TechniciansSection ด้านบนเป๊ะ ๆ (ลิสต์เล็ก ๆ ที่เจ้าของร้านดูแลเอง)
function DeclineReasonsSection() {
  const [reasons, setReasons] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [newLabel, setNewLabel] = useState('');
  const [editingId, setEditingId] = useState(null);
  const [editingLabel, setEditingLabel] = useState('');

  const fetchReasons = async () => {
    try {
      setLoading(true);
      const res = await client.get('/settings/decline-reasons');
      setReasons(res.data.data || []);
    } catch (err) {
      setError(err.response?.data?.error || 'โหลดรายการเหตุผลไม่สำเร็จ');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { fetchReasons(); }, []);

  const add = async (e) => {
    e.preventDefault();
    if (!newLabel.trim()) return;
    setError('');
    try {
      await client.post('/settings/decline-reasons', { label: newLabel.trim() });
      setNewLabel('');
      fetchReasons();
    } catch (err) {
      setError(err.response?.data?.error || 'เพิ่มเหตุผลไม่สำเร็จ');
    }
  };

  const startEdit = (r) => {
    setEditingId(r.id);
    setEditingLabel(r.label);
  };

  const saveEdit = async (id) => {
    if (!editingLabel.trim()) return;
    setError('');
    try {
      await client.put(`/settings/decline-reasons/${id}`, { label: editingLabel.trim() });
      setEditingId(null);
      fetchReasons();
    } catch (err) {
      setError(err.response?.data?.error || 'แก้ไขเหตุผลไม่สำเร็จ');
    }
  };

  const remove = async (r) => {
    if (!window.confirm(`ลบเหตุผล "${r.label}" หรือไม่?`)) return;
    try {
      await client.delete(`/settings/decline-reasons/${r.id}`);
      fetchReasons();
    } catch (err) {
      alert(err.response?.data?.error || 'ลบไม่สำเร็จ');
    }
  };

  return (
    <div className="dash-panel">
      <div className="dash-panel-title">เหตุผลที่ลูกค้าไม่ได้ทำ</div>
      <p style={{ fontSize: 13, color: '#6b7280', marginBottom: 8 }}>
        แสดงในตัวเลือกตอนกดปุ่ม "ลูกค้าไม่ได้ทำ" — "อื่นๆ ระบุ" มีให้เลือกเสมออยู่แล้ว ไม่ต้องเพิ่ม
      </p>
      {error && <div className="error-message">{error}</div>}
      <form onSubmit={add} className="modal-actions" style={{ marginBottom: 12 }}>
        <input
          type="text"
          placeholder="เหตุผลใหม่"
          value={newLabel}
          onChange={(e) => setNewLabel(e.target.value)}
        />
        <button type="submit" className="btn btn-primary">+ เพิ่มเหตุผล</button>
      </form>
      {loading ? (
        <div className="loading">กำลังโหลด...</div>
      ) : reasons.length === 0 ? (
        <div className="dash-empty">ยังไม่มีเหตุผล</div>
      ) : (
        <div className="quotation-table-wrap">
          <table className="quotation-table">
            <thead>
              <tr><th>เหตุผล</th><th>จัดการ</th></tr>
            </thead>
            <tbody>
              {reasons.map((r) => (
                <tr key={r.id}>
                  <td data-label="เหตุผล">
                    {editingId === r.id ? (
                      <input
                        type="text"
                        value={editingLabel}
                        onChange={(e) => setEditingLabel(e.target.value)}
                        autoFocus
                      />
                    ) : (
                      r.label
                    )}
                  </td>
                  <td className="actions" data-label="จัดการ">
                    {editingId === r.id ? (
                      <>
                        <button type="button" onClick={() => saveEdit(r.id)}>บันทึก</button>
                        <button type="button" className="btn-secondary" onClick={() => setEditingId(null)}>ยกเลิก</button>
                      </>
                    ) : (
                      <>
                        <button type="button" onClick={() => startEdit(r)}>แก้ไข</button>
                        <button type="button" className="btn-danger" onClick={() => remove(r)}>ลบ</button>
                      </>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

// The branch's payment methods (banks, cash, card). Saved as one list: the bill-closing screens, the daily summary,
// the LINE template "ช่องทางการชำระ (…)" and both bots follow it, for this branch only.
function PaymentMethodsSection() {
  const [methods, setMethods] = useState([]);
  const [saved, setSaved] = useState([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [newName, setNewName] = useState('');

  useEffect(() => {
    client.get('/settings/payment-methods')
      .then((res) => { setMethods(res.data.data || []); setSaved(res.data.data || []); })
      .catch((err) => setError(err.response?.data?.error || 'โหลดช่องทางชำระไม่สำเร็จ'))
      .finally(() => setLoading(false));
  }, []);

  const changed = JSON.stringify(methods) !== JSON.stringify(saved);
  const edit = (next) => { setMethods(next); setNotice(''); setError(''); };
  const rename = (i, value) => edit(methods.map((m, j) => (j === i ? value : m)));
  const remove = (i) => edit(methods.filter((_, j) => j !== i));
  const move = (i, step) => {
    const j = i + step;
    if (j < 0 || j >= methods.length) return;
    const next = [...methods];
    [next[i], next[j]] = [next[j], next[i]];
    edit(next);
  };
  const add = (e) => {
    e.preventDefault();
    const name = newName.trim();
    if (!name) return;
    edit([...methods, name]);
    setNewName('');
  };

  const save = async () => {
    setSaving(true);
    setError('');
    try {
      const res = await client.put('/settings/payment-methods', { methods });
      setMethods(res.data.data);
      setSaved(res.data.data);
      setPaymentMethodsCache(res.data.data);
      setNotice('บันทึกแล้ว — เทมเพลตไลน์และบอทใช้รายชื่อใหม่ทันที');
    } catch (err) {
      setError(err.response?.data?.error || 'บันทึกช่องทางชำระไม่สำเร็จ');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="dash-panel">
      <div className="dash-panel-title">ช่องทางชำระเงิน / ธนาคารของสาขานี้</div>
      <p style={{ fontSize: 13, color: '#6b7280', marginBottom: 8 }}>
        ใช้ตอนปิดบิล สรุปยอดรายวัน และบรรทัด "ช่องทางการชำระ (…)" ในเทมเพลตไลน์ บอทปิดบิลรับเฉพาะชื่อในรายการนี้ของสาขานี้
        เปลี่ยนธนาคารแล้ว บิลเก่ายังเป็นชื่อเดิม
      </p>
      {error && <div className="error-message">{error}</div>}
      {notice && <div className="info-message" role="status">{notice}</div>}
      {loading ? (
        <div className="loading">กำลังโหลด...</div>
      ) : (
        <>
          <div className="quotation-table-wrap">
            <table className="quotation-table">
              <thead>
                <tr><th>ช่องทาง</th><th>จัดการ</th></tr>
              </thead>
              <tbody>
                {methods.map((m, i) => (
                  <tr key={i}>
                    <td data-label="ช่องทาง">
                      <input type="text" value={m} maxLength={30} aria-label={`ช่องทางที่ ${i + 1}`} onChange={(e) => rename(i, e.target.value)} />
                    </td>
                    <td className="actions" data-label="จัดการ">
                      <button type="button" className="btn-secondary" onClick={() => move(i, -1)} disabled={i === 0} aria-label={`เลื่อน ${m} ขึ้น`}>▲</button>
                      <button type="button" className="btn-secondary" onClick={() => move(i, 1)} disabled={i === methods.length - 1} aria-label={`เลื่อน ${m} ลง`}>▼</button>
                      <button type="button" className="btn-danger" onClick={() => remove(i)} disabled={methods.length <= 1}>ลบ</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <form onSubmit={add} className="modal-actions" style={{ marginTop: 12 }}>
            <input type="text" placeholder="เช่น กสิกร" maxLength={30} value={newName} onChange={(e) => setNewName(e.target.value)} />
            <button type="submit" className="btn btn-secondary">+ เพิ่มช่องทาง</button>
            <button type="button" className="btn btn-primary" onClick={save} disabled={!changed || saving}>
              {saving ? 'กำลังบันทึก...' : 'บันทึก'}
            </button>
          </form>
        </>
      )}
    </div>
  );
}

const BOT_LABELS = {
  bot1: 'บอท 1 — รับรถ',
  bot2: 'บอท 2 — รับรายการ',
  bot3: 'บอท 3 — ปิดบิล',
};

const BIND_POLL_MS = 5000;

// Bots 3 and 4 each serve every branch: the group a message comes from decides the branch. A code made here and typed
// in the group binds it to this branch.
const GROUP_BOTS = {
  bot3: {
    label: 'กลุ่มไลน์ปิดบิลของสาขานี้ (บอท 3)',
    command: 'ผูกกลุ่มปิดบิล',
    invite: 'เชิญบอท 3 เข้ากลุ่มปิดบิลของสาขานี้',
    oldGroup: 'เมื่อผูกแล้ว กลุ่มเดิมจะปิดบิลไม่ได้อีก',
    unbindWarning: 'ยกเลิกการผูกกลุ่มนี้หรือไม่? ระหว่างนี้จะปิดบิลจากกลุ่มไลน์ของสาขานี้ไม่ได้ จนกว่าจะผูกใหม่',
  },
  bot4: {
    label: 'กลุ่มไลน์สั่งของใช้ในร้านของสาขานี้ (บอท 4)',
    command: 'ผูกกลุ่มสั่งของ',
    invite: 'เชิญบอท 4 เข้ากลุ่มสั่งของของสาขานี้',
    oldGroup: 'เมื่อผูกแล้ว กลุ่มเดิมจะสั่งของไม่ได้อีก',
    unbindWarning: 'ยกเลิกการผูกกลุ่มนี้หรือไม่? ระหว่างนี้จะสั่งของจากกลุ่มไลน์ของสาขานี้ไม่ได้ จนกว่าจะผูกใหม่',
  },
};

function BotGroupBinding({ bot, initial }) {
  const text = GROUP_BOTS[bot];
  const [status, setStatus] = useState(initial || { bound: false, group_tail: '' });

  // bot 4's status is not part of the LINE settings payload: read it on its own
  useEffect(() => {
    if (initial) return;
    client.get(`/settings/line/${bot}-group`)
      .then((res) => setStatus(res.data.data))
      .catch((err) => console.error(`Error loading ${bot} group:`, err));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bot]);
  const [bindCode, setBindCode] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  // while a code is showing, watch for the group to be bound so the manager sees it without refreshing
  useEffect(() => {
    if (!bindCode) return undefined;
    const startTail = status.group_tail;
    const timer = setInterval(async () => {
      try {
        const res = await client.get(`/settings/line/${bot}-group`);
        if (res.data.data.bound && res.data.data.group_tail !== startTail) {
          setStatus(res.data.data);
          setBindCode(null);
          setNotice('ผูกกลุ่มกับสาขานี้แล้ว');
        }
      } catch (err) {
        console.error(`Error checking ${bot} group:`, err);
      }
    }, BIND_POLL_MS);
    const expiry = setTimeout(() => setBindCode(null), bindCode.minutes * 60 * 1000);
    return () => { clearInterval(timer); clearTimeout(expiry); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bindCode]);

  const createCode = async () => {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await client.post(`/settings/line/${bot}-bind-code`);
      setBindCode(res.data.data);
    } catch (err) {
      setError(err.response?.data?.error || 'สร้างรหัสไม่สำเร็จ');
    } finally {
      setBusy(false);
    }
  };

  const unbind = async () => {
    if (!window.confirm(text.unbindWarning)) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await client.delete(`/settings/line/${bot}-group`);
      setStatus({ bound: false, group_tail: '' });
      setBindCode(null);
      setNotice('ยกเลิกการผูกกลุ่มแล้ว');
    } catch (err) {
      setError(err.response?.data?.error || 'ยกเลิกการผูกกลุ่มไม่สำเร็จ');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="form-group">
      <label>{text.label}</label>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
        <span className={`status-badge ${status.bound ? 'status-badge-success' : 'status-badge-danger'}`}>
          {status.bound ? `ผูกกลุ่มแล้ว (…${status.group_tail})` : 'ยังไม่ได้ผูกกลุ่ม'}
        </span>
        <button type="button" className="btn btn-secondary" disabled={busy} onClick={createCode}>
          {status.bound ? 'ผูกกลุ่มใหม่' : 'สร้างรหัสผูกกลุ่ม'}
        </button>
        {status.bound && <button type="button" className="btn-danger" disabled={busy} onClick={unbind}>ยกเลิกการผูก</button>}
      </div>
      {bindCode && (
        <div className="info-message" role="status" style={{ marginTop: 8 }}>
          {text.invite} แล้วพิมพ์ในกลุ่มว่า <strong style={{ userSelect: 'all' }}>{text.command} {bindCode.code}</strong> (รหัสใช้ได้ {bindCode.minutes} นาที)
          {status.bound && <div>{text.oldGroup}</div>}
        </div>
      )}
      {error && <div className="error-message" role="alert" style={{ marginTop: 8 }}>{error}</div>}
      {notice && <div className="info-message" role="status" style={{ marginTop: 8 }}>{notice}</div>}
    </div>
  );
}

function LineBotSection() {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const [groupIds, setGroupIds] = useState({ line_group_id: '', line_group_id_bot2: '' });
  // ค่าข้อความทุกอันของทั้ง 3 บอท เก็บเป็น map เดียว key -> ข้อความ (ไม่แยกตาม group)
  // เพื่อให้แก้/บันทึกทีละอันง่าย ๆ — โครงสร้าง label/vars/default ยังอ้างจาก data.messages เดิม
  const [values, setValues] = useState({});

  const fetchData = async () => {
    try {
      setLoading(true);
      const res = await client.get('/settings/line');
      setData(res.data.data);
      setGroupIds(res.data.data.group_ids);
      const nextValues = {};
      Object.values(res.data.data.messages).flat().forEach((m) => { nextValues[m.key] = m.value; });
      setValues(nextValues);
    } catch (err) {
      setError(err.response?.data?.error || 'โหลดการตั้งค่าบอทไลน์ไม่สำเร็จ');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { fetchData(); }, []);

  const save = async () => {
    setSaving(true);
    setError('');
    setSuccess('');
    try {
      await client.put('/settings/line', { group_ids: groupIds, messages: values });
      setSuccess('บันทึกแล้ว');
    } catch (err) {
      setError(err.response?.data?.error || 'บันทึกไม่สำเร็จ');
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return (
      <div className="dash-panel">
        <div className="dash-panel-title">บอทไลน์</div>
        <div className="loading">กำลังโหลด...</div>
      </div>
    );
  }

  if (!data) {
    return (
      <div className="dash-panel">
        <div className="dash-panel-title">บอทไลน์</div>
        <div className="error-message">{error}</div>
      </div>
    );
  }

  return (
    <div className="dash-panel">
      <div className="dash-panel-title">บอทไลน์</div>

      <p style={{ fontSize: 13, color: '#6b7280', marginBottom: 8 }}>
        Token ของแต่ละบอท (channel secret/access token) เก็บอยู่ในไฟล์ .env บนเซิร์ฟเวอร์ —
        แก้ไขผ่านหน้านี้ไม่ได้ ต้องแก้ที่ไฟล์แล้ว restart เซิร์ฟเวอร์เอง
      </p>
      {!data?.is_main_shop && <p style={{ fontSize: 13, color: '#6b7280', marginBottom: 8 }}>บอท 1 และบอท 2 ใช้กับสาขาหลักเท่านั้น สาขานี้ใช้บอท 3 ปิดบิล</p>}
      <div className="modal-actions" style={{ marginBottom: 16, flexWrap: 'wrap' }}>
        {data?.is_main_shop && (
          <>
            <span className={`status-badge ${data?.bots.bot1 ? 'status-badge-success' : 'status-badge-danger'}`}>
              บอท 1 (รับรถ): {data?.bots.bot1 ? 'ตั้งค่าแล้ว ✅' : 'ยังไม่ได้ตั้งค่า ❌'}
            </span>
            <span className={`status-badge ${data?.bots.bot2 ? 'status-badge-success' : 'status-badge-danger'}`}>
              บอท 2 (รับรายการ): {data?.bots.bot2 ? 'ตั้งค่าแล้ว ✅' : 'ยังไม่ได้ตั้งค่า ❌'}
            </span>
          </>
        )}
        <span className={`status-badge ${data?.bots.bot3 ? 'status-badge-success' : 'status-badge-danger'}`}>
          บอท 3 (ปิดบิล): {data?.bots.bot3 ? 'ตั้งค่าแล้ว ✅' : 'ยังไม่ได้ตั้งค่า ❌'}
        </span>
        <span className={`status-badge ${data?.bots.bot4 ? 'status-badge-success' : 'status-badge-danger'}`}>
          บอท 4 (สั่งของใช้): {data?.bots.bot4 ? 'ตั้งค่าแล้ว ✅' : 'ยังไม่ได้ตั้งค่า ❌'}
        </span>
      </div>

      {data?.is_main_shop && (
        <>
          <div className="form-group">
            <label>Group ID บอท 1 (รับรถ) — จับอัตโนมัติจากข้อความแรกในกลุ่ม</label>
            <input type="text" value={groupIds.line_group_id} onChange={(e) => setGroupIds({ ...groupIds, line_group_id: e.target.value })} />
          </div>
          <div className="form-group">
            <label>Group ID บอท 2 (รับรายการ)</label>
            <input type="text" value={groupIds.line_group_id_bot2} onChange={(e) => setGroupIds({ ...groupIds, line_group_id_bot2: e.target.value })} />
          </div>
        </>
      )}
      <BotGroupBinding bot="bot3" initial={data.bot3_group} />
      <BotGroupBinding bot="bot4" />

      {/* ข้อความตอบกลับของแต่ละบอท — พับ/กางได้ทีละบอท กันหน้ายาวเกินไป (รวมกัน
          หลายสิบข้อความ) แต่ละอันแก้แยกอิสระ มีปุ่ม "คืนค่าเริ่มต้น" ต่ออัน */}
      {['bot1', 'bot2', 'bot3'].map((botKey) => (
        <details key={botKey} style={{ marginTop: 16 }} open={botKey === (data.is_main_shop ? 'bot1' : 'bot3')}>
          <summary style={{ cursor: 'pointer', fontWeight: 700, marginBottom: 8 }}>
            {BOT_LABELS[botKey]} — ข้อความตอบกลับ ({data.messages[botKey].length} แบบ)
          </summary>
          {data.messages[botKey].map((m) => (
            <div className="form-group" key={m.key}>
              <label style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <span style={{ flex: '1 1 180px', minWidth: 0 }}>{m.label}</span>
                <button type="button" style={{ whiteSpace: 'nowrap', flex: '0 0 auto' }} onClick={() => setValues((prev) => ({ ...prev, [m.key]: m.default }))}>
                  คืนค่าเริ่มต้น
                </button>
              </label>
              <textarea
                rows={Math.min(10, Math.max(2, (values[m.key] || '').split('\n').length + 1))}
                value={values[m.key] ?? ''}
                onChange={(e) => setValues((prev) => ({ ...prev, [m.key]: e.target.value }))}
                style={{ fontFamily: 'monospace', fontSize: 13 }}
              />
              {m.vars !== '(ไม่มี)' && <p style={{ fontSize: 12, color: '#6b7280' }}>ใส่ได้: {m.vars}</p>}
            </div>
          ))}
        </details>
      ))}

      {/* the button is at the end of a long page: the result of saving shows right beside it */}
      {error && <div className="error-message" role="alert" style={{ marginTop: 16 }}>{error}</div>}
      {success && <div className="info-message" role="status" style={{ marginTop: 16 }}>{success}</div>}
      <button type="button" className="btn btn-primary" style={{ marginTop: 16 }} disabled={saving} onClick={save}>
        {saving ? 'กำลังบันทึก...' : 'บันทึกการตั้งค่า'}
      </button>
    </div>
  );
}

function QuickLinksSection() {
  return (
    <div className="dash-panel">
      <div className="dash-panel-title">ตั้งค่าอื่น ๆ</div>
      <div className="modal-actions" style={{ flexWrap: 'wrap' }}>
        <Link to="/doc-header" className="btn btn-secondary">🧾 หัวกระดาษเอกสาร (ชื่อร้าน/ที่อยู่/โลโก้บนบิล)</Link>
        <Link to="/service-items" className="btn btn-secondary">รายการขาย/บริการ</Link>
        <Link to="/model-prices" className="btn btn-secondary">ราคามาตรฐานตามรุ่นรถ</Link>
        <Link to="/warranties" className="btn btn-secondary">การรับประกัน</Link>
      </div>
    </div>
  );
}
