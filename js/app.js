import { firebaseConfig, APP_TITLE } from '../config.js';
import * as U from './util.js';
import { createLocalStore } from './store-local.js';

const { esc } = U;
const $ = (sel, el = document) => el.querySelector(sel);
const $$ = (sel, el = document) => [...el.querySelectorAll(sel)];

/* =================================================================
 * 상태
 * ================================================================= */
const S = {
  user: null,
  view: 'month',            // month | week | day | stats | settings
  cursor: U.today(),
  res: [],                  // 현재 보고 있는 달(달력 범위)의 예약
  days: {},                 // 날짜별 설정 {date: {limitTotal, limitYu, memo}}
  settings: U.normalizeSettings(null),
  users: [],
  range: null,              // {start, end}
  unsubs: [],
  loading: true,
  showCancelled: false,
  settingsTab: 'limits',
  logs: null,
  trend: { key: '', data: null, loading: false },
};
let store = null;
let dlg = null;              // 열린 예약 창 상태 {id, original, cache}
const searchCache = new Map();

/* =================================================================
 * 계산
 * ================================================================= */
const isActive = (r) => r.status !== 'cancelled';
const countsOf = (r) => r.counts || U.countParts(r.parts);
const byTime = (a, b) =>
  (a.time || '99:99').localeCompare(b.time || '99:99') || (a.name || '').localeCompare(b.name || '');

function listOn(list, date, includeCancelled = false) {
  return list.filter((r) => r.date === date && (includeCancelled || isActive(r))).sort(byTime);
}
const resOn = (date, inc) => listOn(S.res, date, inc);

function sumCounts(list) {
  const c = { sang: 0, ha: 0, gap: 0, gy: 0, yu: 0, total: 0 };
  list.forEach((r) => {
    const k = countsOf(r);
    for (const key in c) c[key] += k[key] || 0;
  });
  return c;
}

const MAX_PARTS = 5; // 한 사람당 최대 검사 부위(초음파 개수)
const numOrNull =(v) => (v === null || v === undefined || v === '' ? null : Number(v));

function limitsFor(date, dayDoc) {
  // 공휴일은 기본 휴진(한도 0). 날짜별 한도를 직접 입력하면 그 날은 열립니다.
  const w = U.HOLIDAYS[date] ? { total: 0, yu: 0 } : S.settings.weekday[U.dow(date)] || { total: 0, yu: 0 };
  const d = dayDoc || {};
  const t = numOrNull(d.limitTotal);
  const y = numOrNull(d.limitYu);
  return { total: t ?? w.total, yu: y ?? w.yu, baseTotal: w.total, baseYu: w.yu };
}

// 휴진일(일요일·공휴일 등 총 한도 0)이면 예약을 받지 않습니다.
const isClosedDay = (date, dayDoc) => !limitsFor(date, dayDoc).total;

function statusFrom(date, list, dayDoc, opts = {}) {
  const act = list.filter((r) => r.date === date && isActive(r) && r.id !== opts.excludeId);
  const used = sumCounts(act);
  if (opts.add) for (const k in used) used[k] += opts.add[k] || 0;
  return { used, lim: limitsFor(date, dayDoc), people: act.length + (opts.add ? 1 : 0) };
}
const dayStatus = (date) => statusFrom(date, S.res, S.days[date]);

function level(used, limit) {
  if (!limit) return used > 0 ? 'over' : 'off';
  if (used > limit) return 'over';
  if (used === limit) return 'full';
  if (used / limit >= 0.8) return 'warn';
  return 'ok';
}

function remainText(used, limit) {
  if (!limit) return used ? `한도 0 · ${used}개 초과` : '휴진';
  if (used > limit) return `${used - limit}개 초과`;
  if (used === limit) return '마감';
  return `여유초음파 ${limit - used}개`;
}

function slotOf(time) {
  if (!time) return null;
  let s = null;
  for (const sl of S.settings.slots) if (sl.time <= time) s = sl;
  return s;
}

function slotUsageFrom(list, date, excludeId) {
  const map = new Map(S.settings.slots.map((s) => [s.time, 0]));
  let outside = 0;
  list
    .filter((r) => r.date === date && isActive(r) && r.id !== excludeId)
    .forEach((r) => {
      const s = slotOf(r.time);
      const n = countsOf(r).total;
      if (s) map.set(s.time, map.get(s.time) + n);
      else outside += n;
    });
  return { map, outside };
}

const memoLines = (dayDoc) =>
  String((dayDoc && dayDoc.memo) || '').split('\n').map((s) => s.trim()).filter(Boolean);

/* =================================================================
 * 공통 조각
 * ================================================================= */
function barHtml(kind, used, limit) {
  const lv = level(used, limit);
  let txt;
  if (kind === 't') {
    if (lv === 'off') return '';
    txt = lv === 'over' ? `초과 ${used}/${limit}` : lv === 'full' ? `마감 ${used}/${limit}` : `총 ${used}/${limit} · 여유초음파 ${limit - used}`;
  } else {
    txt = !limit
      ? used ? `유방 초과 ${used}/0` : '유방 불가'
      : lv === 'over' ? `유방초과 ${used}/${limit}` : lv === 'full' ? `유방마감 ${used}/${limit}` : `유 ${used}/${limit} · 여유초음파 ${limit - used}`;
  }
  const pct = limit ? Math.min(100, Math.round((used / limit) * 100)) : used ? 100 : 0;
  return `<div class="bar ${kind} lvl-${lv}" title="${esc(txt)}"><span class="fill" style="width:${pct}%"></span><span class="txt">${esc(txt)}</span></div>`;
}

function barsFor(date) {
  const { used, lim } = dayStatus(date);
  if (!lim.total && !used.total) {
    const nm = U.holidayName(date);
    return `<div class="closed">휴진${nm && nm !== '일요일' ? ` · ${esc(nm)}` : ''}</div>`;
  }
  return barHtml('t', used.total, lim.total) + barHtml('y', used.yu, lim.yu);
}

const memoHtml = (date, cls = '') =>
  memoLines(S.days[date]).map((t) => `<div class="memo ${cls}">${esc(t)}</div>`).join('');

function itemTitle(r) {
  const c = countsOf(r);
  return [
    `${r.time || '--:--'} ${r.name} · ${r.parts} (${U.partsSummary(c)} = ${c.total}개)`,
    r.memo ? `메모: ${r.memo}` : '',
    r.createdByName ? `입력: ${r.createdByName}` : '',
    isActive(r) ? '' : '취소된 예약',
  ].filter(Boolean).join('\n');
}

function itemHtml(r) {
  const c = countsOf(r);
  return `<li class="item${isActive(r) ? '' : ' cancelled'}${c.yu ? ' has-yu' : ''}" data-id="${esc(r.id)}" title="${esc(itemTitle(r))}">`
    + `<span class="tm">${esc(r.time || '--:--')}</span><span class="nm">${esc(r.name)}</span>`
    + `<span class="ct">${c.total}</span><span class="pt">${esc(r.parts)}</span></li>`;
}

/* =================================================================
 * 월간
 * ================================================================= */
function renderMonth() {
  const ms = U.monthStart(S.cursor);
  const start = U.weekStart(ms);
  const dim = Number(U.monthEnd(S.cursor).slice(8));
  const weeks = Math.ceil((U.dow(ms) + dim) / 7);
  const today = U.today();
  const mk = ms.slice(0, 7);
  const MAX = 6;
  let h = `<div class="month"><div class="dow-row">${U.WD.map((w, i) => `<div class="dow d${i}">${w}</div>`).join('')}</div>`;
  h += `<div class="mgrid" style="grid-template-rows:repeat(${weeks},minmax(150px,auto))">`;
  for (let i = 0; i < weeks * 7; i++) {
    const d = U.addDays(start, i);
    const list = resOn(d);
    const dd = Number(d.slice(8));
    h += `<div class="cell d${i % 7}${d.slice(0, 7) !== mk ? ' other' : ''}${d === today ? ' today' : ''}" data-date="${d}">
      <div class="cell-top"><button class="dnum" data-goto="${d}" title="${U.fmtLong(d)} 일간 보기">${dd === 1 ? `${Number(d.slice(5, 7))}월 ` : ''}${dd}</button>
      <button class="add" data-add="${d}" title="이 날짜에 예약 추가">+</button></div>
      ${memoHtml(d)}${barsFor(d)}
      <ul class="items">${list.slice(0, MAX).map(itemHtml).join('')}</ul>
      ${list.length > MAX ? `<button class="more" data-goto="${d}">+${list.length - MAX}건 더보기</button>` : ''}
    </div>`;
  }
  return h + '</div></div>';
}

/* =================================================================
 * 주간
 * ================================================================= */
function renderWeek() {
  const ws = U.weekStart(S.cursor);
  const today = U.today();
  let h = '<div class="week">';
  for (let i = 0; i < 7; i++) {
    const d = U.addDays(ws, i);
    const list = resOn(d);
    const st = dayStatus(d);
    h += `<section class="wcol d${i}${d === today ? ' today' : ''}" data-date="${d}">
      <header><button class="wdate" data-goto="${d}"><span>${U.WD[i]}</span><b>${Number(d.slice(8))}</b></button>
      <button class="add" data-add="${d}" title="예약 추가">+</button></header>
      ${memoHtml(d)}${barsFor(d)}
      <div class="ppl">${list.length}명${st.used.total ? ` · ${U.partsSummary(st.used)}` : ''}</div>
      <ul class="items wide">${list.map(itemHtml).join('') || '<li class="empty">예약 없음</li>'}</ul>
    </section>`;
  }
  return h + '</div>';
}

/* =================================================================
 * 일간
 * ================================================================= */
function slotsHtml(su) {
  if (!S.settings.slots.length) return '<p class="muted">설정에서 시간대를 추가하세요.</p>';
  const li = S.settings.slots.map((s) => {
    const u = su.map.get(s.time) || 0;
    const lv = s.cap ? level(u, s.cap) : u ? 'ok' : 'off';
    const pct = s.cap ? Math.min(100, (u / s.cap) * 100) : 0;
    return `<li class="lvl-${lv}"><span class="st">${s.time}</span><span class="sbar"><span class="fill" style="width:${pct}%"></span></span>`
      + `<span class="sn">${u}${s.cap ? ` / ${s.cap}` : ''}</span></li>`;
  }).join('');
  const out = su.outside ? `<li class="lvl-off"><span class="st">기타</span><span class="sbar"></span><span class="sn">${su.outside}</span></li>` : '';
  return `<ul class="slots">${li}${out}</ul><p class="muted small">정원은 초음파 개수 기준 · 시간은 다음 시간대 전까지 포함</p>`;
}

function renderDay() {
  const d = S.cursor;
  const st = dayStatus(d);
  const lim = st.lim;
  const all = resOn(d, true);
  const rows = all.filter((r) => S.showCancelled || isActive(r));
  const nCancelled = all.filter((r) => !isActive(r)).length;
  const dayDoc = S.days[d] || {};
  const lvT = level(st.used.total, lim.total);
  const lvY = level(st.used.yu, lim.yu);
  const tr = rows.map((r) => {
    const c = countsOf(r);
    return `<tr class="${isActive(r) ? '' : 'cancelled'}" data-id="${esc(r.id)}">
      <td class="tm">${esc(r.time || '')}</td><td class="nm">${esc(r.name)}</td>
      <td>${esc(r.parts)} <span class="muted">${U.partsSummary(c)}</span></td><td class="n">${c.total}</td>
      <td>${esc(r.memo || '')}${isActive(r) ? '' : ' <span class="tag">취소</span>'}</td>
      <td class="muted">${esc(r.createdByName || '')}</td>
      <td class="acts noprint"><button class="btn sm" data-edit="${esc(r.id)}">수정</button></td></tr>`;
  }).join('');
  return `<div class="day">
    <h1 class="print-only">${U.fmtLong(d)} 초음파 예약 (총 ${st.used.total}개 · 유 ${st.used.yu}개 · ${st.people}명)</h1>
    <section class="cards">
      <div class="card stat lvl-${lvT}"><div class="lbl">총 초음파</div><div class="big">${st.used.total}<small> / ${lim.total}</small></div><div class="sub">${remainText(st.used.total, lim.total)}</div></div>
      <div class="card stat yu lvl-${lvY}"><div class="lbl">유방(유)</div><div class="big">${st.used.yu}<small> / ${lim.yu}</small></div><div class="sub">${remainText(st.used.yu, lim.yu)}</div></div>
      <div class="card"><div class="lbl">부위별</div><div class="types">${U.PART_KEYS.map((k) => `<span><em>${U.PART_LABEL[k]}</em>${st.used[k]}</span>`).join('')}</div></div>
      <div class="card"><div class="lbl">검진자</div><div class="big">${st.people}<small>명</small></div><div class="sub">${nCancelled ? `취소 ${nCancelled}건` : '&nbsp;'}</div></div>
    </section>
    ${memoHtml(d, 'big')}
    <div class="day-cols">
      <section class="panel">
        <div class="panel-head"><h2>예약 목록</h2><span class="spacer"></span>
          <label class="chk noprint"><input type="checkbox" id="showCancelled" ${S.showCancelled ? 'checked' : ''}> 취소 포함</label>
          <button class="btn noprint" id="btnPrint">인쇄</button>
          <button class="btn primary noprint" data-add="${d}">+ 예약 추가</button></div>
        <div class="tbl-wrap"><table class="tbl"><thead><tr><th>시간</th><th>검진자</th><th>검사부위</th><th class="n">개수</th><th>메모</th><th>입력</th><th class="noprint"></th></tr></thead>
        <tbody>${tr || '<tr><td colspan="7" class="empty">예약이 없습니다</td></tr>'}</tbody></table></div>
      </section>
      <aside class="side noprint">
        <section class="panel"><h2>이날 설정</h2>
          <form id="dayForm" class="form" data-key="day-${d}">
            <label>총 한도<input type="number" min="0" name="limitTotal" value="${esc(dayDoc.limitTotal ?? '')}" placeholder="기본 ${lim.baseTotal}"></label>
            <label>유방 한도<input type="number" min="0" name="limitYu" value="${esc(dayDoc.limitYu ?? '')}" placeholder="기본 ${lim.baseYu}"></label>
            <label class="full">메모 (휴가·마감 등, 한 줄에 하나)<textarea name="memo" rows="3" placeholder="★이가영과장님 휴가★">${esc(dayDoc.memo || '')}</textarea></label>
            <div class="full row-end"><span class="muted small">${dayDoc.updatedByName ? `최근 수정 ${esc(dayDoc.updatedByName)} ${U.fmtDateTime(dayDoc.updatedAt)}` : '한도를 비우면 요일별 기본값'}</span>
            <button class="btn primary">저장</button></div>
          </form>
        </section>
      </aside>
    </div>
  </div>`;
}

/* =================================================================
 * 통계
 * ================================================================= */
function ensureTrend(ms) {
  if (S.trend.key === ms || S.trend.loading) return;
  S.trend = { key: ms, data: null, loading: true };
  const from = U.addMonths(ms, -5);
  store.fetchReservations(from, U.monthEnd(ms))
    .then((list) => {
      const months = [];
      for (let i = 0; i < 6; i++) {
        const m = U.addMonths(from, i);
        const items = list.filter((r) => r.date.slice(0, 7) === m.slice(0, 7) && isActive(r));
        months.push({ m, c: sumCounts(items), people: items.length });
      }
      if (S.trend.key === ms) S.trend = { key: ms, data: months, loading: false };
      if (S.view === 'stats') render();
    })
    .catch((e) => {
      S.trend.loading = false;
      handleErr(e);
    });
}

function monthRows(ms) {
  const me = U.monthEnd(ms);
  const rows = [];
  for (let d = ms; d <= me; d = U.addDays(d, 1)) {
    const st = dayStatus(d);
    rows.push({ d, ...st });
  }
  return rows;
}

function renderStats() {
  const ms = U.monthStart(S.cursor);
  const me = U.monthEnd(ms);
  ensureTrend(ms);
  const rows = monthRows(ms);
  const items = S.res.filter((r) => r.date >= ms && r.date <= me && isActive(r));
  const tot = sumCounts(items);
  const cap = rows.reduce((a, r) => a + r.lim.total, 0);
  const capYu = rows.reduce((a, r) => a + r.lim.yu, 0);
  const openDays = rows.filter((r) => r.lim.total > 0).length;
  const fullDays = rows.filter((r) => r.lim.total > 0 && r.used.total >= r.lim.total).length;
  const maxType = Math.max(1, ...U.PART_KEYS.map((k) => tot[k]));
  const pct = (a, b) => (b ? Math.round((a / b) * 100) : 0);

  const trend = S.trend.data;
  const maxTrend = trend ? Math.max(1, ...trend.map((t) => t.c.total)) : 1;
  const trendHtml = trend
    ? `<div class="vbars">${trend.map((t) => `<div class="vb${t.m === ms ? ' cur' : ''}"><span class="v">${t.c.total}</span>`
      + `<span class="col" style="height:${Math.round((t.c.total / maxTrend) * 100)}%"><span class="yu" style="height:${t.c.total ? Math.round((t.c.yu / t.c.total) * 100) : 0}%"></span></span>`
      + `<span class="m">${Number(t.m.slice(5, 7))}월</span></div>`).join('')}</div><p class="muted small">막대 아래 보라색 = 유방</p>`
    : '<p class="muted">불러오는 중…</p>';

  const body = rows.map((r) => {
    const lv = level(r.used.total, r.lim.total);
    return `<tr data-goto-row="${r.d}" class="${r.lim.total || r.used.total ? '' : 'off'}"><td>${U.fmtMD(r.d)}</td><td class="n">${r.people}</td>
      ${U.PART_KEYS.map((k) => `<td class="n">${r.used[k] || ''}</td>`).join('')}
      <td class="n b">${r.used.total}</td><td class="n">${r.lim.total}</td>
      <td class="n lvl-${lv} cellv">${r.lim.total ? r.lim.total - r.used.total : ''}</td>
      <td class="n">${r.lim.yu}</td><td class="n lvl-${level(r.used.yu, r.lim.yu)} cellv yu">${r.lim.yu ? r.lim.yu - r.used.yu : ''}</td>
      <td class="n">${r.lim.total ? pct(r.used.total, r.lim.total) + '%' : ''}</td></tr>`;
  }).join('');

  return `<div class="stats">
    <section class="cards">
      <div class="card"><div class="lbl">총 초음파</div><div class="big">${tot.total}<small> / ${cap}</small></div><div class="sub">사용률 ${pct(tot.total, cap)}%</div></div>
      <div class="card yu"><div class="lbl">유방(유)</div><div class="big">${tot.yu}<small> / ${capYu}</small></div><div class="sub">사용률 ${pct(tot.yu, capYu)}%</div></div>
      <div class="card"><div class="lbl">검진자</div><div class="big">${items.length}<small>명</small></div><div class="sub">진료일 ${openDays}일 · 하루 평균 ${openDays ? Math.round(items.length / openDays) : 0}명</div></div>
      <div class="card"><div class="lbl">마감된 날</div><div class="big">${fullDays}<small>일</small></div><div class="sub">진료일 ${openDays}일 중</div></div>
    </section>
    <div class="stats-cols">
      <section class="panel"><h2>부위별 개수</h2>
        <ul class="hbars">${U.PART_KEYS.map((k) => `<li class="${k}"><span class="k">${U.PART_LABEL[k]}</span><span class="track"><span class="fill" style="width:${pct(tot[k], maxType)}%"></span></span><span class="v">${tot[k]}</span></li>`).join('')}</ul>
      </section>
      <section class="panel"><h2>최근 6개월 총 개수</h2>${trendHtml}</section>
      <section class="panel"><h2>내보내기 (엑셀)</h2>
        <p class="muted small">CSV 파일은 엑셀에서 바로 열립니다.</p>
        <div class="btn-col">
          <button class="btn" id="btnCsvRes">${Number(ms.slice(5, 7))}월 예약 목록 (CSV)</button>
          <button class="btn" id="btnCsvDaily">${Number(ms.slice(5, 7))}월 일별 집계 (CSV)</button>
        </div>
      </section>
    </div>
    <section class="panel"><h2>일별 집계</h2>
      <div class="tbl-wrap"><table class="tbl daily"><thead><tr><th>날짜</th><th class="n">명</th>${U.PART_KEYS.map((k) => `<th class="n">${U.PART_LABEL[k]}</th>`).join('')}<th class="n">총</th><th class="n">총 한도</th><th class="n">총 여유초음파</th><th class="n">유 한도</th><th class="n">유 여유초음파</th><th class="n">사용률</th></tr></thead>
      <tbody>${body}</tbody>
      <tfoot><tr><td>합계</td><td class="n">${items.length}</td>${U.PART_KEYS.map((k) => `<td class="n">${tot[k]}</td>`).join('')}<td class="n b">${tot.total}</td><td class="n">${cap}</td><td class="n">${cap - tot.total}</td><td class="n">${capYu}</td><td class="n">${capYu - tot.yu}</td><td class="n">${pct(tot.total, cap)}%</td></tr></tfoot>
      </table></div>
    </section>
  </div>`;
}

function csvCell(v) {
  let s = String(v ?? '');
  if (/^[=+\-@]/.test(s)) s = "'" + s; // 엑셀 수식 실행 방지
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
function downloadCsv(name, rows) {
  const csv = '﻿' + rows.map((r) => r.map(csvCell).join(',')).join('\r\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

function exportReservations() {
  const ms = U.monthStart(S.cursor);
  const me = U.monthEnd(ms);
  const list = S.res.filter((r) => r.date >= ms && r.date <= me).sort((a, b) => a.date.localeCompare(b.date) || byTime(a, b));
  const rows = [['날짜', '요일', '시간', '검진자', '검사부위', '상', '하', '갑', '경', '유', '합계', '메모', '상태', '입력자', '등록시각', '최종수정자', '최종수정']];
  list.forEach((r) => {
    const c = countsOf(r);
    rows.push([r.date, U.WD[U.dow(r.date)], r.time || '', r.name, r.parts, c.sang, c.ha, c.gap, c.gy, c.yu, c.total, r.memo || '',
      isActive(r) ? '예약' : '취소', r.createdByName || '', U.fmtFull(r.createdAt), r.updatedByName || '', U.fmtFull(r.updatedAt)]);
  });
  downloadCsv(`초음파예약_${ms.slice(0, 7)}.csv`, rows);
}

function exportDaily() {
  const ms = U.monthStart(S.cursor);
  const rows = [['날짜', '요일', '검진자수', '상', '하', '갑', '경', '유', '총', '총 한도', '총 여유초음파', '유 한도', '유 여유초음파', '메모']];
  monthRows(ms).forEach((r) => {
    rows.push([r.d, U.WD[U.dow(r.d)], r.people, r.used.sang, r.used.ha, r.used.gap, r.used.gy, r.used.yu, r.used.total,
      r.lim.total, r.lim.total - r.used.total, r.lim.yu, r.lim.yu - r.used.yu, memoLines(S.days[r.d]).join(' / ')]);
  });
  downloadCsv(`초음파일별집계_${ms.slice(0, 7)}.csv`, rows);
}

/* =================================================================
 * 설정
 * ================================================================= */
function renderSettings() {
  if (!S.user.admin) return '<div class="panel"><p>설정은 관리자만 볼 수 있습니다.</p></div>';
  const tabs = [['limits', '한도'], ['users', '직원'], ['logs', '수정 기록']];
  if (store.mode === 'demo') tabs.push(['demo', '데모 데이터']);
  let body = '';
  if (S.settingsTab === 'limits') body = settingsLimits();
  else if (S.settingsTab === 'users') body = settingsUsers();
  else if (S.settingsTab === 'logs') body = settingsLogs();
  else if (S.settingsTab === 'demo') body = settingsDemo();
  return `<div class="settings"><nav class="tabs">${tabs.map(([k, l]) => `<button data-tab="${k}" class="${S.settingsTab === k ? 'on' : ''}">${l}</button>`).join('')}</nav>${body}</div>`;
}

const slotRow = (s = { time: '', cap: '' }) =>
  `<tr class="slot-row"><td><input type="time" class="slot-time" value="${esc(s.time)}" step="300"></td>`
  + `<td><input type="number" class="slot-cap" min="0" value="${esc(s.cap ?? '')}" placeholder="제한 없음"></td>`
  + `<td><button type="button" class="btn sm" data-del-slot>삭제</button></td></tr>`;

function settingsLimits() {
  const w = S.settings.weekday;
  return `<form id="limitsForm" class="panel" data-key="limits">
    <div class="two-cols">
      <section><h2>요일별 기본 한도</h2>
        <table class="tbl compact"><thead><tr><th>요일</th><th>총 한도</th><th>유방 한도</th></tr></thead><tbody>
        ${U.WD.map((d, i) => `<tr><td class="d${i}">${d}</td><td><input type="number" min="0" name="t${i}" value="${w[i].total}"></td><td><input type="number" min="0" name="y${i}" value="${w[i].yu}"></td></tr>`).join('')}
        </tbody></table>
        <p class="muted small">특정 날짜만 다르게 하려면 일간 보기의 "이날 설정"에서 바꾸세요.</p>
      </section>
    </div>
    <div class="row-end"><button class="btn primary">설정 저장</button></div>
  </form>`;
}

function settingsUsers() {
  const users = [...S.users].sort((a, b) => (a.name || '').localeCompare(b.name || ''));
  const me = S.user.email;
  return `<section class="panel">
    <h2>직원 명단 (접속 허용)</h2>
    <p class="muted small">여기 등록된 구글 계정만 로그인할 수 있습니다. 관리자는 설정·직원 관리·완전 삭제를 할 수 있습니다.</p>
    <div class="tbl-wrap"><table class="tbl"><thead><tr><th>이름</th><th>구글 이메일</th><th>권한</th><th>사용</th><th></th></tr></thead><tbody>
    ${users.map((u) => `<tr data-user="${esc(u.id)}"><td>${esc(u.name || '')}</td><td>${esc(u.id)}${u.id === me ? ' <span class="tag">나</span>' : ''}</td>
      <td><select data-user-role ${u.id === me ? 'disabled' : ''}><option value="staff" ${u.role !== 'admin' ? 'selected' : ''}>직원</option><option value="admin" ${u.role === 'admin' ? 'selected' : ''}>관리자</option></select></td>
      <td><input type="checkbox" data-user-active ${u.active !== false ? 'checked' : ''} ${u.id === me ? 'disabled' : ''}></td>
      <td>${u.id === me ? '' : '<button class="btn sm" data-user-del>삭제</button>'}</td></tr>`).join('') || '<tr><td colspan="5" class="empty">등록된 직원이 없습니다</td></tr>'}
    </tbody></table></div>
    <form id="userForm" class="form inline" data-key="user-add">
      <label>이름<input name="name" required maxlength="20" placeholder="홍길동"></label>
      <label>구글 이메일<input name="email" type="email" required placeholder="name@gmail.com"></label>
      <label>권한<select name="role"><option value="staff">직원</option><option value="admin">관리자</option></select></label>
      <button class="btn primary">추가</button>
    </form>
  </section>`;
}

function settingsLogs() {
  if (!S.logs) {
    store.fetchLogs(300).then((l) => { S.logs = l; render(true); }).catch(handleErr);
    return '<section class="panel"><p class="muted">불러오는 중…</p></section>';
  }
  return `<section class="panel"><div class="panel-head"><h2>수정 기록 (최근 300건)</h2><span class="spacer"></span><button class="btn sm" id="btnReloadLogs">새로고침</button></div>
    <div class="tbl-wrap"><table class="tbl logs"><thead><tr><th>시각</th><th>사용자</th><th>작업</th><th>날짜</th><th>검진자</th><th>내용</th></tr></thead><tbody>
    ${S.logs.map((l) => `<tr><td class="muted">${U.fmtFull(l.at)}</td><td>${esc(l.byName || l.byEmail || '')}</td><td><span class="tag a-${esc(l.action)}">${esc(l.action || '')}</span></td><td>${esc(l.date || '')}</td><td>${esc(l.name || '')}</td><td>${esc(l.detail || '')}</td></tr>`).join('') || '<tr><td colspan="6" class="empty">기록이 없습니다</td></tr>'}
    </tbody></table></div></section>`;
}

function settingsDemo() {
  return `<section class="panel"><h2>데모 데이터</h2>
    <p>데모 모드에서는 이 브라우저에만 저장됩니다. 화면을 미리 보려면 샘플 예약을 넣어보세요.</p>
    <div class="btn-row"><button class="btn primary" id="btnSeed">이번 달 샘플 예약 넣기</button><button class="btn danger" id="btnResetDemo">데모 데이터 모두 지우기</button></div>
  </section>`;
}

async function seedDemo() {
  const names = ['김민정', '이수민', '박종숙', '정준우', '최지영', '신민서', '안태성', '조진희', '구자천', '임은지', '서선영', '장서안', '김형욱', '문명자', '박태순', '장윤정', '이가영', '한도윤', '오세린', '윤재호'];
  const parts = ['상', '홀', '홀갑', '상경(유)', '홀갑(유)', '갑', '공단리버', '홀경', '유', '홀갑경', '상(유)', '갑(유)', '홀(유)', 'FM갑'];
  const times = S.settings.slots.map((s) => s.time).filter((t) => t < '12:00');
  const pick = (a) => a[Math.floor(Math.random() * a.length)];
  const ms = U.monthStart(S.cursor);
  const me = U.monthEnd(ms);
  const list = [];
  const days = {};
  for (let d = ms; d <= me; d = U.addDays(d, 1)) {
    const w = U.dow(d);
    if (w === 0) continue;
    const n = w === 6 ? 3 + Math.floor(Math.random() * 4) : 5 + Math.floor(Math.random() * 9);
    for (let i = 0; i < n; i++) {
      const p = pick(parts);
      const t = pick(times);
      const [hh, mm] = t.split(':').map(Number);
      const time = `${U.pad(hh)}:${U.pad(mm + pick([0, 0, 10, 20]))}`;
      list.push({ date: d, time, name: pick(names), parts: p, memo: '', status: Math.random() < 0.05 ? 'cancelled' : 'active', counts: U.countParts(p) });
    }
  }
  const d1 = U.addDays(ms, 10);
  const d2 = U.addDays(ms, 16);
  days[d1] = { memo: '★조소현과장님 휴가★', limitTotal: 30, limitYu: null };
  days[d2] = { memo: '★박준호과장님 휴가★\n유방 오후 불가', limitTotal: null, limitYu: 4 };
  await store.bulkAddDemo(list, days);
  toast(`샘플 예약 ${list.length}건을 넣었습니다`);
}

/* =================================================================
 * 화면 그리기
 * ================================================================= */
function titleText() {
  const d = U.parseYmd(S.cursor);
  if (S.view === 'month' || S.view === 'stats') return `${d.getFullYear()}년 ${d.getMonth() + 1}월`;
  if (S.view === 'week') {
    const ws = U.weekStart(S.cursor);
    const we = U.addDays(ws, 6);
    const a = U.parseYmd(ws);
    const b = U.parseYmd(we);
    return `${a.getFullYear()}년 ${a.getMonth() + 1}월 ${a.getDate()}일 – ${a.getMonth() === b.getMonth() ? '' : `${b.getMonth() + 1}월 `}${b.getDate()}일`;
  }
  if (S.view === 'day') return U.fmtLong(S.cursor);
  return '설정';
}

function captureForms(main) {
  return $$('form[data-key][data-dirty]', main).map((f) => ({
    key: f.dataset.key,
    vals: [...f.elements].filter((e) => e.name).map((e) => [e.name, e.type === 'checkbox' ? e.checked : e.value]),
    active: f.contains(document.activeElement) ? document.activeElement.name : null,
  }));
}
function restoreForms(main, saved) {
  saved.forEach((s) => {
    const f = $(`form[data-key="${s.key}"]`, main);
    if (!f) return;
    f.dataset.dirty = '1';
    s.vals.forEach(([n, v]) => {
      const e = f.elements[n];
      if (!e || e instanceof RadioNodeList) return;
      if (e.type === 'checkbox') e.checked = v;
      else e.value = v;
    });
    if (s.active && f.elements[s.active] && f.elements[s.active].focus) f.elements[s.active].focus();
  });
}

function render(force = false) {
  if (!S.user || S.user.denied) return;
  const main = $('#main');
  if (!force && S.view === 'settings' && $('form[data-dirty]', main)) return; // 입력 중인 설정 보호
  $('#title').textContent = titleText();
  $$('[data-view]').forEach((b) => b.classList.toggle('on', b.dataset.view === S.view));
  $('#viewSeg').classList.toggle('dim', S.view === 'stats' || S.view === 'settings');
  const saved = captureForms(main);
  let html;
  if (S.loading && S.view !== 'settings') html = '<div class="loading">불러오는 중…</div>';
  else if (S.view === 'month') html = renderMonth();
  else if (S.view === 'week') html = renderWeek();
  else if (S.view === 'day') html = renderDay();
  else if (S.view === 'stats') html = renderStats();
  else html = renderSettings();
  main.className = 'view-' + S.view;
  main.innerHTML = html;
  restoreForms(main, saved);
}

/* =================================================================
 * 데이터 구독 (실시간)
 * ================================================================= */
function onDataError(e) {
  handleErr(e);
}

function syncWatch() {
  const { start, end } = U.monthGrid(S.cursor);
  if (S.range && S.range.start === start) return;
  S.unsubs.forEach((f) => f && f());
  S.unsubs = [];
  S.range = { start, end };
  S.loading = true;
  S.res = [];
  S.days = {};
  let gotRes = false;
  S.unsubs.push(store.watchReservations(start, end, (list) => {
    gotRes = true;
    S.res = list;
    S.loading = false;
    render();
    refreshDialog();
  }, onDataError));
  S.unsubs.push(store.watchDays(start, end, (m) => {
    S.days = m;
    if (gotRes) render();
    refreshDialog();
  }, onDataError));
}

/* =================================================================
 * 이동
 * ================================================================= */
function updateHash() {
  const h = `#${S.view}/${S.cursor}`;
  if (location.hash !== h) history.replaceState(null, '', h);
}
function readHash() {
  const m = location.hash.match(/^#(month|week|day|stats|settings)\/(\d{4}-\d{2}-\d{2})$/);
  if (m && U.isYmd(m[2])) {
    S.view = m[1];
    S.cursor = m[2];
  }
}
function go(view, date) {
  if (view) S.view = view;
  if (date) S.cursor = date;
  if (S.view === 'settings' && !S.user.admin) S.view = 'month';
  if (S.view === 'settings') S.logs = null;
  $('#searchPanel').hidden = true;
  syncWatch();
  updateHash();
  render(true);
  window.scrollTo(0, 0);
}
function step(n) {
  if (S.view === 'week') return go(null, U.addDays(S.cursor, 7 * n));
  if (S.view === 'day') return go(null, U.addDays(S.cursor, n));
  const d = U.parseYmd(S.cursor);
  const target = new Date(d.getFullYear(), d.getMonth() + n, 1);
  const last = new Date(target.getFullYear(), target.getMonth() + 1, 0).getDate();
  go(null, U.ymd(new Date(target.getFullYear(), target.getMonth(), Math.min(d.getDate(), last))));
}

/* =================================================================
 * 예약 창
 * ================================================================= */
async function sourceFor(date) {
  if (S.range && date >= S.range.start && date <= S.range.end) return { list: S.res, dayDoc: S.days[date] };
  dlg.cache = dlg.cache || {};
  if (!dlg.cache[date]) {
    const [list, dayDoc] = await Promise.all([store.fetchReservations(date, date), store.fetchDay(date)]);
    dlg.cache[date] = { list, dayDoc };
  }
  return dlg.cache[date];
}

// 시간 선택: 오전/오후 · 시 · 분(10분 단위). 기본은 오전. 값은 숨은 칸(name="time")에 "HH:MM"으로 저장
function readTimeSel() {
  const h = $('#tmH').value;
  if (!h) return '';
  let hh = Number(h) % 12;
  if ($('#tmAp').value === 'pm') hh += 12;
  return `${U.pad(hh)}:${$('#tmM').value}`;
}
function setTimeSel(t) {
  const f = $('#resForm');
  const m = /^(\d{2}):(\d{2})$/.exec(t || '');
  if (!m) {
    $('#tmAp').value = 'am'; $('#tmH').value = ''; $('#tmM').value = '00';
    f.time.value = '';
    return;
  }
  const H = Number(m[1]);
  $('#tmAp').value = H >= 12 ? 'pm' : 'am';
  $('#tmH').value = String(H % 12 || 12);
  const mm = Math.round(Number(m[2]) / 10) * 10;
  const mmStr = U.pad(mm >= 60 ? 50 : mm);
  const opt = [...$('#tmM').options].some((o) => o.value === mmStr);
  $('#tmM').value = opt ? mmStr : '00';
  f.time.value = t;
}
document.addEventListener('change', (e) => {
  if (!e.target.matches || !e.target.matches('#tmAp, #tmH, #tmM')) return;
  const f = $('#resForm');
  f.time.value = readTimeSel();
  f.time.dispatchEvent(new Event('input', { bubbles: true }));
});

function openDialog(id, date) {
  const f = $('#resForm');
  f.reset();
  const r = id ? S.res.find((x) => x.id === id) || searchCache.get(id) : null;
  if (id && !r) return toast('예약을 찾을 수 없습니다', 'err');
  dlg = { id: id || null, original: r ? { ...r } : null, cache: null };
  f.date.value = r ? r.date : date || S.cursor;
  setTimeSel(r ? r.time || '' : '');
  f.name.value = r ? r.name : '';
  f.parts.value = r ? r.parts : '';
  f.memo.value = r ? r.memo || '' : '';
  $('#dlgTitle').textContent = r ? (isActive(r) ? '예약 수정' : '예약 수정 (취소된 예약)') : '예약 추가';
  $('#btnDelete').hidden = !(r && S.user.admin);
  $('#btnCancelRes').hidden = !r;
  $('#btnCancelRes').textContent = r && !isActive(r) ? '취소 되돌리기' : '예약 취소';
  $('#dlgMeta').innerHTML = r
    ? `등록 ${esc(r.createdByName || '')} ${U.fmtDateTime(r.createdAt)}${r.updatedByName ? ` · 최종 수정 ${esc(r.updatedByName)} ${U.fmtDateTime(r.updatedAt)}` : ''}`
    : '';
  $('#resDlg').showModal();
  updateImpact();
  (r ? f.parts : f.name).focus();
}

function refreshDialog() {
  if (!dlg || !$('#resDlg').open) return;
  if (dlg.id) {
    const cur = S.res.find((x) => x.id === dlg.id);
    if (!cur && S.range && dlg.original.date >= S.range.start && dlg.original.date <= S.range.end) {
      toast('다른 직원이 이 예약을 삭제했습니다', 'err');
    }
  }
  updateImpact();
}

let impactSeq = 0;
async function updateImpact() {
  if (!dlg) return;
  const f = $('#resForm');
  const c = U.countParts(f.parts.value);
  $('#parsed').innerHTML = f.parts.value.trim()
    ? c.total
      ? `<b>${c.total}개</b> <span class="muted">= ${U.partsSummary(c)}</span>`
      : '<span class="err">인식된 부위가 없습니다. 상·하·갑·경·유·홀·공단리버 약어로 입력하세요.</span>'
    : '<span class="muted">버튼을 누르거나 직접 입력하세요. 홀 = 상+하 2개, 공단리버 = 상 1개</span>';
  const date = f.date.value;
  if (!U.isYmd(date)) {
    $('#impact').innerHTML = '';
    return;
  }
  const seq = ++impactSeq;
  let src;
  try {
    src = await sourceFor(date);
  } catch (e) {
    handleErr(e);
    return;
  }
  if (seq !== impactSeq) return;
  const counted = !(dlg.original && !isActive(dlg.original));
  const st = statusFrom(date, src.list, src.dayDoc, { excludeId: dlg.id, add: counted ? c : null });
  const lines = [];
  if (counted && !st.lim.total) {
    const nm = U.holidayName(date);
    $('#impact').innerHTML = `<div class="imp lvl-over"><b>${U.fmtMD(date)}</b>은(는) 휴진일${nm ? `(${esc(nm)})` : ''}입니다. 예약할 수 없습니다.</div>${memoLines(src.dayDoc).map((t) => `<div class="memo">${esc(t)}</div>`).join('')}`;
    return;
  }
  const lvT = level(st.used.total, st.lim.total);
  const lvY = level(st.used.yu, st.lim.yu);
  const prefix = counted ? '저장 후' : '현재';
  lines.push(`<div class="imp lvl-${lvT}"><b>${U.fmtMD(date)}</b> ${prefix} 총 <b>${st.used.total}</b> / ${st.lim.total} · ${remainText(st.used.total, st.lim.total)}</div>`);
  lines.push(`<div class="imp yu lvl-${lvY}">유방 <b>${st.used.yu}</b> / ${st.lim.yu} · ${st.lim.yu || st.used.yu ? remainText(st.used.yu, st.lim.yu) : '불가'}</div>`);
  if (c.total > MAX_PARTS) lines.push(`<div class="imp lvl-over">한 사람당 최대 ${MAX_PARTS}부위까지 검사할 수 있습니다 (현재 ${c.total}개)</div>`);
  const nm = f.name.value.trim();
  if (nm) {
    const dup = src.list.filter((r) => r.date === date && r.id !== dlg.id && isActive(r) && r.name.trim() === nm);
    if (dup.length) lines.push(`<div class="imp lvl-warn">같은 날 "${esc(nm)}" 예약이 이미 있습니다 (${dup.map((r) => esc(r.time || '--:--')).join(', ')})</div>`);
  }
  memoLines(src.dayDoc).forEach((t) => lines.push(`<div class="memo">${esc(t)}</div>`));
  $('#impact').innerHTML = lines.join('');
}

function diffText(o, n) {
  const fields = [['date', '날짜'], ['time', '시간'], ['name', '이름'], ['parts', '검사부위'], ['memo', '메모']];
  return fields
    .filter(([k]) => (o[k] || '') !== (n[k] || ''))
    .map(([k, l]) => `${l} ${o[k] || '-'} → ${n[k] || '-'}`)
    .join(', ');
}

async function saveDialog(e) {
  e.preventDefault();
  const f = $('#resForm');
  const data = {
    date: f.date.value,
    time: f.time.value,
    name: f.name.value.trim().replace(/\s+/g, ' '),
    parts: f.parts.value.trim(),
    memo: f.memo.value.trim(),
  };
  if (!U.isYmd(data.date) || !data.name || !data.parts) return toast('날짜, 검진자 이름, 검사부위를 입력하세요', 'err');
  data.counts = U.countParts(data.parts);
  if (!data.counts.total) return toast('검사부위를 약어로 입력하세요. 예) 홀갑(유)', 'err');
  if (data.counts.total > MAX_PARTS) return toast(`한 사람당 최대 ${MAX_PARTS}부위까지 검사할 수 있습니다 (현재 ${data.counts.total}개)`, 'err');

  const counted = !(dlg.original && !isActive(dlg.original));
  if (counted) {
    const src = await sourceFor(data.date);
    if (isClosedDay(data.date, src.dayDoc)) {
      const nm = U.holidayName(data.date);
      return toast(`${U.fmtMD(data.date)}은(는) 휴진일${nm ? `(${nm})` : ''}이라 예약할 수 없습니다`, 'err');
    }
    const st = statusFrom(data.date, src.list, src.dayDoc, { excludeId: dlg.id, add: data.counts });
    const warns = [];
    if (st.used.total > st.lim.total) warns.push(`· 총 한도 ${st.lim.total}개를 ${st.used.total - st.lim.total}개 초과합니다`);
    if (data.counts.yu && st.used.yu > st.lim.yu) warns.push(`· 유방 한도 ${st.lim.yu}개를 ${st.used.yu - st.lim.yu}개 초과합니다`);
    if (warns.length && !confirm(`${U.fmtMD(data.date)} 한도 초과\n\n${warns.join('\n')}\n\n그래도 저장할까요?`)) return;
  }

  const btn = $('#btnSave');
  btn.disabled = true;
  try {
    if (dlg.id) {
      const diff = diffText(dlg.original, data);
      if (!diff) {
        $('#resDlg').close();
        return;
      }
      await store.updateReservation(dlg.id, data, { action: '수정', date: data.date, name: data.name, detail: diff });
      toast('수정했습니다');
    } else {
      await store.addReservation({ ...data, status: 'active' }, {
        action: '등록', date: data.date, name: data.name,
        detail: `${data.time || '--:--'} ${data.parts} (${data.counts.total}개)`,
      });
      toast(`${U.fmtMD(data.date)} ${data.name} 님 예약을 등록했습니다`);
    }
    $('#resDlg').close();
  } catch (err) {
    handleErr(err);
  } finally {
    btn.disabled = false;
  }
}

async function toggleCancel() {
  const o = dlg.original;
  const to = isActive(o) ? 'cancelled' : 'active';
  if (to === 'cancelled' && !confirm(`${o.name} 님 예약을 취소할까요?\n취소된 예약은 회색으로 남고 집계에서 빠집니다.`)) return;
  try {
    await store.updateReservation(o.id, { status: to }, {
      action: to === 'cancelled' ? '취소' : '취소 되돌림', date: o.date, name: o.name, detail: `${o.time || '--:--'} ${o.parts}`,
    });
    toast(to === 'cancelled' ? '예약을 취소했습니다' : '취소를 되돌렸습니다');
    $('#resDlg').close();
  } catch (err) {
    handleErr(err);
  }
}

async function deleteRes() {
  const o = dlg.original;
  if (!confirm(`${o.name} 님 예약을 완전히 삭제할까요?\n되돌릴 수 없습니다. 보통은 "예약 취소"를 쓰세요.`)) return;
  try {
    await store.deleteReservation(o.id, { action: '삭제', date: o.date, name: o.name, detail: `${o.time || '--:--'} ${o.parts}` });
    toast('삭제했습니다');
    $('#resDlg').close();
  } catch (err) {
    handleErr(err);
  }
}

/* =================================================================
 * 저장 동작 (날짜 설정 / 설정 / 직원)
 * ================================================================= */
async function saveDay(form) {
  const d = S.cursor;
  const val = (n) => (form[n].value === '' ? null : Math.max(0, Math.floor(Number(form[n].value))));
  const data = { limitTotal: val('limitTotal'), limitYu: val('limitYu'), memo: form.memo.value.trim() };
  const o = S.days[d] || {};
  const parts = [];
  if ((o.limitTotal ?? null) !== data.limitTotal) parts.push(`총 한도 ${o.limitTotal ?? '기본'} → ${data.limitTotal ?? '기본'}`);
  if ((o.limitYu ?? null) !== data.limitYu) parts.push(`유방 한도 ${o.limitYu ?? '기본'} → ${data.limitYu ?? '기본'}`);
  if ((o.memo || '') !== data.memo) parts.push(`메모 "${data.memo.replace(/\n/g, ' / ')}"`);
  if (!parts.length) return toast('바뀐 내용이 없습니다');
  try {
    await store.setDay(d, data, { action: '날짜 설정', date: d, detail: parts.join(', ') });
    delete form.dataset.dirty;
    toast('저장했습니다');
    render(true);
  } catch (e) {
    handleErr(e);
  }
}

async function saveLimits(form) {
  const weekday = U.WD.map((_, i) => ({
    total: Math.max(0, Math.floor(Number(form['t' + i].value) || 0)),
    yu: Math.max(0, Math.floor(Number(form['y' + i].value) || 0)),
  }));
  const slots = S.settings.slots; // 시간대 정원은 쓰지 않음 (예약 시간 입력 추천 목록만 유지)
  const norm = U.normalizeSettings({ weekday, slots });
  try {
    await store.saveSettings(norm, { action: '설정', detail: `요일별 한도: ${norm.weekday.map((w, i) => `${U.WD[i]} ${w.total}/${w.yu}`).join(', ')}` });
    delete form.dataset.dirty;
    toast('설정을 저장했습니다');
    render(true);
  } catch (e) {
    handleErr(e);
  }
}

async function addUser(form) {
  const email = form.email.value.trim().toLowerCase();
  const name = form.name.value.trim();
  const role = form.role.value;
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || !name) return toast('이름과 이메일을 확인하세요', 'err');
  try {
    await store.saveUser(email, { name, role, active: true }, { action: '직원', detail: `추가: ${name} (${email}, ${role === 'admin' ? '관리자' : '직원'})` });
    delete form.dataset.dirty;
    form.reset();
    toast(`${name} 님을 추가했습니다`);
  } catch (e) {
    handleErr(e);
  }
}

async function updateUser(email, patch, detail) {
  const u = S.users.find((x) => x.id === email);
  try {
    await store.saveUser(email, { name: u ? u.name : email, ...patch }, { action: '직원', detail: `${u ? u.name : email}: ${detail}` });
    toast('변경했습니다');
  } catch (e) {
    handleErr(e);
  }
}

/* =================================================================
 * 검색
 * ================================================================= */
async function doSearch(q) {
  const panel = $('#searchPanel');
  q = q.trim();
  if (!q) {
    panel.hidden = true;
    return;
  }
  panel.hidden = false;
  panel.innerHTML = '<div class="sp-head">검색 중…</div>';
  try {
    const list = (await store.searchByName(q)).sort((a, b) => b.date.localeCompare(a.date) || byTime(a, b));
    list.forEach((r) => searchCache.set(r.id, r));
    const today = U.today();
    panel.innerHTML = `<div class="sp-head"><b>"${esc(q)}"</b> 검색 결과 ${list.length}건<span class="muted small"> · 이름 앞부분 일치</span><button class="btn sm" data-close-search>닫기</button></div>
      <ul class="sp-list">${list.map((r) => {
        const c = countsOf(r);
        return `<li data-search-id="${esc(r.id)}" class="${isActive(r) ? '' : 'cancelled'}${r.date >= today ? ' upcoming' : ''}">
          <span class="d">${U.fmtMD(r.date)} <small>${r.date.slice(0, 4)}</small></span><span class="tm">${esc(r.time || '--:--')}</span>
          <span class="nm">${esc(r.name)}</span><span class="pt">${esc(r.parts)} (${c.total})</span>${isActive(r) ? '' : '<span class="tag">취소</span>'}</li>`;
      }).join('') || '<li class="empty">결과가 없습니다</li>'}</ul>`;
  } catch (e) {
    panel.hidden = true;
    handleErr(e);
  }
}

/* =================================================================
 * 알림
 * ================================================================= */
let toastTimer;
function toast(msg, kind = '') {
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'toast show ' + kind;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.className = 'toast'), kind === 'err' ? 5000 : 2500);
}
function handleErr(e) {
  console.error(e);
  const code = (e && e.code) || '';
  if (code.includes('permission-denied')) toast('권한이 없습니다. 관리자에게 문의하세요.', 'err');
  else if (code.includes('unavailable')) toast('인터넷 연결을 확인하세요.', 'err');
  else toast('오류: ' + ((e && e.message) || e), 'err');
}

/* =================================================================
 * 이벤트
 * ================================================================= */
function bindEvents() {
  $('#btnToday').onclick = () => go(null, U.today());
  $('#btnPrev').onclick = () => step(-1);
  $('#btnNext').onclick = () => step(1);
  $('#fab').onclick = () => {
    const t = U.today();
    let d = S.cursor;
    if (S.view !== 'day' && S.cursor.slice(0, 7) === t.slice(0, 7)) d = t;
    openDialog(null, d);
  };
  $('#btnLogout').onclick = () => store.signOut();
  $('#searchForm').onsubmit = (e) => {
    e.preventDefault();
    doSearch($('#searchInput').value);
  };

  document.addEventListener('click', (e) => {
    const t = e.target;
    const el = (sel) => t.closest(sel);
    let x;
    if ((x = el('[data-view]')) && !el('dialog')) return go(x.dataset.view);
    if (el('#main') || el('#searchPanel')) {
      if ((x = el('[data-add]'))) return openDialog(null, x.dataset.add);
      if ((x = el('[data-edit]'))) return openDialog(x.dataset.edit);
      if ((x = el('.item[data-id]'))) return openDialog(x.dataset.id);
      if ((x = el('[data-goto]'))) return go('day', x.dataset.goto);
      if ((x = el('tr[data-goto-row]'))) return go('day', x.dataset.gotoRow);
      if ((x = el('tbody tr[data-id]')) && !el('button')) return openDialog(x.dataset.id);
      if ((x = el('[data-tab]'))) {
        S.settingsTab = x.dataset.tab;
        S.logs = null;
        return render(true);
      }
      if ((x = el('[data-search-id]'))) {
        const r = searchCache.get(x.dataset.searchId);
        $('#searchPanel').hidden = true;
        go('day', r.date);
        return openDialog(r.id);
      }
      if (el('[data-close-search]')) return ($('#searchPanel').hidden = true);
      if (el('#btnPrint')) return window.print();
      if (el('#btnCsvRes')) return exportReservations();
      if (el('#btnCsvDaily')) return exportDaily();
      if (el('#btnAddSlot')) {
        $('#slotBody').insertAdjacentHTML('beforeend', slotRow());
        $('#limitsForm').dataset.dirty = '1';
        return;
      }
      if ((x = el('[data-del-slot]'))) {
        x.closest('tr').remove();
        $('#limitsForm').dataset.dirty = '1';
        return;
      }
      if (el('#btnReloadLogs')) {
        S.logs = null;
        return render(true);
      }
      if (el('#btnSeed')) return seedDemo();
      if (el('#btnResetDemo')) {
        if (confirm('데모 데이터를 모두 지울까요?')) store.resetDemo();
        return;
      }
      if ((x = el('[data-user-del]'))) {
        const email = x.closest('tr').dataset.user;
        const u = S.users.find((v) => v.id === email);
        if (confirm(`${u ? u.name : email} 님을 명단에서 삭제할까요? 더 이상 로그인할 수 없습니다.`)) {
          store.deleteUser(email, { action: '직원', detail: `삭제: ${u ? u.name : ''} (${email})` }).then(() => toast('삭제했습니다')).catch(handleErr);
        }
        return;
      }
      if ((x = el('.cell[data-date]')) && !el('button')) return go('day', x.dataset.date);
    }
  });

  document.addEventListener('change', (e) => {
    const t = e.target;
    if (t.id === 'showCancelled') {
      S.showCancelled = t.checked;
      return render(true);
    }
    if (t.matches('[data-user-role]')) {
      const email = t.closest('tr').dataset.user;
      return updateUser(email, { role: t.value }, `권한 → ${t.value === 'admin' ? '관리자' : '직원'}`);
    }
    if (t.matches('[data-user-active]')) {
      const email = t.closest('tr').dataset.user;
      return updateUser(email, { active: t.checked }, t.checked ? '사용' : '사용 중지');
    }
  });

  document.addEventListener('input', (e) => {
    const f = e.target.form;
    if (f && f.dataset.key) f.dataset.dirty = '1';
  });

  document.addEventListener('submit', (e) => {
    const f = e.target;
    if (f.id === 'dayForm') { e.preventDefault(); saveDay(f); }
    else if (f.id === 'limitsForm') { e.preventDefault(); saveLimits(f); }
    else if (f.id === 'userForm') { e.preventDefault(); addUser(f); }
  });

  // 예약 창
  const form = $('#resForm');
  form.addEventListener('submit', saveDialog);
  form.addEventListener('input', () => updateImpact());
  $$('[data-close]', form).forEach((b) => (b.onclick = () => $('#resDlg').close()));
  $('#btnCancelRes').onclick = toggleCancel;
  $('#btnDelete').onclick = deleteRes;
  $('#chips').addEventListener('click', (e) => {
    const b = e.target.closest('[data-chip]');
    if (!b) return;
    const inp = form.parts;
    inp.value = b.dataset.chip === '' ? '' : inp.value + b.dataset.chip;
    inp.focus();
    updateImpact();
  });
  $('#resDlg').addEventListener('close', () => (dlg = null));

  window.addEventListener('hashchange', () => {
    if (!S.user || S.user.denied) return;
    readHash();
    go();
  });

  // 단축키: ← → 이동, N 새 예약, T 오늘
  document.addEventListener('keydown', (e) => {
    if (e.target.closest('input, textarea, select, dialog') || e.ctrlKey || e.metaKey || e.altKey) return;
    if (!S.user || S.user.denied) return;
    if (e.key === 'ArrowLeft') step(-1);
    else if (e.key === 'ArrowRight') step(1);
    else if (e.key === 'n' || e.key === 'N') $('#fab').click();
    else if (e.key === 't' || e.key === 'T') go(null, U.today());
    else if (e.key === 'Escape') $('#searchPanel').hidden = true;
  });
}

/* =================================================================
 * 시작
 * ================================================================= */
function showLogin(user) {
  $('#boot').hidden = true;
  $('#app').hidden = true;
  $('#login').hidden = false;
  const denied = user && user.denied;
  $('#loginText').innerHTML = denied
    ? `<b>${esc(user.email)}</b> 계정은 접속 허용 명단에 없습니다.<br>관리자에게 이 이메일을 등록해 달라고 요청하세요.`
    : '병원 직원 전용입니다. 등록된 구글 계정으로 로그인하세요.';
  $('#btnLogin').hidden = !!denied;
  $('#btnLogoutDenied').hidden = !denied;
}

function startApp(user) {
  S.user = user;
  $('#boot').hidden = true;
  $('#login').hidden = true;
  $('#app').hidden = false;
  $('#userName').textContent = user.name;
  $('#btnSettings').hidden = !user.admin;
  if (store.mode === 'demo') {
    const b = $('#banner');
    b.hidden = false;
    b.innerHTML = '데모 모드입니다. 이 브라우저에만 저장되며 다른 직원과 공유되지 않습니다. 실시간 공유를 하려면 <b>config.js</b>에 Firebase 설정을 넣으세요. '
      + '<button class="btn sm" data-view="settings">샘플 데이터 넣기</button>';
    S.settingsTab = 'demo';
  }
  S.unsubs.push(store.watchSettings((s) => {
    S.settings = U.normalizeSettings(s);
    $('#slotList').innerHTML = S.settings.slots.map((x) => `<option value="${x.time}">`).join('');
    render();
    refreshDialog();
  }, onDataError));
  if (user.admin) {
    store.watchUsers((u) => {
      S.users = u;
      if (S.view === 'settings' && S.settingsTab === 'users') render(true);
    }, onDataError);
  }
  readHash();
  go();
}

async function boot() {
  document.title = APP_TITLE;
  $$('.app-title').forEach((e) => (e.textContent = APP_TITLE));
  const useFirebase = firebaseConfig && firebaseConfig.apiKey && firebaseConfig.projectId;
  if (useFirebase) {
    const m = await import('./store-firebase.js');
    store = m.createFirebaseStore(firebaseConfig);
  } else {
    store = createLocalStore();
  }
  bindEvents();
  $('#btnLogin').onclick = async () => {
    $('#loginMsg').textContent = '';
    try {
      await store.signIn();
    } catch (e) {
      if (e && e.code !== 'auth/popup-closed-by-user') $('#loginMsg').textContent = '로그인 실패: ' + (e.message || e);
    }
  };
  $('#btnLogoutDenied').onclick = () => store.signOut();
  let started = false;
  store.onAuth((user) => {
    if (!user || user.denied) {
      if (started) location.reload();
      else showLogin(user);
      return;
    }
    if (started) return;
    started = true;
    startApp(user);
  });
}

boot().catch((e) => {
  console.error(e);
  $('#boot').textContent = '시작하지 못했습니다: ' + (e.message || e);
});
