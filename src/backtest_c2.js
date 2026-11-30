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
