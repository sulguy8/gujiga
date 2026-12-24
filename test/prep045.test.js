'use strict';

// 지령 045 — 포트폴리오 4칸 구조(관문·장부·화면) 테스트
//  A 관문: 장기 칸(core-long) 한도 300,000·흐름 칸 기존 한도 분리, 현금 하한(cash_floor_won),
//          1/5·2/2 상황 통과, 4주째·현금 5만 미만 차단
//  B 장부: positions slot, shadow가 장기 칸에 성벽·기한 판정을 내지 않음, core.json 4칸 파생
//  C 책사: 견습 조운·등애(가중 0), /game 원탁 15석·견습 배지, 4칸 막대

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const gate = require('../src/gate');
const state = require('../src/state');
const ledger = require('../src/ledger');
const corePlan = require('../src/core_plan');
const council = require('../src/council');
const shadow = require('../src/shadow');
const web = require('../src/web');

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'gujiga-tst045-'));
}
function rm(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

const GUARD = {
  id: 'default',
  per_order_limit_real: 200000, per_order_limit_paper: 500000,
  daily_loss_limit: -50000, stop_file_path: path.join(os.tmpdir(), 'no-stop-045'),
  cash_ratio_min: 0.3, correlation_max: 0.7, sample_min: 10,
  cash_floor_won: 50000, // 지령 045 A3 — 4칸 구조 현금 하한(순투입 50만의 10%)
};

const HYP_CORE = {
  id: 'HYP-CORE', code: 'CORE', category: '코어',
  statement: '지수 장기 보유 — 기준선과 같은 방식의 정액 적립',
  status: 'verified', original_status: '검증됨', citable: true,
};

// 공통 픽스처: guard + HYP-CORE + 당일 스냅샷 + 화이트리스트
function setup(dir, { positions, cash, today }) {
  state.write('guard_config', GUARD, { dataDir: dir });
  state.write('hypothesis_book', { items: [HYP_CORE] }, { dataDir: dir });
  state.write('positions', positions, { dataDir: dir });
  state.write('watchlist', [{ symbol: '069500', name: 'KODEX 200', status: 'ready', entry_low: 75000, entry_high: 90000 }], { dataDir: dir });
  const total = positions.filter((p) => p.account_type === 'real' && p.status === 'open')
    .reduce((s, p) => s + p.qty * p.avg_price, cash);
  ledger.append('daily_account_snapshot', {
    id: 's1', snapshot_date: today, account_type: 'real', start_total_eval: total, start_cash: cash,
  }, { dataDir: dir });
  return {
    adapter: {
      balance: async () => ({ rt: '0', total, cash, holdings: [] }),
      dailyCandle: async () => { throw new Error('일봉 불필요(같은 종목 상관 면제)'); },
    },
  };
}

function longDraft(price, overrides) {
  return Object.assign({
    account_type: 'real', symbol: '069500', side: 'buy', qty: 1, price,
    entry_low: price, entry_high: price,
    stop_price: Math.round(price * 0.7), target_price: Math.round(price * 1.3),
    deadline: '2027-12-31', troops: Math.max(1, Math.floor(price / 10000)),
    hypothesis_ids: ['HYP-CORE'], user_confirmed: true, created_by: 'aside_chat',
    reason: '장기 몫 정액 적립(월 1주)', slot: 'long', request_id: 'core-long-20270105',
  }, overrides || {});
}

const posLong = (qty, avg) => ({
  id: 'p-long', account_type: 'real', symbol: '069500', qty, avg_price: avg,
  stop_price: null, target_price: null, deadline: null, slot: 'long',
  disaster_price: 56500, status: 'open', hypothesis_ids: ['HYP-CORE'],
});

test('A-1: 1/5 상황(장기 1주 보유·현금 429,689·1주 83,000 매수) — 관문 통과(dry-run)', async () => {
  const dir = makeTmpDir();
  try {
    const { adapter } = setup(dir, { positions: [posLong(1, 80725)], cash: 429689, today: '2027-01-05' });
    const r = await gate.submit(longDraft(83000), {
      dataDir: dir, adapter, dryRun: true, now: new Date('2027-01-05T10:00:00+09:00'),
    });
    assert.equal(r.ok, true, `차단: ${r.reason} ${JSON.stringify(r.detail || {})}`);
    assert.equal(r.dryRun, true);
  } finally { rm(dir); }
});

test('A-2: 2/2 상황(장기 2주 보유, 3주째 매수) — 장기 칸 합 246,725 ≤ 300,000 통과', async () => {
  const dir = makeTmpDir();
  try {
    const { adapter } = setup(dir, { positions: [posLong(2, 81863)], cash: 346689, today: '2027-02-02' });
    const r = await gate.submit(longDraft(83000, { request_id: 'core-long-20270202' }), {
      dataDir: dir, adapter, dryRun: true, now: new Date('2027-02-02T10:00:00+09:00'),
    });
    assert.equal(r.ok, true, `차단: ${r.reason} ${JSON.stringify(r.detail || {})}`);
  } finally { rm(dir); }
});

test('A-3: 4주째(장기 3주 보유 + 1주) — 장기 칸 300,000 초과 차단', async () => {
  const dir = makeTmpDir();
  try {
    const { adapter } = setup(dir, { positions: [posLong(3, 82000)], cash: 263689, today: '2027-03-02' });
    const r = await gate.submit(longDraft(83000, { request_id: 'core-long-20270302' }), {
      dataDir: dir, adapter, dryRun: true, now: new Date('2027-03-02T10:00:00+09:00'),
    });
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'nation_limit');
    assert.equal(r.detail.kind, 'long_slot');
    assert.equal(r.detail.limit, 300000);
  } finally { rm(dir); }
});

test('A-4: 주문 뒤 현금 50,000 미만 — cash_floor 차단(ration30 대체)', async () => {
  const dir = makeTmpDir();
  try {
    const { adapter } = setup(dir, { positions: [posLong(1, 80725)], cash: 130000, today: '2027-01-05' });
    const r = await gate.submit(longDraft(83000), {
      dataDir: dir, adapter, dryRun: true, now: new Date('2027-01-05T10:00:00+09:00'),
    });
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'cash_floor');
    assert.equal(r.detail.floor, 50000);
  } finally { rm(dir); }
});

test('A-5: 흐름 칸은 장기 보유와 분리 — 장기 3주 보유여도 흐름 매수는 기존 20만 한도로 판정', async () => {
  const dir = makeTmpDir();
  try {
    const { adapter } = setup(dir, { positions: [posLong(3, 82000)], cash: 429689, today: '2027-03-02' });
    // 흐름 칸(슬롯 미표시) 83,000 — 흐름 보유 0 + 83,000 ≤ 200,000 통과
    const flow = longDraft(83000, { slot: undefined, request_id: undefined, hypothesis_ids: ['HYP-CORE'] });
    const r = await gate.submit(flow, { dataDir: dir, adapter, dryRun: true, now: new Date('2027-03-02T10:00:00+09:00') });
    assert.equal(r.ok, true, `차단: ${r.reason} ${JSON.stringify(r.detail || {})}`);
    // 흐름 칸 누적이 20만 넘으면 차단(장기 보유는 잠식하지 않음을 양방향 확인)
    const posFlow = { id: 'p-f', account_type: 'real', symbol: '069500', qty: 2, avg_price: 80000, slot: 'flow', status: 'open' };
    state.write('positions', [posLong(3, 82000), posFlow], { dataDir: dir });
    const r2 = await gate.submit(flow, { dataDir: dir, adapter, dryRun: true, now: new Date('2027-03-02T10:00:00+09:00') });
    assert.equal(r2.ok, false);
    assert.equal(r2.detail.kind, 'per_stock');
  } finally { rm(dir); }
});

test('A-6: cash_floor_won 없는 기존 guard — ration30(비율) 기존 동작 유지', async () => {
  const dir = makeTmpDir();
  try {
    const { adapter } = setup(dir, { positions: [posLong(1, 80725)], cash: 130000, today: '2027-01-05' });
    const g = Object.assign({}, GUARD);
    delete g.cash_floor_won;
    state.write('guard_config', g, { dataDir: dir });
    // cash 130,000 - 83,000 = 47,000 / total 210,725 = 22.3% < 30% → ration30
    const r = await gate.submit(longDraft(83000), {
      dataDir: dir, adapter, dryRun: true, now: new Date('2027-01-05T10:00:00+09:00'),
    });
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'ration30');
  } finally { rm(dir); }
});

test('B-1: shadow — slot=long 포지션은 성벽(hold) 안건·기한 만료 판정에서 제외', async () => {
  const dir = makeTmpDir();
  try {
    // 성벽이 남아 있어도(가드 검증용) long이면 안건 생성 0
    const pos = [Object.assign(posLong(1, 80725), { stop_price: 77500, deadline: '2026-01-01' })];
    state.write('positions', pos, { dataDir: dir });
    const agendas = await shadow.buildCouncilAgendas('2027-01-05', {
      dataDir: dir, providers: { quote: () => ({ price: 78000 }) }, // 성벽 0.6% 접근 — flow였다면 안건
    });
    assert.equal(agendas.filter((a) => a.agenda_type === 'hold').length, 0, '장기 칸은 성벽 안건 없음');
    await shadow.closeExpiredPositions('2027-01-05', { dataDir: dir, providers: { quote: () => ({ price: 78000 }) } });
    const after = state.read('positions', { dataDir: dir });
    assert.equal(after[0].status, 'open', '장기 칸은 기한 만료로 닫지 않음');
  } finally { rm(dir); }
});

test('B-2: core.json 4칸 — slots에서 장기 몫 예산 파생(base 500,000 × 50% = 250,000)', () => {
  const c = corePlan.config({ coreConfig: { mode: 'mix', mix_ratio: 50, slots: { long: 50, flow: 30, scout: 10, cash: 10 }, base_won: 500000, long_cap_won: 300000 } });
  assert.equal(c.budget_won, 250000);
  assert.equal(c.long_cap_won, 300000);
  // 저장소 정본(config/core.json)도 4칸 구조
  const repo = corePlan.config({});
  assert.deepEqual(repo.slots, { long: 50, flow: 30, scout: 10, cash: 10 });
  assert.equal(repo.base_won, 500000);
  assert.equal(repo.budget_won, 250000);
});

test('C-1: 견습 조운·등애 — 명단 포함·판정 함수(결정적·가중 0 표시는 council 경로)', () => {
  assert.ok(council.ADVISORS_APPRENTICE.includes('조운'), '조운 견습 등록');
  assert.ok(council.ADVISORS_APPRENTICE.includes('등애'), '등애 견습 등록');
  // 조운(장기 몫 수호, hold 전용): 성벽 여유 있으면 보유 참고 의견
  const joun = council.APPRENTICE_FNS['조운']({ agenda_type: 'hold', inputs: { stopDistPct: 2.1 } });
  assert.equal(joun.stance, '보유');
  assert.equal(council.APPRENTICE_FNS['조운']({ agenda_type: 'entry', inputs: {} }), undefined);
  // 등애(군량·비중, entry 전용): 매수 뒤 현금 비중으로 판정, 공급 없으면 해당 없음
  const de = council.APPRENTICE_FNS['등애']({ agenda_type: 'entry', inputs: { ration: { cashAfterPct: 8 } } });
  assert.equal(de.stance, '반대');
  assert.equal(council.APPRENTICE_FNS['등애']({ agenda_type: 'entry', inputs: {} }), undefined);
});

test('C-2: /game — 원탁 15석(조운·등애·견습 배지)·4칸 막대·보기 전용 원칙 유지', async () => {
  const dir = makeTmpDir();
  try {
    state.write('positions', [Object.assign(posLong(1, 80725))], { dataDir: dir });
    state.write('watchlist', [], { dataDir: dir });
    fs.mkdirSync(path.join(dir, 'market_cache'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'market_cache', 'quotes_latest.json'), JSON.stringify({ updated_at: 'x', quotes: { '069500': 81605 } }), 'utf8');
    fs.mkdirSync(path.join(dir, 'council'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'council', 'ranks.json'), JSON.stringify({ '곽가': { total_judged: 18, hit_rate: 44.4 } }), 'utf8');
    ledger.append('daily_account_snapshot', { id: 's1', snapshot_date: '2026-12-24', account_type: 'real', start_total_eval: 510414, start_cash: 429689 }, { dataDir: dir });
    const srv = await web.start({ dataDir: dir, port: 0 });
    const get = (p) => new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port: srv.port, path: p }, (res) => {
        let b = '';
        res.on('data', (c) => (b += c));
        res.on('end', () => resolve({ status: res.statusCode, body: b }));
      }).on('error', reject);
    });
    try {
      const h = (await get('/game')).body;
      assert.match(h, /조운/, '조운 좌석');
      assert.match(h, /등애/, '등애 좌석');
      assert.match(h, /badge-app/, '견습 배지');
      // 15석 반지름(스캔 — 72x86 기준 r=259, 판 628px)
      assert.match(h, /--r:259px/, '15석 좌석 반지름');
      // 4칸 막대: 장기·흐름·척후·군량 + 목표 금액(base 50만 × 비중)
      assert.match(h, /4칸/, '4칸 막대 섹션');
      for (const label of ['장기', '흐름', '척후', '군량']) assert.match(h, new RegExp(label), `${label} 칸`);
      assert.match(h, /250,000/, '장기 목표(50%)');
      // 장기 칸 현재가 반영(1주 × 81,605) · 재난선 표시
      assert.match(h, /81,605/, '장기 칸 평가');
      assert.match(h, /재난선/, '장기 칸 재난선 표시');
      assert.ok(!/<button|<form|<input/.test(h), '보기 전용 유지');
      // 현황판(/)에도 4칸 한 줄
      const home = (await get('/')).body;
      assert.match(home, /4칸/, '현황판 4칸 줄');
    } finally { await srv.close(); }
  } finally { rm(dir); }
});

test('A-7: slot=long 위장 무효(군사 지적 1) — 모의·타 종목은 long 미기록, 모의 군량은 비율(30%) 유지', async () => {
  const dir = makeTmpDir();
  try {
    const { adapter } = setup(dir, { positions: [], cash: 110000, today: '2027-01-05' });
    // 모의 매수가 slot='long'으로 위장 — cash_floor(5만)로 완화되지 않고 기존 ration30이 잡아야 한다
    // (110,000 - 83,000 = 27,000 / 110,000 = 24.5% < 30%). floor 기준이었어도 차단(27,000 < 50,000)
    // 이지만 reason으로 구분한다 — 모의는 ration30이어야 한다.
    const paper = longDraft(83000, { account_type: 'paper', nation: 'chok', slot: 'long', request_id: 'core-long-20270105' });
    const r = await gate.submit(paper, { dataDir: dir, adapter, dryRun: true, now: new Date('2027-01-05T10:00:00+09:00') });
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'ration30', '모의는 cash_floor로 완화되지 않는다');
    // 모의 위장 주문이 통과해도 order_log에 slot=long이 남지 않는다(성벽 감시 유지)
    const { adapter: a2 } = setup(dir, { positions: [], cash: 429689, today: '2027-01-05' });
    await gate.submit(paper, { dataDir: dir, adapter: a2, dryRun: true, now: new Date('2027-01-05T10:00:00+09:00') });
    const logDir = path.join(dir, 'ledger', 'order_log');
    const rows = fs.readdirSync(logDir).flatMap((f) =>
      fs.readFileSync(path.join(logDir, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)));
    const pass = rows.find((r2) => r2.status === 'dryrun_pass');
    assert.ok(pass, '모의 통과 기록');
    assert.notEqual(pass.slot, 'long', '위장 long은 기록되지 않음');
  } finally { rm(dir); }
});

test('B-3: 장기 칸 매복 체결 복원(군사 지적 2) — 성벽·깃발·기한 없이 복원, 재난선(-30%) 기록', async () => {
  const dir = makeTmpDir();
  try {
    ledger.append('order_log', {
      id: 'o1', account_type: 'real', nation: null, symbol: '069500', side: 'buy',
      order_type: 'limit', price: 83000, qty: 1, amount: 83000,
      stop_price: 58100, target_price: 107900, deadline: '2027-12-31',
      hypothesis_ids: ['HYP-CORE'], slot: 'long',
      status: 'submitted', block_reason: null, broker_order_no: '0000777001', filled_at: null,
      created_at: '2027-01-05T09:10:00+09:00',
    }, { dataDir: dir });
    state.write('positions', [], { dataDir: dir });
    await shadow.watchSorties('2027-01-05', {
      dataDir: dir,
      providers: { fillsReal: () => [{ odno: '0000777001', symbol: '069500', side: 'buy', filled: 1, avgFill: 83000, remain: 0 }] },
    });
    const pos = (state.read('positions', { dataDir: dir }) || []).find((p) => p.broker_order_no === '0000777001');
    assert.ok(pos, '포지션 복원');
    assert.equal(pos.slot, 'long');
    assert.equal(pos.stop_price, null, '성벽 미부여(stop_judgment·척후 경보 원천 차단)');
    assert.equal(pos.target_price, null, '깃발 미부여');
    assert.equal(pos.deadline, null, '기한 미부여');
    assert.equal(pos.disaster_price, 58100, '재난선 = 체결가 × 0.7');
  } finally { rm(dir); }
});

test('C-3: gate — 접수 장부(order_log)에 slot 기록(매복 체결 복원용)', async () => {
  const dir = makeTmpDir();
  try {
    const { adapter } = setup(dir, { positions: [posLong(1, 80725)], cash: 429689, today: '2027-01-05' });
    await gate.submit(longDraft(83000), { dataDir: dir, adapter, dryRun: true, now: new Date('2027-01-05T10:00:00+09:00') });
    const logDir = path.join(dir, 'ledger', 'order_log');
    const rows = fs.readdirSync(logDir).flatMap((f) =>
      fs.readFileSync(path.join(logDir, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)));
    const row = rows.find((r) => r.status === 'dryrun_pass');
    assert.ok(row, 'dryrun_pass 기록');
    assert.equal(row.slot, 'long', 'slot 기록');
  } finally { rm(dir); }
});
