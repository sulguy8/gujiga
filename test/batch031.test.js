'use strict';

// 지령 031 — A(출금 분리) B1(결정/정보) B2(코어 초안) B3(책사 부대) C(실전 깃발 매도 인지)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const benchmark = require('../src/benchmark');
const decisionClass = require('../src/decision_class');
const corePlan = require('../src/core_plan');
const advisorCorps = require('../src/advisor_corps');
const shadow = require('../src/shadow');
const gate = require('../src/gate');
const state = require('../src/state');
const secret = require('../src/secret');
const paths = require('../src/paths');
const ledger = require('../src/ledger');

function makeTmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'gujiga-c031-')); }
function rm(dir) { fs.rmSync(dir, { recursive: true, force: true }); }

// ===== A. 출금은 손실이 아니다 =====
test('A: 순투입 수익률·MDD에서 입출금 분리(summary)', () => {
  const dir = makeTmpDir();
  const opts = { dataDir: dir, benchmarkConfig: { real: { start_date: '2026-11-24', start_amount: 500000 }, nations: {} } };
  try {
    // 기준선 원장 1행(summary가 돌아가게) + 스냅샷 3일: 50만 → 49.5만 → (출금 20만) 29.7만
    ledger.append('benchmark', { id: 'b1', date: '2026-12-15', kodex_close: 80000, source: 'krx_official', missing: false, real_units: null, real_value: null, real_invested: null, nations: {}, created_at: '2026-12-15T08:00:00Z' }, opts);
    ledger.append('daily_account_snapshot', { id: 's1', snapshot_date: '2026-12-11', account_type: 'real', start_total_eval: 500000, start_cash: 400000, created_at: '2026-12-11T08:00:00Z' }, opts);
    ledger.append('daily_account_snapshot', { id: 's2', snapshot_date: '2026-12-12', account_type: 'real', start_total_eval: 495000, start_cash: 400000, created_at: '2026-12-12T08:00:00Z' }, opts);
    benchmark.recordFlow({ date: '2026-12-15', account: 'real', amount: -200000 }, opts);
    ledger.append('daily_account_snapshot', { id: 's3', snapshot_date: '2026-12-16', account_type: 'real', start_total_eval: 297000, start_cash: 200000, created_at: '2026-12-16T08:00:00Z' }, opts);
    // 출금 '당일 아침' 스냅샷(출금 전 값 — 하루 시작값): 미만 비교가 아니면 가짜 +고점이 생긴다(군사 심각 1)
    ledger.append('daily_account_snapshot', { id: 's2b', snapshot_date: '2026-12-15', account_type: 'real', start_total_eval: 494788, start_cash: 400000, created_at: '2026-12-15T08:30:00Z' }, opts);
    const s = benchmark.summary(opts);
    assert.equal(s.ours.netFlows, -200000);
    assert.equal(s.ours.netInvested, 300000);
    // 수익률 = (297,000 - 300,000)/300,000 = -1% — 출금 20만이 손실로 안 잡힘
    assert.equal(s.ours.returnPct, -1);
    // 12/15 성과 점 = 494,788(복원 0 — 출금은 그날 '뒤') → 가짜 고점 694,788 없음
    assert.ok(s.ours.mddPct > -3, `출금 당일 스냅샷 가짜 고점 없음(MDD ${s.ours.mddPct})`);
    // MDD: 성과 곡선(출금 복원) 50만→49.5만→49.7만 — 최대 낙폭 -1%(출금의 -40% 아님)
    assert.ok(s.ours.mddPct > -2, `MDD ${s.ours.mddPct} — 출금이 낙폭으로 안 잡힘`);
  } finally { rm(dir); }
});

test('A: 관문 하루 손실 한도 — 출금일 총평가 감소는 손실 아님(차단 0), 진짜 손실은 차단', async () => {
  const dir = makeTmpDir();
  const keysPath = path.join(dir, 'k.enc');
  secret.encryptToFile(JSON.stringify({ mock: { appkey: 'a', appsecret: 'b', account: '12345678' }, real: { appkey: 'c', appsecret: 'd', account: '87654321' } }), keysPath);
  state.write('guard_config', {
    id: 'default', per_order_limit_real: 200000, per_order_limit_paper: 500000,
    daily_loss_limit: -50000, stop_file_path: path.join(dir, 'STOP'),
    cash_ratio_min: 0.3, correlation_max: 0.7, sample_min: 10, updated_at: 'x',
  }, { dataDir: dir });
  state.write('watchlist', [{ symbol: '232140', status: 'ready' }], { dataDir: dir });
  state.write('hypothesis_book', { items: [{ id: 'HYP-B7', code: 'B7', category: 'B', statement: 'b', status: 'testing', citable: true, evidence_count: 3, trade_count: 1, reference_only: false, created_at: 'x' }] }, { dataDir: dir });
  ledger.append('daily_account_snapshot', { id: 's1', snapshot_date: '2026-12-15', account_type: 'real', start_total_eval: 500000, start_cash: 400000, created_at: new Date().toISOString() }, { dataDir: dir });
  let totalEval = 295000; // 출금 20만 반영된 총평가(진짜 손실 -5,000뿐)
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const reply = (o) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      if (u.pathname === '/oauth2/tokenP') return reply({ access_token: 'FT', access_token_token_expired: '2026-12-16 23:59:59' });
      if (u.pathname.endsWith('inquire-balance')) return reply({ rt_cd: '0', output1: [], output2: [{ dnca_tot_amt: String(totalEval - 88000), prvs_rcdl_excc_amt: String(totalEval - 88000), tot_evlu_amt: String(totalEval) }] });
      if (u.pathname.endsWith('itemchartprice')) return reply({ rt_cd: '0', output2: Array.from({ length: 70 }, (_, i) => ({ stck_bsop_date: `202609${String((i % 30) + 1).padStart(2, '0')}`, stck_clpr: String(14000 + i), acml_vol: '1' })) });
      reply({ rt_cd: '0', output: { odno: '1', ord_tmd: '100001' } });
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${srv.address().port}`;
  const opts = { dataDir: dir, keysPath, baseUrls: { mock: url, real: url }, gapMs: 5, now: '2026-12-15T10:00:00+09:00' };
  const draft = () => ({
    account_type: 'real', symbol: '232140', side: 'buy',
    entry_low: 13500, entry_high: 14300, stop_price: 12700, target_price: 17000,
    deadline: '2027-01-29', troops: 8, qty: 1, price: 14300,
    user_confirmed: true, created_by: 'aside_chat', reason: '테스트', hypothesis_ids: ['HYP-B7'],
  });
  try {
    // 출금 기록 없음: 총평가 -205,000은 손실로 보여 차단
    const noFlow = await gate.submit(draft(), Object.assign({}, opts, { realOrderPolicy: { aside_chat: false } }));
    assert.equal(noFlow.reason, 'daily_loss', '기록 없으면 차단(종전 동작)');
    // 출금 -200,000 기록: 진짜 변동 -5,000 → 통과
    benchmark.recordFlow({ date: '2026-12-15', account: 'real', amount: -200000 }, { dataDir: dir });
    const withFlow = await gate.submit(draft(), Object.assign({}, opts, { realOrderPolicy: { aside_chat: false } }));
    assert.notEqual(withFlow.reason, 'daily_loss', `출금 분리 후 통과(${withFlow.reason || 'ok'})`);
    // 진짜 손실 -60,000이면 출금 기록 있어도 차단
    totalEval = 240000;
    const realLoss = await gate.submit(draft(), Object.assign({}, opts, { realOrderPolicy: { aside_chat: false } }));
    assert.equal(realLoss.reason, 'daily_loss', '진짜 손실은 차단');
  } finally {
    await new Promise((r) => srv.close(r));
    rm(dir);
  }
});

// ===== B1. 결정/정보 7종 분류 =====
test('B1: 결정 3종만 [결정], 나머지 [정보] — 깃발은 규칙 등록 시만 강등', () => {
  assert.equal(decisionClass.classify('council_action'), '결정');
  assert.equal(decisionClass.classify('stop_approach'), '결정');
  assert.equal(decisionClass.classify('strategy_change'), '결정');
  assert.equal(decisionClass.classify('target_hit'), '결정', '매도 규칙 미등록 — 결정 유지');
  assert.equal(decisionClass.classify('target_hit', { flagRuleRegistered: true }), '정보', '규칙 등록 시 강등');
  assert.equal(decisionClass.classify('kodex_proximity'), '정보');
  assert.equal(decisionClass.classify('mini_council'), '정보');
  assert.equal(decisionClass.classify('condition_met'), '정보');
  assert.equal(decisionClass.classify('모르는종류'), '정보', '미분류는 정보(남발 방지)');
  assert.equal(decisionClass.prefix('stop_approach'), '[결정]');
});

// ===== B2. 코어 출사표 초안 =====
test('B2: 가격대 안 1차 분할 초안·밖이면 대기·1주 미달이면 예산 부족 표시', () => {
  const dir = makeTmpDir();
  try {
    const cfg = { coreConfig: { mode: 'mix', mix_ratio: 50, budget_won: 1000000 }, dataDir: dir };
    // 가격대 안: 보유 몫 50만, 회당 25만 → 3주(가격 80,000)
    const inBand = corePlan.draftPlan({ signalsOn: 5, price: 80000, band: { symbol: '069500', low: 79000, high: 80500 } }, cfg);
    assert.ok(inBand.draft, '초안 생성');
    assert.equal(inBand.draft.qty, 3);
    assert.ok(inBand.lines[0].includes('1차 분할'));
    // 가격대 밖: 대기
    const outBand = corePlan.draftPlan({ signalsOn: 5, price: 86000, band: { symbol: '069500', low: 79000, high: 80500 } }, cfg);
    assert.equal(outBand.draft, null);
    assert.ok(outBand.lines[0].includes('가격대 밖'));
    // 예산 10만(12/15 결정): 회당 5만 → KODEX 1주 미달 — 부족 표시
    const small = corePlan.draftPlan({ signalsOn: 5, price: 80000, band: { symbol: '069500', low: 79000, high: 80500 } }, { coreConfig: { mode: 'mix', mix_ratio: 50, budget_won: 100000 }, dataDir: dir });
    assert.equal(small.draft, null);
    assert.ok(small.lines[0].includes('예산 부족'), small.lines[0]);
  } finally { rm(dir); }
});

// ===== B3. 책사 부대 =====
test('B3: 출병 5인만 초안·가후 반대 시 금지·부대 예산 상한·채점 집계', () => {
  const dir = makeTmpDir();
  const opts = { dataDir: dir };
  try {
    const mkRow = (votes) => [{ agendaType: 'entry', ticker: '232140', date: '2026-12-16', votes, hypothesisIds: ['HYP-B7'] }];
    // 곽가 출병 + 가후 관망 → 초안 1건
    const p1 = advisorCorps.planFromCouncil(mkRow([{ advisor: '곽가', stance: '출병' }, { advisor: '가후', stance: '관망' }, { advisor: '사마의', stance: '출병' }]), { '232140': 14300 }, opts);
    assert.equal(p1.drafts.length, 1, '병권 없는 사마의 제외');
    assert.equal(p1.drafts[0].corps, '곽가');
    assert.equal(p1.drafts[0].account_type, 'paper');
    assert.equal(p1.drafts[0].qty, Math.floor(500000 / 14300), '회당 트랜치 50만(모의 1회 한도 안 — 군사 심각 3)');
    assert.ok(p1.drafts[0].stop_price < p1.drafts[0].entry_low, '5항목 성립(성벽)');
    // 가후 반대 → 전원 금지
    const p2 = advisorCorps.planFromCouncil(mkRow([{ advisor: '곽가', stance: '출병' }, { advisor: '법정', stance: '출병' }, { advisor: '가후', stance: '반대' }]), { '232140': 14300 }, opts);
    assert.equal(p2.drafts.length, 0);
    assert.equal(p2.skipped.length, 2);
    // 예산 소진: 곽가 fill 99만 → 잔여로 1주도 못 사면 skip
    advisorCorps.recordFill({ advisor: '곽가', unit_trade_id: 'u1', symbol: 'AAA', qty: 69, fill_price: 14300 }, opts);
    const p3 = advisorCorps.planFromCouncil(mkRow([{ advisor: '곽가', stance: '출병' }, { advisor: '가후', stance: '관망' }]), { '232140': 14300 }, opts);
    assert.equal(p3.drafts.length, 0, `예산 부족 skip(잔여 ${advisorCorps.unitBudgetLeft('곽가', opts)})`);
    // 청산·채점
    advisorCorps.recordClose({ advisor: '곽가', unit_trade_id: 'u1', realized_pnl: 42900, ret_pct: 4.3 }, opts);
    const perf = advisorCorps.performance(opts, 2.0);
    assert.equal(perf['곽가'].trades, 1);
    assert.equal(perf['곽가'].pnl_won, 42900);
    assert.equal(perf['곽가'].excess_pp, Math.round((perf['곽가'].ret_pct - 2.0) * 10) / 10);
  } finally { rm(dir); }
});

test('B3: 관문 — corps 실전 차단·모의 nation 면제·예산 초과 차단(실전 경로 미연결 증명)', async () => {
  const dir = makeTmpDir();
  const keysPath = path.join(dir, 'k.enc');
  secret.encryptToFile(JSON.stringify({ mock: { appkey: 'a', appsecret: 'b', account: '12345678' }, real: { appkey: 'c', appsecret: 'd', account: '87654321' } }), keysPath);
  state.write('guard_config', {
    id: 'default', per_order_limit_real: 200000, per_order_limit_paper: 500000, // 운영값(군사 심각 3 — 가리지 않기)
    daily_loss_limit: -50000, stop_file_path: path.join(dir, 'STOP'),
    cash_ratio_min: 0.3, correlation_max: 0.7, sample_min: 10, updated_at: 'x',
  }, { dataDir: dir });
  state.write('hypothesis_book', { items: [{ id: 'HYP-B7', code: 'B7', category: 'B', statement: 'b', status: 'testing', citable: true, evidence_count: 3, trade_count: 1, reference_only: false, created_at: 'x' }] }, { dataDir: dir });
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const reply = (o) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      if (u.pathname === '/oauth2/tokenP') return reply({ access_token: 'FT', access_token_token_expired: '2026-12-16 23:59:59' });
      if (u.pathname.endsWith('inquire-balance')) return reply({ rt_cd: '0', output1: [], output2: [{ dnca_tot_amt: '5000000', prvs_rcdl_excc_amt: '5000000', tot_evlu_amt: '5000000' }] });
      reply({ rt_cd: '0', output: { odno: '1', ord_tmd: '100001' } });
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${srv.address().port}`;
  const opts = { dataDir: dir, keysPath, baseUrls: { mock: url, real: url }, gapMs: 5, now: '2026-12-16T10:00:00+09:00' };
  const draft = (over) => Object.assign({
    corps: '곽가', account_type: 'paper', symbol: '232140', side: 'buy',
    entry_low: 14000, entry_high: 14600, stop_price: 13700, target_price: 15500,
    deadline: '2027-01-15', troops: 48, qty: 34, price: 14300, // 트랜치 설계(486,200원 ≤ 모의 1회 한도 50만)
    user_confirmed: true, created_by: 'system', reason: '부대', hypothesis_ids: ['HYP-B7'],
  }, over || {});
  try {
    const real = await gate.submit(draft({ account_type: 'real' }), opts);
    assert.equal(real.reason, 'corps_real_blocked', '실전 경로 미연결 증명');
    const over = await gate.submit(draft({ qty: 71, troops: 102 }), opts); // 71×14,300 = 1,015,300 > 부대 100만
    assert.equal(over.reason, 'corps_budget', '부대 예산 상한');
    const overTranche = await gate.submit(draft({ qty: 40, troops: 58 }), opts); // 572,000 — 부대 예산 안·모의 1회 한도 밖
    assert.equal(overTranche.reason, 'per_order_limit', '트랜치가 1회 한도를 넘으면 기존 한도가 막는다(설계 근거)');
    const ok = await gate.submit(draft(), opts); // nation 없음 — corps 면제
    assert.notEqual(ok.reason, 'no_nation', 'corps는 nation 면제');
    assert.notEqual(ok.reason, 'corps_budget');
  } finally {
    await new Promise((r) => srv.close(r));
    rm(dir);
  }
});

// ===== C. 실전 깃발 매도 인지 =====
test('C: 실전 포지션 깃발가 매도 체결 — 경고 없이 flag_filled_external 회군 처리', async () => {
  const dir = makeTmpDir();
  try {
    state.write('positions', [{
      id: 'p1', account_type: 'real', symbol: '232140', qty: 6, avg_price: 14300,
      stop_price: 12700, target_price: 17000, deadline: '2027-02-13', status: 'open',
      hypothesis_ids: ['HYP-B7'], broker_order_no: '0000360300',
    }], { dataDir: dir });
    state.write('hypothesis_book', { items: [{ id: 'HYP-B7', code: 'B7', category: 'B', statement: 'b', status: 'testing', citable: true, evidence_count: 3, trade_count: 1, reference_only: false, created_at: 'x' }] }, { dataDir: dir });
    const opts = {
      dataDir: dir, now: new Date('2026-12-16T10:10:00+09:00'),
      providers: {
        quote: () => ({ price: 17000 }),
        fills: () => [],
        fillsReal: () => [{ symbol: '232140', side: 'sell', odno: '0000999999', filled: 6, remain: 0, avgFill: 17000 }],
      },
    };
    await shadow.runOnce(opts);
    const pos = state.read('positions', { dataDir: dir });
    assert.equal(pos[0].status, 'closed');
    assert.equal(pos[0].closed_reason, 'flag_filled_external', '깃발 매도(Aside 상시 주문) 인지');
    // trade_result 기록 존재 + '미확인 주문' 경고 잡 로그 없음
    const tr = paths.ledgerDir(dir, 'trade_result');
    assert.ok(fs.existsSync(tr), '회군 기록');
    const jobs = fs.existsSync(paths.ledgerDir(dir, 'shadow_job_log'))
      ? fs.readdirSync(paths.ledgerDir(dir, 'shadow_job_log')).flatMap((f) => fs.readFileSync(path.join(paths.ledgerDir(dir, 'shadow_job_log'), f), 'utf8').split('\n').filter(Boolean).map(JSON.parse))
      : [];
    assert.ok(!jobs.some((j2) => /미확인|no_submitted/.test(JSON.stringify(j2)) && JSON.stringify(j2).includes('0000999999')), '미확인 경고 없음');
  } finally { rm(dir); }
});
