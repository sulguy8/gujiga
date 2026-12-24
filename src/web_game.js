'use strict';

// 게임 화면 1단계 "적벽 군영" (지령 036 — 군주 결정 12/21 중책, 동결 예외: 보기 전용)
//
// 한 줄 요약: 기존 장부·스냅샷 숫자를 삼국지 전장 그림(HTML·CSS·Canvas 2D·인라인 SVG)으로
// 보여주는 '보기 전용' 화면이다 — 쓰기·주문·설정 변경 경로 0, 새 판단 로직 0.
//
// 동결 예외의 조건(지령 036):
//  - GET 전용(web.js 서버가 405로 강제), 주문·[실행] 버튼 없음.
//  - 매매·판단 모듈(gate·kis_adapter·guard·judge·scout·council 엔진)은 require하지 않는다
//    — 데이터는 장부(jsonl)·state·스냅샷 파일을 '읽기'만 한다(표면 테스트로 강제).
//  - 외부 CDN·폰트·URL 0(완전 오프라인). 외부 라이브러리 0(Canvas 2D·SVG만).
//  - 그림 파일은 assets/game/에 있으면 쓰고(화이트리스트 서빙), 없으면 인라인 SVG 대체.

const fs = require('node:fs');
const path = require('node:path');

const paths = require('./paths');
const state = require('./state');
const symbols = require('./symbols');
const { kstParts } = require('./kst');

const ASSET_DIR = path.join(__dirname, '..', 'assets', 'game');
const ASSET_NAME_RE = /^[\w가-힣-]+\.(png|jpg|jpeg|svg|webp)$/; // 경로 조작 차단

function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function won(n) {
  return typeof n === 'number' && Number.isFinite(n) ? Math.round(n).toLocaleString('en-US') : '정보 없음';
}
function num(n, d) {
  return typeof n === 'number' && Number.isFinite(n) ? n.toFixed(d == null ? 1 : d) : null;
}

// ---- 데이터 모으기(전부 기존 출처 — 읽기만) ----
function readLedger(dataDir, name, max) {
  const d = paths.ledgerDir(dataDir, name);
  if (!fs.existsSync(d)) return [];
  const out = [];
  for (const f of fs.readdirSync(d).sort()) {
    if (!f.endsWith('.jsonl')) continue;
    for (const line of fs.readFileSync(path.join(d, f), 'utf8').split('\n')) {
      if (line.trim()) out.push(JSON.parse(line));
    }
  }
  return max ? out.slice(-max) : out;
}

// 최신 스냅샷(당일 없으면 디렉터리의 마지막 파일 — 주말·장 전에도 지난 군의 날씨를 보여준다)
function latestSnapshot(dataDir) {
  const dir = path.join(dataDir, 'market_snapshot');
  if (!fs.existsSync(dir)) return null;
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort();
  if (files.length === 0) return null;
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, files[files.length - 1]), 'utf8'));
  } catch (e) {
    return null;
  }
}

function latestQuotes(dataDir) {
  const f = path.join(dataDir, 'market_cache', 'quotes_latest.json');
  if (!fs.existsSync(f)) return { quotes: {}, updated_at: null };
  try {
    const j = JSON.parse(fs.readFileSync(f, 'utf8'));
    return { quotes: j.quotes || {}, updated_at: j.updated_at || null };
  } catch (e) {
    return { quotes: {}, updated_at: null };
  }
}

function gather(opts) {
  const dataDir = paths.resolveDataDir(opts);
  const g = { sections: {} };
  const safe = (key, fn) => {
    try { g[key] = fn(); g.sections[key] = true; } catch (e) { g[key] = null; g.sections[key] = false; }
  };

  safe('snapshot', () => latestSnapshot(dataDir));
  safe('quotes', () => latestQuotes(dataDir));
  safe('positions', () => (state.read('positions', opts) || []).filter((p) => p.status === 'open'));
  safe('watchlist', () => state.read('watchlist', opts) || []);
  safe('band', () => state.read('kodex_band', opts));
  safe('account', () => {
    const rows = readLedger(dataDir, 'daily_account_snapshot');
    const real = rows.filter((r) => r.account_type === 'real');
    return real.length ? real[real.length - 1] : null;
  });
  safe('verdicts', () => {
    // council '장부' 파일 직접 읽기(엔진 require 금지 — 동결 조건 2)
    const f = path.join(dataDir, 'council', 'verdicts.jsonl');
    if (!fs.existsSync(f)) return [];
    const rows = fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const voteRows = rows.filter((r) => r.advisor && r.stance);
    if (voteRows.length === 0) return [];
    const lastDate = voteRows[voteRows.length - 1].date;
    return voteRows.filter((r) => r.date === lastDate);
  });
  safe('ranks', () => {
    const f = path.join(dataDir, 'council', 'ranks.json');
    return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : {};
  });
  safe('scout', () => readLedger(dataDir, 'scout_log').filter((r) => r.type === 'report').slice(-5).reverse());
  safe('chronicle', () => readLedger(dataDir, 'trade_result').slice(-8).reverse());
  safe('growth', () => {
    // 책사 성장(지령 041 D) — 모듈은 기록·집계 전용(판단·주문 경로 없음, 읽기 호출만)
    const growth = require('./advisor_growth');
    return growth.summary(opts);
  });
  safe('nations', () => {
    // 모의 세력전 순위 — nation 모듈은 집계(읽기 전용 재계산)만 쓴다(주문 경로 없음)
    const nation = require('./nation');
    const L = nation.computeLedger(opts).ledgers;
    return ['chok', 'wi', 'o'].map((n) => ({ nation: n, realized: L[n].realized_pnl }))
      .sort((a, b) => b.realized - a.realized);
  });
  safe('core', () => {
    // 4칸 구조 설정(지령 045) — core_plan은 설정·장부 모듈(판단·주문 경로 없음, 읽기만)
    const corePlan = require('./core_plan');
    return corePlan.config(opts);
  });
  return g;
}

// ---- 그림(assets/game 있으면 이미지, 없으면 인라인 SVG) ----
function assetExists(name) {
  return ASSET_NAME_RE.test(name) && fs.existsSync(path.join(ASSET_DIR, name));
}
function assetOrSvg(name, svg, cls, alt) {
  if (assetExists(name)) {
    return `<img class="${cls || ''}" src="/game/asset?f=${encodeURIComponent(name)}" alt="${esc(alt || name)}">`;
  }
  return svg;
}

const SVG = {
  castle: (color) => `<svg class="castle-svg" viewBox="0 0 64 48"><rect x="8" y="20" width="48" height="24" fill="${color}"/><rect x="4" y="14" width="10" height="30" fill="${color}"/><rect x="50" y="14" width="10" height="30" fill="${color}"/><rect x="26" y="8" width="12" height="36" fill="${color}"/><rect x="28" y="2" width="2" height="8" fill="#caa65a"/><path d="M30 3 L42 6 L30 9 Z" fill="#d6554a"/></svg>`,
  lantern: (on) => `<svg viewBox="0 0 24 34" class="lantern ${on ? 'on' : ''}"><line x1="12" y1="0" x2="12" y2="5" stroke="#9a855a"/><ellipse cx="12" cy="17" rx="9" ry="12" fill="${on ? '#ffb347' : '#3a3f4a'}" stroke="#9a855a"/><rect x="9" y="29" width="6" height="3" fill="#9a855a"/></svg>`,
  advisor: `<svg viewBox="0 0 40 40" class="adv-svg"><circle cx="20" cy="14" r="8" fill="#b9a27a"/><path d="M6 38 Q20 24 34 38 Z" fill="#6f5f45"/></svg>`,
  scroll: `<svg viewBox="0 0 28 20" class="ico"><rect x="4" y="3" width="20" height="14" rx="2" fill="#d8c9a3"/><circle cx="4" cy="10" r="3" fill="#9a855a"/><circle cx="24" cy="10" r="3" fill="#9a855a"/></svg>`,
  flagPole: (color) => `<svg viewBox="0 0 20 30" class="ico"><line x1="4" y1="2" x2="4" y2="28" stroke="#9a855a" stroke-width="2"/><path d="M5 3 L18 7 L5 11 Z" fill="${color}"/></svg>`,
};

const WEATHER_KO = { attack: '공격(맑음)', neutral: '중립(구름)', defense: '방어(비)' };
const STAGE_KO = { wait: '대기', s1: '1차', s2: '2차', s3: '3차', halt: '중단' };
const NATION_KO = { chok: '촉', wi: '위', o: '오' };
const NATION_COLOR = { chok: '#2f8f5b', wi: '#3b6fb6', o: '#c0453a' };
const STANCE_CLASS = { '출병': 'st-go', '관망': 'st-wait', '반대': 'st-no', '회군': 'st-back', '보유': 'st-hold' };

function stars(rate) {
  if (typeof rate !== 'number' || !Number.isFinite(rate)) return '미정';
  const n = Math.max(1, Math.min(5, Math.round(rate / 20)));
  return '★'.repeat(n) + '☆'.repeat(5 - n);
}

// ---- 렌더 ----
// query(선택): { all: '1' } — 접힌 관심 성 펼침(GET 쿼리, 보기 전용)
function renderGame(opts, query) {
  const g = gather(opts || {});
  const kstDate = kstParts((opts && opts.now) ? new Date(opts.now) : new Date()).date;
  // 애니메이션 데이터(지령 043): 기록된 사건 + 상시 상태 — 클라이언트는 이 JSON만 본다
  let gameData = { events: [], state: {}, assets: {} };
  try {
    gameData = {
      events: gatherEvents(g, opts || {}),
      state: gatherSceneState(g, opts || {}, kstDate),
      assets: {}, // 성·책사 그림 유무는 assetOrSvg가 HTML에 이미 반영 — 3D는 단색 도형
    };
  } catch (e) { /* 사건 수집 실패 — 애니 없이 화면 유지 */ }
  const now = (opts && opts.now) ? new Date(opts.now) : new Date();
  const { date, minutes } = kstParts(now);
  const inMarket = minutes >= 8 * 60 + 30 && minutes <= 15 * 60 + 40;
  const refreshSec = inMarket ? 60 : 300;

  const snap = g.snapshot;
  const weather = snap && snap.weather ? snap.weather : null;
  const signals = snap && Array.isArray(snap.signals) ? snap.signals : [];
  const onN = signals.filter((s) => s.on).length;
  const windy = onN >= 4;
  const quotes = (g.quotes && g.quotes.quotes) || {};

  // --- 하늘 + 등불 ---
  const lanterns = [1, 2, 3, 4, 5, 6].map((no) => {
    const s = signals.find((x) => x.no === no);
    const on = !!(s && s.on);
    return `<div class="lantern-slot${windy && on ? ' windy' : ''}" title="신호 ${no}${s ? ': ' + esc(s.basis) : ''}">${SVG.lantern(on)}<span class="lantern-no">${no}</span></div>`;
  }).join('');

  // --- 출병 중인 성 ---
  const posCards = (g.positions || []).map((p) => {
    const price = quotes[p.symbol] != null ? quotes[p.symbol] : null;
    const name = symbols.nameOf(p.symbol, opts) || p.name || p.symbol;
    const pnlPct = price != null && p.avg_price ? ((price / p.avg_price) - 1) * 100 : null;
    const wallPct = price != null && p.stop_price ? ((price / p.stop_price) - 1) * 100 : null;
    let prog = null;
    if (price != null && p.stop_price != null && p.target_price != null && p.target_price > p.stop_price) {
      prog = Math.max(0, Math.min(100, ((price - p.stop_price) / (p.target_price - p.stop_price)) * 100));
    }
    const dday = p.deadline && /^\d{4}-\d{2}-\d{2}$/.test(p.deadline)
      ? Math.round((new Date(`${p.deadline}T00:00:00`) - new Date(`${date}T00:00:00`)) / 864e5) : null;
    const tone = pnlPct == null ? 'flat' : pnlPct >= 0 ? 'gain' : 'loss';
    // 잔고 불일치 경고(지령 037 A3): 그림자 아침 대조가 켠 플래그 — 표시만, 자동 정정 없음
    const warn = p.balance_mismatch === true ? '<span class="badge badge-warn">잔고 불일치 - 정정 필요(자동 정정 없음)</span>' : '';
    // 장기 칸(지령 045 B1): 성벽·깃발·기한 없음 — 재난선(원금 -30% 선)만 표시(판정은 군주 몫)
    const isLong = p.slot === 'long';
    const slotBadge = isLong ? '<span class="badge badge-long">장기 칸</span>' : '';
    const wallRow = isLong
      ? `<div class="row">장기 칸 — 성벽·깃발·기한 없음 · 재난선 ${p.disaster_price != null ? won(p.disaster_price) : '미지정'}</div>`
      : `<div class="row">성벽 ${won(p.stop_price)}${wallPct != null ? ` (여유 ${num(wallPct)}%)` : ''} · 깃발 ${won(p.target_price)}${dday != null ? ` · 기한 D${dday >= 0 ? '-' + dday : '+' + (-dday)}` : ''}</div>`;
    return `<div class="card castle ${tone}">
      ${assetOrSvg(`castle_${p.symbol}.png`, SVG.castle(pnlPct == null ? '#6b7280' : pnlPct >= 0 ? '#2f8f5b' : '#c0453a'), 'castle-img', name)}
      <div class="castle-body">
        <div class="t">${esc(name)} <span class="sub">${esc(p.symbol)} · ${p.account_type === 'real' ? '실전' : '모의'} ${esc(String(p.qty))}주</span>${slotBadge}${warn}</div>
        <div class="row">현재 ${price != null ? won(price) : '시세 없음'} · 평단 ${won(p.avg_price)}${pnlPct != null ? ` · <b class="${tone}">${pnlPct >= 0 ? '+' : ''}${num(pnlPct)}%</b>` : ''}</div>
        ${wallRow}
        ${isLong ? '' : prog != null ? `<div class="bar"><i style="width:${num(prog, 0)}%"></i><span>깃발까지 ${num(prog, 0)}%</span></div>` : '<div class="row dim">진행 막대: 성벽·깃발·시세 필요</div>'}
      </div>
    </div>`;
  }).join('') || '<div class="empty">출병 중인 성 없음(전군 본진 대기)</div>';

  // --- 4칸 막대(지령 045 B3): 목표 대비 현재 — 장기/흐름/척후(실전 포지션 slot별 평가)·군량(최신 스냅샷 현금 근사) ---
  let slotsHtml = '';
  if (g.core && g.core.slots && typeof g.core.base_won === 'number') {
    const S = g.core.slots;
    const realOpen = (g.positions || []).filter((p) => p.account_type === 'real');
    const evalOf = (p) => p.qty * (quotes[p.symbol] != null ? quotes[p.symbol] : p.avg_price);
    const cur = {
      long: realOpen.filter((p) => p.slot === 'long').reduce((s, p) => s + evalOf(p), 0),
      flow: realOpen.filter((p) => p.slot !== 'long' && p.slot !== 'scout').reduce((s, p) => s + evalOf(p), 0),
      scout: realOpen.filter((p) => p.slot === 'scout').reduce((s, p) => s + evalOf(p), 0),
      cash: g.account && typeof g.account.start_cash === 'number' ? g.account.start_cash : null,
    };
    const rows = [['long', '장기'], ['flow', '흐름'], ['scout', '척후'], ['cash', '군량']].map(([k, label]) => {
      const goal = Math.round(g.core.base_won * (S[k] || 0) / 100);
      const c = cur[k];
      const pct = c != null && goal > 0 ? Math.max(0, Math.min(100, (c / goal) * 100)) : 0;
      return `<div class="srow"><span class="sl">${label} ${S[k] || 0}%</span><div class="sbar"><i style="width:${pct.toFixed(0)}%"></i></div><span class="sv">${c != null ? won(c) : '정보 없음'} / ${won(goal)}</span></div>`;
    }).join('');
    // 장기 칸 구성(지령 046 D): 두 종목(KODEX·미국S&P500) 구분 한 줄 — 보유 주수/목표 주수
    const lu = g.core.long_units || {};
    const longDetail = Object.keys(lu).length
      ? `<div class="row dim">장기 구성: ${Object.entries(lu).map(([sym, goalQty]) => {
        const heldQty = realOpen.filter((p) => p.slot === 'long' && p.symbol === sym).reduce((s, p) => s + p.qty, 0);
        return `${esc(symbols.nameOf(sym, opts) || sym)} ${heldQty}/${goalQty}주`;
      }).join(' · ')}</div>`
      : '';
    slotsHtml = `<div class="slots4"><h2>4칸 (목표 대비 현재)</h2>${rows}${longDetail}<div class="row dim">군량은 최신 스냅샷 현금 기준(근사) · 기준 원금 ${won(g.core.base_won)}원</div></div>`;
  }

  // --- 관심 성(안개) ---
  // 접기(지령 037 B3): 청산·탈락 성(status 'archived')은 기본 숨김 — '전체 보기'(?all=1)로 펼침.
  // 장부 삭제 아님(표시만). 미승인 후보(draft)는 '초안' 배지로 구분.
  const showAll = !!(query && query.all === '1');
  // 보유 중(출병) 성은 관심 성 목록에서 제외(지령 038 C2 — 중복 표시 혼동 방지)
  const openSyms = new Set((g.positions || []).map((p) => p.symbol));
  const wlAll = (g.watchlist || []).filter((w) => w.symbol && !openSyms.has(w.symbol));
  const wlVisible = showAll ? wlAll : wlAll.filter((w) => w.status !== 'archived');
  const archivedN = wlAll.length - wlAll.filter((w) => w.status !== 'archived').length;
  const watchCards = (showAll ? wlVisible : wlVisible.slice(0, 8)).map((w) => {
    const price = quotes[w.symbol] != null ? quotes[w.symbol] : null;
    const name = symbols.nameOf(w.symbol, opts) || w.name || w.symbol; // 코드만 나오던 문제(지령 038 C1): 사전 → 장부 name → 코드
    let low = w.entry_low; let high = w.entry_high;
    if (low == null && high == null && w.symbol === '069500' && g.band && g.band.low != null) {
      low = g.band.low; high = g.band.high; // KODEX 가격대는 kodex_band(기존 출처)
    }
    let distPct = null;
    if (price != null && high != null) distPct = ((price / high) - 1) * 100; // 상단까지 거리(+면 위)
    // 안개 농도: 가격대에서 멀수록 짙게(거리 0% = 안개 걷힘)
    const fog = distPct == null ? 0.75 : Math.max(0.08, Math.min(0.85, Math.abs(distPct) / 12));
    const badges = [
      w.draft ? '<span class="badge badge-draft">초안(미승인)</span>' : '',
      w.status === 'archived' ? '<span class="badge badge-arch">접힘(청산·탈락)</span>' : '',
    ].join('');
    return `<div class="card watch"><div class="fog" style="opacity:${fog.toFixed(2)}"></div>
      <div class="t">${esc(name)} <span class="sub">${esc(w.symbol)}</span>${badges}</div>
      <div class="row">${low != null && high != null ? `길목 ${won(low)}~${won(high)}` : '길목(가격대) 미지정'}</div>
      <div class="row">${price != null ? `현재 ${won(price)}` : '시세 없음'}${distPct != null ? ` · 상단까지 ${distPct >= 0 ? '+' : ''}${num(distPct)}%` : ''}</div>
    </div>`;
  }).join('') || '<div class="empty">관심 성 없음</div>';
  const watchFoot = archivedN > 0
    ? (showAll
      ? `<div class="row dim"><a href="/game">접힌 성 ${archivedN}개 숨기기</a></div>`
      : `<div class="row dim">접힌 성 ${archivedN}개(청산·탈락) · <a href="/game?all=1">전체 보기</a></div>`)
    : '';

  // --- 병력 막대(1만원 = 병사 1명 버림, 실전 계좌) ---
  // 출병은 '현재 open 포지션(투입 원가)' 기준(지령 038 C4): 아침 스냅샷의 현금만 쓰면
  // 장중 매수 뒤에도 출병 0명으로 보였다. 총병력은 아침 총평가(기준), 본진 = 총병력 - 출병.
  let troopsHtml = '<div class="empty">잔고 스냅샷 없음(정보 없음)</div>';
  if (g.account && typeof g.account.start_total_eval === 'number') {
    const total = g.account.start_total_eval;
    const out = (g.positions || []).filter((p) => p.account_type === 'real')
      .reduce((s, p) => s + (typeof p.avg_price === 'number' && typeof p.qty === 'number' ? p.avg_price * p.qty : 0), 0);
    const home = Math.max(0, total - out);
    const men = (v) => Math.floor(v / 10000); // 병법서 규칙: 1만원당 1명 '버림'(전 모듈 floor 통일 — 군사 지적 036)
    const pctOut = total > 0 ? Math.min(100, (out / total) * 100) : 0;
    troopsHtml = `
      <div class="row">총병력 ${men(total)}명 (${won(total)}원 — ${esc(g.account.snapshot_date || '')} 아침 총평가 기준)</div>
      <div class="troopbar"><i class="out" style="width:${pctOut.toFixed(1)}%"></i></div>
      <div class="row"><span class="chip chip-out"></span>출병 ${men(out)}명(현 보유 투입 원가) · <span class="chip chip-home"></span>본진 ${men(home)}명</div>`;
  }

  // --- 책사 원탁 ---
  // 정식 13인 전원 표시(지령 038 C3): 표결·채점이 아직 없는 책사(허유·여몽 등)도 자리는 보인다.
  // 명부는 표시용 상수 — 판단 모듈(council.js) require 금지(동결 조건) 때문에 복사해 둔다.
  // council.js 명부가 바뀌면 여기도 맞출 것(승격·강등은 분기 회의 결정이라 잦지 않음).
  const FULL_13 = ['곽가', '노숙', '순욱', '법정', '육손', '장송', '가후', '사마의', '서서', '장료', '허유', '주유', '여몽'];
  // 견습 명단(지령 045): config/strategist.json apprentices — 설정 파일 '읽기'만(판단 모듈 require 아님)
  let apprentices = [];
  const apprenticeRole = {};
  try {
    const sj = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'strategist.json'), 'utf8'));
    if (Array.isArray(sj.apprentices)) {
      for (const a of sj.apprentices) {
        const nm = a && typeof a === 'object' ? a.name : a;
        if (typeof nm === 'string' && nm) { apprentices.push(nm); if (a && a.role) apprenticeRole[nm] = a.role; }
      }
    }
  } catch (e) { /* 설정 없음 — 견습 없음 */ }
  const ranks = g.ranks || {};
  const verdicts = g.verdicts || [];
  const vDate = verdicts.length ? verdicts[0].date : null;
  const advisorsAll = [...new Set([...FULL_13, ...apprentices, ...Object.keys(ranks), ...verdicts.map((v) => v.advisor)])]
    .filter((a) => a !== '제갈량');
  const synth = verdicts.find((v) => v.advisor === '제갈량');
  const gro = (g.growth && g.growth.byAdvisor) || {};
  const lessonsAll = (g.growth && g.growth.lessons) || [];
  const lessonsOf = (a) => lessonsAll.filter((l) => l.advisor === a && l.status !== 'discarded');
  // 좌석 반지름(지령 044 A3 — game_scenes.seatRadius와 동일 스캔): 좌석 '사각형'(이름표·배지
  // 포함)이 전 쌍에서 교차 0이 될 때까지 반지름 증가. 높이는 실측 84.7px(폰트 렌더링)라
  // 여유 86으로 스캔(서브픽셀 겹침 방지). 13인 기준 r=219 → 판 548px.
  const SEAT_W = 72;
  const SEAT_H = 86;
  const nSeat = Math.max(advisorsAll.length, 2);
  const seatPos = (r) => Array.from({ length: nSeat }, (_, i) => {
    const a = (2 * Math.PI / nSeat) * i - Math.PI / 2;
    return { x: Math.cos(a) * r, y: Math.sin(a) * r };
  });
  const overlap = (ps) => ps.some((p, i) => ps.some((q, j) => j > i && Math.abs(p.x - q.x) < SEAT_W && Math.abs(p.y - q.y) < SEAT_H));
  let seatR = 150;
  while (seatR < 400 && overlap(seatPos(seatR))) seatR++;
  const tableSize = seatR * 2 + 110;
  const seats = advisorsAll.map((a, i) => {
    const v = verdicts.find((x) => x.advisor === a);
    const r = ranks[a] || {};
    const st = v ? v.stance : null;
    const cls = STANCE_CLASS[st] || 'st-none';
    const angle = (360 / Math.max(advisorsAll.length, 1)) * i - 90;
    // 성장 표시(지령 041 D): 경험치(채점 수)·교훈 수, 심사 대기 교훈은 표식
    const exp = typeof r.total_judged === 'number' ? r.total_judged : 0;
    const les = lessonsOf(a);
    const reviewWait = les.some((l) => l.status === 'review_wait');
    const isApp = apprentices.includes(a); // 견습(지령 045) — 표결 가중 0, 배지 표시
    return `<div class="seat" style="--a:${angle}deg; --r:${seatR}px" title="${esc(a)}${isApp ? `(견습${apprenticeRole[a] ? ' — ' + esc(apprenticeRole[a]) : ''})` : ''}${v ? ' — ' + esc(v.stance) + (v.rationale ? ': ' + esc(String(v.rationale).slice(0, 80)) : '') : ''}">
      ${assetOrSvg(`advisor_${a}.png`, SVG.advisor, 'adv-img', a)}
      <div class="adv-name">${esc(a)}${isApp ? '<span class="badge-app">견습</span>' : ''}${reviewWait ? '<span class="dot-review" title="심사 대기 교훈 있음"></span>' : ''}</div>
      <div class="adv-stars" title="최근 10건 적중률 기반">${stars(r.recent10_hit_rate != null ? r.recent10_hit_rate : r.hit_rate)}</div>
      <div class="adv-exp" title="경험치(채점 수) · 적중률 · 교훈 수">경험 ${exp}${r.hit_rate != null ? ` · ${num(r.hit_rate, 0)}%` : ''}${les.length ? ` · 교훈 ${les.length}` : ''}</div>
      ${st ? `<div class="bubble ${cls}">${esc(st)}</div>` : '<div class="bubble st-none">-</div>'}
    </div>`;
  }).join('');

  // 책사 성장 펼침 목록(지령 041 D — 읽기 전용, <details>라 스크립트·입력 요소 0)
  const KO_STATUS = { candidate: '후보', review_wait: '심사 대기', trial: '시험 중', applied: '반영', discarded: '폐기' };
  const growthHtml = advisorsAll.map((a) => {
    const les = lessonsOf(a);
    const info = gro[a];
    if (!les.length && (!info || info.cases === 0)) return '';
    const lessonRows = les.map((l) =>
      `<li><span class="badge badge-${l.status === 'review_wait' ? 'warn' : l.status === 'trial' ? 'draft' : 'arch'}">${KO_STATUS[l.status] || l.status}</span> ${esc(l.text)} <span class="dim">(반복 ${l.count})</span></li>`).join('');
    const missRows = ((info && info.recentMiss) || []).map((m) =>
      `<li class="dim">${esc(m.date)} ${esc(m.ticker || '시장')} ${esc(m.stance)} → ${m.rel_return != null ? (m.rel_return >= 0 ? '+' : '') + m.rel_return + '%p' : '?'} · 원인 ${esc(m.cause)}</li>`).join('');
    return `<details class="growth-adv"><summary>${esc(a)} — 사례 ${info ? info.cases : 0}건(재료 ${info ? info['재료'] : 0} · 해석 ${info ? info['해석'] : 0} · 운 ${info ? info['운'] : 0} · 미분류 ${info ? info['미분류'] : 0}) · 교훈 ${les.length}</summary>
      ${lessonRows ? `<div class="row">교훈 장부</div><ul class="scroll-list">${lessonRows}</ul>` : ''}
      ${missRows ? `<div class="row">최근 오판 3건</div><ul class="scroll-list">${missRows}</ul>` : ''}
    </details>`;
  }).join('') || '<div class="empty">성장 기록 없음(채점 적립 후 생성)</div>';
  const councilHtml = (verdicts.length || Object.keys(ranks).length)
    ? `<div class="table-round" style="width:${tableSize}px;height:${tableSize}px">${seats}<div class="table-center">${assetOrSvg('advisor_제갈량.png', SVG.advisor, 'adv-img', '제갈량')}<div class="adv-name">제갈량</div>${vDate ? esc(vDate) + ' 표결' : '표결 없음'}${synth ? `<br><b>종합: ${esc(synth.stance)}</b>` : ''}</div></div>`
    : '<div class="empty">책사단 기록 없음</div>';

  // --- 척후 두루마리 ---
  const condKo = { stop_approach: '성벽 접근', target_hit: '깃발 도달', kodex_proximity: 'KODEX 근접', alert_lost: '정찰 두절' };
  const scoutHtml = (g.scout || []).map((r) => {
    const name = r.symbol ? (symbols.nameOf(r.symbol, opts) || r.symbol) : '';
    return `<li><span class="d">${esc(r.date || '')}</span> ${esc(name)} ${esc(condKo[r.condition] || r.condition || '')}${r.price != null ? ` @ ${won(r.price)}` : ''}</li>`;
  }).join('') || '<li class="dim">최근 척후 보고 없음</li>';

  // --- 전투 연대기(다시 보기: 클라이언트 재생만 — 서버 쓰기 0, button 태그 금지 유지) ---
  const chronHtml = (g.chronicle || []).map((t) => {
    const name = symbols.nameOf(t.symbol, opts) || t.symbol;
    const win = typeof t.pnl === 'number' && t.pnl > 0;
    const evId = `${win ? 'victory' : 'retreat'}:${t.close_key || t.id}`;
    return `<li class="${win ? 'gain' : 'loss'}"><span class="d">${esc(t.trade_date || t.date || '')}</span> ${esc(name)} ${win ? '승전' : '회군'} ${typeof t.pnl === 'number' ? (t.pnl >= 0 ? '+' : '') + won(t.pnl) + '원' : ''} <span class="replay" data-replay="${esc(evId)}" role="link" tabindex="0">[다시 보기]</span></li>`;
  }).join('') || '<li class="dim">기록 없음</li>';

  // --- 삼국 깃발 ---
  const nationsHtml = (g.nations || []).map((n, i) =>
    `<div class="nation-flag">${SVG.flagPole(NATION_COLOR[n.nation])}<div><b>${i + 1}위 ${NATION_KO[n.nation]}</b><br>실현 ${n.realized >= 0 ? '+' : ''}${won(n.realized)}원</div></div>`
  ).join('') || '<div class="empty">세력전 집계 없음</div>';

  const weatherLabel = weather ? (WEATHER_KO[weather] || weather) : '정보 없음';
  const skyClass = weather === 'attack' ? 'sky-clear' : weather === 'neutral' ? 'sky-cloud' : weather === 'defense' ? 'sky-rain' : 'sky-none';

  return `<!doctype html><html lang="ko"><head><meta charset="utf-8">
<meta http-equiv="refresh" content="${refreshSec}">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>적벽 군영</title>
<style>
:root{--bg:#141a24;--panel:#1d2634;--line:#2d3a4e;--ink:#e8e2d2;--dim:#8d99ad;--gold:#caa65a;--green:#3fae73;--red:#d6554a}
*{box-sizing:border-box;margin:0;padding:0}
body{background:var(--bg);color:var(--ink);font-family:'Malgun Gothic','맑은 고딕',sans-serif;min-width:1280px}
a{color:var(--gold)}
.sky{position:relative;height:190px;overflow:hidden;border-bottom:2px solid var(--line)}
/* 천시별 하늘(지령 044 B1 — 완전 검정 금지): 공격=맑은 낮, 중립=흐림, 방어=어두운 비구름 */
.sky-clear{background:linear-gradient(#7db3e8 0%,#a8c8e8 45%,#c9b98a 100%)}
.sky-cloud{background:linear-gradient(#5a6a80 0%,#78869a 55%,#8d99ad 100%)}
.sky-rain{background:linear-gradient(#2e3a4e 0%,#3a4860 55%,#46546a 100%)}
.sky-none{background:linear-gradient(#3a4458,#4a5468)}
.sky{height:50vh;min-height:420px}
#fx{position:absolute;inset:0;width:100%;height:100%}
#stage3d{position:absolute;inset:0;width:100%;height:100%;display:none}
.mode-3d #stage3d{display:block}
.mode-3d #fx{display:none}
.hud{margin-top:6px;font-size:12px}
.toggle,.replay{color:var(--gold);cursor:pointer;user-select:none}
.replay{font-size:11px;margin-left:6px}
/* 사건 두루마리(지령 044 A2): 제목 글자를 덮지 않게 지도 영역 '오른쪽 아래' 고정 + 반투명 */
#banner{position:absolute;right:18px;bottom:14px;left:auto;top:auto;z-index:5;pointer-events:none;text-align:right;max-width:46%}
.banner-card{background:rgba(20,16,10,0.72);border:2px solid var(--gold);border-radius:10px;padding:12px 20px;color:var(--ink);font-size:18px;letter-spacing:2px;box-shadow:0 0 30px rgba(202,166,90,0.3);animation:bannerIn .5s ease-out;display:inline-block;text-align:left}
.banner-sub{font-size:13px;color:var(--dim);letter-spacing:1px;margin-top:6px}
@keyframes bannerIn{from{opacity:0;transform:scale(.8)}to{opacity:1;transform:scale(1)}}
.card.alert-wall{animation:wallPulse 1.2s ease-in-out infinite;border-color:#8a3a33}
@keyframes wallPulse{0%,100%{box-shadow:0 0 0 rgba(214,85,74,0)}50%{box-shadow:0 0 14px rgba(214,85,74,.8)}}
.card.alert-flag{border-color:var(--gold);box-shadow:0 0 12px rgba(202,166,90,.5)}
.card.fog-lifting .fog{transition:opacity 6s ease-out;opacity:0.05 !important}
@media (prefers-reduced-motion: reduce){.windy .lantern{animation:none}.banner-card{animation:none}}
.sky-inner{position:relative;z-index:2;display:flex;align-items:center;justify-content:space-between;height:100%;padding:0 32px}
h1{font-size:26px;letter-spacing:4px;color:var(--gold);text-shadow:0 1px 6px rgba(0,0,0,.65)}
.sub-h{color:#e8e2d2;font-size:13px;margin-top:6px;text-shadow:0 1px 4px rgba(0,0,0,.6)}
.hud .toggle{text-shadow:0 1px 4px rgba(0,0,0,.6)}
.wind-note{text-shadow:0 1px 4px rgba(0,0,0,.6)}
.lanterns{display:flex;gap:14px}
.lantern-slot{position:relative;width:44px;text-align:center}
.lantern{width:36px;height:52px}
.lantern.on ellipse{filter:drop-shadow(0 0 6px #ffb347)}
.lantern-no{font-size:11px;color:var(--dim)}
.windy .lantern{animation:sway 1.6s ease-in-out infinite}
@keyframes sway{0%,100%{transform:rotate(-7deg)}50%{transform:rotate(7deg)}}
.wind-note{color:var(--gold);font-size:13px;margin-top:4px}
main{display:grid;grid-template-columns:2fr 1.4fr 1.2fr;gap:14px;padding:14px 18px;align-items:start}
.panel{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:12px 14px}
.panel h2{font-size:15px;color:var(--gold);border-bottom:1px solid var(--line);padding-bottom:6px;margin-bottom:10px;letter-spacing:2px}
.card{position:relative;border:1px solid var(--line);border-radius:8px;padding:10px;margin-bottom:10px;background:#19212d;display:flex;gap:10px;overflow:hidden}
.card .t{font-size:15px;font-weight:700}
.card .sub{color:var(--dim);font-weight:400;font-size:12px}
.row{font-size:13px;margin-top:4px}
.dim{color:var(--dim)}
.gain{color:var(--green)} .loss{color:var(--red)} b.gain{color:var(--green)} b.loss{color:var(--red)}
.castle-svg,.castle-img{width:64px;height:48px;flex:none}
.bar{position:relative;height:16px;background:#101722;border-radius:8px;margin-top:6px;overflow:hidden}
.bar i{position:absolute;left:0;top:0;bottom:0;background:linear-gradient(90deg,#3f6f4e,#caa65a)}
.bar span{position:relative;font-size:11px;padding-left:8px;line-height:16px;color:#fff}
.watch .fog{position:absolute;inset:0;background:#cfd6df;pointer-events:none}
.empty{color:var(--dim);font-size:13px;padding:8px 2px}
.troopbar{height:20px;background:#2f8f5b;border-radius:10px;overflow:hidden;margin:8px 0}
.troopbar .out{display:block;height:100%;background:var(--red)}
.chip{display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:4px}
.chip-out{background:var(--red)} .chip-home{background:#2f8f5b}
.badge{font-size:10px;border-radius:6px;padding:1px 6px;margin-left:6px;vertical-align:middle}
.badge-warn{background:#5a2420;color:#ffb0a8;border:1px solid #8a3a33}
.badge-draft{background:#4d3a1d;color:#e8c377}
.badge-long{background:#1d3a4d;color:#8fc8ee;border:1px solid #2e5a78}
.badge-app{display:inline-block;margin-left:3px;padding:0 3px;font-size:8px;line-height:12px;border-radius:3px;background:#3d3a24;color:#d8c87a;border:1px solid #5a5433;vertical-align:1px}
.slots4{margin-bottom:12px}
.slots4 .srow{display:flex;align-items:center;gap:8px;margin:4px 0;font-size:12px}
.slots4 .sl{width:72px;color:#cbbfa5}
.slots4 .sbar{flex:1;height:12px;background:#101722;border-radius:6px;overflow:hidden}
.slots4 .sbar i{display:block;height:100%;background:linear-gradient(90deg,#3a6c4f,#caa65a);border-radius:6px}
.slots4 .sv{min-width:150px;text-align:right;color:#9aa4b2;font-variant-numeric:tabular-nums}
.badge-arch{background:#2a3140;color:#8d99ad}
.table-round{position:relative;width:548px;height:548px;margin:6px auto;max-width:100%}
.table-center{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);text-align:center;font-size:12px;color:var(--dim);width:120px}
.seat{position:absolute;left:50%;top:50%;width:72px;margin-left:-36px;margin-top:-42px;text-align:center;transform:rotate(var(--a)) translate(var(--r,219px)) rotate(calc(-1 * var(--a)))}
.adv-svg,.adv-img{width:30px;height:30px;border-radius:50%}
.adv-name{font-size:11px;line-height:1.1;white-space:nowrap}
.adv-stars{font-size:8px;color:var(--gold);line-height:1.1}
.adv-exp{font-size:8px;color:var(--dim);line-height:1.1;white-space:nowrap}
.dot-review{display:inline-block;width:6px;height:6px;border-radius:50%;background:#e8a33d;margin-left:3px;vertical-align:middle}
details.growth-adv{border:1px solid var(--line);border-radius:8px;margin-bottom:6px;padding:6px 10px;background:#19212d}
details.growth-adv summary{cursor:pointer;font-size:13px}
.bubble{font-size:10px;border-radius:8px;padding:1px 5px;margin-top:2px;display:inline-block}
.st-go{background:#214d33;color:#7fe0a8}.st-wait{background:#333b47;color:#aeb8c6}.st-no{background:#4d2222;color:#f0978e}.st-back{background:#4d3a1d;color:#e8c377}.st-hold{background:#1d3a4d;color:#7fc4e8}.st-none{background:#242b36;color:#667086}
ul.scroll-list,ul.chron{list-style:none}
ul.scroll-list li,ul.chron li{font-size:13px;padding:5px 2px;border-bottom:1px dashed var(--line)}
.d{color:var(--dim);font-size:11px;margin-right:6px}
.nation-flag{display:flex;align-items:center;gap:8px;font-size:13px;margin-bottom:8px}
.ico{width:24px;height:28px}
footer{color:var(--dim);font-size:12px;padding:8px 18px 16px}
@media (max-width:1500px){main{grid-template-columns:1.6fr 1.3fr}.col3{grid-column:span 2}}
</style></head><body>
<div class="sky ${skyClass}" id="sky"><canvas id="fx"></canvas><canvas id="stage3d"></canvas>
  <div class="sky-inner">
    <div><h1>적벽 군영</h1><div class="sub-h">${esc(date)} · 천시 ${esc(weatherLabel)} · 재진입 ${snap ? `${onN}/6(${esc(STAGE_KO[snap.stage] || snap.stage || '')})` : '정보 없음'} · gujiga 판정 · 보기 전용(주문 없음)</div>
    ${windy ? '<div class="wind-note">동남풍이 분다 - 등불 4개 이상</div>' : ''}
    <div class="hud"><span class="toggle" id="toggle-3d" role="link" tabindex="0">[3D/2D]</span> <span class="toggle" id="toggle-sound" role="link" tabindex="0">[소리: 꺼짐]</span></div></div>
    <div><div class="lanterns">${lanterns}</div></div>
  </div>
  <div id="banner"></div>
</div>
<main>
  <section class="panel">${slotsHtml}<h2>출병 중인 성</h2>${posCards}
    <h2 style="margin-top:14px">관심 성 (안개)</h2>${watchCards}${watchFoot}</section>
  <section class="panel"><h2>책사 원탁</h2>${councilHtml}
    <h2 style="margin-top:14px">책사 성장</h2>${growthHtml}
    <h2 style="margin-top:14px">병력</h2>${troopsHtml}</section>
  <section class="panel col3"><h2>척후 소식</h2><ul class="scroll-list">${scoutHtml}</ul>
    <h2 style="margin-top:14px">전투 연대기</h2><ul class="chron">${chronHtml}</ul>
    <h2 style="margin-top:14px">큰 사건 기록</h2><ul class="scroll-list">${(gameData.events || []).slice(-8).reverse().map((e) => {
      const KO_EV = { enter: '입성', victory: '승전', retreat: '회군', levelup: '괄목상대' };
      return `<li><span class="d">${esc(e.date || '')}</span> ${esc(KO_EV[e.type] || e.type)} ${esc(e.name || e.advisor || '')} <span class="replay" data-replay="${esc(e.id)}" role="link" tabindex="0">[다시 보기]</span></li>`;
    }).join('') || '<li class="dim">기록 없음</li>'}</ul>
    <h2 style="margin-top:14px">위·촉·오 (모의 세력전)</h2>${nationsHtml}</section>
</main>
<footer>숫자는 장부·스냅샷 그대로(새 판단 없음) · 자동 새로고침 ${refreshSec}초 · <a href="/">군영 현황판으로</a> · three.js 0.160.0(로컬 vendoring, MIT)</footer>
<script>window.GAME_DATA = ${JSON.stringify(gameData).replace(/</g, '\\u003c')};</script>
<script type="module" src="/game/app.js"></script>
<script>
(function(){
  var c=document.getElementById('fx');if(!c)return;var x=c.getContext('2d');
  function fit(){c.width=c.clientWidth;c.height=c.clientHeight}fit();window.addEventListener('resize',fit);
  var mode=document.querySelector('.sky').className.indexOf('sky-rain')>=0?'rain':document.querySelector('.sky').className.indexOf('sky-cloud')>=0?'cloud':document.querySelector('.sky').className.indexOf('sky-clear')>=0?'clear':'none';
  var P=[];
  if(mode==='rain'){for(var i=0;i<140;i++)P.push({x:Math.random(),y:Math.random(),v:0.6+Math.random()});}
  if(mode==='cloud'){for(var j=0;j<6;j++)P.push({x:Math.random(),y:0.12+Math.random()*0.5,v:0.02+Math.random()*0.04,r:30+Math.random()*50});}
  function tick(){
    x.clearRect(0,0,c.width,c.height);
    if(mode==='rain'){x.strokeStyle='rgba(160,190,230,0.45)';x.lineWidth=1;
      for(var i=0;i<P.length;i++){var p=P[i];x.beginPath();x.moveTo(p.x*c.width,p.y*c.height);x.lineTo(p.x*c.width-3,p.y*c.height+12);x.stroke();p.y+=p.v/40;p.x-=0.0006;if(p.y>1){p.y=-0.05;p.x=Math.random();}}}
    else if(mode==='cloud'){x.fillStyle='rgba(190,200,215,0.14)';
      for(var k=0;k<P.length;k++){var q=P[k];x.beginPath();x.ellipse(q.x*c.width,q.y*c.height,q.r*2.2,q.r,0,0,6.3);x.fill();q.x+=q.v/100;if(q.x>1.15)q.x=-0.15;}}
    else if(mode==='clear'){x.fillStyle='rgba(255,200,90,0.9)';x.beginPath();x.arc(c.width*0.82,34,20,0,6.3);x.fill();
      x.strokeStyle='rgba(255,200,90,0.35)';for(var a=0;a<12;a++){var t=a/12*6.283;x.beginPath();x.moveTo(c.width*0.82+Math.cos(t)*26,34+Math.sin(t)*26);x.lineTo(c.width*0.82+Math.cos(t)*34,34+Math.sin(t)*34);x.stroke();}}
    requestAnimationFrame(tick);
  }
  tick();
})();
</script>
</body></html>`;
}

// ---- 애니메이션 사건·상태(지령 043) — 전부 장부에 '기록된 사건'만(새 지표·판단 0) ----
// 큰 사건(한 번만 재생 — seen은 브라우저 localStorage, 서버 쓰기 없음): 입성·승전·회군·레벨업.
// id는 장부 키(주문번호·close_key·날짜)로 고정 — 재방문에도 같은 id.
function gatherEvents(g, opts) {
  const dataDir = paths.resolveDataDir(opts);
  const events = [];
  const nameOf = (sym) => symbols.nameOf(sym, opts) || sym;
  // 1 입성: 실전 매수 체결(order_log filled — 같은 주문 중복 행은 1건).
  // id에 날짜 포함: KIS 주문번호는 '일 단위 채번'이라 다른 날 같은 번호가 가능(037 dedupe와 같은 논점)
  // — 번호만 쓰면 새 입성이 '본 사건'으로 오인돼 재생이 삼켜진다.
  const seenOd = new Set();
  for (const r of readLedger(dataDir, 'order_log')) {
    if (r.account_type !== 'real' || r.side !== 'buy' || !['filled', 'partial'].includes(r.status)) continue;
    const day = String(r.created_at || '').slice(0, 10);
    const key = `${day}|${r.broker_order_no}`;
    if (!r.broker_order_no || seenOd.has(key)) continue;
    seenOd.add(key);
    events.push({ id: `enter:${day}:${r.broker_order_no}`, type: 'enter', date: day, symbol: r.symbol, name: nameOf(r.symbol), qty: r.qty, price: r.price });
  }
  // 2 승전 / 3 회군: trade_result(이익=승전, 손실·0=회군)
  for (const t of readLedger(dataDir, 'trade_result')) {
    const key = t.close_key || t.id;
    const base = { date: t.trade_date || t.date, symbol: t.symbol, name: nameOf(t.symbol), pnl: t.pnl, account: t.account_type };
    if (typeof t.pnl === 'number' && t.pnl > 0) events.push(Object.assign({ id: `victory:${key}`, type: 'victory' }, base));
    else events.push(Object.assign({ id: `retreat:${key}`, type: 'retreat' }, base));
  }
  // 9 레벨업: 관직 승격(ranks history) 또는 교훈 '반영'(지령 041 장부)
  for (const [adv, r] of Object.entries(g.ranks || {})) {
    for (const h of r.history || []) {
      if (h.to && h.from && h.reason && /승진/.test(h.reason)) {
        events.push({ id: `levelup:${adv}:${h.at}`, type: 'levelup', date: String(h.at).slice(0, 10), advisor: adv, detail: h.reason });
      }
    }
  }
  try {
    const growthMod = require('./advisor_growth');
    for (const l of growthMod.readLessons(opts).items) {
      if (l.status === 'applied') events.push({ id: `levelup:lesson:${l.id}`, type: 'levelup', date: String(l.updated_at || '').slice(0, 10), advisor: l.advisor, detail: `교훈 반영: ${l.text}` });
    }
  } catch (e) { /* 성장 장부 없음 — 생략 */ }
  events.sort((a, b) => String(a.date).localeCompare(String(b.date)));
  return events;
}

function readLedger(dataDir, name) {
  return readLedgerCached(dataDir, name);
}
function readLedgerCached(dataDir, name) {
  const d = paths.ledgerDir(dataDir, name);
  if (!fs.existsSync(d)) return [];
  const out = [];
  for (const f of fs.readdirSync(d).sort()) {
    if (!f.endsWith('.jsonl')) continue;
    for (const line of fs.readFileSync(path.join(d, f), 'utf8').split('\n')) {
      if (line.trim()) out.push(JSON.parse(line));
    }
  }
  return out;
}

// 상시 장면 상태(서버 계산 — 장부 값 그대로): 성벽/깃발 근접 %, 안개 근접, 동남풍, 척후·회의 여부
function gatherSceneState(g, opts, date) {
  const quotes = (g.quotes && g.quotes.quotes) || {};
  const open = (g.positions || []).map((p) => {
    const price = quotes[p.symbol] != null ? quotes[p.symbol] : null;
    return {
      symbol: p.symbol, name: symbols.nameOf(p.symbol, opts) || p.name || p.symbol,
      price, stop: p.stop_price != null ? p.stop_price : null, target: p.target_price != null ? p.target_price : null,
      wallNearPct: price != null && p.stop_price ? Math.round(((price / p.stop_price) - 1) * 1000) / 10 : null,
      flagNearPct: price != null && p.target_price ? Math.round(((p.target_price / price) - 1) * 1000) / 10 : null,
    };
  });
  const openSyms = new Set(open.map((p) => p.symbol));
  const watch = (g.watchlist || []).filter((w) => w.symbol && w.status !== 'archived' && !openSyms.has(w.symbol)).map((w) => {
    const price = quotes[w.symbol] != null ? quotes[w.symbol] : null;
    return {
      symbol: w.symbol, name: symbols.nameOf(w.symbol, opts) || w.name || w.symbol,
      price, // 3D 이름표(종목명·현재가 — 지령 044 B2)
      fogNearPct: price != null && w.entry_high != null ? Math.round(((price / w.entry_high) - 1) * 1000) / 10 : null,
    };
  });
  const signals = (g.snapshot && g.snapshot.signals) || [];
  const onN = signals.filter((s) => s.on).length;
  const verdicts = g.verdicts || [];
  return {
    weather: (g.snapshot && g.snapshot.weather) || null,
    signalsOn: onN, windy: onN >= 4,
    open, watch,
    scoutNew: (g.scout || []).some((r) => r.date === date),
    councilToday: verdicts.length > 0 && verdicts[0].date === date,
    tradingDay: true, // 평일 여부는 서버 날짜 기준 근사 — 개장 장면은 클라 시각 09:00~09:05 조건이 주
  };
}

// assets/game 정적 서빙(화이트리스트 이름만 — 경로 조작 차단, 없으면 404)
function serveAsset(query, res) {
  const name = String(query.get('f') || '');
  if (!ASSET_NAME_RE.test(name)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404');
    return;
  }
  const f = path.join(ASSET_DIR, name);
  if (!fs.existsSync(f)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404');
    return;
  }
  const ext = name.split('.').pop().toLowerCase();
  const mime = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', svg: 'image/svg+xml', webp: 'image/webp' }[ext];
  // nosniff: SVG 직접 탐색 시 스크립트 실행 면 줄이기(localhost 전용이지만 — 군사 권고 036)
  res.writeHead(200, { 'Content-Type': mime, 'X-Content-Type-Options': 'nosniff' });
  res.end(fs.readFileSync(f));
}

module.exports = { renderGame, serveAsset, gather };
