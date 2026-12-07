'use strict';

// 지령 025 — A1 매도 출사표 필드·공매도 차단 / A2 조건 충족 자동 표시(B7·C4) / B 백테스트 묶음

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const orderDraft = require('../src/order_draft');
const gate = require('../src/gate');
const state = require('../src/state');
const secret = require('../src/secret');
const chartScore = require('../src/chart_score');
const shadow = require('../src/shadow');
const bundle = require('../src/backtest_bundle');

function makeTmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'gujiga-c025-')); }
function rm(dir) { fs.rmSync(dir, { recursive: true, force: true }); }

// ===== A1: 매도 출사표 필드 =====
test('A1 성립 검증: 매도는 성벽·깃발·기한 없이 통과, 매수는 여전히 필수', () => {
  const sell = {
    account_type: 'real', symbol: '069500', side: 'sell',
    entry_low: 82000, entry_high: 82000, troops: 8,
  };
  assert.equal(orderDraft.validate(sell), null, '매도는 3필드 없이 성립');
  const buy = Object.assign({}, sell, { side: 'buy' });
  assert.equal(orderDraft.validate(buy), 'missing_stop_price', '매수는 성벽 필수 유지');
});

// ===== A1: 관문 — 보유 초과·공매도 차단, 조회 실패 시 회군 보장 =====
test('A1 관문: 보유 1주 매도 통과·2주 매도 oversell·무보유 공매도 차단·잔고 실패 시 통과', async () => {
  const dir = makeTmpDir();
  const keysPath = path.join(dir, 'k.enc');
  secret.encryptToFile(JSON.stringify({ mock: { appkey: 'a', appsecret: 'b', account: '12345678' }, real: { appkey: 'c', appsecret: 'd', account: '87654321' } }), keysPath);
  state.write('guard_config', {
    id: 'default', per_order_limit_real: 200000, per_order_limit_paper: 500000,
    daily_loss_limit: -50000, stop_file_path: path.join(dir, 'STOP'),
    cash_ratio_min: 0.3, correlation_max: 0.7, sample_min: 10, updated_at: 'x',
  }, { dataDir: dir });
  const ledger = require('../src/ledger');
  ledger.append('daily_account_snapshot', { id: 's1', snapshot_date: '2026-12-07', account_type: 'real', start_total_eval: 2500000, start_cash: 2000000, created_at: new Date().toISOString() }, { dataDir: dir });

  let balanceMode = 'hold1'; // hold1 | none | fail
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const reply = (o) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      if (u.pathname === '/oauth2/tokenP') return reply({ access_token: 'FT', access_token_token_expired: '2026-12-08 23:59:59' });
      if (u.pathname.endsWith('inquire-balance')) {
        if (balanceMode === 'fail') return reply({ rt_cd: '1', msg1: '조회 실패' });
        const output1 = balanceMode === 'hold1' ? [{ prdt_name: 'KODEX 200', pdno: '069500', hldg_qty: '1', pchs_avg_pric: '89065' }] : [];
        return reply({ rt_cd: '0', output1, output2: [{ dnca_tot_amt: '2000000', prvs_rcdl_excc_amt: '2000000', tot_evlu_amt: '2500000' }] });
      }
      reply({ rt_cd: '0', output: { odno: '1', ord_tmd: '090001' } });
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${srv.address().port}`;
  const opts = { dataDir: dir, keysPath, baseUrls: { mock: url, real: url }, gapMs: 5, now: '2026-12-07T09:30:00+09:00' };
  const sell = (qty) => ({
    account_type: 'real', symbol: '069500', side: 'sell',
    entry_low: 82000, entry_high: 82000, troops: 8, qty, price: 82000,
    user_confirmed: true, created_by: 'aside_chat', reason: '회군(지령 025)',
  });
  try {
    const ok = await gate.submit(sell(1), Object.assign({}, opts, { realOrderPolicy: { aside_chat: false } }));
    assert.notEqual(ok.reason, 'oversell', '보유 1주 매도 통과');
    assert.ok(!String(ok.reason || '').startsWith('draft_invalid'), '매도 성립(성벽·깃발·기한 없음)');
    const over = await gate.submit(sell(2), Object.assign({}, opts, { realOrderPolicy: { aside_chat: false } }));
    assert.equal(over.reason, 'oversell', '보유 초과 매도 차단');
    balanceMode = 'none';
    const short = await gate.submit(sell(1), Object.assign({}, opts, { realOrderPolicy: { aside_chat: false } }));
    assert.equal(short.reason, 'oversell', '무보유 공매도 차단');
    balanceMode = 'fail';
    const failed = await gate.submit(sell(1), Object.assign({}, opts, { realOrderPolicy: { aside_chat: false } }));
    assert.notEqual(failed.reason, 'oversell', '잔고 조회 실패 — 회군을 막지 않는다');
  } finally {
    await new Promise((r) => srv.close(r));
    rm(dir);
  }
});

// ===== A2: 차트 채점기 =====
function barsUp(n, start, step) {
  // 완만 상승 + 20일선 위 마감, 위꼬리 짧게(유성형 방지) — 추세 점수용 합성 봉
  const out = [];
  let c = start;
  for (let i = 0; i < n; i++) {
    c += step;
    const hi = step > 0 ? c + step * 0.2 : c - step * 0.2;
    const lo = step > 0 ? c - step : c + step;
    out.push({ date: `2026-0${1 + Math.floor(i / 28)}-${String((i % 28) + 1).padStart(2, '0')}`, open: c - step * 0.5, high: Math.max(hi, c), low: Math.min(lo, c - Math.abs(step) * 0.1), close: c, vol: 1000 + i });
  }
  return out;
}

test('A2 채점기: 상승 추세 양수 점수·하락 60일선은 매수 금지 필터', () => {
  const up = chartScore.analyze(barsUp(80, 10000, 50), null);
  assert.ok(up.score >= 2, `상승 추세 점수(${up.score})`);
  assert.equal(up.filters.length, 0, '상승엔 매수 금지 없음');
  const down = chartScore.analyze(barsUp(80, 20000, -50), null);
  assert.ok(down.filters.length > 0, '60일선 하락 -> 매수 금지 필터');
  assert.ok(down.score < 2, `하락 추세 점수(${down.score})`);
});

// ===== A2: 군의 자동 표시 =====
test('A2 자동 표시: HYP-C4 성은 C4 충족 시 condition_met true, 미충족 전환 시 false', async () => {
  const dir = makeTmpDir();
  try {
    const date = '2026-12-08';
    // C4 충족 봉: 하락 후 20일선 회복 + 하락 둔화
    const c4ok = [];
    let c = 80000;
    for (let i = 0; i < 20; i++) { c -= 600; c4ok.push({ date: `d${i}`, open: c, high: c + 100, low: c - 100, close: c, vol: 1000 }); }
    for (let i = 0; i < 10; i++) { c += 500; c4ok.push({ date: `e${i}`, open: c, high: c + 100, low: c - 100, close: c, vol: 1000 }); }
    const mkOpts = () => ({
      dataDir: dir, now: new Date(`${date}T08:40:00+09:00`),
      providers: { quote: () => ({ price: c }), dailyBars: async () => c4ok },
    });
    state.write('positions', [], { dataDir: dir });
    state.write('watchlist', [
      { symbol: '240810', name: '원익IPS', status: 'ready', entry_low: 70000, entry_high: 72500, hypothesis_ids: ['HYP-C4'] },
      { symbol: '232140', name: '와이씨', status: 'ready', entry_low: 13500, entry_high: 14300 }, // 가설 없음 — 수기 유지
    ], { dataDir: dir });
    await shadow.buildCouncilAgendas(date, mkOpts());
    let wl = state.read('watchlist', { dataDir: dir });
    const ips = wl.find((w) => w.symbol === '240810');
    assert.equal(ips.condition_met, true, 'C4 충족 자동 표시');
    assert.ok(ips.condition_met_basis.includes('C4'));
    assert.equal(wl.find((w) => w.symbol === '232140').condition_met, undefined, '가설 없는 성은 자동 판정 안 함');
    // 미충족 데이터로 바뀌면 false로 내린다
    const flat = barsUp(30, 10000, -100);
    await shadow.buildCouncilAgendas(date, Object.assign(mkOpts(), { providers: { quote: () => ({ price: 9000 }), dailyBars: async () => flat } }));
    wl = state.read('watchlist', { dataDir: dir });
    assert.equal(wl.find((w) => w.symbol === '240810').condition_met, false, '미충족 전환 시 해제');
  } finally {
    rm(dir);
  }
});

// ===== B: 백테스트 묶음 — 합성 데이터 정합 =====
function synthMarket(days) {
  // 코스피·KODEX 동행 상승 시계열 + 중간 급락(낙폭·회복 검증)
  const kospi = [], kodex = [];
  let k = 3000, x = 40000;
  for (let i = 0; i < days; i++) {
    const shock = i === Math.floor(days / 2) ? -0.12 : 0;
    const drift = 0.002 + shock;
    k = k * (1 + drift);
    x = x * (1 + drift);
    const date = new Date(2021, 0, 4 + i);
    const ds = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
    kospi.push({ date: ds, open: k * 0.999, high: k * 1.004, low: k * 0.995, close: k, vol: 1000 });
    kodex.push({ date: ds, open: Math.round(x * 0.999), high: Math.round(x * 1.004), low: Math.round(x * 0.995), close: Math.round(x), vol: 1000 });
  }
  return { kospi, kodex };
}
// 신호 재정규화(3/4 이상)에 필요한 s2(VIX)·s4(외국인) 합성 공급 — 전일자 VIX 15, 외국인 +1000
function synthSeries(kospi) {
  const vix = new Map(), inv = new Map();
  for (const b of kospi) { vix.set(b.date, 15); inv.set(b.date, 1000); }
  return { vix, inv };
}

test('B1 코어: 4전략 모두 산출, 자본곡선 지표(MDD·회복) 형태 검증', () => {
  const { kospi, kodex } = synthMarket(300);
  const { vix, inv } = synthSeries(kospi);
  const r = bundle.coreCompare({ kospiBars: kospi, kodexBars: kodex, vixByDate: vix, investorByDate: inv, designTo: kospi[199].date });
  for (const k of ['hold', 'dca', 'signal', 'ma20']) {
    assert.ok(r.strategies[k], `${k} 존재`);
    assert.ok(typeof r.strategies[k].mddPct === 'number');
  }
  assert.ok(r.strategies.hold.totalPct > 0, '상승 시계열 보유 수익 양수');
  assert.ok(r.strategies.hold.mddPct <= -10, `중간 급락 반영(MDD ${r.strategies.hold.mddPct})`);
  assert.ok(r.strategies.hold.recoveryDays > 0, '회복 기간 산출');
  assert.ok(r.proxyNote.includes('재정규화'), '대리 규칙 표시');
});

test('B2 선발대: 금지안은 코스피 5일 +10% 초과 구간에서 진입하지 않는다', () => {
  // 급등 후 — 신호(상승·s1·s6)는 켜지고, 5일 수익률 +10% 초과 구간을 만든다
  const kospi = [], kodex = [];
  let k = 3000, x = 40000;
  for (let i = 0; i < 120; i++) {
    const drift = i >= 60 && i < 70 ? 0.03 : 0.002; // 10일 급등 구간(5일 +10% 초과 유발)
    k *= 1 + drift; x *= 1 + drift;
    const date = new Date(2021, 0, 4 + i);
    const ds = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
    kospi.push({ date: ds, open: k * 0.999, high: k * 1.004, low: k * 0.998, close: k, vol: 1000 });
    kodex.push({ date: ds, open: Math.round(x * 0.999), high: Math.round(x * 1.004), low: Math.round(x * 0.998), close: Math.round(x), vol: 1000 });
  }
  const { vix, inv } = synthSeries(kospi);
  const r = bundle.vanguardCompare({ kospiBars: kospi, kodexBars: kodex, vixByDate: vix, investorByDate: inv, designTo: kospi[119].date });
  assert.ok(r.original.trades >= 1, `원안 진입 존재(${r.original.trades})`);
  assert.ok(r.banned.trades <= r.original.trades, '금지안 진입 수 ≤ 원안');
  const bannedDates = new Set((r.banned.tradeList || []).map((t) => t.entryDate));
  for (const t of r.original.tradeList || []) {
    const i = kospi.findIndex((b) => b.date === t.entryDate) - 1; // 신호일 = 진입 전일
    if (i >= 5 && (kospi[i].close / kospi[i - 5].close - 1) * 100 > 10) {
      assert.ok(!bannedDates.has(t.entryDate), `과열일 진입(${t.entryDate})은 금지안에 없음`);
    }
  }
  assert.ok(r.proxyNote.includes('신호5'), '신호5 제외 대리 표시');
});

test('화면: /backtest가 bundle.json 묶음 섹션을 렌더한다', async () => {
  const dir = makeTmpDir();
  try {
    const bdir = path.join(dir, 'backtest');
    fs.mkdirSync(bdir, { recursive: true });
    fs.writeFileSync(path.join(bdir, 'c2_full.json'), JSON.stringify({
      ran_at: '2026-12-07T10:00:00Z', period: { design: ['2021-01-01', '2023-12-31'], valid: ['2024-01-01', '2026-11-30'] },
      data: { kospi: 'x', vix: 'x', investor: 'x', sox: 'x' }, proxyNote: 'c2', grid: [], nminRows: [],
    }), 'utf8');
    fs.writeFileSync(path.join(bdir, 'bundle.json'), JSON.stringify({
      ran_at: '2026-12-07T10:00:00Z', period: { design: ['2021-01-01', '2023-12-31'], valid: ['2024-01-01', '2026-11-30'] },
      core: { proxyNote: '재정규화', strategies: { hold: { totalPct: 127.47, cagrPct: 17.9, mddPct: -50.5, recoveryDays: 968, designPct: -4.5, validPct: 138.2, switches: 1 } } },
      vanguard: { proxyNote: '신호5 제외', original: { trades: 36, avgPct: -0.55, winRatePct: 38.9, sumPct: -19.8, stopOutPct: 55.6, design: { sumPct: -12.6 }, valid: { sumPct: -7.3 } } },
      yeomong: { proxyNote: '대리', h20: { all: { events: 16, avgPct: 2.21, winRatePct: 68.8, baselinePct: 1.36, excessPct: 0.85 } } },
      notRun: { b5: '데이터 부족' },
    }), 'utf8');
    const web = require('../src/web');
    const srv = await web.start({ dataDir: dir, port: 0, today: '2026-12-07' });
    try {
      const body = await new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port: srv.port, path: '/backtest' }, (res) => {
          let b = '';
          res.on('data', (c) => (b += c));
          res.on('end', () => resolve(b));
        }).on('error', reject);
      });
      assert.match(body, /백테스트 묶음/, '묶음 섹션');
      assert.match(body, /그냥 보유/, '코어 표');
      assert.match(body, /선발대 원안/, '선발대 표');
      assert.match(body, /여몽 추세/, '여몽 표');
      assert.match(body, /데이터 부족/, '미실행 표시');
    } finally {
      await srv.close();
    }
  } finally {
    rm(dir);
  }
});

test('B4 여몽(대리): 이벤트·전방 수익 산출, 기준선 대비 초과수익 필드 존재', () => {
  const { kospi, kodex } = synthMarket(260);
  const r = bundle.yeomongKodex({ kodexBars: kodex, investorByDate: null, designTo: kospi[199].date });
  assert.ok(typeof r.eventCount === 'number');
  assert.ok(r.h20 && 'excessPct' in r.h20.all, '20일 초과수익 필드');
  assert.ok(r.h60, '60일 지평');
  assert.ok(r.proxyNote.includes('대리'), '대리 표시');
});
