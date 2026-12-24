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

module.exports = { config, adviceLine, draftPlan, record, recordLongShadow, DEFAULTS };
