// 날짜·집계 공통 함수

export const pad = (n) => String(n).padStart(2, '0');
export const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
export const parseYmd = (s) => {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(y, m - 1, d);
};
export const addDays = (s, n) => {
  const d = parseYmd(s);
  d.setDate(d.getDate() + n);
  return ymd(d);
};
export const addMonths = (s, n) => {
  const d = parseYmd(s);
  return ymd(new Date(d.getFullYear(), d.getMonth() + n, 1));
};
export const today = () => ymd(new Date());
export const dow = (s) => parseYmd(s).getDay();
export const WD = ['일', '월', '화', '수', '목', '금', '토'];
export const monthStart = (s) => s.slice(0, 8) + '01';
export const monthEnd = (s) => {
  const d = parseYmd(s);
  return ymd(new Date(d.getFullYear(), d.getMonth() + 1, 0));
};
export const weekStart = (s) => addDays(s, -dow(s));
export const monthGrid = (s) => {
  const start = weekStart(monthStart(s));
  return { start, end: addDays(start, 41) };
};
export const isYmd = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || '');
export const fmtMD = (s) => {
  const d = parseYmd(s);
  return `${d.getMonth() + 1}/${d.getDate()}(${WD[d.getDay()]})`;
};
export const fmtLong = (s) => {
  const d = parseYmd(s);
  return `${d.getFullYear()}년 ${d.getMonth() + 1}월 ${d.getDate()}일 (${WD[d.getDay()]})`;
};

// 검사부위 약어 → 개수
// 상·하·갑·경·유 = 각 1개, 홀 = 상+하(2개), 공단리버 = 상 1개
export const PART_KEYS = ['sang', 'ha', 'gap', 'gy', 'yu'];
export const PART_LABEL = { sang: '상', ha: '하', gap: '갑', gy: '경', yu: '유' };

export function countParts(text) {
  const s = String(text || '');
  const c = (t) => s.split(t).length - 1;
  const hol = c('홀');
  const liver = c('리버');
  const r = { sang: c('상') + hol + liver, ha: c('하') + hol, gap: c('갑'), gy: c('경'), yu: c('유') };
  r.total = r.sang + r.ha + r.gap + r.gy + r.yu;
  return r;
}

export const partsSummary = (c) =>
  PART_KEYS.filter((k) => c[k]).map((k) => PART_LABEL[k] + c[k]).join(' ');

export const DEFAULT_SETTINGS = {
  weekday: [
    { total: 0, yu: 0 },   // 일
    { total: 40, yu: 10 }, // 월
    { total: 40, yu: 10 }, // 화
    { total: 40, yu: 10 }, // 수
    { total: 40, yu: 10 }, // 목
    { total: 40, yu: 10 }, // 금
    { total: 20, yu: 5 },  // 토
  ],
  slots: [
    ['07:30', 8], ['08:00', 8], ['08:30', 8], ['09:00', 8], ['09:30', 8],
    ['10:00', 8], ['10:30', 6], ['11:00', 4], ['13:30', 4], ['14:00', 4],
    ['14:30', 4], ['15:00', 4],
  ].map(([time, cap]) => ({ time, cap })),
};

const toNum = (v, def) => {
  if (v === null || v === undefined || v === '') return def;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : def;
};

export function normalizeSettings(s) {
  const d = DEFAULT_SETTINGS;
  const weekday = d.weekday.map((def, i) => {
    const w = s && s.weekday && s.weekday[i];
    return { total: toNum(w && w.total, def.total), yu: toNum(w && w.yu, def.yu) };
  });
  const src = s && Array.isArray(s.slots) ? s.slots : d.slots;
  const seen = new Set();
  const slots = src
    .filter((x) => x && /^\d{2}:\d{2}$/.test(x.time) && !seen.has(x.time) && seen.add(x.time))
    .map((x) => ({ time: x.time, cap: toNum(x.cap, null) }))
    .sort((a, b) => a.time.localeCompare(b.time));
  return { weekday, slots };
}

export const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));

export const toDate = (v) => {
  if (!v) return null;
  if (typeof v.toDate === 'function') return v.toDate();
  const d = new Date(v);
  return isNaN(d) ? null : d;
};

export const fmtDateTime = (v) => {
  const d = toDate(v);
  if (!d) return '';
  return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

export const fmtFull = (v) => {
  const d = toDate(v);
  if (!d) return '';
  return `${ymd(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};
