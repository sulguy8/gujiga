'use strict';

// C2 시범 백테스트 실행(지령 019) — 캐시만 읽음(조회 0). 표를 markdown으로 출력.
// 사용: node bin\backtest-c2.js [holdDays=20]

const history = require('../src/history');
const bt = require('../src/backtest_c2');

const holdDays = Number(process.argv[2] || 20);
const kospiBars = history.loadBars('KOSPI', {});
const kodexBars = history.loadBars('069500', {});
if (!kospiBars || !kodexBars) {
  console.error('히스토리 캐시 없음 — 먼저 node bin\\collect-history.js 실행');
  process.exit(1);
}

const r = bt.run({
  kospiBars, kodexBars,
  designFrom: '2021-01-01', designTo: '2023-12-31',
  validFrom: '2024-01-01', validTo: new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10),
  holdDays, stopPct: -4, feeBpsPerSide: 1.5, slippageWon: 5,
});

const row = (label, s, bh) => `| ${label} | ${s.trades} | ${s.winRatePct ?? '-'}% | ${s.avgRetPct ?? '-'}% | ${s.medRetPct ?? '-'}% | ${s.stopOutPct ?? '-'}% | ${s.avgHeldDays ?? '-'}일 | ${bh ?? '-'}% |`;
console.log(`## C2 시범 백테스트 — KODEX 200, 보유 ${holdDays}거래일, 성벽 -4%`);
console.log(`- 사용 신호: ${r.usedSignals.join(' · ')}`);
console.log(`- ${r.proxyNote}`);
console.log(`- 비용: 수수료 편도 ${r.config.feeBpsPerSide}bp · 슬리피지 ${r.config.slippageWon}원 · ${r.config.tax}`);
console.log(`- 데이터: KOSPI ${kospiBars[0].date}~${kospiBars[kospiBars.length - 1].date} ${kospiBars.length}봉 / KODEX ${kodexBars.length}봉 (krx_official)`);
console.log('');
console.log('| 구간 | 거래 | 승률 | 평균 | 중앙 | 손절률 | 평균 보유 | 그냥 보유 |');
console.log('|---|---|---|---|---|---|---|---|');
console.log(row('설계(21~23)', r.design, r.buyHoldDesignPct));
console.log(row('검증(24~현재)', r.valid, r.buyHoldValidPct));
console.log('');
console.log('주의: 결과는 증거의 한 종류일 뿐 — 가설 승격은 군주 판정. 유니버스는 KODEX 단일이라 생존 편향 없음.');
