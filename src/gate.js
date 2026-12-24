'use strict';

// 단일 주문 게이트 (TSK-005 / ARC-003)
//
// 모든 주문은 gate.submit(draft) 한 문으로만 나간다. kis_adapter는 이 모듈만 require하며
// (AC3 — 정규식 테스트로 강제), 주문·정정·취소를 밖에서 부르는 경로는 존재하지 않는다.
//
// 검사 7단계(순서 고정, 첫 차단에서 멈춤 — ARC-003):
//  ① STOP 파일(guard 부재 포함) ② 출사표 5항목(REQ-001) ③ 사용자 확인(실전)
//  ④ 화이트리스트(실전 매수)·지정가 ⑤ 1회 한도·하루 손실 ⑥ 군령 3종(군량30%·복수·상관0.7)
//  ⑦ 관직/세력전 한도
//  — 하루 손실·군령 3종·관직 한도·1회 한도는 '매수'에만. 매도는 ①②③+지정가만(성벽 퇴각 보장).
// 차단 시 order_log에 status=blocked·block_reason·수치(detail)를 기록한다.
// 통과 시 전송 → 체결조회(10초 간격 최대 1분) → 결과까지 order_log 기록(AC4).

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const kis = require('./kis_adapter'); // ← 유일한 kis_adapter require 지점(AC3)
const guard = require('./guard');
const state = require('./state');
const ledger = require('./ledger');
const paths = require('./paths');
const orderDraft = require('./order_draft');
const generalRank = require('./general_rank');
const probation = require('./probation');
const benchmark = require('./benchmark');
const scoutCorps = require('./scout_corps');
const advisorCorps = require('./advisor_corps');
const { kstParts } = require('./kst');

const corePlan = require('./core_plan'); // 설정·장부 모듈(판단·주문 경로 없음) — 4칸 한도 읽기(지령 045)

const DEFAULT_GATE_CONFIG = path.join(__dirname, '..', 'config', 'gate.json');
// 4칸 구조(지령 045·046): 장기 칸 종목(실전 한정) — KODEX 200 + TIGER 미국S&P500(12/24 군주
// "한국·미국 2개를 섞자"). 이 종목들만 장기/흐름 칸 분리 한도를 적용한다.
const LONG_SYMBOLS = ['069500', '360750'];
const CORE_SYMBOL = '069500'; // 장기 칸 전용 한도(long_cap_won 30만)는 KODEX만 — 360750은 기존 종목당 한도 안(지령 046 D)
// 장기 칸 출사표 판별 — request_id 접두어 core-long- 또는 slot='long'(지령 045 A2).
function isLongSlotDraft(d) {
  return d.slot === 'long' || /^core-long-/.test(String(d.request_id || ''));
}
// 장부에 기록할 칸(지령 045 — 군사 지적 1·5 반영): 'long'은 실전 코어 종목에서만 유효 —
// 다른 종목·모의 주문이 slot='long'으로 위장해 성벽·기한 감시(shadow)에서 빠져나가는
// 구멍을 막는다(위장은 무시 → flow 취급·감시 유지). 정찰대(order_type scout)는 scout 칸.
function slotOf(d) {
  if (isLongSlotDraft(d)) {
    return (d.account_type === 'real' && LONG_SYMBOLS.includes(d.symbol)) ? 'long' : undefined;
  }
  if (d.order_type === 'scout' || d.slot === 'scout') return 'scout';
  if (d.slot === 'flow') return 'flow';
  return undefined;
}
const SNAPSHOT_READY_MIN = 8 * 60 + 30; // 08:30 — 이후에만 첫 잔고로 스냅샷 보완
const FILL_POLL_MS = 10000;  // 체결조회 간격(ARC-003 확정: 10초)
const FILL_POLL_MAX = 60000; // 최대 1분

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- 유틸 ---
function readLedger(dataDir, name) {
  const d = paths.ledgerDir(dataDir, name);
  if (!fs.existsSync(d)) return [];
  const out = [];
  for (const f of fs.readdirSync(d)) {
    if (!f.endsWith('.jsonl')) continue;
    for (const line of fs.readFileSync(path.join(d, f), 'utf8').split('\n')) {
      if (line.trim()) out.push(JSON.parse(line));
    }
  }
  return out;
}

// 일간 수익률 피어슨 상관계수(REQ-015 확정: 최근 60거래일)
function returnsOf(closes) {
  const c = closes.slice(-61); // 최대 60수익률
  const out = [];
  for (let i = 1; i < c.length; i++) out.push(((c[i] - c[i - 1]) / c[i - 1]) * 100);
  return out;
}
function pearson(a, b) {
  const n = Math.min(a.length, b.length);
  if (n < 2) return 0;
  const A = a.slice(-n);
  const B = b.slice(-n);
  const ma = A.reduce((s, x) => s + x, 0) / n;
  const mb = B.reduce((s, x) => s + x, 0) / n;
  let cov = 0;
  let va = 0;
  let vb = 0;
  for (let i = 0; i < n; i++) {
    cov += (A[i] - ma) * (B[i] - mb);
    va += (A[i] - ma) ** 2;
    vb += (B[i] - mb) ** 2;
  }
  if (va === 0 || vb === 0) return 0;
  return cov / Math.sqrt(va * vb);
}

async function makeAdapter(env, opts, enableRealOrders) {
  if (opts.adapter) return opts.adapter;
  return kis.make(env, {
    dataDir: opts.dataDir, keysPath: opts.keysPath, baseUrls: opts.baseUrls, gapMs: opts.gapMs,
    enableRealOrders: enableRealOrders === true,
  });
}

// 실전 전송 경로 정책(기본 거부): config/gate.json enableRealOrders의 명시적 true만 허용.
// aside_chat은 추가로 confirmed=true·reason 존재가 전제(7단계 통과는 runChecks가 보장).
function realOrderAllowed(draft, opts) {
  let policy = opts.realOrderPolicy;
  if (!policy) {
    try {
      policy = JSON.parse(fs.readFileSync((opts.gateConfigPath || DEFAULT_GATE_CONFIG), 'utf8')).enableRealOrders;
    } catch (e) {
      policy = {};
    }
  }
  const by = draft.created_by;
  if (!policy || policy[by] !== true) return false;
  if (by === 'aside_chat') {
    return draft.user_confirmed === true && typeof draft.reason === 'string' && draft.reason.trim().length > 0;
  }
  if (by === 'telegram') {
    // 텔레그램 [실행](지령 048 B): 정책 true여도 '수습 10거래일 오작동 0' 통과(cleared) 전엔
    // 실전 전송 불가 — telegram_exec가 모의로 전환하지만 여기서도 2중으로 막는다(fail-closed).
    let cleared = false;
    try {
      const p = state.read('telegram_exec_probation', opts);
      cleared = !!(p && p.cleared === true);
    } catch (e) { cleared = false; }
    return cleared && draft.user_confirmed === true && typeof draft.reason === 'string' && draft.reason.trim().length > 0;
  }
  return true;
}

function logOrder(row, opts) {
  ledger.append('order_log', Object.assign({ id: crypto.randomUUID(), created_at: new Date().toISOString() }, row), opts);
}

// 전일 날짜 문자열(하루 손실 입출금 보정용 — 지령 031 A)
function prevDateStr(d) {
  const t = new Date(`${d}T00:00:00`);
  t.setDate(t.getDate() - 1);
  return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`;
}

// --- 검사 7단계. 차단 시 {reason, detail} 반환, 통과 시 null ---
async function runChecks(draft, env, api, opts) {
  const today = kstParts(opts.now || new Date()).date;
  const nowMin = kstParts(opts.now || new Date()).minutes;
  const isBuy = draft.side === 'buy';

  // ① STOP(및 guard 부재 — 설정 없으면 전면 차단)
  const g = guard.loadGuard(opts);
  if (!g) return { reason: 'guard_missing', detail: {} };
  if (fs.existsSync(g.stop_file_path)) return { reason: 'stop_file', detail: {} };

  // ② 출사표 5항목(REQ-001) + 근거 가설(REQ-023 — 매수만, TSK-020)
  const invalid = orderDraft.validate(draft);
  if (invalid) return { reason: `draft_invalid_${invalid}`, detail: { missing: invalid } };
  // ②-정합(TSK-031, 군주 승인 2026-11-30): 병력 선언은 예산 '상한' — 실금액(1만원=1명, 버림)이
  // 선언을 넘으면 차단. troops만 낮게 선언하고 qty×price를 키워 가설 등급 상한(10명)을 우회하던 구멍 봉쇄.
  // 실금액 ≤ 선언은 허용 — 실행 확정(gatekeeper)이 qty = max(1, floor(troops×1만/가격))로 산출해
  // 보통 예산 이하가 된다. 예외: max(1) 가지 — 1주 가격이 선언 예산을 넘는 고가주는 qty=1이어도
  // 실금액 > 선언이라 여기서 차단된다(예산 규율상 의도 — 선언 병력을 1주 값 이상으로 올려 재제출).
  // 관문은 출사표를 고치지 않는다(보정 아닌 차단). 매수만(매도는 qty 기준 — 회군 보장).
  if (isBuy) {
    // qty는 양의 정수만(fail-closed — 문자열 등 비정상 값이 정합 검사를 건너뛰고 금액 계산에서
    // 암묵 변환으로 통과하는 구멍 방지. 관문은 호출자를 믿지 않는다 — 군사 지적 2026-11-30)
    if (!Number.isInteger(draft.qty) || draft.qty < 1) {
      return { reason: 'draft_invalid_bad_qty', detail: { qty: draft.qty, note: '매수 수량은 1 이상 정수' } };
    }
    if (Number.isFinite(draft.price)) {
      const actual = Math.floor((draft.qty * draft.price) / 10000);
      if (actual > draft.troops) {
        return { reason: 'troops_mismatch', detail: { declared: draft.troops, actual, note: '실금액이 선언 병력 초과 — 병력 = floor(수량×지정가/1만원) 이하로 수량·가격 조정' } };
      }
    }
  }
  if (isBuy) {
    let ids = draft.hypothesis_ids;
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > 3) {
      return { reason: 'no_rationale', detail: { ids: ids || null, note: '매수 출사표는 근거 가설 ID 1~3개 필수' } };
    }
    const bookItems = (state.read('hypothesis_book', opts) || { items: [] }).items;
    // 별칭 정규화(지령 014): 'B7'·'b7'처럼 접두어 없이 와도 장부에 'HYP-B7'이 있으면 그걸로.
    // 정확 일치 우선 → 대소문자 정리 → 'HYP-' 접두어. 정규화 결과는 출사표·로그에 그대로 기록된다.
    ids = ids.map((hid) => {
      const t = String(hid == null ? '' : hid).trim();
      if (bookItems.some((x) => x.id === t)) return t;
      const tU = t.toUpperCase();
      if (bookItems.some((x) => x.id === tU)) return tU;
      const alias = `HYP-${tU}`;
      if (bookItems.some((x) => x.id === alias)) return alias;
      return t; // 장부에 없음 — 아래에서 원문 그대로 사유에 담아 차단
    });
    ids = [...new Set(ids)]; // 별칭·원형을 같이 보내도 중복 1건으로(장부 가독성 — 군사 지적)
    draft.hypothesis_ids = ids;
    let citableCount = 0;
    for (const hid of ids) {
      const h = bookItems.find((x) => x.id === hid);
      if (!h) return { reason: 'no_rationale', detail: { ids, note: `장부에 없는 가설: ${hid}` } };
      if (h.status === 'discarded') return { reason: 'no_rationale', detail: { ids, note: `폐기된 가설 인용: ${hid}` } };
      if (h.citable !== false && h.status !== 'rule') citableCount++;
    }
    // rule(군령류)은 걸러내기 규칙 — 출병 근거가 아니다(군사 검토 2026-11-25)
    if (citableCount === 0) {
      return { reason: 'no_rationale', detail: { ids, note: 'rule(군령류)만 인용 — 인용 가능한 근거 가설 0' } };
    }
  }

  // ②-부대(지령 031 B3): 책사 부대(corps) 출사표 — 모의 전용(실전 경로 미연결 보장),
  // 세력전(nation) 밖 가상 분할이라 nation 면제, 부대당 1,000,000원 상한.
  if (draft.corps) {
    if (env === 'real') return { reason: 'corps_real_blocked', detail: { corps: draft.corps, note: '책사 부대는 모의 전용 — 실전 경로 미연결(028 설계)' } };
    if (!advisorCorps.CORPS.includes(draft.corps)) return { reason: 'corps_unknown', detail: { corps: draft.corps, note: `병권 책사는 ${advisorCorps.CORPS.join('·')}` } };
    if (isBuy) {
      const amount0 = (draft.qty || 0) * (draft.price || 0);
      const left = advisorCorps.unitBudgetLeft(draft.corps, opts);
      if (amount0 > left) return { reason: 'corps_budget', detail: { corps: draft.corps, amount: amount0, left, note: '부대 예산(100만원) 잔여 초과' } };
    }
  }
  // ②-보강(TSK-023 / REQ-009 AC1): 모의 '매수'는 nation 필수 — 무소속 체결 0 보장.
  // 매도는 제외(회군 보장 — 잔존 포지션 정리까지 막지 않는다). 책사 부대는 세력전 밖(면제).
  if (env !== 'real' && isBuy && !draft.corps && !['chok', 'wi', 'o'].includes(draft.nation)) {
    return { reason: 'no_nation', detail: { nation: draft.nation || null, note: '모의 매수는 나라(촉·위·오) 귀속 필수' } };
  }

  // ③ 사용자 확인(실전) — AI 단독 주문 구조적 불가(REQ-002)
  if (env === 'real' && draft.user_confirmed !== true) return { reason: 'no_confirm', detail: {} };

  // ④ 화이트리스트(실전 매수) · 지정가(전 주문)
  if (env === 'real' && isBuy) {
    const wl = state.read('watchlist', opts);
    // 초안(draft — 미승인 후보)·접힌 성(archived — 청산·탈락)은 화이트리스트에서 제외(지령 037):
    // 관심 성 '표시'가 실전 매수 자격이 되지 않게 — 승인(군주)이 draft 해제의 유일한 길.
    const ok = Array.isArray(wl) && wl.some((w) => w.symbol === draft.symbol
      && w.status !== 'excluded' && w.status !== 'archived' && w.draft !== true);
    if (!ok) return { reason: 'not_whitelisted', detail: {} };
    // ④-보강(지령 024 규칙 1): 수습(probation) 규칙 근거 출사표는 실전 차단.
    // 매도는 제외(회군 보장) — 이 블록이 실전 '매수'만이라 자동 충족.
    const prob = probation.draftBlock(draft, opts);
    if (prob.blocked) return { reason: 'probation_rule', detail: { ids: prob.ids, note: '수습 규칙 근거 — 백테스트/모의 5거래일 + 군주 승인으로 해제' } };
  }
  // ④-정찰(지령 026 D): scout 출사표 매수 추가 제한 — 기본 꺼짐(전부 차단), 켜져도
  // 동시 2부대·1주·근거 1개·버림 전술 금지·분기 손실 한도. 매도는 미적용(회군 보장).
  if (isBuy && draft.order_type === 'scout') {
    const sc = scoutCorps.checkBuy(draft, today, opts);
    if (sc.blocked) return { reason: sc.reason, detail: sc.detail };
  }
  if (!Number.isInteger(draft.price) || draft.price <= 0) return { reason: 'market_order', detail: {} };

  // --- 매도는 여기까지(①②③④의 지정가) + 보유 초과·공매도 차단(지령 025 A1) ---
  // 성벽 퇴각이 막히면 안 된다(군사 지시3) — 잔고 조회 실패 시엔 차단하지 않고 통과(회군 보장).
  // 조회가 되면 보유 수량 초과 매도·무보유 매도(공매도)는 차단한다.
  if (!isBuy) {
    if (!Number.isInteger(draft.qty) || draft.qty < 1) {
      return { reason: 'draft_invalid_bad_qty', detail: { qty: draft.qty, note: '매도 수량은 1 이상 정수' } };
    }
    try {
      const bal = await api.balance();
      // 한계(군사 검토 12/7): 이미 접수된 미체결 매도 수량은 차감하지 않는다 — 같은 회군을
      // 2중 제출하면 여기는 통과하고 증권사가 거부한다. 미체결 차감은 다음 지령 후보.
      // rt_cd≠0(조회 거절)·형식 이상은 '모름'(null) — 보유 0과 구분해 회군을 막지 않는다
      const held = (bal && bal.rt === '0' && Array.isArray(bal.holdings))
        ? bal.holdings.filter((h) => h.code === draft.symbol).reduce((s, h) => s + (h.qty || 0), 0)
        : null;
      if (held != null && draft.qty > held) {
        return { reason: 'oversell', detail: { qty: draft.qty, held, note: held === 0 ? '무보유 매도(공매도) 차단' : '보유 수량 초과 매도 차단' } };
      }
    } catch (e) { /* 잔고 조회 실패 — 회군을 막지 않는다(통과). 초과분은 증권사가 거부 */ }
    return null;
  }

  const amount = draft.qty * draft.price;

  // ⑤ 1회 한도 · 하루 손실(실전 매수)
  const lim = env === 'real' ? g.per_order_limit_real : g.per_order_limit_paper;
  if (amount > lim) return { reason: 'per_order_limit', detail: { amount, limit: lim } };

  let balance = null;
  if (env === 'real') {
    // 당일 스냅샷: 없으면 08:30 이후 첫 잔고로 보완(지시6), 이전·실패는 차단
    let snap = readLedger(paths.resolveDataDir(opts), 'daily_account_snapshot')
      .find((r) => r.snapshot_date === today && r.account_type === 'real');
    if (!snap) {
      if (nowMin < SNAPSHOT_READY_MIN) return { reason: 'no_snapshot', detail: { note: '08:30 이전' } };
      try {
        balance = await api.balance();
      } catch (e) {
        return { reason: 'no_snapshot', detail: { note: '잔고 조회 실패' } };
      }
      snap = { snapshot_date: today, account_type: 'real', start_total_eval: balance.total, start_cash: balance.cash };
      ledger.append('daily_account_snapshot', Object.assign({ id: crypto.randomUUID(), created_at: new Date().toISOString() }, snap), opts);
    }
    if (!balance) {
      try {
        balance = await api.balance();
      } catch (e) {
        return { reason: 'no_snapshot', detail: { note: '잔고 조회 실패' } };
      }
    }
    // 입출금 보정(지령 031 A — 출금은 손실이 아니다): 당일 순입출금(benchmark_flows)을
    // 총평가 변화에서 제거하고 손실 한도를 판정한다(출금 20만원이 손실 20만원으로 오인되던 구멍).
    const flowsToday = benchmark.netFlows(opts, 'real', today) - benchmark.netFlows(opts, 'real', prevDateStr(today));
    const diff = balance.total - snap.start_total_eval - flowsToday;
    if (diff <= g.daily_loss_limit) return { reason: 'daily_loss', detail: { diff, flows_today: flowsToday, limit: g.daily_loss_limit } };
  }

  // ⑥ 군령 3종(매수만 — REQ-015)
  // 군량: 매수 후 남을 현금 — '실전'은 guard에 cash_floor_won(지령 045 A3, 4칸 구조의
  // 현금 하한)이 있으면 절대액(주문 뒤 현금 ≥ 하한)으로 판정. 모의는 기존 비율(30%) 유지
  // (군사 지적 045 — 4칸은 실전 원금 구조라 모의까지 완화하지 않는다).
  // ※ 지령 046 A(수습 원칙): 운영 guard에는 cash_floor_won을 '설정하지 않는다' — 2027년 3월
  //   분기 회의 심사까지 기존 ration30 유지. 아래 절대액 분기는 기능만 보존(설정 시 동작).
  const useFloor = env === 'real' && typeof g.cash_floor_won === 'number' && Number.isFinite(g.cash_floor_won);
  if (!balance) {
    try {
      balance = await api.balance();
    } catch (e) {
      return { reason: useFloor ? 'cash_floor' : 'ration30', detail: { note: '잔고 조회 실패(안전 차단)' } };
    }
  }
  const cashAfter = balance.cash - amount;
  if (useFloor) {
    if (cashAfter < g.cash_floor_won) {
      return { reason: 'cash_floor', detail: { cash_after: cashAfter, floor: g.cash_floor_won } };
    }
  } else {
    const ratio = balance.total > 0 ? cashAfter / balance.total : 0;
    if (ratio < g.cash_ratio_min) {
      return { reason: 'ration30', detail: { cash_after_pct: (ratio * 100).toFixed(2), min_pct: g.cash_ratio_min * 100 } };
    }
  }

  // 복수 매매: 당일 확정 손실(포로 발생)이 있으면 신규 매수 금지
  const revenge = readLedger(paths.resolveDataDir(opts), 'captive_ledger')
    .some((r) => r.trade_date === today && r.realized_pnl < 0 && r.account_type === draft.account_type);
  if (revenge) return { reason: 'revenge', detail: { date: today } };

  // 상관 0.7: 보유 종목과 최근 60거래일 일간 수익률 피어슨(지시4)
  // 일봉은 당일 캐시(지령 020 d — 상관 검사가 주문마다 KIS를 N+1회 불러 주문 응답을 수 초씩
  // 늦추던 것 방지. 일봉은 하루 안에 안 변하므로 (환경|심볼|날짜) 키 메모리 캐시).
  // 장기 칸 면제(지령 046 D): 장기 칸 출사표와 '장기 칸 보유'끼리는 상관 0.7 검사를 건너뛴다 —
  // 장기 칸은 지수 분산 목적(KODEX+미국S&P500)이라 고상관이 전제이고, 흐름 칸 보유와는 그대로 검사.
  const draftIsLong = slotOf(draft) === 'long';
  const positions = (state.read('positions', opts) || [])
    .filter((p) => p.status === 'open' && p.account_type === draft.account_type && p.symbol !== draft.symbol)
    .filter((p) => !(draftIsLong && p.slot === 'long'));
  if (positions.length > 0) {
    const candleCached = async (symbol) => {
      const key = `${paths.resolveDataDir(opts)}|${env}|${symbol}|${today}`; // dataDir 포함 — 환경 간 오염 방지
      if (DAILY_CANDLE_CACHE.has(key)) return DAILY_CANDLE_CACHE.get(key);
      const bars = await api.dailyCandle(symbol, 120);
      DAILY_CANDLE_CACHE.set(key, bars);
      if (DAILY_CANDLE_CACHE.size > 200) DAILY_CANDLE_CACHE.clear(); // 단순 상한(날짜 바뀌면 자연 미스)
      return bars;
    };
    let candBars;
    try {
      candBars = await candleCached(draft.symbol);
    } catch (e) {
      return { reason: 'correlation', detail: { note: 'data_unavailable', with: draft.symbol } };
    }
    const candReturns = returnsOf(candBars.map((b) => b.close));
    for (const p of positions) {
      let posBars;
      try {
        posBars = await candleCached(p.symbol);
      } catch (e) {
        return { reason: 'correlation', detail: { note: 'data_unavailable', with: p.symbol } };
      }
      const posReturns = returnsOf(posBars.map((b) => b.close));
      const n = Math.min(candReturns.length, posReturns.length);
      const r = pearson(candReturns, posReturns);
      const sampleInsufficient = n < 60;
      if (r >= g.correlation_max) {
        return {
          reason: 'correlation',
          detail: Object.assign({ with: p.symbol, corr: Number(r.toFixed(2)), sample_n: n }, sampleInsufficient ? { sample_insufficient: true } : {}),
        };
      }
    }
  }

  // ⑦ 관직(실전) / 세력전(모의 nation) 한도
  const allPos = (state.read('positions', opts) || []).filter((p) => p.status === 'open');
  if (env === 'real') {
    const limits = generalRank.getLimits(opts); // 상태 없으면 안전 기본 현령
    const mine = allPos.filter((p) => p.account_type === 'real');
    // 칸별 한도(지령 045 A2 — 4칸 구조, 실전 코어 종목에 한해): 장기 칸(core-long 접두
    // request_id 또는 slot='long')은 장기 칸 보유끼리만 합산해 long_cap_won(기본 300,000),
    // 흐름 칸은 비장기 보유끼리만 기존 관직 한도로 — 서로 잠식하지 않는다.
    if (LONG_SYMBOLS.includes(draft.symbol)) {
      const coreCfg = corePlan.config(opts);
      // 장기 칸 한도: KODEX는 전용 30만(long_cap_won), 360750은 기존 종목당 한도 안(5주 약
      // 12.2만 ≤ 20만 — 지령 046 D '변경 불필요')이라 관직 한도를 그대로 쓴다.
      const longCap = draft.symbol === CORE_SYMBOL
        ? ((typeof coreCfg.long_cap_won === 'number' && coreCfg.long_cap_won > 0) ? coreCfg.long_cap_won : 300000)
        : limits.perStockLimitWon;
      const same = mine.filter((p) => p.symbol === draft.symbol);
      const longAmt = same.filter((p) => p.slot === 'long').reduce((s, p) => s + p.qty * p.avg_price, 0);
      const flowAmt = same.filter((p) => p.slot !== 'long').reduce((s, p) => s + p.qty * p.avg_price, 0);
      if (isLongSlotDraft(draft)) {
        if (longCap != null && longAmt + amount > longCap) { // null = 승상 재량(기존 per_stock과 동일 의미)
          return { reason: 'nation_limit', detail: { kind: 'long_slot', have: longAmt, add: amount, limit: longCap } };
        }
      } else if (limits.perStockLimitWon != null && flowAmt + amount > limits.perStockLimitWon) {
        return { reason: 'nation_limit', detail: { kind: 'per_stock', have: flowAmt, add: amount, limit: limits.perStockLimitWon } };
      }
    } else {
      const sameAmt = mine.filter((p) => p.symbol === draft.symbol).reduce((s, p) => s + p.qty * p.avg_price, 0);
      if (limits.perStockLimitWon != null && sameAmt + amount > limits.perStockLimitWon) {
        return { reason: 'nation_limit', detail: { kind: 'per_stock', have: sameAmt, add: amount, limit: limits.perStockLimitWon } };
      }
    }
    const symbols = new Set(mine.map((p) => p.symbol));
    if (limits.concurrentMax != null && !symbols.has(draft.symbol) && symbols.size >= limits.concurrentMax) {
      return { reason: 'nation_limit', detail: { kind: 'concurrent', open: symbols.size, limit: limits.concurrentMax } };
    }
  }
  // ⑦-보강(TSK-020 / REQ-023): 인용 가설 '최고 등급' 기준 병력 상한 —
  //   검증됨=관직 한도 전부 / 검증 중=절반(버림) / 가설=정찰대 10명 고정(승상 재량도 동일).
  //   제출 시점의 장부 등급을 읽는다. 매도는 미적용(위에서 이미 반환).
  //   실전에만 적용(2026-11-26 군주 결정) — 모의 세력전은 미적용(근거 가설 ID 필수는 ②에서 모의도 유지).
  if (env === 'real') {
    const ids = draft.hypothesis_ids || [];
    const bookItems = (state.read('hypothesis_book', opts) || { items: [] }).items;
    const rankOf = { verified: 3, testing: 2, hypothesis: 1 };
    let best = null;
    for (const hid of ids) {
      const h = bookItems.find((x) => x.id === hid);
      if (h && rankOf[h.status] && (!best || rankOf[h.status] > rankOf[best])) best = h.status;
    }
    if (best) {
      const limits = generalRank.getLimits(opts);
      const base = limits.perStockTroopsMax; // null = 승상 재량
      let cap = null;
      if (best === 'verified') cap = base; // 전부(재량=무제한)
      else if (best === 'testing') cap = base != null ? Math.floor(base / 2) : null;
      else cap = 10; // 가설 — 정찰대 10명 고정
      if (cap != null && draft.troops > cap) {
        return { reason: 'grade_cap', detail: { grade: best, cap, troops: draft.troops } };
      }
    }
  }
  if (env !== 'real' && draft.nation) {
    // REQ-009 세력전: 나라별 동시 2종목·종목당 250,000원
    const mine = allPos.filter((p) => p.account_type === 'paper' && p.nation === draft.nation);
    const sameAmt = mine.filter((p) => p.symbol === draft.symbol).reduce((s, p) => s + p.qty * p.avg_price, 0);
    if (sameAmt + amount > 250000) {
      return { reason: 'nation_limit', detail: { kind: 'nation_per_stock', have: sameAmt, add: amount, limit: 250000 } };
    }
    const symbols = new Set(mine.map((p) => p.symbol));
    if (!symbols.has(draft.symbol) && symbols.size >= 2) {
      return { reason: 'nation_limit', detail: { kind: 'nation_concurrent', open: symbols.size, limit: 2 } };
    }
  }

  return null;
}

// --- 체결조회: 10초 간격 최대 1분(설정 주입 가능) ---
async function pollFill(api, odno, today, opts) {
  const pollMs = opts.fillPollMs != null ? opts.fillPollMs : FILL_POLL_MS;
  const maxMs = opts.fillPollMax != null ? opts.fillPollMax : FILL_POLL_MAX;
  const ymd = today.replace(/-/g, '');
  const deadline = Date.now() + maxMs;
  let lastRow = null;
  for (;;) {
    try {
      const f = await api.fills(ymd);
      const row = (f.rows || []).find((x) => x.odno === odno);
      if (row) {
        lastRow = row;
        if (row.cancelled === 'Y' && row.filled === 0) return { status: 'cancelled', row };
        if (row.filled > 0 && row.remain === 0) return { status: 'filled', row };
        if (row.filled > 0) return { status: 'partial', row };
      }
    } catch (e) {
      // 체결조회 실패는 치명 아님 — 재시도
    }
    if (Date.now() >= deadline) break;
    await sleep(pollMs);
  }
  return { status: 'submitted', row: lastRow };
}

// --- 단일 진입: submit(draft, opts) ---
// draft: order_draft 형태 + qty·price(지정가)·reason. opts: { dataDir, keysPath, baseUrls, gapMs, now, fillPollMs, fillPollMax, adapter, orderDeadlineMs }
// 반환: 차단 {ok:false, blocked:true, reason, detail} / 상한 초과(미전송) {ok:false, timeout:true, error}
//      / 전송 {ok:true, result, fill:null, fill_status:'pending', fillPromise} / 오류 {ok:false, error}
// 지령 022: KIS 접수 즉시 submitted 기록·즉시 반환 — 체결 감시(pollFill)는 응답 뒤 비동기(fillPromise).
//          주문 경로 전체 상한(기본 30초): 전송 '전' 초과는 안전 중단(미전송 — 재주문 안전),
//          전송 중 초과는 기존 ORDER_UNKNOWN(어댑터 30초) 의미 유지.
async function submit(draft, opts) {
  opts = opts || {};
  const env = draft.account_type === 'real' ? 'real' : 'mock';
  const today = kstParts(opts.now || new Date()).date;
  const deadlineAt = Date.now() + (opts.orderDeadlineMs != null ? opts.orderDeadlineMs : 30000);

  let api;
  try {
    // 실전 전송은 경로별 정책(기본 거부) — 허용 경로가 아니면 어댑터 주문이 비활성으로 거부한다.
    api = await makeAdapter(env, opts, env === 'real' && realOrderAllowed(draft, opts));
  } catch (e) {
    // dry-run(지령 027 B)은 키·어댑터 없이도 검사를 돈다 — 잔고 의존 검사(oversell 등)는
    // '조회 실패' 경로로 빠진다(매도는 통과 설계). 매수 dry-run은 잔고 검사가 보수 차단될 수 있음.
    if (!!opts.dryRun) api = null;
    else return { ok: false, error: e.message };
  }

  const block = await runChecks(draft, env, api, opts);
  const baseRow = {
    draft_id: draft.id || null,
    account_type: draft.account_type, nation: draft.nation || null,
    // order_type: 주문 방식은 전부 지정가 — scout(정찰대)만 유형 표시(지령 026 D, 장부 사후 분리·배선 식별용)
    symbol: draft.symbol, side: draft.side, order_type: draft.order_type === 'scout' ? 'scout' : 'limit',
    price: draft.price, qty: draft.qty, amount: (draft.qty || 0) * (draft.price || 0),
    // 출사표 핵심 필드 — 나중 체결(매복) 시 그림자가 positions를 복원할 근거(매수 자동 반영)
    stop_price: draft.stop_price != null ? draft.stop_price : null,
    target_price: draft.target_price != null ? draft.target_price : null,
    deadline: draft.deadline || null,
    hypothesis_ids: Array.isArray(draft.hypothesis_ids) ? draft.hypothesis_ids : null,
    corps: typeof draft.corps === 'string' ? draft.corps : undefined, // 책사 부대 표시(지령 031 — 체결 배선 식별)
    // 칸 표시(지령 045): 장기 칸 체결은 positions 복원 시 slot을 이어받는다(매복 체결 포함).
    // long은 실전 코어 종목만 유효(slotOf — 위장 무효, 군사 지적 045)
    slot: slotOf(draft),
    // 수습 리허설 표식(지령 048 — 군사 지적 중1): 세력전 집계가 이 행을 제외한다.
    // telegram 경로에서만 기록(군사 재확인 메모 2 — 다른 경로가 이 플래그로 세력전
    // 집계를 빠져나가는 스푸핑 여지 봉쇄).
    probation_drill: draft.probation_drill === true && draft.created_by === 'telegram' ? true : undefined,
    confirmed: draft.user_confirmed === true, reason: draft.reason || null,
    created_by: draft.created_by || null,
  };
  if (block) {
    logOrder(Object.assign({}, baseRow, {
      status: 'blocked', block_reason: block.reason, detail: Object.assign({}, block.detail, !!opts.dryRun ? { dry_run: true } : null),
      broker_order_no: null, filled_at: null,
    }), opts);
    return { ok: false, blocked: true, dryRun: !!opts.dryRun || undefined, reason: block.reason, detail: block.detail, error: `관문 차단(${block.reason})` };
  }

  // dry-run(지령 027 B): 7단계 검사 '통과'까지만 — 전송 0. 장부엔 dryrun_pass로 남겨
  // 점검 증적을 보존한다(submitted와 혼동 없음 — 체결 감시·watchSorties는 submitted만 본다).
  if (!!opts.dryRun) {
    logOrder(Object.assign({}, baseRow, {
      status: 'dryrun_pass', block_reason: null, broker_order_no: null, filled_at: null,
      detail: { note: '검사 통과 - 전송 안 함(dry-run)' },
    }), opts);
    return { ok: true, dryRun: true, sent: false, note: '7단계 검사 통과 - 전송 안 함' };
  }

  // 경로 상한(지령 022): 검사 단계에서 상한을 넘겼으면 '전송 전' 안전 중단 — KIS 미전송이므로
  // rejected로 기록(unknown 아님). 사건(10:42)에서 검사+gap 대기만 14초였던 경로의 폭주 방지.
  if (Date.now() > deadlineAt) {
    logOrder(Object.assign({}, baseRow, {
      status: 'rejected', block_reason: null,
      detail: { error: `주문 경로 상한 초과(검사 단계) — 미전송, 새 request_id로 재주문 안전`, deadline_ms: opts.orderDeadlineMs != null ? opts.orderDeadlineMs : 30000 },
      broker_order_no: null, filled_at: null,
    }), opts);
    return { ok: false, timeout: true, error: '주문 경로 상한 초과 — 전송 전 중단(미전송, 재주문 안전)' };
  }

  // 통과 → 전송(실전은 어댑터 비활성(TSK-012 전)이라 여기서 거부됨 — 전송 0 유지)
  let res;
  const orderT0 = Date.now(); // 정찰 측정(지령 026 D): 주문 응답 시간
  try {
    res = await api.order(draft.side, draft.symbol, draft.qty, draft.price);
  } catch (e) {
    // ORDER_UNKNOWN(지령 020): 주문이 증권사에 '도달했을 수 있는' 실패 — rejected로 오기록하면
    // 실제 접수·체결 시 포지션·하루 손실 추적이 전부 빠진다(와이씨 사고의 정확한 경로).
    // status='unknown'으로 구분해 수동 확인(주문체결조회) 대상임을 장부에 남긴다.
    const unknown = /^ORDER_UNKNOWN/.test(String(e.message || ''));
    logOrder(Object.assign({}, baseRow, {
      status: unknown ? 'unknown' : 'rejected', block_reason: null,
      detail: { error: e.message, action: unknown ? '주문체결조회로 접수 여부 확인 필수 — 재전송 금지' : undefined },
      broker_order_no: null, filled_at: null,
    }), opts);
    return { ok: false, unknown: unknown || undefined, error: e.message };
  }
  if (res.rt !== '0') {
    logOrder(Object.assign({}, baseRow, {
      status: 'rejected', block_reason: null, detail: { msg: res.msg },
      broker_order_no: res.odno || null, filled_at: null,
    }), opts);
    return { ok: false, error: res.msg, result: res };
  }

  // 지령 022: KIS 접수 '즉시' submitted 기록 + 즉시 반환. 미체결로 끝나면 이 행이 최종(옛 단일행과
  // 동일 의미·watchSorties의 예약 탐색 키). 체결 감시는 아래 비동기에서 2행째(filled)로 보강.
  logOrder(Object.assign({}, baseRow, {
    status: 'submitted', block_reason: null,
    broker_order_no: res.odno || null, filled_at: null,
    detail: { fill_async: true },
  }), opts);

  // 정찰 측정 자동 기록(지령 026 D 4항): 접수 — 응답 시간·지정가. 실험 장부 분리(scout_ledger).
  if (draft.order_type === 'scout') {
    try {
      scoutCorps.recordOrder({
        unit_id: draft.id || res.odno, date: today, symbol: draft.symbol, side: draft.side,
        limit_price: draft.price, qty: draft.qty, response_ms: Date.now() - orderT0,
        broker_order_no: res.odno || null,
      }, opts);
    } catch (e) { /* 측정 기록 실패는 주문을 막지 않는다 */ }
  }

  // 체결조회(10초 간격 최대 1분 — ARC-003)는 응답 '뒤' 비동기 — 응답을 쥐고 있던 73초 사고(12/2)의 수술점.
  // 체결 도달 시 filled/partial/cancelled 행을 '추가'(2행 패턴 — watchSorties와 동일, 소비자는 filled만 집계).
  // 멱등: 같은 (계좌, 주문번호)의 체결 행이 이미 있으면(watchSorties 선기록) 생략. 실패는 삼키고 상태만 반환.
  const fillPromise = (async () => {
    try {
      const fill = await pollFill(api, res.odno, today, opts);
      if (['filled', 'partial', 'cancelled'].includes(fill.status)) {
        const dup = readLedger(paths.resolveDataDir(opts), 'order_log').some((r) =>
          r.account_type === baseRow.account_type && r.broker_order_no === res.odno
          && r.side === baseRow.side && ['filled', 'partial', 'cancelled'].includes(r.status));
        if (!dup) {
          logOrder(Object.assign({}, baseRow, {
            status: fill.status, block_reason: null,
            broker_order_no: res.odno || null,
            filled_at: fill.status === 'filled' || fill.status === 'partial' ? new Date().toISOString() : null,
            detail: fill.row ? { filled: fill.row.filled, remain: fill.row.remain, avgFill: fill.row.avgFill } : {},
            source: 'gate_fill_async',
          }), opts);
          // 부대 체결 기록(지령 031 B3 — 군사 심각 4): corps_ledger fill(멱등)
          if (draft.corps && (fill.status === 'filled' || fill.status === 'partial') && fill.row) {
            try {
              advisorCorps.recordFill({ advisor: draft.corps, unit_trade_id: draft.id || res.odno, date: today, symbol: draft.symbol, qty: fill.row.filled != null ? fill.row.filled : draft.qty, fill_price: fill.row.avgFill != null ? fill.row.avgFill : draft.price, broker_order_no: res.odno || null }, opts);
            } catch (e) { /* 부대 기록 실패는 체결 감시를 막지 않는다 */ }
          }
          // 정찰 측정 자동 기록(지령 026 D 4항): 체결 — 지정가 대비 체결가(미끄러짐)
          if (draft.order_type === 'scout' && (fill.status === 'filled' || fill.status === 'partial') && fill.row) {
            try {
              scoutCorps.recordFill({
                unit_id: draft.id || res.odno, date: today, symbol: draft.symbol, side: draft.side,
                limit_price: draft.price, fill_price: fill.row.avgFill != null ? fill.row.avgFill : null,
                filled_qty: fill.row.filled != null ? fill.row.filled : null, broker_order_no: res.odno || null,
              }, opts);
            } catch (e) { /* 측정 기록 실패는 체결 감시를 막지 않는다 */ }
          }
        }
      }
      return fill;
    } catch (e) {
      return { status: 'error', error: String(e.message || '') }; // 감시 실패는 치명 아님 — fills 조회로 확인 가능
    }
  })();

  return { ok: true, result: res, fill: null, fill_status: 'pending', fillPromise };
}

// --- 조회 통로(관문용): 주문이 아닌 함수만 — price/balance/fills/dailyCandle ---
const DAILY_CANDLE_CACHE = new Map(); // 상관 검사용 일봉 당일 캐시(지령 020 d)
const QUERY_FNS = { price: 'quote', balance: 'balance', fills: 'fills', dailyCandle: 'dailyCandle', dailyIndexCandle: 'dailyIndexCandle', dailyCandleRange: 'dailyCandleRange', dailyIndexCandleRange: 'dailyIndexCandleRange', investorDaily: 'investorDaily', investorDailyAt: 'investorDailyAt', investorByStock: 'investorByStock', overseasIndexDaily: 'overseasIndexDaily' };
async function query(env, fn, args, opts) {
  const mapped = QUERY_FNS[fn];
  if (!mapped) throw new Error(`조회 불가 함수: ${fn} — 주문은 gate.submit만`);
  const api = await makeAdapter(env, opts || {});
  return api[mapped](...(args || []));
}

// --- 정정·취소(STOP 검사 후 어댑터 경유 — gate만이 유일 통로) ---
// 실전 정정·취소는 aside_chat 실전 주문이 허용된 경우에만(기존 주문의 축소·철회 동작).
function realAmendAllowed(opts) {
  return realOrderAllowed({ created_by: 'aside_chat', user_confirmed: true, reason: 'amend' }, opts);
}
async function amend(env, [orgno, odno, qty, newPrice], opts) {
  const g = guard.loadGuard(opts);
  if (!g) throw new Error('관문 차단(guard_missing)');
  if (fs.existsSync(g.stop_file_path)) throw new Error('관문 차단(stop_file)');
  const api = await makeAdapter(env, opts || {}, env === 'real' && realAmendAllowed(opts || {}));
  return api.modify(orgno, odno, qty, newPrice);
}
async function revoke(env, [orgno, odno, qty], opts) {
  const g = guard.loadGuard(opts);
  if (!g) throw new Error('관문 차단(guard_missing)');
  if (fs.existsSync(g.stop_file_path)) throw new Error('관문 차단(stop_file)');
  const api = await makeAdapter(env, opts || {}, env === 'real' && realAmendAllowed(opts || {}));
  return api.cancel(orgno, odno, qty);
}

// --- 검사 미리보기(전송·기록 없음) — 실행 모달(SCR-001)의 검사 결과판용 ---
async function precheck(draft, opts) {
  opts = opts || {};
  const env = draft.account_type === 'real' ? 'real' : 'mock';
  const api = await makeAdapter(env, opts, false); // 미리보기는 전송 불가 어댑터
  const block = await runChecks(draft, env, api, opts);
  return {
    blocked: !!block,
    reason: block ? block.reason : null,
    detail: block ? block.detail : null,
    realAllowed: env !== 'real' ? true : realOrderAllowed(draft, opts),
  };
}

module.exports = { submit, precheck, query, amend, revoke, realOrderAllowed, pearson, returnsOf };
