'use strict';

// 차트 판단 자동 채점기 (지령 025 A2 — Aside trading/chart_check.js v2 analyze()의 gujiga 이식)
//
// 한 줄 요약: 일봉으로 추세·캔들·패턴·거래량·상대강도를 점수화해 '차트 점수'를 낸다.
// B7 충족(4점 이상 + 매수 금지 필터 없음) 자동 판정에 쓴다(watchlist condition_met).
//
// 원본과의 차이(대리 표시):
//  - 봉 형식 어댑터: gujiga 일봉 {date,open,high,low,close,vol|volume} → 내부 {d,o,h,l,c,v}.
//  - 시장 대비 상대강도(mkt)는 호출자가 지수 등락을 줄 때만 채점. 없으면 그 항목 0점 —
//    +1(강세)도 -1(약세)도 빠지므로 방향이 '보수'가 아니라 양쪽 ±1 오차(군사 검토 12/7).
//    점수 4 경계 판정에 쓰는 쪽이 지수 등락을 공급하는 게 바람직.
// 규칙 설명 정본: Aside trading/playbook/chart.md. 원본 로직을 바꾸지 않는다(대조 가능성).

const avg = (a) => a.reduce((s, x) => s + x, 0) / a.length;
const ma = (c, n, i) => (i + 1 >= n ? avg(c.slice(i + 1 - n, i + 1)) : null);

function adapt(bars) {
  return bars.map((b) => ({
    d: b.d != null ? b.d : b.date,
    o: b.o != null ? b.o : b.open,
    h: b.h != null ? b.h : b.high,
    l: b.l != null ? b.l : b.low,
    c: b.c != null ? b.c : b.close,
    v: b.v != null ? b.v : (b.vol != null ? b.vol : b.volume),
  }));
}

// bars: 오름차순 일봉(8개 이상). mkt: { idx: '코스피'|'코스닥', chg: 당일 % } 또는 null.
function analyze(rawBars, mkt) {
  const bars = adapt(rawBars);
  const n = bars.length, i = n - 1, b = bars[i], p = bars[i - 1], pp = bars[i - 2];
  const C = bars.map((x) => x.c), V = bars.map((x) => x.v);
  const young = n < 60;
  const out = { mode: young ? `신규상장 모드(거래일 ${n}일)` : '일반', trend: [], candle: [], pattern: [], volume: [], rel: [], score: 0, filters: [] };
  const add = (sec, pts, txt) => { out[sec].push(`${pts > 0 ? '+' : ''}${pts} ${txt}`); out.score += pts; };
  const note = (sec, txt) => out[sec].push(`0 ${txt}`);
  const vBase = young ? avg(V.slice(Math.max(0, i - 5), i)) : avg(V.slice(Math.max(0, i - 20), i));
  const vx = b.v / vBase;
  const chg = (b.c - p.c) / p.c * 100;

  // 1. 추세
  const m5 = ma(C, 5, i), m20 = ma(C, 20, i), m60 = ma(C, 60, i);
  const longN = young ? 5 : 60, longNow = ma(C, longN, i), longBefore = ma(C, longN, i - 5);
  if (longNow && longBefore) {
    const slope = (longNow - longBefore) / longBefore * 100;
    if (slope < -0.5) { out.filters.push(`${longN}일선 하락 중 ${slope.toFixed(1)}%/5일 -> 매수 금지`); note('trend', `${longN}일선 하락 방향`); }
    else if (slope > 0.5) add('trend', 1, `${longN}일선 상승 방향`);
    else note('trend', `${longN}일선 횡보`);
  }
  const refMA = young ? m5 : m20, refN = young ? 5 : 20;
  if (refMA) { if (b.c > refMA) add('trend', 1, `종가 > ${refN}일선(${Math.round(refMA)})`); else add('trend', -1, `종가 < ${refN}일선(${Math.round(refMA)})`); }
  if (!young && m5 && m20) {
    for (let k = 0; k < 3; k++) {
      const j = i - k, a5 = ma(C, 5, j), a20 = ma(C, 20, j), b5 = ma(C, 5, j - 1), b20 = ma(C, 20, j - 1);
      if (!b5 || !b20) break;
      if (b5 <= b20 && a5 > a20) { add('trend', 1, `골든크로스(5/20) ${bars[j].d}`); break; }
      if (b5 >= b20 && a5 < a20) { add('trend', -1, `데드크로스(5/20) ${bars[j].d}`); break; }
    }
  }
  if (m60 && b.c < m60) note('trend', `60일선(${Math.round(m60)}) 아래`);

  // 2. 캔들
  const body = (x) => Math.abs(x.c - x.o), range = (x) => x.h - x.l || 1;
  const up = (x) => x.c > x.o, upperW = (x) => x.h - Math.max(x.o, x.c), lowerW = (x) => Math.min(x.o, x.c) - x.l;
  const lo10 = Math.min(...bars.slice(Math.max(0, i - 10), i + 1).map((x) => x.l)), hi10 = Math.max(...bars.slice(Math.max(0, i - 10), i + 1).map((x) => x.h));
  const nearLow = b.l <= lo10 * 1.03, nearHigh = b.h >= hi10 * 0.97;
  const bodyPct = body(b) / p.c * 100;
  if (bodyPct >= 4 && body(b) / range(b) >= 0.6) add('candle', up(b) ? 1 : -1, `큰 ${up(b) ? '양봉' : '음봉'}(몸통 ${bodyPct.toFixed(1)}%)`);
  if (body(b) / range(b) <= 0.1) note('candle', '십자선(도지): 방향 고민, 다음 봉으로 확인');
  if (lowerW(b) >= 2 * body(b) && upperW(b) <= body(b) && nearLow) add('candle', 1, '망치형(10일 저점 부근 아래꼬리 반격)');
  if (upperW(b) >= 2 * body(b) && lowerW(b) <= body(b) && nearHigh) add('candle', -1, '유성형(10일 고점 부근 위꼬리)');
  if (!up(p) && up(b) && b.o <= p.c && b.c >= p.o && body(b) > body(p)) add('candle', 1, '상승 장악형');
  if (up(p) && !up(b) && b.o >= p.c && b.c <= p.o && body(b) > body(p)) add('candle', -1, '하락 장악형');
  if (body(p) / p.c * 100 >= 3 && Math.max(b.o, b.c) < Math.max(p.o, p.c) && Math.min(b.o, b.c) > Math.min(p.o, p.c)) note('candle', `하라미(큰 ${up(p) ? '양봉' : '음봉'} 안의 작은 봉): 추세 힘 약화`);
  if (pp && !up(pp) && body(pp) / pp.c * 100 >= 3 && body(p) <= body(pp) * 0.4 && up(b) && b.c > (pp.o + pp.c) / 2) add('candle', 2, '모닝스타');
  if (pp && up(pp) && body(pp) / pp.c * 100 >= 3 && body(p) <= body(pp) * 0.4 && !up(b) && b.c < (pp.o + pp.c) / 2) add('candle', -2, '이브닝스타');
  if (young) {
    const allLow = Math.min(...bars.map((x) => x.l));
    if (b.l === allLow && up(b) && (b.c - b.l) / range(b) >= 0.6) add('candle', 1, `상장 후 최저가(${allLow})에서 양봉 반등, 고가 근처 마감`);
  }

  // 3. 패턴
  const w20 = bars.slice(Math.max(0, i - 20), i), boxHi = Math.max(...w20.map((x) => x.h)), boxLo = Math.min(...w20.map((x) => x.l));
  const boxW = (boxHi - boxLo) / boxLo * 100;
  if (b.c > boxHi) add('pattern', vx >= 2 ? 2 : 1, `20일 박스 상단(${boxHi}) 돌파${vx >= 2 ? ' + 거래량' : ', 거래량 부족'}`);
  else if (b.c < boxLo) add('pattern', vx >= 2 ? -2 : -1, `20일 박스 하단(${boxLo}) 이탈${vx >= 2 ? ' + 거래량' : ''}`);
  else if (boxW <= 12) note('pattern', `박스권(폭 ${boxW.toFixed(1)}%): 기다려`);
  const w40 = bars.slice(Math.max(0, i - 40), i + 1), lows = [], highs = [];
  for (let k = 2; k < w40.length - 2; k++) {
    const x = w40[k];
    if (x.l <= Math.min(w40[k - 1].l, w40[k - 2].l, w40[k + 1].l, w40[k + 2].l)) lows.push(k);
    if (x.h >= Math.max(w40[k - 1].h, w40[k - 2].h, w40[k + 1].h, w40[k + 2].h)) highs.push(k);
  }
  if (lows.length >= 2) { const [a, c2] = lows.slice(-2); if (c2 - a >= 5 && Math.abs(w40[a].l - w40[c2].l) / w40[a].l <= 0.03) { const neck = Math.max(...w40.slice(a, c2 + 1).map((x) => x.h)); if (b.c > neck) add('pattern', 2, `쌍바닥 완성(넥라인 ${neck} 돌파)`); else note('pattern', `쌍바닥 진행 중(넥라인 ${neck})`); } }
  if (highs.length >= 2) { const [a, c2] = highs.slice(-2); if (c2 - a >= 5 && Math.abs(w40[a].h - w40[c2].h) / w40[a].h <= 0.03) { const neck = Math.min(...w40.slice(a, c2 + 1).map((x) => x.l)); if (b.c < neck) add('pattern', -2, `쌍봉 완성(넥라인 ${neck} 이탈)`); else note('pattern', `쌍봉 경계(넥라인 ${neck})`); } }
  if (highs.length >= 2 && lows.length >= 2 && w40[highs.at(-1)].h < w40[highs.at(-2)].h && w40[lows.at(-1)].l > w40[lows.at(-2)].l) note('pattern', '삼각수렴: 방향 나올 때까지 기다려');

  // 4. 거래량
  const vLabel = young ? '최근 5일 평균' : '20일 평균';
  if (vx >= 2) note('volume', `거래량 ${vx.toFixed(1)}배(${vLabel}): 신호 신뢰도 높음`);
  else if (vx < 0.7) note('volume', `거래량 ${vx.toFixed(1)}배(${vLabel}): 신호 약함`);
  else note('volume', `거래량 ${vx.toFixed(1)}배(${vLabel})`);

  // 5. 시장 대비 상대 강도 (오늘)
  if (mkt && !isNaN(mkt.chg)) {
    const diff = chg - mkt.chg;
    if (diff >= 3) add('rel', 1, `${mkt.idx}(${mkt.chg}%) 대비 +${diff.toFixed(1)}%p 강함`);
    else if (diff <= -3) add('rel', -1, `${mkt.idx}(${mkt.chg}%) 대비 ${diff.toFixed(1)}%p 약함`);
    else note('rel', `${mkt.idx}(${mkt.chg}%) 대비 ${diff >= 0 ? '+' : ''}${diff.toFixed(1)}%p`);
  }

  const buyBan = out.filters.length > 0;
  const waitFlag = [...out.candle, ...out.pattern].some((t) => /기다려|도지/.test(t));
  let verdict;
  if (out.score >= 3) verdict = buyBan ? '기다려 (점수는 매수 쪽, 추세선 하락이라 매수 금지)' : '사라 (진입 검토)';
  else if (out.score <= -3) verdict = '팔아라 (보유 중이면 정리 검토)';
  else if (waitFlag) verdict = '기다려 (방향 확인 전)';
  else verdict = out.score > 0 ? '관찰 (약한 매수 쪽)' : out.score < 0 ? '관찰 (약한 매도 쪽)' : '관찰';
  return Object.assign({ date: b.d, close: b.c, chg: Math.round(chg * 100) / 100, verdict, stopRef: lo10 }, out);
}

module.exports = { analyze };
