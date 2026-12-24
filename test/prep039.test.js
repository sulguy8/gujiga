'use strict';

// 지령 039 — 코어 예산 300,000원 복원(설정값만) 테스트
//  1. config/core.json: budget 300000 · mode mix · ratio 50 · 변경 이력
//  2. record-flow CLI: 입금 기록·멱등, 순투입 500,000 기준 수익률
//  3. draftPlan 보유 반영: KODEX 1주(80,725)를 코어 몫으로 세고 남은 여력 표시
//  4. guard 한도 무변경

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

const corePlan = require('../src/core_plan');
const benchmark = require('../src/benchmark');
const state = require('../src/state');

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'gujiga-tst039-'));
}
function rm(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

test('1: config/core.json — 예산 이력 유지, mode mix 50 유지(지령 045: 4칸 파생 250,000으로 개편)', () => {
  const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'core.json'), 'utf8'));
  // 지령 039의 300,000 복원은 12/24 지령 045(4칸 구조)로 대체 — 명시 budget_won 대신
  // slots.long(50%)×base_won(500,000) 파생 250,000. 039의 이력은 _history에 보존된다.
  const corePlan = require('../src/core_plan');
  assert.equal(corePlan.config({}).budget_won, 250000);
  assert.equal(cfg.mode, 'mix');
  assert.equal(cfg.mix_ratio, 50);
  assert.ok(Array.isArray(cfg._history) && cfg._history.some((h) => /2026-12-21/.test(h) && /300000/.test(h)), '039 변경 이력 보존');
  assert.ok(cfg._history.some((h) => /2026-12-24/.test(h) && /4칸/.test(h)), '045 변경 이력 기록');
});

test('2: record-flow — 입금 기록·멱등 거부, 순투입 500,000 기준 수익률', () => {
  const dir = makeTmpDir();
  try {
    // 12/15 출금은 이미 처리된 상태 재현
    state.write('benchmark_flows', { items: [{ date: '2026-12-15', account: 'real', amount: -200000, note: '출금' }] }, { dataDir: dir });
    const run = (args) => cp.spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'record-flow.js'), ...args], {
      encoding: 'utf8', env: Object.assign({}, process.env, { GUJIGA_DATA_DIR: dir }),
    });
    const r1 = run(['2026-12-21', '200000', '입금(군자금 투입 — 지령 039)']);
    assert.equal(r1.status, 0, r1.stderr);
    assert.match(r1.stdout, /기록 완료/);
    const items = state.read('benchmark_flows', { dataDir: dir }).items;
    assert.equal(items.length, 2);
    assert.equal(items[1].amount, 200000);
    assert.match(items[1].note, /지령 039/, '사유가 장부에 남는다(감사 추적 — 군사 지적 2)');
    // 멱등: 같은 (날짜·금액) 재실행 거부
    const r2 = run(['2026-12-21', '200000', '중복 시도']);
    assert.notEqual(r2.status, 0, '중복 기록 거부');
    assert.equal(state.read('benchmark_flows', { dataDir: dir }).items.length, 2);
    // 인자 불량 거부
    assert.notEqual(run(['2026-12-21', '0', '사유']).status, 0);
    assert.notEqual(run(['2026-12-21', '1000']).status, 0, '사유 없으면 거부');

    // 순투입 기준 수익률(지령 2항 검산): 시작 500,000 · 출금 -20만(12/15) · 입금 +20만(12/21)
    // → 순투입 500,000. 12/22 아침 총평가 512,099 → +2.4%
    const ledger = require('../src/ledger');
    ledger.append('daily_account_snapshot', { snapshot_date: '2026-12-01', account_type: 'real', start_total_eval: 500000, start_cash: 500000, created_at: '2026-11-30T23:30:00Z' }, { dataDir: dir });
    ledger.append('daily_account_snapshot', { snapshot_date: '2026-12-22', account_type: 'real', start_total_eval: 512099, start_cash: 429689, created_at: '2026-12-21T23:30:00Z' }, { dataDir: dir });
    ledger.append('benchmark', { id: 'b1', date: '2026-12-01', kodex_close: 80000, source: 'krx_official', missing: false, real_units: 6.25, real_value: 500000, real_invested: 500000, nations: {}, created_at: '2026-12-01T00:00:00Z' }, { dataDir: dir });
    const s = benchmark.summary({ dataDir: dir });
    assert.equal(s.ours.netInvested, 500000, '순투입 = 50만(출금·입금 상쇄)');
    assert.ok(Math.abs(s.ours.returnPct - 2.4) < 0.11, `수익률 +2.4% (실측 ${s.ours.returnPct})`);
  } finally {
    rm(dir);
  }
});

test('3: draftPlan 보유 반영 — KODEX 1주(80,725) 투입·남은 여력 219,275원 표시, 자동 주문 없음', () => {
  const dir = makeTmpDir();
  try {
    const cfg = { coreConfig: { mode: 'mix', mix_ratio: 50, budget_won: 300000 }, dataDir: dir };
    // 보유 반영: 보유 몫 150,000 중 80,725 투입 → 잔여 69,275, 트랜치 34,637 → 1주 미달(예산 부족 표시)
    const held = corePlan.draftPlan({ signalsOn: 4, price: 81000, band: { symbol: '069500', low: 79000, high: 80800 }, heldWon: 80725 }, cfg);
    const text = held.lines.join('\n');
    assert.match(text, /투입 80,725원/, '보유 투입 표시');
    assert.match(text, /남은 코어 여력 219,275원/, '전체 예산 기준 여력');
    assert.equal(held.draft, null, '자동 주문 없음(남은 보유 몫 1주 미달)');
    // 보유 미전달(기존 호출)은 종전 동작: 몫 150,000·트랜치 75,000(80,000원 1주 미달 — 부족 표시)
    const fresh = corePlan.draftPlan({ signalsOn: 4, price: 80000, band: { symbol: '069500', low: 79000, high: 80800 } }, cfg);
    assert.match(fresh.lines.join('\n'), /코어 몫 150,000원.*75,000원/, '기존 동작 보존(몫·트랜치)');
    assert.ok(!/보유 반영/.test(fresh.lines.join('\n')));
    // 싼 가격이면 초안 생성(기존 동작): 트랜치 75,000으로 2주 @30,000
    const fresh2 = corePlan.draftPlan({ signalsOn: 4, price: 30000, band: { symbol: '069500', low: 29500, high: 30500 } }, cfg);
    assert.ok(fresh2.draft && fresh2.draft.qty === 2, '기존 초안 경로 보존');
    // 보유가 보유 몫을 넘으면 소진 표시
    const full = corePlan.draftPlan({ signalsOn: 4, price: 80000, band: { symbol: '069500', low: 79000, high: 80800 }, heldWon: 160000 }, cfg);
    assert.match(full.lines.join('\n'), /보유 몫.*소진/, '몫 소진 표시');
    assert.equal(full.draft, null);
  } finally {
    rm(dir);
  }
});

test('4: guard 한도 무변경 — 1회 200,000·하루 손실 -50,000 (운영 설정 확인용 스냅샷)', () => {
  // 운영 guard_config는 데이터라 레포엔 없다 — 지령 4항은 '무변경' 확인이므로
  // 이 테스트는 레포가 guard를 바꾸는 코드를 들고 있지 않음을 표면으로 확인한다.
  const src = fs.readFileSync(path.join(__dirname, '..', 'bin', 'record-flow.js'), 'utf8');
  assert.ok(!/guard/.test(src), 'record-flow는 guard를 건드리지 않는다');
  const core = fs.readFileSync(path.join(__dirname, '..', 'src', 'core_plan.js'), 'utf8');
  assert.ok(!/guard/.test(core), 'core_plan은 guard를 건드리지 않는다');
});
