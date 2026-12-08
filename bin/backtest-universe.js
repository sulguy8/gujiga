'use strict';

// 유니버스 백테스트 실행(지령 026 B2~B4) + KODEX 12월분 병합 후 코어 재실행(A2·B1)
// 캐시·수집 파일만 읽음(조회 0). 결과: gujiga-data/backtest/universe.json + bundle.json 갱신.
// 사용: node bin\backtest-universe.js

const fs = require('node:fs');
const path = require('node:path');
const history = require('../src/history');
const fred = require('../src/fred');
const collector = require('../src/universe_collector');
const bu = require('../src/backtest_universe');
const bundle = require('../src/backtest_bundle');
const paths = require('../src/paths');

const idx = collector.loadUniverse({});
if (!idx) { console.error('universe.json 없음 — bin\\collect-universe.js 먼저'); process.exit(1); }

// 유니버스 봉 로드(지수·ETF 제외 — 개별 종목만)
const universeBars = [];
const cutoff0 = collector.completeBarCutoff(); // 장중이면 '오늘' 봉 제외(군사 검토 12/8 — 미완성 봉)
for (const it of idx.items) {
  if (it.market !== 'KOSDAQ' && it.market !== 'KOSPI') continue;
  const j = collector.loadUnivBars(it.code, {});
  if (!j) continue;
  const bars = cutoff0 ? j.bars.filter((b) => b.date !== cutoff0) : j.bars;
  if (bars.length >= 30) universeBars.push({ code: it.code, name: j.name, market: it.market, bars });
}
console.log(`유니버스 ${universeBars.length}종목 (코스닥 ${universeBars.filter((x) => x.market === 'KOSDAQ').length})`);

const b5 = bu.b5December(universeBars, {});
const yeomongA = bu.yeomongPathA(universeBars, {});
const c4 = bu.c4PriceProxy(universeBars, {});

// --- A2: KODEX·KOSPI 12월분 병합(krx 캐시 + naver 수집분, 출처 표시) 후 B1(코어+혼합) 재실행 ---
// 장중 미완성 봉 방어(군사 검토 12/8): 수집 파일에 남아 있을 수 있는 '오늘 15:30 전' 봉 제거.
const cutoff = collector.completeBarCutoff();
const dropToday = (navJ) => (navJ && cutoff) ? Object.assign({}, navJ, { bars: navJ.bars.filter((b) => b.date !== cutoff) }) : navJ;
const kodexM = collector.mergeWithKrx(history.loadBars('069500', {}), dropToday(collector.loadUnivBars('069500', {})));
const kospiM = collector.mergeWithKrx(history.loadBars('KOSPI', {}), dropToday(collector.loadUnivBars('KOSPI', {})));
let coreUpdated = null;
if (kodexM && kospiM) {
  const vixByDate = fred.loadSeries('VIX', {});
  const investorByDate = fred.loadSeries('INVESTOR', {});
  coreUpdated = bundle.coreCompare({
    kospiBars: kospiM.bars, kodexBars: kodexM.bars, vixByDate, investorByDate,
    designFrom: '2021-01-01', designTo: '2023-12-31',
  });
  coreUpdated.mergeNote = `12월분 병합: KODEX ${kodexM.merged}봉 · KOSPI ${kospiM.merged}봉(naver_sise — NXT 포함 가능, 12월 구간만 대리). 코어 표만 12월분 반영 — 선발대·여몽(KODEX) 섹션은 11/30까지 데이터 그대로`;
  // bundle.json의 core를 갱신(선발대·여몽 등 기존 결과 보존)
  const bFile = path.join(paths.resolveDataDir({}), 'backtest', 'bundle.json');
  try {
    const bj = JSON.parse(fs.readFileSync(bFile, 'utf8'));
    bj.core = coreUpdated;
    bj.period.valid = ['2024-01-01', kodexM.bars[kodexM.bars.length - 1].date];
    bj.updated_at = new Date().toISOString();
    fs.writeFileSync(bFile, JSON.stringify(bj, null, 2) + '\n', 'utf8');
  } catch (e) { console.error('bundle.json 갱신 실패(유니버스 결과는 계속):', e.message); }
}

const out = {
  ran_at: new Date().toISOString(),
  universe: {
    stocks: universeBars.length,
    kosdaq: universeBars.filter((x) => x.market === 'KOSDAQ').length,
    kospi: universeBars.filter((x) => x.market === 'KOSPI').length,
    from: idx.from, to: idx.to, source: idx.source, caveat: idx.caveat,
  },
  costNote: bu.COST_NOTE,
  b5, yeomongA, c4,
  c3: { skipped: true, reason: '규칙 입력(상대 강도 목록·급락 반등일)이 수집 데이터로 재구성 불가 — 데이터 부족' },
};
const dir = path.join(paths.resolveDataDir({}), 'backtest');
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, 'universe.json'), JSON.stringify(out, null, 1) + '\n', 'utf8');
console.log('저장:', path.join(dir, 'universe.json'));
console.log('B5:', JSON.stringify(out.b5.variants));
console.log('여몽A:', out.yeomongA.eventCount, JSON.stringify({ h20: out.yeomongA.h20 && out.yeomongA.h20.excessPct, h60: out.yeomongA.h60 && out.yeomongA.h60.excessPct }));
console.log('C4대리:', out.c4.eventCount, JSON.stringify({ h20: out.c4.h20 && out.c4.h20.excessPct, h60: out.c4.h60 && out.c4.h60.excessPct }));
if (coreUpdated) console.log('코어 재실행:', coreUpdated.mergeNote, JSON.stringify(Object.fromEntries(Object.entries(coreUpdated.strategies).map(([k, v]) => [k, v.totalPct]))));
