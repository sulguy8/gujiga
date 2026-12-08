'use strict';

// 정찰대 제도 (지령 026 D — 12/8 군주 상책, 발효는 12/10 분기 회의 승인 뒤)
//
// 한 줄 요약: 손익이 아니라 '측정'(체결·미끄러짐·관문 작동·규칙 이행)이 목적인 소액 실전
// 출사표 유형(scout). 기본 꺼짐(config/scout.json active:false) — 켜기 전엔 관문이
// scout 매수를 전부 차단한다(매도·회군은 통과).
//
// 규칙(지령 026 D):
//  - 동시 최대 2부대, 부대당 1주.
//  - 분기 정찰 손실 한도 20,000원 — 분기 실현 손익 합계가 -한도에 닿으면 그 분기 scout 매수 차단.
//    ('실현 손실 누적'은 이익 상쇄를 인정하는 순실현 기준 — guard의 하루 손실 한도와 같은 결.
//     상쇄 불인정(총손실)으로 바꾸려면 config loss_gross:true)
//  - 근거 가설 정확히 1개 + 성벽·기한(매수 5항목 검증이 보장).
//  - 백테스트 결론 '버림' 전술 차단: config banned_rules(현재 장료 선발대).
//  - 실험 장부 분리: scout_ledger(책사 신뢰도·채점과 무관). 측정 항목 = 지정가 대비 체결가,
//    주문 응답 시간, 성벽 이행 여부.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const ledger = require('./ledger');
const paths = require('./paths');

const CONFIG_PATH = path.join(__dirname, '..', 'config', 'scout.json');
const DEFAULTS = {
  active: false, max_units: 2, per_unit_qty: 1,
  quarter_loss_limit_won: 20000, loss_gross: false,
  banned_rules: ['RULE-VANGUARD-JANGRYO'], // 백테스트 '버림' 전술(지령 025 — 장료 선발대)
};

function config(opts) {
  let cfg = opts && opts.scoutConfig;
  if (!cfg) {
    try { cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); } catch (e) { cfg = {}; }
  }
  return Object.assign({}, DEFAULTS, cfg);
}

function quarterOf(dateStr) {
  const m = Number(dateStr.slice(5, 7));
  const q = Math.ceil(m / 3);
  return { label: `${dateStr.slice(0, 4)}-Q${q}`, from: `${dateStr.slice(0, 4)}-${String((q - 1) * 3 + 1).padStart(2, '0')}-01` };
}

function readRows(opts) {
  const d = paths.ledgerDir(paths.resolveDataDir(opts), 'scout_ledger');
  if (!fs.existsSync(d)) return [];
  return fs.readdirSync(d).filter((f) => f.endsWith('.jsonl'))
    .flatMap((f) => fs.readFileSync(path.join(d, f), 'utf8').split('\n').filter(Boolean).map(JSON.parse));
}

// 열린 부대 수: '매수' fill 행이 있고 같은 unit_id의 close 행이 없는 것.
// 매도 fill은 부대가 아니다(군사 검토 12/8 — 매도 체결이 유령 부대로 계수되던 구멍).
function openUnits(opts) {
  const rows = readRows(opts);
  const closed = new Set(rows.filter((r) => r.type === 'close').map((r) => r.unit_id));
  return rows.filter((r) => r.type === 'fill' && r.side !== 'sell' && !closed.has(r.unit_id)).length;
}

// 미청산 매수 부대 목록(오래된 순) — 매도 체결의 자동 청산 연결용
function openBuyFills(opts) {
  const rows = readRows(opts);
  const closed = new Set(rows.filter((r) => r.type === 'close').map((r) => r.unit_id));
  return rows.filter((r) => r.type === 'fill' && r.side !== 'sell' && !closed.has(r.unit_id))
    .sort((a, b) => String(a.date).localeCompare(String(b.date)));
}

// 이번 분기 실현 손익 합계(원) — close 행의 realized_pnl 합. loss_gross면 손실만 합산.
function quarterRealized(dateStr, opts) {
  const q = quarterOf(dateStr);
  const rows = readRows(opts).filter((r) => r.type === 'close' && r.date >= q.from && r.date <= dateStr);
  const cfg = config(opts);
  if (cfg.loss_gross) return rows.reduce((s, r) => s + Math.min(0, r.realized_pnl || 0), 0);
  return rows.reduce((s, r) => s + (r.realized_pnl || 0), 0);
}

// 정찰 예산(현황판 표시용): 한도·사용(손실)·잔여
function budget(dateStr, opts) {
  const cfg = config(opts);
  const realized = quarterRealized(dateStr, opts);
  const used = Math.max(0, -realized);
  return {
    active: cfg.active === true,
    quarter: quarterOf(dateStr).label,
    limit_won: cfg.quarter_loss_limit_won,
    used_won: used,
    left_won: Math.max(0, cfg.quarter_loss_limit_won - used),
    open_units: openUnits(opts), max_units: cfg.max_units,
  };
}

// 관문용 scout '매수' 추가 검사. 통과 시 {blocked:false}, 차단 시 {blocked, reason, detail}.
// 매도는 여기로 오지 않는다(회군 보장 — 게이트 배선이 매수 구간에만).
function checkBuy(draft, dateStr, opts) {
  const cfg = config(opts);
  if (cfg.active !== true) {
    return { blocked: true, reason: 'scout_inactive', detail: { note: '정찰대 꺼짐 — 발효는 분기 회의 승인 뒤(config/scout.json active:true)' } };
  }
  if (draft.qty !== cfg.per_unit_qty) {
    return { blocked: true, reason: 'scout_qty', detail: { qty: draft.qty, note: `정찰대는 부대당 ${cfg.per_unit_qty}주` } };
  }
  if (openUnits(opts) >= cfg.max_units) {
    return { blocked: true, reason: 'scout_unit_limit', detail: { open: openUnits(opts), max: cfg.max_units } };
  }
  const ids = Array.isArray(draft.hypothesis_ids) ? draft.hypothesis_ids : [];
  if (ids.length !== 1) {
    return { blocked: true, reason: 'scout_rationale', detail: { ids, note: '정찰 출사표는 근거 가설 정확히 1개' } };
  }
  const ruleIds = new Set(Array.isArray(draft.rule_basis) ? draft.rule_basis : []);
  if (draft.vanguard === true) ruleIds.add('RULE-VANGUARD-JANGRYO');
  const banned = [...ruleIds].filter((id) => cfg.banned_rules.includes(id));
  if (banned.length > 0) {
    return { blocked: true, reason: 'scout_banned_rule', detail: { ids: banned, note: '백테스트 결론 버림 전술 — 정찰 금지' } };
  }
  const b = budget(dateStr, opts);
  if (b.left_won <= 0) {
    return { blocked: true, reason: 'scout_budget', detail: { used: b.used_won, limit: b.limit_won, note: '분기 정찰 손실 한도 소진 — 매수 차단(매도는 통과)' } };
  }
  return { blocked: false };
}

function append(row, opts) {
  ledger.append('scout_ledger', Object.assign({ id: crypto.randomUUID(), created_at: new Date().toISOString() }, row), opts);
}

// 측정 기록 — 주문 접수(관문이 자동 호출): 응답 시간·지정가
function recordOrder(row, opts) {
  append(Object.assign({ type: 'order' }, row), opts);
}
// 체결(관문 체결 감시·그림자 watchSorties가 자동 호출): 지정가 대비 체결가(미끄러짐).
// 멱등(군사 검토 12/8): 같은 (unit_id, broker_order_no) fill이 있으면 생략 — 관문·그림자
// 두 경로가 겹쳐도 부대 수가 이중 계수되지 않는다.
// 매도 fill이면 같은 종목의 가장 오래된 미청산 매수 부대를 자동 청산(close)으로 연결 —
// 분기 손실 한도가 자동으로 작동한다(성벽 이행 여부는 null — 수동/후속 판정).
function recordFill(row, opts) {
  const dup = readRows(opts).some((r) => r.type === 'fill'
    && r.unit_id === row.unit_id
    && (r.broker_order_no || null) === (row.broker_order_no || null));
  if (dup) return { skipped: true };
  const slip = (row.fill_price != null && row.limit_price != null) ? row.fill_price - row.limit_price : null;
  append(Object.assign({ type: 'fill', slippage_won: slip }, row), opts);
  if (row.side === 'sell') {
    const buy = openBuyFills(opts).find((b) => b.symbol === row.symbol);
    if (buy && row.fill_price != null && buy.fill_price != null) {
      const qty = Math.min(row.filled_qty || 1, buy.filled_qty || 1);
      append({
        type: 'close', unit_id: buy.unit_id, date: row.date, symbol: row.symbol,
        realized_pnl: Math.round((row.fill_price - buy.fill_price) * qty),
        stop_followed: null, auto: true, note: '매도 체결 자동 청산(수수료·세금 미반영 근사)',
      }, opts);
    }
  }
  return { recorded: true };
}
// 청산: 실현 손익·성벽 이행 여부(stop_followed) — 예산 집계의 원천
function recordClose(row, opts) {
  append(Object.assign({ type: 'close' }, row), opts);
}

module.exports = { config, checkBuy, budget, openUnits, openBuyFills, quarterRealized, recordOrder, recordFill, recordClose, readRows, DEFAULTS };
