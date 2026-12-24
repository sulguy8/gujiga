'use strict';

// 코어(핵심 보유) 계획 (지령 027 C — 12/10 분기 회의 결정 즉시 반영 준비)
//
// 한 줄 요약: 분기 회의에서 '핵심 보유 방식'이 정해지면 config/core.json 값만 바꿔
// 군의 계책에 코어 몫 줄이 별도로 나오게 한다. 기본 off(줄 없음).
//
// mode: off(없음) / hold(그냥 보유) / mix(보유+신호등 혼합 — mix_ratio는 보유 몫 %)
//       / signal(신호등 4/6 충족일만 보유). 근거: 지령 026 B1 백테스트(bundle.json core 표).
// 분리 원칙(지령 027 C2): 코어 출사표는 기존 신호등 출사표와 장부·채점을 분리 —
// order_draft에 core:true 표시, 기록은 core_ledger(채점·논공과 무관). 실제 출사표
// 생성 배선은 발효(mode 설정) 후 다음 지령 — 지금은 계책 표시·설정·장부 API까지.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const ledger = require('./ledger');
const state = require('./state'); // long_shadow 기록(지령 046 B)

const CONFIG_PATH = path.join(__dirname, '..', 'config', 'core.json');
const DEFAULTS = { mode: 'off', mix_ratio: 50, budget_won: 0 };

function config(opts) {
  let cfg = opts && opts.coreConfig;
  if (!cfg) {
    try { cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); } catch (e) { cfg = {}; }
  }
  const c = Object.assign({}, DEFAULTS, cfg);
  // 4칸 구조(지령 045 — 군주 결정 12/24): slots(목표 비중 %)가 있으면 장기 몫 예산을
  // base_won×long%로 파생한다(명시 budget_won이 없을 때). 기존 budget_won 설정과 하위 호환.
  if (c.slots && typeof c.slots.long === 'number' && typeof c.base_won === 'number' && !(cfg.budget_won > 0)) {
    c.budget_won = Math.round(c.base_won * c.slots.long / 100);
  }
  return c;
}

const won = (n) => Number(n || 0).toLocaleString('ko-KR');

// 군의 계책 줄. signalsOn: 오늘 켜진 신호 수(0~6). mode off면 null(줄 없음).
function adviceLine(signalsOn, opts) {
  const c = config(opts);
  if (c.mode === 'off') return null;
  const sigAction = signalsOn >= 4 ? '보유' : '현금 대기';
  let body;
  if (c.mode === 'hold') body = '코어(그냥 보유): 전량 보유 유지';
  else if (c.mode === 'signal') body = `코어(신호등만): 신호 ${signalsOn}/6 → ${sigAction}`;
  else if (c.mode === 'mix') body = `코어(혼합 ${c.mix_ratio}/${100 - c.mix_ratio}): 보유 몫 유지 · 신호등 몫 신호 ${signalsOn}/6 → ${sigAction}`;
  else return null; // 알 수 없는 mode — 줄 생략(보수)
  return `${body} - 예산 ${won(c.budget_won)}원 (코어 몫 - 신호등 출사표와 장부·채점 분리)`;
}

// 코어 장부(분리 원칙) — 발효 후 출사표·체결 기록용 API. 채점·논공 집계는 이 장부를 읽지 않는다.
function record(row, opts) {
  ledger.append('core_ledger', Object.assign({ id: crypto.randomUUID(), created_at: new Date().toISOString() }, row), opts);
}

// 장기 몫 '자동 적립 가상가' 기록(지령 046 B — 3월 비교용, 멱등).
// long_shadow_dates에 해당하는 날이면 그 달 몫(monthly_plan)의 종목별 시세를 state
// 'long_shadow'에 저장한다. 아침 루틴 시점 시세 = 전 거래일 종가 근사(장 전) — 기록에 명기.
// 화면 표시는 하지 않는다(지령 046 B — 보기 추가 없음). quarter-report가 3월에 읽는다.
function recordLongShadow(date, quoteFn, opts) {
  const c = config(opts);
  const dates = Array.isArray(c.long_shadow_dates) ? c.long_shadow_dates : [];
  if (!dates.includes(date)) return { recorded: false };
  const cur = state.read('long_shadow', opts) || { entries: [] };
  const plan = (c.monthly_plan || {})[date.slice(0, 7)] || {};
  let added = 0;
  for (const [sym, qty] of Object.entries(plan)) {
    if (cur.entries.some((e) => e.date === date && e.symbol === sym)) continue; // 멱등
    let price = null;
    try { price = quoteFn(sym).price; } catch (e) { /* 시세 없음 — 다음 틱 재시도(기록 생략) */ }
    if (typeof price !== 'number' || !Number.isFinite(price)) continue;
    cur.entries.push({
      date, symbol: sym, price, virtual_qty: qty,
      note: '아침 시세(전 거래일 종가 근사) — 자동 적립 가상가(지령 046 B)',
    });
    added++;
  }
  if (added > 0) state.write('long_shadow', cur, Object.assign({ message: `state: 장기 몫 가상 적립 기록(${date})` }, opts));
  return { recorded: added > 0, added };
}

// 코어 출사표 초안(지령 031 B2 — 12/15 분기 결정: 혼합 50/50. 예산은 config 정본 —
// 12/15 100,000원(축소 적용) → 12/21 지령 039로 300,000원 복원).
// 규칙: 보유 몫 = 예산 × mix_ratio%(hold면 100%, signal이면 신호 4/6 충족일만 100%).
// 분할 2회 이상 — 몫을 2트랜치로 나눔. 첫 진입은 '가격대 안'(band.low ≤ 현재가 ≤ band.high×1.02)
// 에서만 초안 생성. 주문은 군주 '실행' 뒤에만(초안·표시까지가 코드 몫).
// 반환: { lines:[계책 줄], draft:{...}|null } — draft는 1트랜치분(다음 트랜치는 체결 뒤).
function draftPlan(inp, opts) {
  const c = config(opts);
  if (c.mode === 'off' || !(c.budget_won > 0)) return { lines: [], draft: null };
  const { signalsOn, price, band } = inp; // band: {low, high} — KODEX 20일선 ±1%
  // 보유 반영(지령 039 — 군주 상책): 현 보유 코어 성(KODEX)의 투입 원가(heldWon)를 코어 몫으로
  // 세고, 남은 여력(예산 - 투입)을 계책에 표시한다. 계산만 — 자동 주문 없음(추가 매수는
  // 출사표 + 군주 '실행'). heldWon 미전달(기존 호출)이면 종전 동작 그대로.
  const heldWon = typeof inp.heldWon === 'number' && inp.heldWon > 0 ? inp.heldWon : 0;
  const remainingBudget = Math.max(0, c.budget_won - heldWon);
  const holdShare = c.mode === 'hold' ? 1 : c.mode === 'mix' ? c.mix_ratio / 100 : (signalsOn >= 4 ? 1 : 0);
  const shareWonFull = Math.floor(c.budget_won * holdShare);
  const shareWon = Math.max(0, shareWonFull - heldWon); // 보유 몫에서 투입분 차감
  const tranche = Math.floor(shareWon / 2); // 분할 2회
  const lines = [];
  if (heldWon > 0) {
    // 두 숫자를 병기(군사 권고 039 경미 4): 여력(예산 기준)과 지금 집행 가능한 보유 몫 잔여는 다르다
    lines.push(`코어 보유 반영: 투입 ${won(heldWon)}원 · 남은 코어 여력 ${won(remainingBudget)}원(예산 ${won(c.budget_won)}원 기준) · 보유 몫 잔여 ${won(Math.max(0, shareWonFull - heldWon))}원`);
  }
  if (shareWon <= 0) {
    lines.push(heldWon > 0
      ? `코어 보유 몫(${won(shareWonFull)}원) 소진 — 추가 진입 대기(신호 ${signalsOn}/6)`
      : `코어 몫: 신호 ${signalsOn}/6 — 현금 대기(진입 몫 0원)`);
    return { lines, draft: null };
  }
  // 이미 들어간 트랜치 수(core_ledger의 draft/fill 기록 기준 — 멱등은 호출자 몫 아님: 날짜별 1회 생성)
  const inBand = price != null && band && band.low != null && price >= band.low && price <= band.high * 1.02;
  const qty = price > 0 ? Math.floor(tranche / price) : 0;
  if (!inBand) {
    lines.push(`코어 몫 ${won(shareWon)}원(2분할 · 회당 ${won(tranche)}원): 가격대 밖 — 첫 진입 대기(현재가 ${price != null ? won(price) : '?'}원, 가격대 ${band && band.low != null ? won(band.low) + '~' + won(band.high) : '?'}원)`);
    return { lines, draft: null };
  }
  if (qty < 1) {
    lines.push(`코어 몫 ${won(shareWon)}원: 회당 ${won(tranche)}원으로 1주(현재가 ${won(price)}원) 미달 — 예산 부족(분할 불가), 군주 결정 필요`);
    return { lines, draft: null };
  }
  const draft = {
    core: true, symbol: (band && band.symbol) || '069500', side: 'buy', qty, price,
    tranche_won: tranche, note: '코어 1차 분할(2분할 중) — 주문은 군주 실행 뒤',
  };
  lines.push(`코어 출사표 초안: ${draft.symbol} ${qty}주 지정가 ${won(price)}원(1차 분할, 회당 ${won(tranche)}원·총 몫 ${won(shareWon)}원) - 채택은 군주 (코어 몫 - 장부·채점 분리)`);
  return { lines, draft };
}

// ====================== 장기 몫 출사표·4칸 숫자 판정 (지령 047 — Aside spec_morning 이식) ======================
// 원문: .aside spec_morning '포트폴리오 4칸 구조'·'장기 몫 출사표'·8절 조운·등애.
// 전부 숫자 판정(AI 0회)·순수 함수 위주 — 주문 함수 호출 없음(출사표 초안·보고 줄까지만).

const calendar = require('./market_calendar');

// ETF 호가 단위(5원) 반올림 — 지정가 = 전 거래일 KRX 종가(호가 단위 맞춤)
function tickRound(price) {
  return Math.round(price / 5) * 5;
}

// 장기 몫 출사표 조건(spec: 종목 자신의 KRX 종가·20일선 기준)
//  눌림: 전 거래일 종가가 20일선 ±1% 안 / 급락: 전 거래일 종가가 그 전날 대비 -1.5% 이하.
// closes: 과거→최근 순 종가 배열(마지막 = 전 거래일). 20일선은 마지막 20개 평균.
function judgeLongTrigger(closes) {
  if (!Array.isArray(closes) || closes.length < 21) return { trigger: null, reason: '종가 표본 부족(21 미만)' };
  const last = closes[closes.length - 1];
  const prev = closes[closes.length - 2];
  const ma20 = closes.slice(-20).reduce((s, x) => s + x, 0) / 20;
  // 비교는 원시값(군사 지적 047 — 반올림값 비교는 경계에서 원문 식과 어긋남), 표시만 0.1% 반올림
  const dipRaw = ((last / ma20) - 1) * 100;
  const dropRaw = ((last / prev) - 1) * 100;
  const dipPct = Math.round(dipRaw * 10) / 10;
  const dropPct = Math.round(dropRaw * 10) / 10;
  if (Math.abs(dipRaw) <= 1) return { trigger: 'dip', ma20: Math.round(ma20), dipPct, dropPct };
  if (dropRaw <= -1.5) return { trigger: 'drop', ma20: Math.round(ma20), dipPct, dropPct };
  return { trigger: null, ma20: Math.round(ma20), dipPct, dropPct };
}

// 그 달 '마지막 5거래일의 첫날'(월말 안전판일 — market_calendar 기준)
function monthEndSafetyDay(month, opts) {
  const [y, m] = month.split('-').map(Number);
  const days = [];
  const last = new Date(y, m, 0).getDate();
  for (let d = 1; d <= last; d++) {
    const ds = `${month}-${String(d).padStart(2, '0')}`;
    if (calendar.isTradingDay(ds, opts)) days.push(ds);
  }
  if (days.length < 5) return days[0] || null;
  return days[days.length - 5];
}

function readCoreLedger(opts) {
  const paths2 = require('./paths');
  const fs2 = require('node:fs');
  const dir = paths2.ledgerDir(paths2.resolveDataDir(opts), 'core_ledger');
  if (!fs2.existsSync(dir)) return [];
  const out = [];
  for (const f of fs2.readdirSync(dir).sort()) {
    if (!f.endsWith('.jsonl')) continue;
    for (const line of fs2.readFileSync(require('node:path').join(dir, f), 'utf8').split('\n')) {
      if (line.trim()) out.push(JSON.parse(line));
    }
  }
  return out;
}

// 그 달 장기 체결 수량(종목별) — order_log의 slot='long' 매수 체결(월 매칭)
function monthLongFills(month, opts) {
  const paths2 = require('./paths');
  const fs2 = require('node:fs');
  const p2 = require('node:path');
  const dir = paths2.ledgerDir(paths2.resolveDataDir(opts), 'order_log');
  const filled = {};
  if (!fs2.existsSync(dir)) return filled;
  for (const f of fs2.readdirSync(dir)) {
    if (!f.endsWith('.jsonl')) continue;
    for (const line of fs2.readFileSync(p2.join(dir, f), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      const r = JSON.parse(line);
      if (r.account_type !== 'real') continue; // 장기 칸은 실전만(모의 위장 2중 방어 — 군사 지적 047)
      if (r.slot !== 'long' || r.side !== 'buy' || !['filled', 'partial'].includes(r.status)) continue;
      const d = (r.filled_at || r.created_at || '').slice(0, 7);
      if (d !== month) continue;
      const q = r.detail && r.detail.filled != null ? r.detail.filled : r.qty;
      filled[r.symbol] = (filled[r.symbol] || 0) + (q || 0);
    }
  }
  return filled;
}

// 그 달 남은 몫(종목별) = monthly_plan - 체결 - 건너뜀(core_ledger long_skip). 이월 없음(그 달에서 끝).
function remainingMonthlyPlan(month, opts) {
  const plan = (config(opts).monthly_plan || {})[month] || {};
  const fills = monthLongFills(month, opts);
  const skips = {};
  for (const r of readCoreLedger(opts)) {
    if (r.type === 'long_skip' && r.month === month) skips[r.symbol] = (skips[r.symbol] || 0) + (r.qty || 0);
  }
  const out = {};
  for (const [sym, qty] of Object.entries(plan)) {
    const left = qty - (fills[sym] || 0) - (skips[sym] || 0);
    if (left > 0) out[sym] = left;
  }
  return out;
}

// 장기 몫 출사표 초안(지령 047 A — 주문 아님, 군주 '실행' 경로용 초안·보고 줄).
// closesBySymbol: {symbol: [종가…(마지막=전 거래일)]}. 반환 {drafts:[…], lines:[보고 줄…]}.
// 당일 멱등: core_ledger에 같은 (date,symbol)의 long_draft가 있으면 생략(기록은 호출자 몫 아님 — 여기서 기록).
function longSortieDrafts(date, closesBySymbol, opts) {
  const month = date.slice(0, 7);
  const remain = remainingMonthlyPlan(month, opts);
  const safety = monthEndSafetyDay(month, opts);
  const already = new Set(readCoreLedger(opts).filter((r) => r.type === 'long_draft' && r.date === date).map((r) => r.symbol));
  const drafts = [];
  const lines = [];
  for (const [sym, qty] of Object.entries(remain)) {
    if (already.has(sym)) continue; // 당일 멱등
    const closes = (closesBySymbol || {})[sym];
    // 종가 결측 보호(군사 지적 047 중1): 일봉이 없으면 그 종목만 판정 생략(지정가를 만들 수 없다)
    if (!Array.isArray(closes) || closes.length === 0) continue;
    const t = judgeLongTrigger(closes);
    // 안전판은 '그날'만(spec 원문·군사 지적 047 중2) — 군주가 넘기면 다음 거래일에
    // recordMonthlySkips가 그 달 몫을 건너뜀으로 기록한다(매일 재상신하지 않는다).
    const isSafety = safety != null && date === safety;
    if (!t.trigger && !isSafety) continue;
    const price = tickRound(closes[closes.length - 1]);
    if (!Number.isFinite(price) || price <= 0) continue; // 비정상 종가 — 초안 금지(NaN 장부 방지)
    const label = t.trigger === 'dip' ? `눌림(20일선 대비 ${t.dipPct}%)` : t.trigger === 'drop' ? `급락(전일 대비 ${t.dropPct}%)` : '월말 적립(안전판)';
    const draft = {
      slot: 'long', symbol: sym, side: 'buy', qty, price,
      stop_price: Math.round(price * 0.7), target_price: Math.round(price * 1.3), // 참고값 — 자동 매도 없음(장기 칸은 성벽·기한 판정 제외)
      deadline: '2027-12-31', hypothesis_ids: ['HYP-CORE'],
      request_id: `core-long-${date.replace(/-/g, '')}-${sym}`,
      trigger: t.trigger || 'month_end',
    };
    drafts.push(draft);
    // 상중하책 짧게(spec 145행): 상 = 오늘, 중 = 다음 조건일 대기, 하 = 이번 달 건너뜀
    lines.push(`[결정] 장기 몫 출사표: ${sym} ${qty}주 지정가 ${price.toLocaleString('en-US')} — ${label} · 근거 HYP-CORE · request_id ${draft.request_id} (군주 '실행' 필요 · 상책 오늘 / 중책 다음 조건일 / 하책 이번 달 건너뜀)`);
  }
  // 기록은 초안 전부 만든 '뒤' 일괄(군사 지적 047 중1 — 중간 예외로 앞 종목 결정 줄이
  // 당일 멱등에 걸려 유실되는 것 방지: 실패하면 아무것도 기록되지 않아 다음 틱 재시도)
  for (const d of drafts) {
    record({ type: 'long_draft', date, month, symbol: d.symbol, qty: d.qty, price: d.price, trigger: d.trigger }, opts);
  }
  return { drafts, lines };
}

// 미완 몫 건너뜀 기록(멱등) — 이월 없음을 장부에 남긴다(지령 047 A '기록 남김').
// 대상: ① 지난 달 전부 ② 당월 중 '월말 안전판일이 지난' 경우(spec 원문: 안전판일 출사표를
// 군주가 넘기면 그 달 몫은 건너뜀 — 다음 거래일에 여기서 기록돼 재상신이 멈춘다).
function recordMonthlySkips(date, opts) {
  const c = config(opts);
  const curMonth = date.slice(0, 7);
  const months = Object.keys(c.monthly_plan || {}).filter((m) => {
    if (m < curMonth) return true;
    if (m === curMonth) {
      const safety = monthEndSafetyDay(m, opts);
      return safety != null && date > safety;
    }
    return false;
  });
  let added = 0;
  for (const m of months) {
    const remain = remainingMonthlyPlan(m, opts);
    for (const [sym, qty] of Object.entries(remain)) {
      record({ type: 'long_skip', month: m, symbol: sym, qty, note: `군주 실행 없음 — ${m} 몫 건너뜀(이월 없음)` }, opts);
      added++;
    }
  }
  return { added };
}

// 4칸 비율(등애 — 지령 047 B): 총평가 대비 %. cash는 최신 스냅샷 현금(근사).
function slotRatios({ positions, quotes, cash }) {
  const open = (positions || []).filter((p) => p.status === 'open' && p.account_type === 'real');
  const evalOf = (p) => p.qty * ((quotes || {})[p.symbol] != null ? quotes[p.symbol] : p.avg_price);
  const v = {
    long: open.filter((p) => p.slot === 'long').reduce((s, p) => s + evalOf(p), 0),
    flow: open.filter((p) => p.slot !== 'long' && p.slot !== 'scout').reduce((s, p) => s + evalOf(p), 0),
    scout: open.filter((p) => p.slot === 'scout').reduce((s, p) => s + evalOf(p), 0),
    cash: typeof cash === 'number' ? cash : 0,
  };
  const total = v.long + v.flow + v.scout + v.cash;
  const pct = (x) => (total > 0 ? Math.round((x / total) * 1000) / 10 : 0);
  return { value: v, total, pct: { long: pct(v.long), flow: pct(v.flow), scout: pct(v.scout), cash: pct(v.cash) } };
}

// 허용 범위(spec): 장기 40~60 / 흐름 0~35 / 정찰 0~12 / 현금 10 이상.
// filling(채우는 기간 ~2027-02 말): 장기 미달은 '채우는 중'(건의 아님) + 흐름 대기 현금은 흐름으로 센다(보고 문구만).
const SLOT_RANGES = { long: [40, 60], flow: [0, 35], scout: [0, 12], cash: [10, 100] };
function rebalanceAdvice(ratios, { filling } = {}) {
  const out = [];
  for (const [k, [lo, hi]] of Object.entries(SLOT_RANGES)) {
    const p = ratios.pct[k];
    if (p < lo) {
      if (k === 'long' && filling) { out.push({ slot: k, state: 'filling', note: '채우는 중(~2027-02 말)' }); continue; }
      out.push({ slot: k, state: 'under', diffWon: Math.round(((lo - p) / 100) * ratios.total), note: `${p}% < ${lo}%` });
    } else if (p > hi) {
      out.push({ slot: k, state: 'over', diffWon: Math.round(((p - hi) / 100) * ratios.total), note: `${p}% > ${hi}%` });
    }
  }
  return out;
}

// 조운 한 줄(지령 047 C): 장기 종목별 보유·평가손익·재난선 거리 + 이번 달 몫 완료/대기(조건 n일째).
// tradingDaysElapsed: 이번 달 경과 거래일 수(호출자가 calendar로 계산해 주입 — 순수 유지).
function jounLine(date, { positions, quotes, tradingDaysElapsed }, opts) {
  const c = config(opts);
  const names = { '069500': 'KODEX', '360750': 'S&P500' };
  const open = (positions || []).filter((p) => p.status === 'open' && p.account_type === 'real' && p.slot === 'long');
  const remain = remainingMonthlyPlan(date.slice(0, 7), opts);
  const parts = [];
  for (const sym of Object.keys(c.long_units || {})) {
    const held = open.filter((p) => p.symbol === sym);
    const qty = held.reduce((s, p) => s + p.qty, 0);
    const avg = qty > 0 ? held.reduce((s, p) => s + p.avg_price * p.qty, 0) / qty : null;
    const price = (quotes || {})[sym];
    const pnl = qty > 0 && avg && price != null ? Math.round(((price / avg) - 1) * 1000) / 10 : null;
    const disaster = avg != null ? Math.round(avg * 0.7) : null;
    const dDist = price != null && disaster ? Math.round(((price / disaster) - 1) * 1000) / 10 : null;
    const planQty = ((c.monthly_plan || {})[date.slice(0, 7)] || {})[sym] || 0;
    // '다음 적립일'(spec 72행): 조건 대기 중이면 월말 안전판일이 최후 적립일
    const safety = planQty > 0 && remain[sym] ? monthEndSafetyDay(date.slice(0, 7), opts) : null;
    const monthState = planQty === 0 ? '이번 달 몫 없음'
      : remain[sym] ? `대기(조건 ${tradingDaysElapsed || '?'}일째${safety ? ` · 안전판 ${safety.slice(5)}` : ''})` : '완료';
    // 재난선 이탈(평단 -30% 이하)이면 '군주 재심사' 건의만 — 자동 매도·회군 건의 없음(spec 8절 조운)
    const alarm = pnl != null && pnl <= -30 ? ' [군주 재심사 건의 - 재난선 이탈]' : '';
    parts.push(`${names[sym] || sym} ${qty}주${pnl != null ? ` ${pnl >= 0 ? '+' : ''}${pnl}%` : ''}${dDist != null ? ` 재난선까지 ${dDist}%` : ''} ${monthState}${alarm}`);
  }
  return parts.length ? `조운(장기): ${parts.join(' / ')}` : null;
}

module.exports = {
  config, adviceLine, draftPlan, record, recordLongShadow, DEFAULTS,
  // 지령 047 — 장기 몫·4칸 숫자 판정
  tickRound, judgeLongTrigger, monthEndSafetyDay, remainingMonthlyPlan, monthLongFills,
  longSortieDrafts, recordMonthlySkips, slotRatios, rebalanceAdvice, jounLine, SLOT_RANGES,
};
