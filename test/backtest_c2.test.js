'use strict';

// C2 백테스트 시범 러너 (지령 019 — 대리 규칙·표본 외 검증·미래 참조 금지)
// 실행: node --test — 합성 일봉, 실서버 0.

const test = require('node:test');
const assert = require('node:assert/strict');

const bt = require('../src/backtest_c2');

// 합성 일봉: 평일만, close 배열로 생성(open=전일 close, high/low ±1%)
function mkBars(startDate, closes) {
  const bars = [];
  const d = new Date(`${startDate}T00:00:00`);
  let i = 0;
  let prev = closes[0];
  while (i < closes.length) {
    const dow = d.getDay();
    if (dow !== 0 && dow !== 6) {
      const c = closes[i];
      bars.push({
        date: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`,
        open: prev, high: Math.max(prev, c) * 1.01, low: Math.min(prev, c) * 0.99, close: c, vol: 1000, source: 'krx_official',
      });
      prev = c;
      i++;
    }
    d.setDate(d.getDate() + 1);
  }
  return bars;
}

test('신호: s6 = 지수 종가 > 20일선 / s1 대리 = 최근 급락 없음 또는 급락 후 저가 미갱신', () => {
  // 60봉 상승 추세 — s6 켜짐·급락 없음 → s1 켜짐
  const up = mkBars('2023-01-02', Array.from({ length: 60 }, (_, i) => 2000 + i * 5));
  const sUp = bt.signalsAt(up, up.length - 1);
  assert.equal(sUp.s6, true, '종가 > 20일선');
  assert.equal(sUp.s1, true, '급락 없음 — 악재 둔화 대리 켜짐');
  // 급락(-3%) 직후 다음 날 저가가 급락일 저가 아래 → s1 꺼짐
  const closes = Array.from({ length: 40 }, (_, i) => 2500 + i);
  closes.push(Math.round(closes[closes.length - 1] * 0.97)); // 급락일
  closes.push(Math.round(closes[closes.length - 1] * 0.95)); // 더 하락(저가 갱신)
  const dn = mkBars('2023-01-02', closes);
  const sDn = bt.signalsAt(dn, dn.length - 1);
  assert.equal(sDn.s1, false, '급락 후 저가 갱신 — 악재 둔화 아님');
});

test('미래 참조 금지: d일 신호는 d 이후 봉을 바꿔도 불변', () => {
  const closes = Array.from({ length: 80 }, (_, i) => 2000 + Math.round(Math.sin(i / 5) * 40));
  const bars = mkBars('2023-01-02', closes);
  const d = 50;
  const before = bt.signalsAt(bars, d);
  const mutated = bars.map((b, i) => (i > d ? Object.assign({}, b, { close: 1, low: 1, high: 1 }) : b));
  const after = bt.signalsAt(mutated, d);
  assert.deepEqual(before, after, 'point-in-time — 미래 봉 무관');
});

test('run: 진입은 신호일 다음 거래일 시가 + 슬리피지, 보유 20거래일 뒤 종가 청산·성벽 -4% 선청산', () => {
  // KOSPI: 꾸준한 상승(신호 상시 켜짐), KODEX: 동일 추세
  const n = 120;
  const kospi = mkBars('2023-01-02', Array.from({ length: n }, (_, i) => 2400 + i * 2));
  const kodex = mkBars('2023-01-02', Array.from({ length: n }, (_, i) => 30000 + i * 25));
  const r = bt.run({
    kospiBars: kospi, kodexBars: kodex,
    designFrom: '2023-01-01', designTo: '2023-12-31', validFrom: '2024-01-01', validTo: '2024-12-31',
    holdDays: 20, stopPct: -4, feeBpsPerSide: 1.5, slippageWon: 5,
  });
  assert.ok(r.design.trades >= 1, '설계 구간 거래 존재');
  assert.ok(r.design.winRatePct > 50, '상승장 — 승률 양호');
  assert.ok(typeof r.design.avgRetPct === 'number' && typeof r.design.medRetPct === 'number');
  assert.equal(r.proxyNote.includes('대리 규칙'), true, '대리 규칙 표시');
  assert.ok(r.usedSignals.length === 2, '사용 신호 2개(s1 대리·s6)만 — 재정규화 명시');
  // 하락장: 성벽 손절 발동
  const down = mkBars('2023-01-02', Array.from({ length: n }, (_, i) => 30000 - i * 180));
  const kospiFlat = mkBars('2023-01-02', Array.from({ length: n }, (_, i) => 2400 + (i < 30 ? i * 2 : 60 - (i - 30))));
  const r2 = bt.run({
    kospiBars: kospiFlat, kodexBars: down,
    designFrom: '2023-01-01', designTo: '2023-12-31', validFrom: '2024-01-01', validTo: '2024-12-31',
    holdDays: 20, stopPct: -4, feeBpsPerSide: 1.5, slippageWon: 5,
  });
  if (r2.design.trades > 0) assert.ok(r2.design.stopOutPct > 0, '하락장 — 손절 비율 기록');
});

test('표본 외 분리: 설계·검증 구간이 섞이지 않는다(검증 구간 거래의 진입일은 전부 validFrom 이후)', () => {
  const n = 260; // 2023~2024 걸침
  const kospi = mkBars('2023-06-01', Array.from({ length: n }, (_, i) => 2400 + i));
  const kodex = mkBars('2023-06-01', Array.from({ length: n }, (_, i) => 30000 + i * 10));
  const r = bt.run({
    kospiBars: kospi, kodexBars: kodex,
    designFrom: '2023-01-01', designTo: '2023-12-31', validFrom: '2024-01-01', validTo: '2024-12-31',
    holdDays: 20, stopPct: -4, feeBpsPerSide: 1.5, slippageWon: 5,
  });
  for (const t of r.design.tradeList) assert.ok(t.entryDate <= '2023-12-31', '설계 구간 안');
  for (const t of r.valid.tradeList) assert.ok(t.entryDate >= '2024-01-01', '검증 구간 안');
});

// ===== 지령 021 B: 완전판 — 4신호·지정가 체결·깃발·MDD =====
test('완전판: s2는 전일 VIX(시차)·s4는 2일 연속 — 결측은 null(꺼짐·집계)', () => {
  const bars = mkBars('2023-01-02', Array.from({ length: 30 }, (_, i) => 2000 + i * 5));
  const vix = new Map(bars.map((b) => [b.date, 25]));
  const inv = new Map(bars.map((b) => [b.date, 1000]));
  const d = 25;
  const s = bt.fullSignalsAt({ kospiBars: bars, vixByDate: vix, investorByDate: inv }, d);
  assert.equal(s.s2, true, 'VIX 25 < 30');
  assert.equal(s.s4, true, '2일 연속 순매수');
  // 당일 VIX만 있고 전일 이전 없음 → 시차상 d-1 이하만 봄
  const vixOnlyToday = new Map([[bars[d].date, 50]]);
  const s2 = bt.fullSignalsAt({ kospiBars: bars, vixByDate: vixOnlyToday, investorByDate: inv }, d);
  assert.equal(s2.s2, null, '전일 이전 값 없음 — 결측(당일 값은 시차상 미사용)');
});

test('완전판: 지정가 체결 — 저가 ≤ 지정가면 체결(min(시가,지정가)), 창 소진이면 미체결·체결률 반영', () => {
  const n = 80;
  // KOSPI 완만 상승(신호 켜짐), KODEX는 20일선보다 위에서 안 내려오는 구간(미체결) 후 눌림(체결)
  const kospi = mkBars('2023-01-02', Array.from({ length: n }, (_, i) => 2400 + i * 2));
  const kodexCloses = Array.from({ length: n }, (_, i) => 30000 + i * 40);
  const kodex = mkBars('2023-01-02', kodexCloses).map((b, i) => Object.assign({}, b, {
    low: i >= 40 && i <= 45 ? b.close * 0.95 : b.close * 0.999, // 40~45구간만 깊은 눌림
  }));
  const vix = new Map(kospi.map((b) => [b.date, 20]));
  const inv = new Map(kospi.map((b) => [b.date, 500]));
  const r = bt.runFull({
    kospiBars: kospi, kodexBars: kodex, vixByDate: vix, investorByDate: inv,
    designFrom: '2023-01-01', designTo: '2023-12-31', validFrom: '2024-01-01', validTo: '2024-12-31',
    nMin: 3, stopPct: -4, holdDays: 20, fillWindowDays: 3,
  });
  assert.ok(r.attempts > 0, '진입 시도 존재');
  assert.ok(r.fillRatePct != null && r.fillRatePct <= 100, '체결률 산출');
  assert.ok(r.fillRatePct < 100, '상승 추세 — 일부 미체결(지정가가 안 닿음)');
  for (const t of [...r.design.tradeList, ...r.valid.tradeList]) {
    assert.ok(t.waitedDays >= 0 && t.waitedDays < 3, '체결 대기일이 창 안');
  }
});

test('완전판: 깃발 +8% 매도(useFlag)·MDD·연도별 표', () => {
  const n = 120;
  const kospi = mkBars('2023-01-02', Array.from({ length: n }, (_, i) => 2400 + i * 3));
  // 완만 상승(+0.5%/일 — 60일 보유 내 +8% 도달) + 매 7번째 봉 깊은 눌림(지정가 체결 허용)
  const kodex = mkBars('2023-01-02', Array.from({ length: n }, (_, i) => Math.round(30000 * Math.pow(1.005, i)))).map((b2, i) => Object.assign({}, b2, { low: i % 7 === 0 ? b2.close * 0.93 : b2.low }));
  const vix = new Map(kospi.map((b) => [b.date, 20]));
  const inv = new Map(kospi.map((b) => [b.date, 500]));
  const r = bt.runFull({
    kospiBars: kospi, kodexBars: kodex, vixByDate: vix, investorByDate: inv,
    designFrom: '2023-01-01', designTo: '2023-12-31', validFrom: '2024-01-01', validTo: '2024-12-31',
    nMin: 3, stopPct: -8, holdDays: 60, useFlag: true, fillWindowDays: 5,
  });
  const all = [...r.design.tradeList, ...r.valid.tradeList];
  if (all.length > 0) {
    assert.ok(all.some((t) => t.flagged), '급등장 — 깃발 매도 발생');
  }
  assert.ok(typeof r.design.mddPct === 'number' || r.design.trades === 0, 'MDD 산출');
  assert.ok(Object.keys(r.yearly).length >= 1, '연도별 표');
  assert.match(r.proxyNote, /재정규화/, '재정규화 표시');
});

test('완전판: 신호일 다음 날 KODEX 봉 결측 — skippedNoBar 집계(무음 스킵 금지)', () => {
  const n = 60;
  const kospi = mkBars('2023-01-02', Array.from({ length: n }, (_, i) => 2400 + i * 2));
  // KODEX 캐시에 마지막 10봉 구멍(결측) — 그 구간 신호는 스킵 집계
  const kodex = mkBars('2023-01-02', Array.from({ length: n }, (_, i) => 30000 + i * 10)).slice(0, n - 10);
  const vix = new Map(kospi.map((b) => [b.date, 20]));
  const inv = new Map(kospi.map((b) => [b.date, 500]));
  const r = bt.runFull({
    kospiBars: kospi, kodexBars: kodex, vixByDate: vix, investorByDate: inv,
    designFrom: '2023-01-01', designTo: '2024-12-31', validFrom: '2025-01-01', validTo: '2025-12-31',
    nMin: 3, stopPct: -4, holdDays: 5, fillWindowDays: 2,
  });
  assert.ok(r.skippedNoBar > 0, `결측 스킵 집계(${r.skippedNoBar})`);
});
