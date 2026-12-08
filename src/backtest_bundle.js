'use strict';

// 백테스트 묶음 (지령 025 B — 다음 전략의 근거)
//
// 한 줄 요약: KODEX 200 일봉(2021~)으로 ① 핵심 보유 4방식 비교 ② 장료 선발대 3안 비교
// ③ 여몽 추세 규칙(대리)을 돌린다. 지령 019·021 원칙 그대로:
//  - 미래 참조 금지: d일의 판단은 d-1 종가까지의 정보만, 진입·전환은 d일 시가.
//  - 비용: 수수료 1.5bp/편도 + 슬리피지 5원(ETF 1호가), ETF 매도 거래세 0.
//  - 표본 외 1회: 설계 2021~2023 / 검증 2024~ 구분 집계.
//  - 대리 규칙 표시: 신호는 backtest_c2와 같은 4신호 재정규화(s3 SOX·s5 이벤트 달력 제외),
//    여몽은 KODEX 대리(개별 성·재무 데이터 없음), 외국인은 시장 전체 수급.

const bt = require('./backtest_c2');

const FEE = 1.5 / 10000; // 편도
const SLIP = 5; // 원
const r2 = (x) => Math.round(x * 100) / 100;

function maAt(closes, i, n) {
  if (i + 1 < n) return null;
  let s = 0;
  for (let k = i - n + 1; k <= i; k++) s += closes[k];
  return s / n;
}

// 자본곡선 지표: MDD(%)와 최장 회복 기간(고점→회복 거래일)
function curveStats(equity) {
  let peak = equity[0], peakIdx = 0, mdd = 0;
  let worstRecovery = 0, openRecovery = null;
  for (let i = 1; i < equity.length; i++) {
    if (equity[i] >= peak) {
      if (openRecovery != null) { worstRecovery = Math.max(worstRecovery, i - openRecovery); openRecovery = null; }
      peak = equity[i]; peakIdx = i;
    } else {
      if (openRecovery == null) openRecovery = peakIdx;
      const dd = (equity[i] / peak - 1) * 100;
      if (dd < mdd) mdd = dd;
    }
  }
  const unrecovered = openRecovery != null ? equity.length - 1 - openRecovery : 0;
  return { mddPct: r2(mdd), recoveryDays: worstRecovery, unrecoveredDays: unrecovered };
}

function yearlyFromEquity(dates, equity) {
  const out = {};
  let prevYearEnd = equity[0];
  for (let i = 1; i < equity.length; i++) {
    const y = dates[i].slice(0, 4);
    const nextY = i + 1 < dates.length ? dates[i + 1].slice(0, 4) : null;
    if (nextY !== y) { out[y] = r2((equity[i] / prevYearEnd - 1) * 100); prevYearEnd = equity[i]; }
  }
  return out;
}

// 신호 시계열(d일 종가 시점 판단치 — backtest_c2.fullSignalsAt 재사용)
function signalSeries(ctx, kospiBars) {
  const on = new Array(kospiBars.length).fill(false);
  for (let d = 0; d < kospiBars.length; d++) {
    const s = bt.fullSignalsAt(ctx, d);
    const cnt = [s.s1, s.s2 === true, s.s4 === true, s.s6].filter(Boolean).length;
    on[d] = cnt >= 3 && s.s6; // 실전 '4/6 이상'의 4신호 재정규화(backtest_c2와 동일 관례)
  }
  return on;
}

// ---------- B1. 핵심 보유(코어) 4방식 ----------
// 전략: hold(그냥 보유) / dca(월 1회 분할 — 금액가중 주의) / signal(신호등 충족일만 보유) /
// ma20(전일 종가 > 전일 20일선일 때만 보유). 전환은 다음 날 시가, 편도 비용.
function coreCompare(opts) {
  const { kodexBars, kospiBars, vixByDate, investorByDate, designTo } = opts;
  const ctx = { kospiBars, vixByDate, investorByDate };
  const sigOn = signalSeries(ctx, kospiBars);
  const sigByDate = new Map(kospiBars.map((b, i) => [b.date, sigOn[i]]));
  const closes = kodexBars.map((b) => b.close);
  const dates = kodexBars.map((b) => b.date);

  // 포지션 시계열(인덱스 d에 '그날 보유 여부') — d-1 정보로 결정
  const posOf = {
    hold: () => true,
    signal: (d) => d >= 1 && sigByDate.get(dates[d - 1]) === true,
    ma20: (d) => { const m = maAt(closes, d - 1, 20); return d >= 1 && m != null && closes[d - 1] > m; },
  };

  const results = {};
  const curves = {}; // 혼합안(지령 026 B1) 계산용 자본곡선 보존
  const years = (kodexBars.length - 1) / 252; // 거래일수 기반(연도 문자열 뺄셈은 과대 — 군사 검토 12/7)
  const dvIdx = dates.findIndex((x) => x > designTo);
  const statsOf = (equity, extra) => Object.assign({
    totalPct: r2((equity[equity.length - 1] - 1) * 100),
    cagrPct: r2((Math.pow(equity[equity.length - 1], 1 / years) - 1) * 100),
    designPct: dvIdx > 0 ? r2((equity[dvIdx - 1] - 1) * 100) : null,
    validPct: dvIdx > 0 ? r2((equity[equity.length - 1] / equity[dvIdx - 1] - 1) * 100) : null,
    yearly: yearlyFromEquity(dates, equity),
  }, curveStats(equity), extra || {});
  for (const key of ['hold', 'signal', 'ma20']) {
    let cash = 1, units = 0, switches = 0;
    const equity = [1];
    let pos = false;
    for (let d = 1; d < kodexBars.length; d++) {
      const want = posOf[key](d);
      if (want !== pos) {
        const px = want ? kodexBars[d].open + SLIP : kodexBars[d].open - SLIP;
        if (want) { units = (cash * (1 - FEE)) / px; cash = 0; }
        else { cash = units * px * (1 - FEE); units = 0; }
        switches++;
        pos = want;
      }
      equity.push(cash + units * kodexBars[d].close);
    }
    curves[key] = equity;
    results[key] = statsOf(equity, { switches });
  }

  // 혼합안(지령 026 B1): 자본을 두 주머니로 갈라 각각 독립 복리 — 재조정(리밸런싱) 없음.
  // mixNN = 보유 NN% + 신호등 필터 (100-NN)%.
  for (const [key, w] of [['mix50', 0.5], ['mix30', 0.3], ['mix70', 0.7]]) {
    const equity = curves.hold.map((h, i) => w * h + (1 - w) * curves.signal[i]);
    results[key] = statsOf(equity, { weights: `보유 ${Math.round(w * 100)}% + 신호등 ${Math.round((1 - w) * 100)}%`, note: '재조정 없음(두 주머니 독립 복리)' });
  }

  // dca: 매월 첫 거래일 시가에 1단위 투입(금액가중 — 다른 셋과 직접 비교 불가, 주석 표시)
  {
    let invested = 0, units = 0;
    let lastMonth = '';
    const ratio = []; // 평가/투입 비율 곡선
    for (let d = 0; d < kodexBars.length; d++) {
      const m = dates[d].slice(0, 7);
      if (m !== lastMonth) { lastMonth = m; const px = kodexBars[d].open + SLIP; units += (1 * (1 - FEE)) / px; invested += 1; }
      ratio.push((units * kodexBars[d].close) / invested);
    }
    const stats = curveStats(ratio);
    results.dca = Object.assign({
      totalPct: r2((ratio[ratio.length - 1] - 1) * 100),
      note: '금액가중(투입 대비 평가) — 시간가중인 다른 셋과 직접 비교 불가',
      months: invested,
      yearly: yearlyFromEquity(dates, ratio),
    }, stats);
  }
  return {
    proxyNote: '신호 = backtest_c2 4신호 재정규화(s3 SOX·s5 이벤트 달력 제외, 3/4 이상 + s6 필수)',
    costNote: `수수료 ${FEE * 10000}bp/편도 + 슬리피지 ${SLIP}원, 전환은 다음 날 시가(미래 참조 없음). 가정: 현금 보유 구간 무이자 · 신호가 하루 꺼졌다 켜지면 재전환(왕복 비용 반영) · CAGR는 거래일/252 기반`,
    strategies: results,
  };
}

// ---------- B2. 장료 선발대 3안 ----------
// 충족 = 신호등(위 재정규화) 켜짐 에피소드. 에피소드당 1회만 진입.
//  원안: 충족 후 3거래일 넘게 길목 미진입(종가가 상단 위) 또는 종가 ≥ 상단 +5% → 다음 날 시가 진입.
//  금지 적용안: 원안 + 코스피 최근 5거래일 +10% 초과면 그날 진입 보류(신호5는 달력 부재로 제외 — 대리).
//  길목 대기: 충족 중 지정가(상단, 호가 5원 내림)로 대기 — 저가 ≤ 지정가면 체결(에피소드 내 15거래일 창).
// 청산 공통: 성벽 -4%(종가) / 깃발 +8%(종가) / 60거래일 만기 종가.
function vanguardCompare(opts) {
  const { kodexBars, kospiBars, vixByDate, investorByDate, designTo } = opts;
  const ctx = { kospiBars, vixByDate, investorByDate };
  const sigOn = signalSeries(ctx, kospiBars);
  const kodexByDate = new Map(kodexBars.map((b, i) => [b.date, i]));
  const kCloses = kodexBars.map((b) => b.close);
  const kospiCloses = kospiBars.map((b) => b.close);

  const upperAt = (ki) => { const m = maAt(kCloses, ki, 20); return m == null ? null : Math.floor((m * 1.01) / 5) * 5; };
  const kospi5dOver10 = (d) => d >= 5 && (kospiCloses[d] / kospiCloses[d - 5] - 1) * 100 > 10;

  const simExit = (entryIdx, entryPx) => {
    let exitIdx = Math.min(entryIdx + 60, kodexBars.length - 1);
    let stopped = false, flagged = false;
    for (let j = entryIdx; j <= exitIdx; j++) {
      const chg = kodexBars[j].close / entryPx - 1;
      if (chg <= -0.04) { exitIdx = j; stopped = true; break; }
      if (chg >= 0.08) { exitIdx = j; flagged = true; break; }
    }
    const exitPx = kodexBars[exitIdx].close - SLIP;
    return { exitIdx, retPct: r2((exitPx / entryPx - 1 - FEE * 2) * 100), stopped, flagged };
  };

  const variants = { original: [], banned: [], waitOnly: [] };
  let episode = null; // { startD, entered: {original,banned,waitOnly}, metDays }
  for (let d = 1; d < kospiBars.length - 1; d++) {
    if (sigOn[d] && !sigOn[d - 1]) episode = { startD: d, entered: { original: false, banned: false, waitOnly: false } };
    if (!sigOn[d]) { episode = null; continue; }
    if (!episode) episode = { startD: d, entered: { original: false, banned: false, waitOnly: false } };
    const ki = kodexByDate.get(kospiBars[d].date);
    if (ki == null || ki < 20) continue;
    const upper = upperAt(ki);
    if (upper == null) continue;
    const close = kodexBars[ki].close;
    const metDays = d - episode.startD; // 충족일 제외 경과 거래일
    const runaway = close >= upper * 1.05;
    const late = metDays > 3 && close > upper;

    for (const v of ['original', 'banned']) {
      if (episode.entered[v]) continue;
      if (!(late || runaway)) continue;
      if (v === 'banned' && kospi5dOver10(d)) continue; // 과열 금지(신호5 제외 — 대리)
      const nIdx = kodexByDate.get(kospiBars[d + 1] ? kospiBars[d + 1].date : null);
      if (nIdx == null) continue;
      const entryPx = kodexBars[nIdx].open + SLIP;
      const t = simExit(nIdx, entryPx);
      variants[v].push(Object.assign({ entryDate: kodexBars[nIdx].date, exitDate: kodexBars[t.exitIdx].date, trigger: runaway ? '상단+5%' : '3일 초과' }, t));
      episode.entered[v] = true;
    }
    // 길목 대기: 에피소드 15거래일 창 안에서 저가 ≤ 지정가면 체결.
    // 미래 참조 금지(군사 검토 12/7): ① 신호는 종가 시점 판단이라 '충족 다음 거래일'부터만
    // 주문 가능(metDays ≥ 1) ② 지정가는 전일 종가까지의 20일선(upperAt(ki-1)) — 당일 종가가
    // 섞인 선은 장중에 알 수 없다.
    if (!episode.entered.waitOnly && metDays >= 1 && metDays <= 15 && ki >= 21) {
      const limitPx = upperAt(ki - 1);
      if (limitPx != null && kodexBars[ki].low <= limitPx) {
        const entryPx = Math.min(kodexBars[ki].open, limitPx) + SLIP;
        const t = simExit(ki, entryPx);
        variants.waitOnly.push(Object.assign({ entryDate: kodexBars[ki].date, exitDate: kodexBars[t.exitIdx].date, trigger: '길목 체결' }, t));
        episode.entered.waitOnly = true;
      }
    }
  }

  const section = (list) => {
    const agg = (sub) => {
      const rets = sub.map((t) => t.retPct);
      const wins = sub.filter((t) => t.retPct > 0).length;
      return {
        trades: sub.length,
        avgPct: sub.length ? r2(rets.reduce((s, x) => s + x, 0) / sub.length) : null,
        winRatePct: sub.length ? r2((wins / sub.length) * 100) : null,
        sumPct: r2(rets.reduce((s, x) => s + x, 0)),
        stopOutPct: sub.length ? r2((sub.filter((t) => t.stopped).length / sub.length) * 100) : null,
        mddPct: bt.maxDrawdownPct(rets),
      };
    };
    const yearly = {};
    for (const t of list) (yearly[t.entryDate.slice(0, 4)] = yearly[t.entryDate.slice(0, 4)] || []).push(t);
    return Object.assign(agg(list), {
      design: agg(list.filter((t) => t.entryDate <= designTo)),
      valid: agg(list.filter((t) => t.entryDate > designTo)),
      yearly: Object.fromEntries(Object.entries(yearly).map(([y, l]) => [y, agg(l)])),
      tradeList: list,
    });
  };
  return {
    proxyNote: '충족 = 4신호 재정규화 에피소드(에피소드당 1회, 하루 꺼지면 새 에피소드로 재진입 허용). 금지 조건 중 신호5(이벤트 달력)는 재현 불가로 제외 — 코스피 5일 +10%만 적용(대리). 보유 중 새 진입은 중복 모델 없이 단순 합산',
    original: section(variants.original),
    banned: section(variants.banned),
    waitOnly: section(variants.waitOnly),
  };
}

// ---------- B4(부분). 여몽 추세 추종 — KODEX 대리 ----------
// 진입 신호: ① 종가가 20일선 상향 돌파 + 20일 신고가, 또는 ② 시장 외국인 3일 연속 순매수 +
// 거래량 20일 평균 1.5배. 진입 다음 날 시가(+슬리피지), 20·60거래일 뒤 종가 청산(비용 왕복).
// 기준선: 모든 날 같은 방식으로 진입했을 때의 평균(무조건 진입) — 초과수익으로 비교.
function yeomongKodex(opts) {
  const { kodexBars, investorByDate, designTo } = opts;
  const closes = kodexBars.map((b) => b.close);
  const vols = kodexBars.map((b) => b.vol != null ? b.vol : b.volume);
  const dates = kodexBars.map((b) => b.date);

  const fwd = (d, n) => {
    if (d + 1 >= kodexBars.length || d + 1 + n >= kodexBars.length) return null;
    const entry = kodexBars[d + 1].open + SLIP;
    const exit = kodexBars[d + 1 + n].close - SLIP;
    return r2((exit / entry - 1 - FEE * 2) * 100);
  };

  const events = [];
  for (let d = 21; d < kodexBars.length; d++) {
    const m = maAt(closes, d, 20), mPrev = maAt(closes, d - 1, 20);
    const breakout = m != null && mPrev != null && closes[d] > m && closes[d - 1] <= mPrev;
    // 신고가 비교는 '직전 19일(당일 제외)' 고가 — 당일 고가 포함 비교는 돌파와 동시 성립이
    // 사실상 불가해 경로A가 죽는다(군사 검토 12/7)
    const high20 = closes[d] >= Math.max(...kodexBars.slice(d - 19, d).map((b) => b.high));
    let streak3 = false;
    if (investorByDate) {
      streak3 = [0, 1, 2].every((k) => { const v = investorByDate.get(dates[d - k]); return v != null && v > 0; });
    }
    const volAvg = vols.slice(d - 20, d).reduce((s, x) => s + x, 0) / 20;
    const volHot = vols[d] >= volAvg * 1.5;
    const pathA = breakout && high20;
    const pathB = streak3 && volHot;
    if (pathA || pathB) events.push({ d, date: dates[d], path: pathA ? 'A(돌파+신고가)' : 'B(외국인+거래량)' });
  }

  const summarize = (list, n) => {
    const rets = list.map((e) => fwd(e.d, n)).filter((x) => x != null);
    return { events: rets.length, avgPct: rets.length ? r2(rets.reduce((s, x) => s + x, 0) / rets.length) : null, winRatePct: rets.length ? r2((rets.filter((x) => x > 0).length / rets.length) * 100) : null };
  };
  const baseline = (n) => {
    const rets = [];
    for (let d = 21; d < kodexBars.length; d++) { const r = fwd(d, n); if (r != null) rets.push(r); }
    return rets.length ? r2(rets.reduce((s, x) => s + x, 0) / rets.length) : null;
  };

  const out = { proxyNote: '여몽 규칙의 KODEX 대리 적용(개별 성 일봉·수급 데이터 없음). 외국인 = 시장 전체 순매수 — 개별 종목 수급 아님' };
  for (const n of [20, 60]) {
    const base = baseline(n);
    out[`h${n}`] = {
      all: Object.assign(summarize(events, n), { baselinePct: base, excessPct: summarize(events, n).avgPct != null ? r2(summarize(events, n).avgPct - base) : null }),
      design: summarize(events.filter((e) => e.date <= designTo), n),
      valid: summarize(events.filter((e) => e.date > designTo), n),
    };
  }
  out.eventCount = events.length;
  out.byPath = {
    A: events.filter((e) => e.path.startsWith('A')).length,
    B: events.filter((e) => e.path.startsWith('B')).length,
  };
  return out;
}

module.exports = { coreCompare, vanguardCompare, yeomongKodex, signalSeries, curveStats };
