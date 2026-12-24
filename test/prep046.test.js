'use strict';

// 지령 046 — 045 후속 테스트
//  A 현금 하한 되돌림(운영은 ration30 유지 — cash_floor 미설정이 기본)
//  B 장기 몫 가상 적립(long_shadow) 기록·멱등
//  D 장기 칸 미국 ETF(360750): 화이트리스트·장기 칸 통과·장기끼리 상관 면제·/game 구성 표시

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { execFileSync } = require('node:child_process');

const gate = require('../src/gate');
const state = require('../src/state');
const ledger = require('../src/ledger');
const corePlan = require('../src/core_plan');
const web = require('../src/web');

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'gujiga-tst046-'));
}
function rm(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

// 046 A: 운영 guard 모양 — cash_floor_won 없음(ration30), 제안값만 보관
const GUARD = {
  id: 'default',
  per_order_limit_real: 200000, per_order_limit_paper: 500000,
  daily_loss_limit: -50000, stop_file_path: path.join(os.tmpdir(), 'no-stop-046'),
  cash_ratio_min: 0.3, correlation_max: 0.7, sample_min: 10,
  cash_floor_won_proposed: 50000,
};
const HYP_CORE = {
  id: 'HYP-CORE', code: 'CORE', category: '코어',
  statement: '지수 장기 보유 — 기준선과 같은 방식의 정액 적립',
  status: 'verified', original_status: '검증됨', citable: true,
};

function setup(dir, { positions, cash, today }) {
  state.write('guard_config', GUARD, { dataDir: dir });
  state.write('hypothesis_book', { items: [HYP_CORE] }, { dataDir: dir });
  state.write('positions', positions, { dataDir: dir });
  state.write('watchlist', [
    { symbol: '069500', name: 'KODEX 200', status: 'ready', entry_low: 75000, entry_high: 90000 },
    { symbol: '360750', name: 'TIGER 미국S&P500', status: 'ready' },
  ], { dataDir: dir });
  const total = positions.filter((p) => p.account_type === 'real' && p.status === 'open')
    .reduce((s, p) => s + p.qty * p.avg_price, cash);
  ledger.append('daily_account_snapshot', {
    id: 's1', snapshot_date: today, account_type: 'real', start_total_eval: total, start_cash: cash,
  }, { dataDir: dir });
  return {
    adapter: {
      balance: async () => ({ rt: '0', total, cash, holdings: [] }),
      dailyCandle: async () => { throw new Error('일봉 조회 불가(테스트) — 상관 면제·차단 경로 검증용'); },
    },
  };
}

function draft(symbol, price, qty, overrides) {
  return Object.assign({
    account_type: 'real', symbol, side: 'buy', qty, price,
    entry_low: price, entry_high: price,
    stop_price: Math.round(price * 0.7), target_price: Math.round(price * 1.3),
    deadline: '2027-12-31', troops: Math.max(1, Math.floor((qty * price) / 10000)),
    hypothesis_ids: ['HYP-CORE'], user_confirmed: true, created_by: 'aside_chat',
    reason: '장기 몫 정액 분할', slot: 'long', request_id: `core-long-20270105-${symbol}`,
  }, overrides || {});
}

const posLong = (symbol, qty, avg) => ({
  id: `p-${symbol}`, account_type: 'real', symbol, qty, avg_price: avg,
  stop_price: null, target_price: null, deadline: null, slot: 'long',
  disaster_price: Math.round(avg * 0.7), status: 'open', hypothesis_ids: ['HYP-CORE'],
});

test('A: 되돌림 — 장기 2주+현금 34.6만에서 3주째 통과(ration30), 현금 30% 미만 흐름 매수 차단', async () => {
  const dir = makeTmpDir();
  try {
    const { adapter } = setup(dir, { positions: [posLong('069500', 2, 81863)], cash: 346689, today: '2027-02-02' });
    const r = await gate.submit(draft('069500', 83000, 1, { request_id: 'core-long-20270202-069500' }), {
      dataDir: dir, adapter, dryRun: true, now: new Date('2027-02-02T10:00:00+09:00'),
    });
    assert.equal(r.ok, true, `차단: ${r.reason} ${JSON.stringify(r.detail || {})}`);
    // 현금 30% 미만이 되는 흐름 매수 — cash_floor(5만)가 아니라 ration30으로 차단돼야 한다
    // (별도 임시 디렉터리 — 같은 날 스냅샷 중복으로 daily_loss가 먼저 걸리는 것 방지)
    const dir2 = makeTmpDir();
    try {
      const { adapter: a2 } = setup(dir2, { positions: [posLong('069500', 2, 81863)], cash: 150000, today: '2027-02-02' });
      const flow = draft('069500', 83000, 1, { slot: undefined, request_id: undefined });
      const r2 = await gate.submit(flow, { dataDir: dir2, adapter: a2, dryRun: true, now: new Date('2027-02-02T10:00:00+09:00') });
      assert.equal(r2.ok, false);
      assert.equal(r2.reason, 'ration30', '절대액(5만)이 아닌 비율(30%)로 판정 — 046 A 되돌림');
    } finally { rm(dir2); }
  } finally { rm(dir); }
});

test('D-1: 1월 드라이런 — KODEX 1주·360750 2주 각각 장기 칸 통과(상관 장기끼리 면제 포함)', async () => {
  const dir = makeTmpDir();
  try {
    // KODEX 1주(기존 장기 1주 보유 상태)
    const { adapter } = setup(dir, { positions: [posLong('069500', 1, 80725)], cash: 429689, today: '2027-01-05' });
    const r1 = await gate.submit(draft('069500', 82000, 1), {
      dataDir: dir, adapter, dryRun: true, now: new Date('2027-01-05T10:00:00+09:00'),
    });
    assert.equal(r1.ok, true, `KODEX 차단: ${r1.reason} ${JSON.stringify(r1.detail || {})}`);
    // 360750 2주 — 보유 KODEX(다른 종목)와 상관 검사가 돌면 dailyCandle throw로 차단될 것.
    // 장기 칸끼리 면제(046 D)라 통과해야 한다.
    const r2 = await gate.submit(draft('360750', 24500, 2), {
      dataDir: dir, adapter, dryRun: true, now: new Date('2027-01-05T10:00:00+09:00'),
    });
    assert.equal(r2.ok, true, `360750 차단: ${r2.reason} ${JSON.stringify(r2.detail || {})}`);
  } finally { rm(dir); }
});

test('D-2: 2월 드라이런 — 360750 3주째 통과(장기 합 12.2만 ≤ 기존 종목당 20만)·흐름은 상관 검사 유지', async () => {
  const dir = makeTmpDir();
  try {
    const { adapter } = setup(dir, {
      positions: [posLong('069500', 2, 81863), posLong('360750', 2, 24500)],
      cash: 346689, today: '2027-02-02',
    });
    const r = await gate.submit(draft('360750', 24500, 3, { request_id: 'core-long-20270202-360750' }), {
      dataDir: dir, adapter, dryRun: true, now: new Date('2027-02-02T10:00:00+09:00'),
    });
    assert.equal(r.ok, true, `차단: ${r.reason} ${JSON.stringify(r.detail || {})}`);
    // 흐름 칸(비장기) 매수는 보유와 상관 검사를 그대로 — 일봉 불가 어댑터라 correlation 차단
    const flow = draft('232140', 14000, 1, { slot: undefined, request_id: undefined });
    state.write('watchlist', [{ symbol: '232140', name: '와이씨', status: 'ready' }], { dataDir: dir });
    const r3 = await gate.submit(flow, { dataDir: dir, adapter, dryRun: true, now: new Date('2027-02-02T10:00:00+09:00') });
    assert.equal(r3.ok, false);
    assert.equal(r3.reason, 'correlation', '흐름 매수는 상관 검사 유지(면제는 장기끼리만)');
  } finally { rm(dir); }
});

test('D-3: 360750도 slot=long 유효(실전) — order_log slot 기록', async () => {
  const dir = makeTmpDir();
  try {
    const { adapter } = setup(dir, { positions: [], cash: 429689, today: '2027-01-05' });
    await gate.submit(draft('360750', 24500, 2), { dataDir: dir, adapter, dryRun: true, now: new Date('2027-01-05T10:00:00+09:00') });
    const logDir = path.join(dir, 'ledger', 'order_log');
    const rows = fs.readdirSync(logDir).flatMap((f) =>
      fs.readFileSync(path.join(logDir, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)));
    assert.equal(rows.find((r) => r.status === 'dryrun_pass').slot, 'long');
  } finally { rm(dir); }
});

test('B: long_shadow — 지정일에 그 달 몫 가상가 기록(멱등), 다른 날은 no-op', () => {
  const dir = makeTmpDir();
  try {
    const quotes = { '069500': 82150, '360750': 24480 };
    const quoteFn = (s) => ({ price: quotes[s] });
    const r1 = corePlan.recordLongShadow('2027-01-05', quoteFn, { dataDir: dir });
    assert.equal(r1.recorded, true);
    assert.equal(r1.added, 2, '01월 몫: 069500 1주 + 360750 2주 — 2건');
    const book = state.read('long_shadow', { dataDir: dir });
    const k = book.entries.find((e) => e.symbol === '069500');
    assert.equal(k.price, 82150);
    assert.equal(k.virtual_qty, 1);
    assert.equal(book.entries.find((e) => e.symbol === '360750').virtual_qty, 2);
    // 멱등
    const r2 = corePlan.recordLongShadow('2027-01-05', quoteFn, { dataDir: dir });
    assert.equal(r2.recorded, false);
    assert.equal(state.read('long_shadow', { dataDir: dir }).entries.length, 2);
    // 지정일 아님
    assert.equal(corePlan.recordLongShadow('2027-01-06', quoteFn, { dataDir: dir }).recorded, false);
  } finally { rm(dir); }
});

test('B-2: 부분 실패 재시도(군사 지적 046-2) — 한 종목 시세 없음이면 그 종목만 미기록, 다음 틱에 보충', () => {
  const dir = makeTmpDir();
  try {
    // 1차 틱: 360750 시세 실패 — 069500만 기록
    const r1 = corePlan.recordLongShadow('2027-01-05', (s) => {
      if (s === '360750') throw new Error('시세 없음');
      return { price: 82150 };
    }, { dataDir: dir });
    assert.equal(r1.added, 1);
    // 2차 틱(재시도): 360750 성공 — 069500은 멱등 생략, 360750만 추가
    const r2 = corePlan.recordLongShadow('2027-01-05', (s) => ({ price: s === '360750' ? 24480 : 82150 }), { dataDir: dir });
    assert.equal(r2.added, 1);
    const book = state.read('long_shadow', { dataDir: dir });
    assert.equal(book.entries.length, 2);
    assert.equal(book.entries.find((e) => e.symbol === '360750').price, 24480);
    // shadow 배선: 기록 시도는 스냅샷 완료와 독립(매 틱) + run-shadow 시세 수집에 장기 종목 포함
    const sh = fs.readFileSync(path.join(__dirname, '..', 'src', 'shadow.js'), 'utf8');
    assert.ok(/매 틱 멱등 시도/.test(sh), 'runOnce 독립 틱 배선');
    const rs = fs.readFileSync(path.join(__dirname, '..', 'bin', 'run-shadow.js'), 'utf8');
    assert.ok(/longSyms\.includes\(w\.symbol\)/.test(rs), '장기 종목 시세 수집 포함');
  } finally { rm(dir); }
});

test('설정: core.json — long_units(2·5)·monthly_plan(01월 1+2, 02월 3)·가상 적립일 2일', () => {
  const c = corePlan.config({});
  assert.deepEqual(c.long_units, { '069500': 2, '360750': 5 });
  assert.deepEqual(c.monthly_plan['2027-01'], { '069500': 1, '360750': 2 });
  assert.deepEqual(c.monthly_plan['2027-02'], { '360750': 3 });
  assert.deepEqual(c.long_shadow_dates, ['2027-01-05', '2027-02-02']);
});

test('migrate(045+046 통합) — cash_floor 제거·제안값 보관·360750 화이트리스트·멱등', () => {
  const dir = makeTmpDir();
  try {
    state.write('hypothesis_book', { items: [] }, { dataDir: dir });
    // 045 원판이 먼저 실행된 상태 가정: cash_floor_won=50000
    state.write('guard_config', Object.assign({}, GUARD, { cash_floor_won: 50000, cash_floor_won_proposed: undefined }), { dataDir: dir });
    state.write('positions', [
      { id: 'a', account_type: 'real', symbol: '069500', qty: 1, avg_price: 80725, stop_price: 77500, target_price: 87000, deadline: '2027-01-29', broker_order_no: '0000203700', status: 'open' },
    ], { dataDir: dir });
    state.write('watchlist', [{ symbol: '069500', status: 'ready' }], { dataDir: dir });
    const run = () => execFileSync('node', [path.join(__dirname, '..', 'scripts', 'migrate_045.js'), `--data-dir=${dir}`], { encoding: 'utf8' });
    run();
    run(); // 멱등
    const g = state.read('guard_config', { dataDir: dir });
    assert.equal(g.cash_floor_won, undefined, '046 A — 절대액 하한 비활성(ration30 복귀)');
    assert.equal(g.cash_floor_won_proposed, 50000, '3월 심사 제안값 보관');
    const wl = state.read('watchlist', { dataDir: dir });
    assert.equal(wl.filter((w) => w.symbol === '360750').length, 1, '360750 화이트리스트 1건(중복 없음)');
    const p = state.read('positions', { dataDir: dir })[0];
    assert.equal(p.slot, 'long');
    assert.equal(p.stop_price, null);
    assert.equal(state.read('hypothesis_book', { dataDir: dir }).items.find((x) => x.id === 'HYP-CORE').status, 'verified');
  } finally { rm(dir); }
});

test('/game — 장기 구성 줄(두 종목 보유/목표 주수) 표시·보기 전용 유지', async () => {
  const dir = makeTmpDir();
  try {
    state.write('positions', [posLong('069500', 1, 80725)], { dataDir: dir });
    state.write('watchlist', [], { dataDir: dir });
    fs.mkdirSync(path.join(dir, 'market_cache'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'market_cache', 'quotes_latest.json'), JSON.stringify({ updated_at: 'x', quotes: { '069500': 81605 } }), 'utf8');
    const srv = await web.start({ dataDir: dir, port: 0 });
    try {
      const h = await new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port: srv.port, path: '/game' }, (res) => {
          let b = '';
          res.on('data', (c) => (b += c));
          res.on('end', () => resolve(b));
        }).on('error', reject);
      });
      assert.match(h, /장기 구성/, '구성 줄');
      assert.match(h, /KODEX 200 1\/2주/, 'KODEX 보유/목표');
      assert.match(h, /TIGER 미국S&amp;P500 0\/5주/, '미국 ETF 보유/목표');
      assert.ok(!/<button|<form|<input/.test(h), '보기 전용 유지');
    } finally { await srv.close(); }
  } finally { rm(dir); }
});
