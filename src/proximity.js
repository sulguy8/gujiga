'use strict';

// 근접 출사표 규칙·차트 게이트 (지령 023 / spec_morning "KODEX 200 출사표 근접 조건"·"C4 60일선 필터 예외")
//
//  - 근접(모든 성의 정규 출사표, 12/4 군사 정정 — 와이씨 헛주문 방지):
//    현재가(없으면 전일 종가)가 가격대 상단 +2% 이내일 때만 출사표.
//    멀면 '대기 — 가격대 상단까지 -x%' 한 줄(출사표를 내지 않는다). 선발대(장료)는 예외.
//  - 차트 게이트: 일반 성은 60일선 하락이면 매수 금지(chart_check 관습).
//    C4 근거(HYP-C4 인용) 성은 60일선 필터 대신 C4 조건(20일선 회복 종가 + 하락 둔화)을
//    '충족/미충족'으로 판정한다(12/3 군사 정정).

const PROXIMITY_PCT = 2; // 상단 +2% 이내

function sma(closes, n) {
  if (closes.length < n) return null;
  return closes.slice(-n).reduce((s, x) => s + x, 0) / n;
}

// { price?, prevClose?, entryHigh } → { ok, refPrice, gapPct, message? }
// gapPct = 상단까지의 변화율(현재가 기준, 음수 = 내려와야 함).
function checkEntryProximity(input) {
  const ref = input.price != null ? input.price : input.prevClose;
  const upper = input.entryHigh;
  if (ref == null || upper == null) return { ok: false, refPrice: ref || null, message: '대기 — 현재가·가격대 미확인' };
  if (ref <= upper * (1 + PROXIMITY_PCT / 100)) return { ok: true, refPrice: ref };
  const gapPct = Math.round(((upper - ref) / ref) * 1000) / 10; // 음수(내려와야 할 %)
  return { ok: false, refPrice: ref, gapPct, message: `대기 — 가격대 상단까지 ${gapPct}%` };
}

// 60일선 하락 여부(chart_check.js 관습: MA60 5봉 기울기 -0.5%/5일 미만이면 매수 금지)
function ma60DownBan(closes) {
  if (closes.length < 65) return { banned: false, note: '60일선 판정 불가(봉 부족)' };
  const maAt = (off) => {
    const seg = closes.slice(closes.length - off - 60, closes.length - off);
    return seg.reduce((s, x) => s + x, 0) / seg.length;
  };
  const now = maAt(0);
  const before = maAt(5);
  const slopePct = ((now - before) / before) * 100;
  if (slopePct < -0.5) return { banned: true, note: `60일선 하락 중 ${Math.round(slopePct * 10) / 10}%/5일 — 매수 금지` };
  return { banned: false, note: `60일선 ${slopePct >= 0.5 ? '상승' : '횡보'}` };
}

// C4 진입 조건(spec: 20일선 회복 종가 + 하락 둔화 — 최근 5일 하락폭 ≤ 직전 5일의 절반, 또는 최근 5일 상승)
function c4Entry(closes) {
  if (closes.length < 25) return { met: false, note: 'C4 판정 불가(봉 부족)' };
  const price = closes[closes.length - 1];
  const ma20 = sma(closes, 20);
  const recovered = ma20 != null && price > ma20;
  const d1 = closes[closes.length - 6] - closes[closes.length - 1]; // 최근 5일(양수 = 하락)
  const d2 = closes[closes.length - 11] - closes[closes.length - 6]; // 직전 5일
  const easing = d1 <= 0 || (d2 > 0 && d1 <= d2 / 2);
  const met = recovered && easing;
  return {
    met,
    note: `C4 조건 ${met ? '충족' : '미충족'}(20일선 ${recovered ? '회복' : '아래'} · 하락 ${easing ? '둔화' : '지속'})`,
  };
}

// 차트 게이트: watch(또는 draft — hypothesis_ids 보유)와 일봉으로 매수 가능 여부 판정.
// C4 근거 성 → 60일선 필터 미적용, C4 조건으로 대체. 일반 성 → 60일선 하락 매수 금지.
function chartGate(watch, bars) {
  const closes = (bars || []).map((b) => b.close);
  const ids = (watch && watch.hypothesis_ids) || [];
  const isC4 = ids.includes('HYP-C4');
  if (isC4) {
    const r = c4Entry(closes);
    return { pass: r.met, note: `C4 예외 — 60일선 필터 미적용. ${r.note}` };
  }
  const ban = ma60DownBan(closes);
  return { pass: !ban.banned, note: ban.note };
}

module.exports = { checkEntryProximity, chartGate, c4Entry, ma60DownBan, PROXIMITY_PCT };
