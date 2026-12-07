'use strict';

// 백테스트 묶음 실행(지령 025 B) — 캐시만 읽음(조회 0), gujiga-data/backtest/bundle.json 저장(/backtest가 읽음).
// 사용: node bin\backtest-bundle.js

const fs = require('node:fs');
const path = require('node:path');
const history = require('../src/history');
const fred = require('../src/fred');
const bundle = require('../src/backtest_bundle');
const paths = require('../src/paths');

const kospiBars = history.loadBars('KOSPI', {});
const kodexBars = history.loadBars('069500', {});
const vixByDate = fred.loadSeries('VIX', {});
const investorByDate = fred.loadSeries('INVESTOR', {});
if (!kospiBars || !kodexBars) { console.error('일봉 캐시 없음 — collect-history 먼저'); process.exit(1); }

const common = {
  kospiBars, kodexBars, vixByDate, investorByDate,
  designFrom: '2021-01-01', designTo: '2023-12-31',
};

const core = bundle.coreCompare(common);
const vanguard = bundle.vanguardCompare(common);
const yeomong = bundle.yeomongKodex(common);
// 화면·파일용 — 거래 상세는 상위 20건만 보존
for (const k of ['original', 'banned', 'waitOnly']) {
  vanguard[k].tradeSample = (vanguard[k].tradeList || []).slice(0, 20);
  delete vanguard[k].tradeList;
}

const out = {
  ran_at: new Date().toISOString(),
  period: { design: [common.designFrom, common.designTo], valid: ['2024-01-01', kodexBars[kodexBars.length - 1].date] },
  data: {
    kospi: `${kospiBars[0].date}~${kospiBars[kospiBars.length - 1].date} ${kospiBars.length}봉`,
    kodex: `${kodexBars.length}봉`,
    vix: vixByDate ? `${vixByDate.size}일` : '없음',
    investor: investorByDate ? `${investorByDate.size}일` : '없음',
  },
  core, vanguard, yeomong,
  notRun: {
    b5_december: '데이터 부족 — 코스닥 중소형(시총 하위) 단면 일봉이 캐시에 없음(KODEX·KOSPI·VIX·INVESTOR뿐)',
    c4_individual: '데이터 부족 — 낙폭 우량주 개별 일봉·재무 없음(C4 규칙 자체는 KODEX 비대상)',
    b7: '데이터 부족 — 재무 데이터 정렬 안 됨',
  },
};

const dir = path.join(paths.resolveDataDir({}), 'backtest');
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, 'bundle.json'), JSON.stringify(out, null, 2) + '\n', 'utf8');
console.log('저장:', path.join(dir, 'bundle.json'));
console.log('core:', JSON.stringify(Object.fromEntries(Object.entries(core.strategies).map(([k, v]) => [k, { total: v.totalPct, mdd: v.mddPct }]))));
console.log('vanguard:', JSON.stringify({ original: vanguard.original.trades, banned: vanguard.banned.trades, waitOnly: vanguard.waitOnly.trades }));
console.log('yeomong events:', yeomong.eventCount);
