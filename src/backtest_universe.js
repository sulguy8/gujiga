'use strict';

// 유니버스 백테스트 (지령 026 B2~B4 — 코스닥·코스피 중소형 개별 종목)
//
// 한 줄 요약: 수집한 개별 종목 일봉으로 ① B5(12월 중순~말 진입 → 1월 말 청산)
// ② 여몽 경로A(20일선 돌파+20일 신고가) ③ C4 가격 대리(60일 고점 -30% 낙폭 후
// 20일선 회복+하락 둔화)를 돌린다.
//
// 원칙(지령 019·021·025): 미래 참조 금지(신호는 d일 종가 → 진입 d+1일 시가),
// 비용 반영, 연도별 분리. B5는 날짜 규칙이라 설계/검증 구분 대신 연도별 전체 제시.
// 대리·한계: 생존 편향 잔존(상장폐지 미포함 — 수집기 캐비엇), naver 통합 시세.
//
// 개별 종목 비용 가정(ETF와 다름): 수수료 1.5bp/편도 + 슬리피지 10bp/편도(호가·충격 근사)
// + 매도 거래세 15bp. 중소형주 실체결은 이보다 나쁠 수 있음(보고 명기).

const proximity = require('./proximity');

const FEE = 1.5 / 10000;
const SLIP_PCT = 10 / 10000;
const SELL_TAX = 15 / 10000;
const r2 = (x) => Math.round(x * 100) / 100;

// 왕복 수익률(%): 진입가 대비 청산가, 비용 반영.
// 가드: 거래정지일 등 0·결측 가격은 null(NaN 전파 방지 — 실데이터에 0가 봉 존재).
function netRetPct(entryPx, exitPx) {
  if (!Number.isFinite(entryPx) || !Number.isFinite(exitPx) || entryPx <= 0 || exitPx <= 0) return null;
  const buy = entryPx * (1 + SLIP_PCT + FEE);
  const sell = exitPx * (1 - SLIP_PCT - FEE - SELL_TAX);
  return r2((sell / buy - 1) * 100);
}

function agg(retsRaw) {
  const rets = retsRaw.filter((x) => Number.isFinite(x));
  if (rets.length === 0) return { n: 0, avgPct: null, medPct: null, winRatePct: null };
  const sorted = [...rets].sort((a, b) => a - b);
  return {
    n: rets.length,
    avgPct: r2(rets.reduce((s, x) => s + x, 0) / rets.length),
    medPct: r2(sorted[Math.floor(sorted.length / 2)]),
    winRatePct: r2((rets.filter((x) => x > 0).length / rets.length) * 100),
  };
}

// ---------- B5. 12월 대주주 매도 → 1월 반등 ----------
// 진입 3안: 12/15·12/20(그 날짜 이후 첫 거래일 종가), last3(연내 마지막 거래일의 3거래일 전 종가).
// 청산: 다음 해 1월 마지막 거래일 종가. 날짜 규칙(신호 없음)이라 종가 진입 — 미래 참조 없음.
function b5December(universeBars, cfg) {
  const years = (cfg && cfg.years) || [2021, 2022, 2023, 2024, 2025];
  const variants = { 'd1215': [], 'd1220': [], 'last3': [] };
  const byYear = {};
  for (const { code, market, bars } of universeBars) {
    if (market !== 'KOSDAQ') continue; // B5는 코스닥 중소형 대상
    const dates = bars.map((b) => b.date);
    for (const y of years) {
      const yearIdx = [];
      for (let i = 0; i < bars.length; i++) if (dates[i].startsWith(`${y}-12`)) yearIdx.push(i);
      if (yearIdx.length < 5) continue; // 그 해 12월 데이터 없음(신규 상장 등)
      const lastOfYear = yearIdx[yearIdx.length - 1];
      // 청산일: 다음 해 1월 마지막 거래일
      let exitIdx = -1;
      for (let i = lastOfYear + 1; i < bars.length; i++) {
        if (dates[i].startsWith(`${y + 1}-01`)) exitIdx = i;
        else if (dates[i] > `${y + 1}-02`) break;
      }
      if (exitIdx < 0) continue;
      const entryIdxOf = {
        d1215: yearIdx.find((i) => dates[i] >= `${y}-12-15`),
        d1220: yearIdx.find((i) => dates[i] >= `${y}-12-20`),
        last3: yearIdx.length >= 4 ? yearIdx[yearIdx.length - 4] : undefined,
      };
      for (const [v, ei] of Object.entries(entryIdxOf)) {
        if (ei == null || ei >= exitIdx) continue;
        const ret = netRetPct(bars[ei].close, bars[exitIdx].close);
        variants[v].push({ code, year: y, ret });
        ((byYear[y] = byYear[y] || {})[v] = byYear[y][v] || []).push(ret);
      }
    }
  }
  const out = { variants: {}, yearly: {} };
  for (const v of Object.keys(variants)) out.variants[v] = agg(variants[v].map((x) => x.ret));
  for (const [y, m] of Object.entries(byYear)) {
    out.yearly[y] = Object.fromEntries(Object.entries(m).map(([v, rets]) => [v, agg(rets)]));
  }
  return out;
}

// ---------- 공통: 이벤트 → 전방 수익(다음 날 시가 진입, n거래일 뒤 종가 청산) ----------
function fwdRet(bars, d, n) {
  if (d + 1 >= bars.length || d + 1 + n >= bars.length) return null;
  return netRetPct(bars[d + 1].open, bars[d + 1 + n].close);
}

function maAt(closes, i, n) {
  if (i + 1 < n) return null;
  let s = 0;
  for (let k = i - n + 1; k <= i; k++) s += closes[k];
  return s / n;
}

// ---------- B4. 여몽 경로A: 종가 20일선 상향 돌파 + 직전 19일(당일 제외) 고가 신고 ----------
function yeomongPathA(universeBars, cfg) {
  const horizons = [20, 60];
  const events = [];
  const base = { 20: [], 60: [] };
  for (const { code, bars } of universeBars) {
    const closes = bars.map((b) => b.close);
    for (let d = 21; d < bars.length; d++) {
      const m = maAt(closes, d, 20), mPrev = maAt(closes, d - 1, 20);
      if (m == null || mPrev == null) continue;
      const breakout = closes[d] > m && closes[d - 1] <= mPrev;
      const high19 = Math.max(...bars.slice(d - 19, d).map((b) => b.high));
      if (breakout && closes[d] >= high19) {
        // 거래정지 재개 갭 가드(군사 검토 12/8): 직전 20봉에 0가·거래량 0 봉이 있으면 제외
        const halted = bars.slice(d - 20, d + 1).some((b) => !(b.close > 0) || !(b.vol > 0));
        if (!halted) events.push({ code, d, date: bars[d].date, bars });
      }
    }
    // 기준선 표집(무조건 진입): 종목당 20일 간격 격자 — 전수는 비용만 크고 평균은 같음
    for (let d = 21; d < bars.length; d += 20) {
      for (const n of horizons) { const r = fwdRet(bars, d, n); if (r != null) base[n].push(r); }
    }
  }
  const out = { eventCount: events.length, yearly: {} };
  for (const n of horizons) {
    const rets = events.map((e) => fwdRet(e.bars, e.d, n)).filter((x) => x != null);
    const baseline = agg(base[n]).avgPct;
    out[`h${n}`] = Object.assign(agg(rets), { baselinePct: baseline, excessPct: rets.length && baseline != null ? r2(agg(rets).avgPct - baseline) : null });
  }
  for (const e of events) {
    const y = e.date.slice(0, 4);
    (out.yearly[y] = out.yearly[y] || { n: 0 }).n++;
  }
  return out;
}

// ---------- B3. C4 가격 대리: 60일 고점 대비 -30% 이하 + 20일선 회복·하락 둔화 ----------
// 재무 필터(영업이익·ROE·부채) 미적용 — 가격 조건만의 '대리'(보고 명기). 이벤트는 종목당
// 월 1회로 솎음(연속일 중복 방지 — 첫 충족일만).
function c4PriceProxy(universeBars, cfg) {
  const horizons = [20, 60];
  const events = [];
  const base = { 20: [], 60: [] };
  for (const { code, bars } of universeBars) {
    const closes = bars.map((b) => b.close);
    let lastEventIdx = -999;
    for (let d = 60; d < bars.length; d++) {
      if (d - lastEventIdx < 21) continue; // 솎음
      const high60 = Math.max(...closes.slice(d - 59, d + 1));
      if (closes[d] > high60 * 0.7) continue; // 낙폭 -30% 이상만
      const c4 = proximity.c4Entry(closes.slice(0, d + 1));
      if (!c4.met) continue;
      const halted = bars.slice(d - 20, d + 1).some((b) => !(b.close > 0) || !(b.vol > 0)); // 거래정지 갭 가드
      if (halted) continue;
      events.push({ code, d, date: bars[d].date, bars });
      lastEventIdx = d;
    }
    for (let d = 60; d < bars.length; d += 20) {
      for (const n of horizons) { const r = fwdRet(bars, d, n); if (r != null) base[n].push(r); }
    }
  }
  const out = { eventCount: events.length, yearly: {} };
  for (const n of horizons) {
    const rets = events.map((e) => fwdRet(e.bars, e.d, n)).filter((x) => x != null);
    const baseline = agg(base[n]).avgPct;
    out[`h${n}`] = Object.assign(agg(rets), { baselinePct: baseline, excessPct: rets.length && baseline != null ? r2(agg(rets).avgPct - baseline) : null });
  }
  for (const e of events) {
    const y = e.date.slice(0, 4);
    (out.yearly[y] = out.yearly[y] || { n: 0 }).n++;
  }
  return out;
}

module.exports = {
  b5December, yeomongPathA, c4PriceProxy, netRetPct, agg,
  COST_NOTE: `개별 종목 비용 가정: 수수료 ${FEE * 10000}bp/편도 + 슬리피지 ${SLIP_PCT * 10000}bp/편도 + 매도 거래세 ${SELL_TAX * 10000}bp. 중소형주 실체결은 이보다 나쁠 수 있음`,
};
