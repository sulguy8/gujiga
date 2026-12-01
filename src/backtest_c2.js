'use strict';

// C2(재진입 신호등) 백테스트 시범 러너 (지령 019 — 이번 지령 범위: C2 한 개, 표 1장)
//
// 한 줄 요약: 과거 일봉으로 "신호가 켜진 날 다음 거래일 시가에 KODEX 200을 사서
// N거래일 들고 있으면 어땠나"를 비용까지 반영해 계산한다. 결과는 증거의 한 종류일 뿐
// — 가설 승격은 군주 판정.
//
// 정직성 표시(결과에 반드시 따라붙음):
//  - '대리 규칙': 신호 1(악재 둔화)·5(이벤트 통과)는 사람 판정이라 재현 불가.
//    1은 숫자 대리(아래), 5는 이벤트 달력이 없어 제외. 2(VIX)·3(SOX)·4(투자자)는
//    과거 데이터 미연결이라 제외 — 사용 신호는 2개(s1 대리·s6)뿐이고 "둘 다 켜짐"으로
//    재정규화했다. 원래 6신호 단계(1차=2~3개 등)와 같지 않다.
//  - point-in-time: d일 신호는 d일 종가까지만 사용, 진입은 d+1 거래일 '시가'.
//  - 비용: 수수료(bps, 편도)·슬리피지(원— KODEX 1호가 5원). KODEX 200은 ETF라 매도
//    증권거래세 0(일반 주식과 다름 — config로 조정 가능).

const DEFAULTS = {
  holdDays: 20, stopPct: -4, feeBpsPerSide: 1.5, slippageWon: 5,
};

function ma(closes, end, n) {
  if (end + 1 < n) return null;
  let s = 0;
  for (let i = end - n + 1; i <= end; i++) s += closes[i];
  return s / n;
}

// d(인덱스)일 신호 — kospiBars 기준, d일 종가까지의 데이터만 사용(point-in-time)
function signalsAt(kospiBars, d) {
  const closes = kospiBars.map((b) => b.close);
  // s6: 지수 종가 > 20일선
  const m20 = ma(closes, d, 20);
  const s6 = m20 != null && closes[d] > m20;
  // s1 대리(지령 019 예시 그대로): 최근 10거래일 내 급락일(-2% 이하)이 없으면 켜짐.
  // 있으면 "급락일 이후 저가가 급락일 저가를 깨지 않았을 때"만 켜짐(악재 둔화의 숫자 대리).
  let s1 = true;
  for (let i = Math.max(1, d - 9); i <= d; i++) {
    const chg = (closes[i] / closes[i - 1] - 1) * 100;
    if (chg <= -2) {
      // 급락일 '당일'은 둔화 미확인 — s1 꺼짐(공허한 참 방지: 안정 증거 최소 1일 요구, 군사 지적)
      if (i === d) { s1 = false; break; }
      const crashLow = kospiBars[i].low;
      for (let j = i + 1; j <= d; j++) {
        if (kospiBars[j].low < crashLow) { s1 = false; break; }
      }
      if (!s1) break;
    }
  }
  return { s1, s6 };
}

function pctStats(rets) {
  if (rets.length === 0) return { winRatePct: null, avgRetPct: null, medRetPct: null };
  const wins = rets.filter((r) => r > 0).length;
  const sorted = [...rets].sort((a, b) => a - b);
  const med = sorted.length % 2 ? sorted[(sorted.length - 1) / 2]
    : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
  return {
    winRatePct: Math.round((wins / rets.length) * 1000) / 10,
    avgRetPct: Math.round((rets.reduce((s, x) => s + x, 0) / rets.length) * 100) / 100,
    medRetPct: Math.round(med * 100) / 100,
  };
}

// 실행. opts: { kospiBars, kodexBars(둘 다 오름차순), designFrom/To, validFrom/To,
//   holdDays, stopPct, feeBpsPerSide, slippageWon }
function run(opts) {
  const cfg = Object.assign({}, DEFAULTS, opts);
  const { kospiBars, kodexBars } = cfg;
  const kodexByDate = new Map(kodexBars.map((b, i) => [b.date, i]));

  const trades = [];
  let skippedNoBar = 0; // 신호일 다음 날 KODEX 봉 결측(캐시 구멍 감지용 — 무음 스킵 금지, 군사 지적)
  let busyUntil = -1; // KODEX 인덱스 기준 — 보유 중 중복 진입 없음(1포지션)
  for (let d = 0; d < kospiBars.length - 1; d++) {
    const sig = signalsAt(kospiBars, d);
    if (!(sig.s1 && sig.s6)) continue;
    const entryIdxKodex = kodexByDate.get(kospiBars[d + 1] ? kospiBars[d + 1].date : null);
    if (entryIdxKodex == null) { skippedNoBar++; continue; }
    if (entryIdxKodex <= busyUntil) continue;
    const entryBar = kodexBars[entryIdxKodex];
    const entryPx = entryBar.open + cfg.slippageWon; // 다음 거래일 시가 + 슬리피지 1호가
    // 보유: 성벽(KRX 종가 기준 stopPct) 선청산, 아니면 holdDays 뒤 종가 청산
    let exitIdx = Math.min(entryIdxKodex + cfg.holdDays, kodexBars.length - 1);
    let stopped = false;
    for (let j = entryIdxKodex; j <= exitIdx; j++) {
      if (((kodexBars[j].close / entryPx) - 1) * 100 <= cfg.stopPct) { exitIdx = j; stopped = true; break; }
    }
    const exitPx = kodexBars[exitIdx].close - cfg.slippageWon;
    const fee = (cfg.feeBpsPerSide / 10000) * 2; // 왕복 수수료(비율). ETF — 매도 거래세 0
    const retPct = ((exitPx / entryPx) - 1 - fee) * 100;
    trades.push({
      entryDate: entryBar.date, exitDate: kodexBars[exitIdx].date,
      entryPx, exitPx, retPct: Math.round(retPct * 100) / 100, stopped,
      heldDays: exitIdx - entryIdxKodex,
      truncated: !stopped && exitIdx === kodexBars.length - 1 && (exitIdx - entryIdxKodex) < cfg.holdDays, // 데이터 끝 절단
    });
    busyUntil = exitIdx;
  }

  const section = (from, to) => {
    const list = trades.filter((t) => t.entryDate >= from && t.entryDate <= to);
    const rets = list.map((t) => t.retPct);
    const stops = list.filter((t) => t.stopped).length;
    return Object.assign({
      trades: list.length,
      stopOutPct: list.length ? Math.round((stops / list.length) * 1000) / 10 : null,
      avgHeldDays: list.length ? Math.round(list.reduce((s, t) => s + t.heldDays, 0) / list.length) : null,
      tradeList: list,
    }, pctStats(rets));
  };

  // 비교: 그냥 보유(구간 첫 봉 시가 → 마지막 봉 종가, 같은 비용)
  const buyHold = (from, to) => {
    const inRange = kodexBars.filter((b) => b.date >= from && b.date <= to);
    if (inRange.length < 2) return null;
    const e = inRange[0].open + cfg.slippageWon;
    const x = inRange[inRange.length - 1].close - cfg.slippageWon;
    return Math.round((((x / e) - 1 - (cfg.feeBpsPerSide / 10000) * 2) * 100) * 100) / 100;
  };

  return {
    usedSignals: ['s1(대리: 급락 후 저가 미갱신)', 's6(지수>20일선)'],
    proxyNote: '대리 규칙 — 신호 1은 숫자 대리(급락 당일 제외·저가 미갱신), 2·3·4·5는 데이터 미연결로 제외(2개 신호로 재정규화). 진입도 대리: 다음 거래일 시가(실전 규칙은 20일선 ±1% 지정가 — 체결률은 본 백테스트에서). 원래 6신호 단계와 다름.',
    config: { holdDays: cfg.holdDays, stopPct: cfg.stopPct, feeBpsPerSide: cfg.feeBpsPerSide, slippageWon: cfg.slippageWon, tax: 'ETF 매도 거래세 0' },
    skippedNoBar,
    design: section(cfg.designFrom, cfg.designTo),
    valid: section(cfg.validFrom, cfg.validTo),
    buyHoldDesignPct: buyHold(cfg.designFrom, cfg.designTo),
    buyHoldValidPct: buyHold(cfg.validFrom, cfg.validTo),
  };
}

module.exports = { run, signalsAt };

// ====================== 완전판(지령 021 B — C2 본 백테스트) ======================
// 신호 4개 사용: s1(대리: 급락 당일 제외·저가 미갱신) · s2(VIX < 30 — FRED, 시차상 d일에
// 알 수 있는 값은 '직전 미국 거래일' 종가) · s4(코스피 외국인 순매수 2일 연속 — KIS 과거치)
// · s6(지수 종가 > 20일선). s3(SOX)·s5(이벤트 달력)는 데이터 미연결로 제외 — '재정규화' 표시.
// 진입: 실전 규칙 그대로 — KODEX 20일선 ±1% '지정가'(상한 = ma20×1.01, ETF 호가 5원 내림),
// 신호 충족 다음 거래일부터 체결 시도, 일봉 저가 ≤ 지정가면 체결(체결가 = min(시가, 지정가) + 슬리피지).

function fullSignalsAt(ctx, d) {
  const { kospiBars, vixByDate, investorByDate } = ctx;
  const base = signalsAt(kospiBars, d); // s1(대리)·s6
  const dateStr = kospiBars[d].date;
  // s2: d일(한국) 종가 시점에 알 수 있는 VIX = 날짜 ≤ d-1(미국 마감 시차)의 최신 값.
  // 가정: 미국 d-1 마감치는 한국 d일 아침에 공표돼 있다. 미 공휴일로 d-1 값이 없으면
  // 최근 7일 내 최신값 폴백(그마저 없으면 결측 — 꺼짐 취급·집계).
  let s2 = null; // null = 데이터 결측(그날은 꺼짐 취급·결측 집계)
  if (vixByDate) {
    for (let i = d - 1; i >= Math.max(0, d - 7); i--) {
      const v = vixByDate.get(kospiBars[i].date);
      if (v != null) { s2 = v < 30; break; }
    }
  }
  // s4: 외국인 순매수 2일 연속(d일·d-1일 — 당일 동향은 장 마감 후 공표라 d일 종가 시점 사용 가능)
  let s4 = null;
  if (investorByDate && d >= 1) {
    const a = investorByDate.get(dateStr);
    const b = investorByDate.get(kospiBars[d - 1].date);
    if (a != null && b != null) s4 = a > 0 && b > 0;
  }
  return { s1: base.s1, s2, s4, s6: base.s6 };
}

function maxDrawdownPct(rets) {
  let eq = 1;
  let peak = 1;
  let mdd = 0;
  for (const r of rets) {
    eq *= 1 + r / 100;
    if (eq > peak) peak = eq;
    const dd = (eq / peak - 1) * 100;
    if (dd < mdd) mdd = dd;
  }
  return Math.round(mdd * 100) / 100;
}

// 완전판 실행. opts: { kospiBars, kodexBars, vixByDate(Map), investorByDate(Map),
//   designFrom/To, validFrom/To, nMin(진입 임계 — 켜진 신호 수), stopPct, holdDays,
//   useFlag(깃발 +8% 매도), feeBpsPerSide, slippageWon, fillWindowDays(체결 시도 창 — 기본 5) }
function runFull(opts) {
  const cfg = Object.assign({ nMin: 3, stopPct: -4, holdDays: 20, useFlag: false, fillWindowDays: 5 }, DEFAULTS, opts);
  const { kospiBars, kodexBars } = cfg;
  const kodexByDate = new Map(kodexBars.map((b, i) => [b.date, i]));
  const kodexCloses = kodexBars.map((b) => b.close);
  const ctx = { kospiBars, vixByDate: cfg.vixByDate, investorByDate: cfg.investorByDate };

  const trades = [];
  let attempts = 0;
  let fills = 0;
  let missing = { s2: 0, s4: 0 };
  let skippedNoBar = 0; // 신호일 다음 날 KODEX 봉 결측(캐시 구멍 감지 — 무음 스킵 금지)
  let busyUntil = -1;
  for (let d = 0; d < kospiBars.length - 1; d++) {
    const sig = fullSignalsAt(ctx, d);
    if (sig.s2 === null) missing.s2++;
    if (sig.s4 === null) missing.s4++;
    const onCount = [sig.s1, sig.s2 === true, sig.s4 === true, sig.s6].filter(Boolean).length;
    // 진입 조건: 켜진 신호 수 ≥ nMin 그리고 s6(지수>20일선 — KODEX 실전 규칙의 필수 신호)
    if (!(onCount >= cfg.nMin && sig.s6)) continue;
    const startIdx = kodexByDate.get(kospiBars[d + 1] ? kospiBars[d + 1].date : null);
    if (startIdx == null) { skippedNoBar++; continue; }
    if (startIdx <= busyUntil) continue;
    // 지정가 = KODEX 20일선 × 1.01(상한), ETF 호가 5원 내림 — 신호일 d 종가 기준(점검: 미래 참조 없음)
    const kIdx = kodexByDate.get(kospiBars[d].date);
    if (kIdx == null || kIdx + 1 < 20) continue;
    const ma20 = kodexCloses.slice(kIdx - 19, kIdx + 1).reduce((s, x) => s + x, 0) / 20;
    const limitPx = Math.floor((ma20 * 1.01) / 5) * 5;
    // 체결 시도: 다음 거래일부터 fillWindowDays일 — 저가 ≤ 지정가면 체결
    attempts++;
    let entryIdx = -1;
    let entryPx = null;
    let waited = 0;
    for (let j = startIdx; j < Math.min(startIdx + cfg.fillWindowDays, kodexBars.length); j++) {
      if (kodexBars[j].low <= limitPx) {
        entryIdx = j;
        entryPx = Math.min(kodexBars[j].open, limitPx) + cfg.slippageWon;
        waited = j - startIdx;
        break;
      }
    }
    if (entryIdx < 0) { busyUntil = Math.min(startIdx + cfg.fillWindowDays, kodexBars.length) - 1; continue; } // 미체결 — 창 소진
    fills++;
    // 청산: 성벽(종가 stopPct) / 깃발(+8% 종가 — useFlag) / holdDays 만기 종가
    let exitIdx = Math.min(entryIdx + cfg.holdDays, kodexBars.length - 1);
    let stopped = false;
    let flagged = false;
    for (let j = entryIdx; j <= exitIdx; j++) {
      const chg = ((kodexBars[j].close / entryPx) - 1) * 100;
      if (chg <= cfg.stopPct) { exitIdx = j; stopped = true; break; }
      if (cfg.useFlag && chg >= 8) { exitIdx = j; flagged = true; break; }
    }
    const exitPx = kodexBars[exitIdx].close - cfg.slippageWon;
    const fee = (cfg.feeBpsPerSide / 10000) * 2;
    const retPct = ((exitPx / entryPx) - 1 - fee) * 100;
    trades.push({
      entryDate: kodexBars[entryIdx].date, exitDate: kodexBars[exitIdx].date,
      retPct: Math.round(retPct * 100) / 100, stopped, flagged, waitedDays: waited,
      heldDays: exitIdx - entryIdx,
      truncated: !stopped && !flagged && exitIdx === kodexBars.length - 1 && (exitIdx - entryIdx) < cfg.holdDays,
    });
    busyUntil = exitIdx;
  }

  const section = (from, to) => {
    const list = trades.filter((t) => t.entryDate >= from && t.entryDate <= to);
    const rets = list.map((t) => t.retPct);
    return Object.assign({
      trades: list.length,
      stopOutPct: list.length ? Math.round((list.filter((t) => t.stopped).length / list.length) * 1000) / 10 : null,
      flagPct: list.length ? Math.round((list.filter((t) => t.flagged).length / list.length) * 1000) / 10 : null,
      mddPct: maxDrawdownPct(rets),
      avgHeldDays: list.length ? Math.round(list.reduce((s, t) => s + t.heldDays, 0) / list.length) : null,
      avgWaitDays: list.length ? Math.round(list.reduce((s, t) => s + t.waitedDays, 0) / list.length * 10) / 10 : null,
      tradeList: list,
    }, pctStats(rets));
  };
  const byYear = {};
  for (const t of trades) {
    const y = t.entryDate.slice(0, 4);
    (byYear[y] = byYear[y] || []).push(t.retPct);
  }
  const yearly = Object.fromEntries(Object.entries(byYear).map(([y, rets]) => [y, Object.assign({ trades: rets.length, mddPct: maxDrawdownPct(rets) }, pctStats(rets))]));

  return {
    usedSignals: ['s1(대리)', 's2(VIX<30 — 직전 미국 거래일)', 's4(외국인 2일 연속)', 's6(지수>20일선)'],
    proxyNote: '대리·재정규화 — 신호 1 숫자 대리, 3(SOX)·5(이벤트 달력) 제외(4개 신호 기준). 원래 6신호 단계와 다름. 진입은 실전 규칙 그대로(KODEX 20일선 ±1% 지정가 체결 판정).',
    config: {
      nMin: cfg.nMin, stopPct: cfg.stopPct, holdDays: cfg.holdDays, useFlag: cfg.useFlag,
      fillWindowDays: cfg.fillWindowDays, feeBpsPerSide: cfg.feeBpsPerSide, slippageWon: cfg.slippageWon,
      slippageNote: '슬리피지 = ETF 1호가 5원(매수 +·매도 -). 지정가 주문은 지정가 초과 체결이 없는데도 가산 — 보수적 가정', tax: 'ETF 매도 거래세 0',
    },
    fillRatePct: attempts ? Math.round((fills / attempts) * 1000) / 10 : null,
    fillRateNote: '체결률 = 신호 충족 진입 시도 중 창(fillWindowDays거래일) 안 체결 비율 — 미체결은 거래 집계 밖',
    mddNote: 'MDD는 거래별 수익을 순차 복리한 자본곡선 기준 — 보유 중 장중 평가손 미반영(손절이 종가 기준이라 근사)',
    attempts, fillsCount: fills, skippedNoBar, missingDays: missing,
    design: section(cfg.designFrom, cfg.designTo),
    valid: section(cfg.validFrom, cfg.validTo),
    yearly,
    buyHoldDesignPct: (() => { const b = kodexBars.filter((x) => x.date >= cfg.designFrom && x.date <= cfg.designTo); return b.length > 1 ? Math.round((((b[b.length - 1].close - cfg.slippageWon) / (b[0].open + cfg.slippageWon) - 1 - (cfg.feeBpsPerSide / 10000) * 2) * 100) * 100) / 100 : null; })(),
    buyHoldValidPct: (() => { const b = kodexBars.filter((x) => x.date >= cfg.validFrom && x.date <= cfg.validTo); return b.length > 1 ? Math.round((((b[b.length - 1].close - cfg.slippageWon) / (b[0].open + cfg.slippageWon) - 1 - (cfg.feeBpsPerSide / 10000) * 2) * 100) * 100) / 100 : null; })(),
  };
}

module.exports.runFull = runFull;
module.exports.fullSignalsAt = fullSignalsAt;
module.exports.maxDrawdownPct = maxDrawdownPct;
