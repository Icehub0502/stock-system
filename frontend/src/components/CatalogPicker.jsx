import { useMemo, useState } from 'react';
import {
  MAIN_SERVICE_CATEGORIES,
  SECONDARY_SERVICE_CATEGORIES,
  serviceCategoryOf,
} from '../utils/serviceCategories';

const FREQUENT_LIMIT = 20;
const CATEGORY_LIMIT = 30;
const SEARCH_LIMIT = 50;

// search words: split on spaces; every word must be in the name or the category (same rule as before)
const tokenize = (text) => text.trim().toLowerCase().split(/\s+/).filter(Boolean);

// most used first, then by name
const byUsageThenName = (a, b) => (b.usage_count || 0) - (a.usage_count || 0) || a.part_name.localeCompare(b.part_name, 'th');

// The sale / service item picker of the job page (ใบเสนอราคา section). It never lists the whole catalogue at once:
//   - nothing chosen: the items this shop billed most in the last 90 days ("ใช้บ่อย")
//   - a category chip: that category, most used first, 30 at a time
//   - typing: every word must match the name or category, across all categories, at most 50 shown
// parts: [{ id, part_name, category, kind, usage_count }]; isSelected(part) / onToggle(part) belong to the page,
// so picking, un-picking and promo sets behave exactly as before.
export default function CatalogPicker({ parts, isSelected, onToggle }) {
  const [category, setCategory] = useState('');
  const [search, setSearch] = useState('');
  const [showSecondary, setShowSecondary] = useState(false);
  const [showAll, setShowAll] = useState(false);

  const { counts, byCategory } = useMemo(() => {
    const groups = {};
    parts.forEach((p) => {
      const key = serviceCategoryOf(p.category);
      (groups[key] ||= []).push(p);
    });
    Object.values(groups).forEach((list) => list.sort(byUsageThenName));
    const tally = Object.fromEntries(Object.entries(groups).map(([k, list]) => [k, list.length]));
    return { counts: tally, byCategory: groups };
  }, [parts]);

  const mainChips = MAIN_SERVICE_CATEGORIES.filter((c) => counts[c]);
  const secondaryChips = SECONDARY_SERVICE_CATEGORIES.filter((c) => counts[c]);
  const secondaryOpen = showSecondary || SECONDARY_SERVICE_CATEGORIES.includes(category);

  const frequent = useMemo(
    () => parts.filter((p) => p.usage_count > 0).sort(byUsageThenName).slice(0, FREQUENT_LIMIT),
    [parts]
  );

  const tokens = tokenize(search);
  const searchMatches = useMemo(() => {
    const words = tokenize(search);
    if (words.length === 0) return [];
    return parts
      .filter((p) => {
        const haystack = `${p.part_name || ''} ${p.category || ''}`.toLowerCase();
        return words.every((t) => haystack.includes(t));
      })
      .sort((a, b) => (b.usage_count || 0) - (a.usage_count || 0));
  }, [parts, search]);

  function pickCategory(next) {
    if (tokenize(search).length > 0) {
      // leaving a search for a category always opens that category
      setSearch('');
      setCategory(next);
    } else {
      // the chip already chosen takes the picker back to the start (ใช้บ่อย)
      setCategory((current) => (current === next ? '' : next));
    }
    setShowAll(false);
  }

  let heading = '';
  let shown = [];
  let hiddenCount = 0;
  let emptyText = '';
  if (tokens.length > 0) {
    shown = searchMatches.slice(0, SEARCH_LIMIT);
    hiddenCount = searchMatches.length - shown.length;
    heading = `ค้นหาทุกหมวด · พบ ${searchMatches.length} รายการ`;
    emptyText = `ไม่พบรายการที่ตรงกับ "${search.trim()}" — ลองคำอื่น หรือเพิ่มใหม่ได้ด้านล่าง`;
  } else if (category) {
    const list = byCategory[category] || [];
    shown = showAll ? list : list.slice(0, CATEGORY_LIMIT);
    hiddenCount = list.length - shown.length;
    heading = `${category} · เรียงจากที่ใช้บ่อย`;
  } else {
    shown = frequent;
    heading = frequent.length > 0 ? 'ใช้บ่อย (90 วันล่าสุด)' : '';
    emptyText = 'เลือกหมวด หรือพิมพ์ค้นหา';
  }

  if (parts.length === 0) {
    return <p className="empty-message">ยังไม่มีรายการสินค้า/บริการในระบบ — เพิ่มใหม่ได้ด้านล่าง</p>;
  }

  // while searching, results come from every category: no chip looks chosen
  const chipActive = (c) => tokens.length === 0 && category === c;
  const chip = (c) => (
    <button
      type="button"
      key={c}
      className={`jdp-category-chip ${chipActive(c) ? 'active' : ''}`}
      aria-pressed={chipActive(c)}
      onClick={() => pickCategory(c)}
    >
      {c} <span className="jdp-category-chip-count">{counts[c]}</span>
    </button>
  );

  return (
    <div className="jdp-catalog-picker">
      <div className="jdp-part-search">
        <input
          type="search"
          placeholder="พิมพ์ค้นหาอะไหล่/รายการ เช่น โช๊ค, ลูกหมาก, น้ำมัน..."
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        {search && (
          <button type="button" onClick={() => setSearch('')} aria-label="ล้างคำค้นหา">✕</button>
        )}
      </div>

      <div className="jdp-category-bar jdp-category-bar-main">
        {mainChips.map(chip)}
        {secondaryChips.length > 0 && (
          <button
            type="button"
            className={`jdp-category-chip jdp-category-more ${secondaryOpen ? 'open' : ''}`}
            aria-expanded={secondaryOpen}
            onClick={() => setShowSecondary((v) => !v)}
          >
            หมวดอื่น {secondaryOpen ? '▴' : '▾'}
          </button>
        )}
      </div>
      {secondaryOpen && secondaryChips.length > 0 && (
        <div className="jdp-category-bar jdp-category-bar-secondary">
          {secondaryChips.map(chip)}
        </div>
      )}

      {heading && shown.length > 0 && <div className="jdp-picker-heading">{heading}</div>}
      {shown.length === 0 ? (
        <p className="empty-message">{emptyText}</p>
      ) : (
        <div className="jdp-item-grid">
          {shown.map((part) => {
            const selected = isSelected(part);
            return (
              <button
                type="button"
                key={part.id}
                className={`jdp-item-btn ${selected ? 'active' : ''} ${part.kind === 'set' ? 'jdp-item-set' : ''}`}
                onClick={() => onToggle(part)}
              >
                {selected && <span className="jdp-item-check">✓</span>}
                {part.part_name}
                {part.kind === 'set' && <span className="jdp-item-set-badge">ชุดโปร</span>}
              </button>
            );
          })}
        </div>
      )}

      {hiddenCount > 0 && (tokens.length > 0 ? (
        <p className="jdp-picker-more-note">ยังมีอีก {hiddenCount} รายการ — พิมพ์คำเพิ่มเพื่อให้แคบลง</p>
      ) : (
        <button type="button" className="jdp-picker-more" onClick={() => setShowAll(true)}>
          ดูทั้งหมด ({(byCategory[category] || []).length})
        </button>
      ))}
    </div>
  );
}
