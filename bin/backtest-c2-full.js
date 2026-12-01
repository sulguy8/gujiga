'use strict';

// C2 완전판 그리드 실행(지령 021 B) — 캐시만 읽음(조회 0), 결과를 저장(/backtest가 읽음).
// 사용: node bin\backtest-c2-full.js

const fs = require('node:fs');
const path = require('node:path');
const history = require('../src/history');
const fred = require('../src/fred');
const bt = require('../src/backtest_c2');
const paths = require('../src/paths');

const kospiBars = history.loadBars('KOSPI', {});
const kodexBars = history.loadBars('069500', {});
const vixByDate = fred.loadSeries('VIX', {});
const investorByDate = fred.loadSeries('INVESTOR', {}); // 같은 {date,value} 포맷 재사용
if (!kospiBars || !kodexBars) { console.error('일봉 캐시 없음 — collect-history 먼저'); process.exit(1); }

const common = {
  kospiBars, kodexBars, vixByDate, investorByDate,
  designFrom: '2021-01-01', designTo: '2023-12-31',
  validFrom: '2024-01-01', validTo: new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10),
  feeBpsPerSide: 1.5, slippageWon: 5, fillWindowDays: 5,
};
const strip = (r) => { // tradeList 제외 저장(파일 크기·화면용)
  const c = JSON.parse(JSON.stringify(r));
  delete c.design.tradeList;
  delete c.valid.tradeList;
  return c;
};

// 본 그리드(nMin=3 — 실전 규칙 '4/6 이상'의 4신호 재정규화 근사): 성벽 × 보유 × 깃발 = 12변형
const grid = [];
for (const stopPct of [-4, -6, -8]) {
  for (const holdDays of [20, 60]) {
    for (const useFlag of [false, true]) {
      const r = bt.runFull(Object.assign({}, common, { nMin: 3, stopPct, holdDays, useFlag }));
      grid.push(Object.assign({ key: `성벽${stopPct}/보유${holdDays}/${useFlag ? '깃발+8' : '깃발무'}` }, strip(r)));
    }
  }
}
// 진입 임계 민감도(기본 축: 성벽 -4·보유 20·깃발무): nMin 2/3/4
const nminRows = [];
for (const nMin of [2, 3, 4]) {
  const r = bt.runFull(Object.assign({}, common, { nMin, stopPct: -4, holdDays: 20, useFlag: false }));
  nminRows.push(Object.assign({ key: `신호 ${nMin}/4 이상(s6 필수)` }, strip(r)));
}

const out = {
  ran_at: new Date().toISOString(),
  period: { design: [common.designFrom, common.designTo], valid: [common.validFrom, common.validTo] },
  data: {
    kospi: `${kospiBars[0].date}~${kospiBars[kospiBars.length - 1].date} ${kospiBars.length}봉`,
    kodex: `${kodexBars.length}봉`,
    vix: vixByDate ? `${vixByDate.size}일(FRED)` : '없음 — 신호2 제외',
    investor: investorByDate ? `${investorByDate.size}일(KIS)` : '없음 — 신호4 제외',
    sox: '미연결(무료 출처 약관 미확정 — 신호3 제외·재정규화)',
  },
  proxyNote: grid[0] ? grid[0].proxyNote : null,
  grid, nminRows,
  note: '결과는 증거의 한 종류 — 규칙 변경은 군주 결정(분기 1회 원칙·첫 실전 규칙 예외 심사 가능). 유니버스 KODEX 단일 — 생존 편향 없음.',
};
const dir = path.join(paths.resolveDataDir({}), 'backtest');
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, 'c2_full.json'), JSON.stringify(out, null, 1), 'utf8');

// 콘솔 요약(마크다운 — 보고서 붙임용)
const row = (k, s, bh) => `| ${k} | ${s.trades} | ${s.winRatePct ?? '-'}% | ${s.avgRetPct ?? '-'}% | ${s.medRetPct ?? '-'}% | ${s.mddPct ?? '-'}% | ${s.stopOutPct ?? '-'}% | ${bh ?? '-'}% |`;
console.log(`체결률(전 변형 공통 조건·nMin3 기준): ${grid[0].fillRatePct}% (시도 ${grid[0].attempts} → 체결 ${grid[0].fillsCount}, 창 5일)`);
console.log(`신호 결측일: VIX ${grid[0].missingDays.s2} · 투자자 ${grid[0].missingDays.s4}`);
console.log('\n## 본 그리드(설계 21~23) | 거래 | 승률 | 평균 | 중앙 | MDD | 손절률 | 그냥 보유 |');
for (const g of grid) console.log(row(g.key, g.design, g.buyHoldDesignPct));
console.log('\n## 본 그리드(검증 24~현재)');
for (const g of grid) console.log(row(g.key, g.valid, g.buyHoldValidPct));
console.log('\n## 진입 임계 민감도(성벽-4·보유20·깃발무, 설계/검증 평균)');
for (const r of nminRows) console.log(`| ${r.key} | 설계 ${r.design.trades}건 ${r.design.avgRetPct ?? '-'}% | 검증 ${r.valid.trades}건 ${r.valid.avgRetPct ?? '-'}% | 체결률 ${r.fillRatePct}% |`);
console.log('\n연도별(기본 축 nMin3·성벽-4·보유20·깃발무):');
const base = grid.find((g) => g.key === '성벽-4/보유20/깃발무');
for (const [y, s] of Object.entries(base.yearly)) console.log(`  ${y}: ${s.trades}건 승률 ${s.winRatePct}% 평균 ${s.avgRetPct}% MDD ${s.mddPct}%`);
console.log('\n저장: ' + path.join(dir, 'c2_full.json'));
