'use strict';

// 지령 026 — 수집기(A1)·혼합안(B1)·B5·여몽A·C4 대리·정비(C1 상대강도 공급)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const collector = require('../src/universe_collector');
const bu = require('../src/backtest_universe');
const bundle = require('../src/backtest_bundle');
const shadow = require('../src/shadow');
const state = require('../src/state');
const ledger = require('../src/ledger');

function makeTmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'gujiga-c026-')); }
function rm(dir) { fs.rmSync(dir, { recursive: true, force: true }); }

// ===== A1 수집기 =====
test('수집기: 목록 페이징·스팩/우선주/ETN 제외·시총 하위 표집·신규 상장 표시·이어받기', async () => {
  const dir = makeTmpDir();
  try {
    const listing = (market) => ({
      stocks: Array.from({ length: 50 }, (_, i) => ({
        stockEndType: i === 49 ? 'etf' : 'stock',
        itemCode: `${market === 'KOSDAQ' ? '1' : '2'}${String(i).padStart(5, '0')}`,
        stockName: i === 0 ? '교보15호스팩' : i === 1 ? '삼성전자우' : i === 2 ? '어쩌구 ETN' : `${market}주${i}`,
        marketValue: String((i + 1) * 500), // 억원(쉼표 없음도 허용)
      })),
    });
    const sise = (code) => {
      // 신규 상장 종목(끝자리 7)은 2023년부터, 나머지는 2021년부터
      const from = code.endsWith('7') ? '2023' : '2021';
      const rows = [];
      for (let y = Number(from); y <= 2024; y++) {
        for (let m = 1; m <= 12; m += 1) {
          for (let d = 2; d <= 20; d += 6) {
            rows.push(`["${y}${String(m).padStart(2, '0')}${String(d).padStart(2, '0')}", 1000, 1100, 900, 1000, 500]`);
          }
        }
      }
      return `[['날짜'],\n${rows.join(',\n')}]`;
    };
    const fetchText = async (url) => {
      if (url.includes('marketValue/KOSDAQ')) return url.includes('page=1&') ? JSON.stringify(listing('KOSDAQ')) : JSON.stringify({ stocks: [] });
      if (url.includes('marketValue/KOSPI')) return url.includes('page=1&') ? JSON.stringify(listing('KOSPI')) : JSON.stringify({ stocks: [] });
      const code = url.match(/symbol=([^&]+)/)[1];
      return sise(code);
    };
    const idx = await collector.collectUniverse({ dataDir: dir, from: '2021-01-01', to: '2024-12-31', fetchText, paceMs: 0, kosdaqN: 10, kospiN: 5, minCapEokwon: 300 });
    assert.ok(idx.items.length > 0, '수집됨');
    assert.ok(!idx.items.some((x) => /스팩|우$|ETN/.test(x.name)), '스팩·우선주·ETN 제외');
    const newly = idx.items.filter((x) => x.newly_listed);
    assert.ok(newly.length > 0, '신규 상장 표시 존재');
    assert.ok(newly.every((x) => x.first_bar > '2021-01-01'), '신규 상장 첫 봉 늦음');
    assert.ok(idx.caveat.includes('생존 편향'), '생존 편향 캐비엇');
    // 이어받기: 재실행 시 fetched 0, skipped 전부
    const idx2 = await collector.collectUniverse({ dataDir: dir, from: '2021-01-01', to: '2024-12-31', fetchText, paceMs: 0, kosdaqN: 10, kospiN: 5, minCapEokwon: 300 });
    assert.equal(idx2.counts.fetched, 0, '재실행은 전부 건너뜀');
    assert.ok(idx2.counts.skipped > 0);
  } finally {
    rm(dir);
  }
});

// ===== 합성 유니버스(백테스트용) =====
function synthStock(code, market, opts) {
  const o = Object.assign({ start: 10000, drift: 0.001, decDip: false, breakoutAt: null, crashAt: null }, opts || {});
  const bars = [];
  let c = o.start;
  const d0 = new Date(2021, 0, 4);
  for (let i = 0; i < 1000; i++) {
    const dt = new Date(d0.getTime() + i * 864e5);
    if (dt.getDay() === 0 || dt.getDay() === 6) continue;
    const ds = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
    let drift = o.drift;
    if (o.decDip && ds.slice(5, 7) === '12' && Number(ds.slice(8, 10)) >= 10) drift = -0.01; // 12월 중순 매도 압력
    if (o.decDip && ds.slice(5, 7) === '01') drift = 0.012; // 1월 반등
    if (o.crashAt && ds >= o.crashAt && ds < addDaysStr(o.crashAt, 30)) drift = -0.02; // 급락 구간
    if (o.crashAt && ds >= addDaysStr(o.crashAt, 30) && ds < addDaysStr(o.crashAt, 60)) drift = 0.004; // 회복(둔화)
    if (o.breakoutAt && ds === o.breakoutAt) drift = 0.08; // 돌파 날
    c = Math.max(100, c * (1 + drift));
    bars.push({ date: ds, open: Math.round(c * 0.997), high: Math.round(c * 1.01), low: Math.round(c * 0.99), close: Math.round(c), vol: 1000 });
  }
  return { code, market, bars };
}
function addDaysStr(ds, n) {
  const d = new Date(`${ds}T00:00:00`);
  d.setDate(d.getDate() + n);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// ===== B5 =====
test('B5: 12월 하락·1월 반등 합성 — 3안 모두 양수, 연도별 집계·코스피 종목 제외', () => {
  const uni = [
    synthStock('100001', 'KOSDAQ', { decDip: true }),
    synthStock('100002', 'KOSDAQ', { decDip: true, start: 5000 }),
    synthStock('200001', 'KOSPI', { decDip: true }), // 제외돼야 함
  ];
  const r = bu.b5December(uni, { years: [2021, 2022] });
  for (const v of ['d1215', 'd1220', 'last3']) {
    assert.ok(r.variants[v].n > 0, `${v} 표본`);
    assert.ok(r.variants[v].avgPct > 0, `${v} 양수(${r.variants[v].avgPct})`);
    assert.equal(r.variants[v].n, 4, `코스닥 2종목 × 2년 = 4 (코스피 제외, ${v})`);
  }
  assert.ok(r.yearly['2021'] && r.yearly['2022'], '연도별');
});

// ===== 여몽 경로A =====
test('여몽A: 돌파+직전 19일 신고가 이벤트 탐지·전방 수익·기준선', () => {
  const uni = [synthStock('100001', 'KOSDAQ', { drift: -0.0005, breakoutAt: '2022-06-02' })];
  const r = bu.yeomongPathA(uni, {});
  assert.ok(r.eventCount >= 1, `이벤트(${r.eventCount})`);
  assert.ok(r.h20 && typeof r.h20.baselinePct === 'number');
  assert.ok('excessPct' in r.h20);
});

// ===== C4 가격 대리 =====
test('C4 대리: -30% 낙폭 후 20일선 회복 이벤트 탐지·월 1회 솎음', () => {
  const uni = [synthStock('100001', 'KOSDAQ', { drift: 0.002, crashAt: '2022-03-02' })];
  const r = bu.c4PriceProxy(uni, {});
  assert.ok(r.eventCount >= 1, `이벤트(${r.eventCount})`);
  // 솎음: 같은 달 연속일 이벤트가 쏟아지지 않는다(종목 1개 기준 느슨 상한)
  assert.ok(r.eventCount <= 12, `과다 아님(${r.eventCount})`);
});

// ===== B1 혼합안 =====
test('혼합안: mix50/30/70 — 누적이 보유·신호등 사이, 가중 표기', () => {
  const kospi = [], kodex = [];
  let k = 3000, x = 40000;
  const d0 = new Date(2021, 0, 4);
  const vix = new Map(), inv = new Map();
  for (let i = 0; i < 600; i++) {
    const dt = new Date(d0.getTime() + i * 864e5);
    if (dt.getDay() === 0 || dt.getDay() === 6) continue;
    const shock = kospi.length === 150 ? -0.1 : 0;
    k *= 1 + 0.0015 + shock; x *= 1 + 0.0015 + shock;
    const ds = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
    kospi.push({ date: ds, open: k * 0.999, high: k * 1.004, low: k * 0.995, close: k, vol: 1000 });
    kodex.push({ date: ds, open: Math.round(x * 0.999), high: Math.round(x * 1.004), low: Math.round(x * 0.995), close: Math.round(x), vol: 1000 });
    vix.set(ds, 15); inv.set(ds, 1000);
  }
  const r = bundle.coreCompare({ kospiBars: kospi, kodexBars: kodex, vixByDate: vix, investorByDate: inv, designTo: kospi[299].date });
  for (const m of ['mix50', 'mix30', 'mix70']) {
    assert.ok(r.strategies[m], `${m} 존재`);
    assert.ok(r.strategies[m].weights.includes('%'), '가중 표기');
    const lo = Math.min(r.strategies.hold.totalPct, r.strategies.signal.totalPct);
    const hi = Math.max(r.strategies.hold.totalPct, r.strategies.signal.totalPct);
    assert.ok(r.strategies[m].totalPct >= lo - 0.01 && r.strategies[m].totalPct <= hi + 0.01, `${m} 누적이 두 전략 사이`);
  }
});

// ===== A2: krx 캐시 병합·장중 미완성 봉 차단(군사 검토 12/8) =====
test('A2: mergeWithKrx는 krx 마지막 날짜 뒤만 잇고, 15:30 전엔 오늘 봉을 버린다', async () => {
  const krx = [
    { date: '2026-11-27', close: 80000, open: 79000, high: 80500, low: 78900, vol: 100, source: 'krx_official' },
    { date: '2026-11-30', close: 81665, open: 78410, high: 81665, low: 78385, vol: 100, source: 'krx_official' },
  ];
  const nav = { bars: [
    { date: '2026-11-28', close: 99999, open: 1, high: 1, low: 1, vol: 1, source: 'naver_sise' }, // krx 구간 — 무시돼야 함
    { date: '2026-12-01', close: 82000, open: 81000, high: 82100, low: 80900, vol: 100, source: 'naver_sise' },
    { date: '2026-12-02', close: 83000, open: 82000, high: 83100, low: 81900, vol: 100, source: 'naver_sise' },
  ] };
  const m = collector.mergeWithKrx(krx, nav);
  assert.equal(m.merged, 2, 'krx 마지막(11/30) 뒤 2봉만');
  assert.equal(m.bars.length, 4);
  assert.ok(!m.bars.some((b) => b.close === 99999), 'krx 구간 불오염');
  assert.equal(m.bars[2].source, 'naver_sise', '병합 구간 출처 표시 유지');
  // 장중 컷오프: 15:30 전엔 오늘 날짜, 후엔 null
  assert.equal(collector.completeBarCutoff(new Date('2026-12-08T09:19:00+09:00')), '2026-12-08', '장중 — 오늘 봉 제외 대상');
  assert.equal(collector.completeBarCutoff(new Date('2026-12-08T15:31:00+09:00')), null, '마감 후 — 제외 없음');
  // fetchDailyBars가 컷오프를 적용한다(가짜 공급자)
  const text = '[["20261205", 100, 110, 90, 105, 500],\n["20261208", 100, 110, 90, 101, 50]]';
  const bars = await collector.fetchDailyBars('X', '2026-12-01', '2026-12-08', { fetchText: async () => text, now: new Date('2026-12-08T09:19:00+09:00') });
  assert.equal(bars.length, 1, '장중 수집 — 오늘(12/8) 봉 제거');
  assert.equal(bars[0].date, '2026-12-05');
});

// ===== 화면: /backtest 유니버스 섹션 =====
test('화면: /backtest가 universe.json 섹션(B5·여몽A·C4 대리)을 렌더한다', async () => {
  const dir = makeTmpDir();
  try {
    const bdir = path.join(dir, 'backtest');
    fs.mkdirSync(bdir, { recursive: true });
    fs.writeFileSync(path.join(bdir, 'c2_full.json'), JSON.stringify({
      ran_at: '2026-12-08T10:00:00Z', period: { design: ['a', 'b'], valid: ['c', 'd'] },
      data: { kospi: 'x', vix: 'x', investor: 'x', sox: 'x' }, proxyNote: 'c2', grid: [], nminRows: [],
    }), 'utf8');
    fs.writeFileSync(path.join(bdir, 'universe.json'), JSON.stringify({
      ran_at: '2026-12-08T10:00:00Z',
      universe: { stocks: 440, kosdaq: 295, kospi: 145, from: '2021-01-01', to: '2026-12-08', source: 'naver', caveat: '생존 편향 잔존' },
      costNote: '비용 가정',
      b5: { variants: { d1215: { n: 1200, avgPct: 3.1, medPct: 1.2, winRatePct: 55 } }, yearly: { 2021: { d1215: { avgPct: 5.5 } } } },
      yeomongA: { eventCount: 90, h20: { n: 88, avgPct: 2.0, winRatePct: 51, baselinePct: 1.1, excessPct: 0.9 } },
      c4: { eventCount: 40, h20: { n: 39, avgPct: 1.0, winRatePct: 49, baselinePct: 1.1, excessPct: -0.1 } },
      c3: { skipped: true, reason: '데이터 부족' },
    }), 'utf8');
    const http2 = require('node:http');
    const web = require('../src/web');
    const srv = await web.start({ dataDir: dir, port: 0, today: '2026-12-08' });
    try {
      const body = await new Promise((resolve, reject) => {
        http2.get({ host: '127.0.0.1', port: srv.port, path: '/backtest' }, (res) => {
          let b = '';
          res.on('data', (c) => (b += c));
          res.on('end', () => resolve(b));
        }).on('error', reject);
      });
      assert.match(body, /유니버스 백테스트/, '섹션');
      assert.match(body, /12\/15 진입/, 'B5 표');
      assert.match(body, /여몽 경로A/, '여몽 표');
      assert.match(body, /C4 가격 대리/, 'C4 표');
      assert.match(body, /생존 편향 잔존/, '캐비엇');
      assert.match(body, /C3 미실행/, 'C3 사유');
    } finally {
      await srv.close();
    }
  } finally {
    rm(dir);
  }
});

// ===== C1: B7 채점 상대강도 공급 =====
test('C1: 기준선 원장이 있으면 B7 판정 근거에 (상대강도 제외) 꼬리표가 없다', async () => {
  const dir = makeTmpDir();
  try {
    const date = '2026-12-09';
    // 강한 상승 봉 70개 — B7 4점 이상 후보
    const bars = [];
    let c = 10000;
    for (let i = 0; i < 70; i++) {
      c *= 1.01;
      bars.push({ date: `d${i}`, open: c * 0.995, high: c * 1.002, low: c * 0.985, close: Math.round(c), vol: 1000 + i * 10 });
    }
    state.write('positions', [], { dataDir: dir });
    state.write('watchlist', [{ symbol: '232140', name: '와이씨', status: 'ready', entry_low: 13500, entry_high: 14300, hypothesis_ids: ['HYP-B7'] }], { dataDir: dir });
    // 기준선 원장(KODEX 종가 2개 이상 — 원장 이름 'benchmark')
    ledger.append('benchmark', { id: 'b1', date: '2026-12-05', kodex_close: 80000, source: 'krx_official', missing: false, created_at: '2026-12-08T08:00:00.000Z' }, { dataDir: dir });
    ledger.append('benchmark', { id: 'b2', date: '2026-12-08', kodex_close: 80800, source: 'krx_official', missing: false, created_at: '2026-12-08T08:00:00.000Z' }, { dataDir: dir });
    await shadow.buildCouncilAgendas(date, {
      dataDir: dir, now: new Date(`${date}T08:40:00+09:00`),
      providers: { quote: () => ({ price: Math.round(c) }), dailyBars: async () => bars },
    });
    const wl = state.read('watchlist', { dataDir: dir });
    const w = wl.find((x) => x.symbol === '232140');
    if (w.condition_met === true) {
      assert.ok(!w.condition_met_basis.includes('상대강도 제외'), '상대강도 공급됨');
    } // 점수 미달이면 꼬리표 자체가 없음 — 어느 쪽이든 '제외' 표기는 없어야 한다
    assert.ok(!(w.condition_met_basis || '').includes('상대강도 제외'));
  } finally {
    rm(dir);
  }
});
