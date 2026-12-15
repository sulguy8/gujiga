'use strict';

// 책사 부대 모의 실험 (지령 031 B3 / 설계 028 A절 — 12/15 분기 회의 승인)
//
// 한 줄 요약: 숫자 진입 규칙이 있는 책사 5인(곽가·법정·순욱·여몽·주유)에게 모의 계좌 안
// 가상 부대(부대당 1,000,000원)를 주고, 적중률이 아니라 손익으로 가린다.
//
// 규칙(028 설계 그대로):
//  - 해당 책사의 숫자 판정이 '출병'일 때만 매수 초안. 가후 '반대'가 붙으면 진입 금지.
//  - 성벽·기한 필수(5항목) — 부대 기본: 성벽 진입가 -4%(종가), 깃발 +8%, 기한 +30일.
//  - 모의 계좌 전용: 실전 경로 미연결(관문이 corps 실전을 차단 — 테스트로 증명).
//  - 장부 분리: corps_ledger(채점·논공·신뢰도와 무관). 채점 = 손익·KODEX 대비 초과·MDD·거래 수.
//  - 실전 병권 검토는 최소 1분기 + 거래 10건 이상 이후(제도 — 코드 아님).

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const ledger = require('./ledger');
const paths = require('./paths');

const CORPS = ['곽가', '법정', '순욱', '여몽', '주유']; // 병권 5인(거르는 8인은 제외 — 028 설계)
const UNIT_BUDGET_WON = 1000000;
// 회당 트랜치(군사 검토 12/15 심각 3): 모의 1회 주문 한도(guard per_order_limit_paper=500,000)를
// 넘는 초안은 관문에서 전부 사산 — 부대 예산을 2트랜치로 나눠 한도 안에서 낸다.
const TRANCHE_WON = 500000;
const STOP_PCT = -4, FLAG_PCT = 8, DEADLINE_DAYS = 30;

function readRows(opts) {
  const d = paths.ledgerDir(paths.resolveDataDir(opts), 'corps_ledger');
  if (!fs.existsSync(d)) return [];
  return fs.readdirSync(d).filter((f) => f.endsWith('.jsonl'))
    .flatMap((f) => fs.readFileSync(path.join(d, f), 'utf8').split('\n').filter(Boolean).map(JSON.parse));
}
function append(row, opts) {
  ledger.append('corps_ledger', Object.assign({ id: crypto.randomUUID(), created_at: new Date().toISOString() }, row), opts);
}

// 부대 잔여 예산: 100만 − 열린(미청산) fill 투입액 합
function unitBudgetLeft(advisor, opts) {
  const rows = readRows(opts);
  const closed = new Set(rows.filter((r) => r.type === 'close').map((r) => r.unit_trade_id));
  const open = rows.filter((r) => r.type === 'fill' && r.advisor === advisor && !closed.has(r.unit_trade_id));
  return UNIT_BUDGET_WON - open.reduce((s, r) => s + (r.fill_price || 0) * (r.qty || 0), 0);
}

// 군의 책사단 결과에서 부대 출사표 초안 목록을 만든다(entry 안건만).
// councilResult.results[].records: [{advisor, stance, ...}](runCouncil 기록 형식 — 호출자가 전달).
// quotes: {symbol: price}. 반환 drafts: 관문 제출 가능한 5항목 초안(모의·corps 표시).
function planFromCouncil(agendaRows, quotes, opts) {
  const drafts = [];
  const skipped = [];
  for (const a of agendaRows) {
    if (a.agendaType !== 'entry' || !a.ticker) continue;
    const price = quotes && quotes[a.ticker];
    if (!(price > 0)) continue;
    const gahuOppose = a.votes.some((v) => v.advisor === '가후' && v.stance === '반대');
    for (const v of a.votes) {
      if (!CORPS.includes(v.advisor)) continue;
      if (v.stance !== '출병') continue;
      if (gahuOppose) { skipped.push({ advisor: v.advisor, symbol: a.ticker, reason: '가후 반대 — 진입 금지(028 설계)' }); continue; }
      // 근거 가설 없으면 관문 no_rationale로 사산 — 생성 시점에 거른다(군사 권고 10)
      if (!a.hypothesisIds || a.hypothesisIds.length === 0) {
        skipped.push({ advisor: v.advisor, symbol: a.ticker, reason: '근거 가설 없음(watchlist hypothesis_ids 미기재) — 초안 생략' });
        continue;
      }
      // 같은 날 같은 (부대, 성) 초안 중복 방지(군사 권고 9 — 재실행·안건 2건 멱등)
      const dup = readRows(opts).some((r) => r.type === 'draft' && r.advisor === v.advisor && r.symbol === a.ticker && r.date === a.date);
      if (dup) { skipped.push({ advisor: v.advisor, symbol: a.ticker, reason: '당일 초안 이미 존재(멱등)' }); continue; }
      const left = unitBudgetLeft(v.advisor, opts);
      const qty = Math.floor(Math.min(left, TRANCHE_WON) / price); // 회당 트랜치 — 모의 1회 한도 안(심각 3)
      if (qty < 1) { skipped.push({ advisor: v.advisor, symbol: a.ticker, reason: `부대 예산 부족(잔여 ${left}원)` }); continue; }
      const d = new Date(`${a.date}T00:00:00`);
      d.setDate(d.getDate() + DEADLINE_DAYS);
      drafts.push({
        corps: v.advisor, // 관문 corps 검사·실전 차단 키
        account_type: 'paper', symbol: a.ticker, side: 'buy',
        qty, price,
        entry_low: Math.round(price * 0.98), entry_high: Math.round(price * 1.02),
        stop_price: Math.round(price * (1 + STOP_PCT / 100)),
        target_price: Math.round(price * (1 + FLAG_PCT / 100)),
        deadline: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`,
        troops: Math.max(1, Math.floor((qty * price) / 10000)),
        hypothesis_ids: a.hypothesisIds && a.hypothesisIds.length ? a.hypothesisIds : null,
        rationale: `책사 부대(${v.advisor}) 출병 판정 — 모의 실험(지령 031 B3)`,
      });
    }
  }
  return { drafts, skipped };
}

function recordDraft(row, opts) { append(Object.assign({ type: 'draft' }, row), opts); }
// 체결·청산 기록(관문 체결 감시·그림자 watchSorties/watchRetreats가 자동 호출 — 군사 검토 12/15 심각 4).
// 멱등: 같은 unit_trade_id의 같은 type이 있으면 생략(관문·그림자 이중 경로 이중 계수 방지).
function recordFill(row, opts) {
  if (readRows(opts).some((r) => r.type === 'fill' && r.unit_trade_id === row.unit_trade_id)) return { skipped: true };
  append(Object.assign({ type: 'fill' }, row), opts);
  return { recorded: true };
}
function recordClose(row, opts) {
  if (readRows(opts).some((r) => r.type === 'close' && r.unit_trade_id === row.unit_trade_id)) return { skipped: true };
  append(Object.assign({ type: 'close' }, row), opts);
  return { recorded: true };
}

// 채점(028 설계 4항목): 부대별 실현 손익 합·거래 수·거래 수익률 MDD·KODEX 대비 초과(%p).
// kodexRetPct: 같은 기간 KODEX 수익률(호출자 공급 — 결측이면 초과 생략).
function performance(opts, kodexRetPct) {
  const rows = readRows(opts);
  const out = {};
  for (const adv of CORPS) {
    const closes = rows.filter((r) => r.type === 'close' && r.advisor === adv);
    const pnl = closes.reduce((s, r) => s + (r.realized_pnl || 0), 0);
    const rets = closes.map((r) => (r.ret_pct != null ? r.ret_pct : 0));
    let eq = 1, peak = 1, mdd = 0;
    for (const r of rets) { eq *= 1 + r / 100; if (eq > peak) peak = eq; mdd = Math.min(mdd, (eq / peak - 1) * 100); }
    const retPct = Math.round((pnl / UNIT_BUDGET_WON) * 1000) / 10;
    out[adv] = {
      trades: closes.length, pnl_won: pnl, ret_pct: retPct,
      excess_pp: (typeof kodexRetPct === 'number') ? Math.round((retPct - kodexRetPct) * 10) / 10 : null,
      mdd_pct: Math.round(mdd * 100) / 100,
      budget_left: unitBudgetLeft(adv, opts),
    };
  }
  return out;
}

module.exports = { CORPS, UNIT_BUDGET_WON, planFromCouncil, unitBudgetLeft, performance, recordDraft, recordFill, recordClose, readRows };
