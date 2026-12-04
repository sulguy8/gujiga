'use strict';

// 지령 024 — 12/4 선발대 회고 규칙 반영 테스트
//  1. 수습 기간(probation): 수습 규칙 근거 출사표는 관문(실전)에서 차단
//  2. 선발대 금지 조건: 신호5 꺼짐 / 코스피 5일 +10% 초과
//  3. 장료 선발대 일시 중지(플래그): vanguardRequired 비활성 — 계책엔 '참고' 한 줄
//  4. 신뢰도 표본 하한: 채점 20건 미만 → 실력 신뢰도 50% 고정(축소 적중률은 기록만)
//  6. 충족 기준 통일: entry_met_tracker 충족 = 신호등 기준(±3% 근사 폐지)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const probation = require('../src/probation');
const vgPolicy = require('../src/vanguard_policy');
const gunshi = require('../src/gunshi');
const council = require('../src/council');
const shadow = require('../src/shadow');
const gate = require('../src/gate');
const state = require('../src/state');
const secret = require('../src/secret');

function makeTmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'gujiga-c024-')); }
function rm(dir) { fs.rmSync(dir, { recursive: true, force: true }); }

// ===== 규칙 1: 수습 기간 =====
test('수습: 기본 등록부에 장료 선발대(RULE-VANGUARD-JANGRYO)가 수습 상태', () => {
  const dir = makeTmpDir();
  try {
    assert.equal(probation.isProbation('RULE-VANGUARD-JANGRYO', { dataDir: dir }), true);
    // vanguard 표시 초안도 같은 규칙으로 간주
    const b = probation.draftBlock({ vanguard: true }, { dataDir: dir });
    assert.equal(b.blocked, true);
    assert.ok(b.ids.includes('RULE-VANGUARD-JANGRYO'));
    // rule_basis 명시
    const b2 = probation.draftBlock({ rule_basis: ['RULE-VANGUARD-JANGRYO'] }, { dataDir: dir });
    assert.equal(b2.blocked, true);
    // 무관 초안은 통과
    const b3 = probation.draftBlock({ hypothesis_ids: ['HYP-C4'] }, { dataDir: dir });
    assert.equal(b3.blocked, false);
  } finally {
    rm(dir);
  }
});

test('수습: 해제(released)로 바꾸면 차단 해제', () => {
  const dir = makeTmpDir();
  try {
    state.write('probation_rules', [
      { id: 'RULE-VANGUARD-JANGRYO', name: '장료 선발대', status: 'released', since: '2026-12-04', released_at: '2026-12-20' },
    ], { dataDir: dir });
    assert.equal(probation.isProbation('RULE-VANGUARD-JANGRYO', { dataDir: dir }), false);
    assert.equal(probation.draftBlock({ vanguard: true }, { dataDir: dir }).blocked, false);
  } finally {
    rm(dir);
  }
});

test('관문: 실전 매수 출사표에 수습 규칙 근거 → probation_rule 차단 (해제 후 통과)', async () => {
  const dir = makeTmpDir();
  const keysPath = path.join(dir, 'k.enc');
  secret.encryptToFile(JSON.stringify({ mock: { appkey: 'a', appsecret: 'b', account: '12345678' }, real: { appkey: 'c', appsecret: 'd', account: '87654321' } }), keysPath);
  state.write('guard_config', {
    id: 'default', per_order_limit_real: 200000, per_order_limit_paper: 500000,
    daily_loss_limit: -50000, stop_file_path: path.join(dir, 'STOP'),
    cash_ratio_min: 0.3, correlation_max: 0.7, sample_min: 10, updated_at: 'x',
  }, { dataDir: dir });
  state.write('watchlist', [{ symbol: '069500', name: 'KODEX 200', status: 'ready' }], { dataDir: dir });
  state.write('hypothesis_book', { items: [
    { id: 'HYP-B2', code: 'B2', category: 'B', statement: 'b2', status: 'testing', citable: true, evidence_count: 3, trade_count: 1, reference_only: false, created_at: 'x' },
  ] }, { dataDir: dir });
  const ledger = require('../src/ledger');
  ledger.append('daily_account_snapshot', { id: 's1', snapshot_date: '2026-12-07', account_type: 'real', start_total_eval: 2500000, start_cash: 2000000, created_at: new Date().toISOString() }, { dataDir: dir });

  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const reply = (o) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      if (u.pathname === '/oauth2/tokenP') return reply({ access_token: 'FT', access_token_token_expired: '2026-12-08 23:59:59' });
      if (u.pathname.endsWith('inquire-balance')) return reply({ rt_cd: '0', output1: [], output2: [{ dnca_tot_amt: '2000000', prvs_rcdl_excc_amt: '2000000', tot_evlu_amt: '2500000' }] });
      reply({ rt_cd: '1', msg1: '?' });
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${srv.address().port}`;
  const opts = { dataDir: dir, keysPath, baseUrls: { mock: url, real: url }, gapMs: 5, now: '2026-12-07T09:30:00+09:00' };
  const draft = () => ({
    account_type: 'real', symbol: '069500', side: 'buy',
    entry_low: 79045, entry_high: 80635, stop_price: 76500, target_price: 86000,
    deadline: '2026-12-20', troops: 8, qty: 1, price: 80000,
    user_confirmed: true, created_by: 'aside_chat', reason: '선발대', hypothesis_ids: ['HYP-B2'],
    vanguard: true, rule_basis: ['RULE-VANGUARD-JANGRYO'],
  });
  try {
    const blocked = await gate.submit(draft(), Object.assign({}, opts, { realOrderPolicy: { aside_chat: false } }));
    assert.equal(blocked.reason, 'probation_rule', '수습 규칙 근거 실전 차단');
    // 해제 후 probation_rule은 아님(다른 단계 사유는 무관)
    state.write('probation_rules', [{ id: 'RULE-VANGUARD-JANGRYO', name: '장료 선발대', status: 'released', since: '2026-12-04' }], { dataDir: dir });
    const after = await gate.submit(draft(), Object.assign({}, opts, { realOrderPolicy: { aside_chat: false } }));
    assert.notEqual(after.reason, 'probation_rule', '해제 후 통과');
  } finally {
    await new Promise((r) => srv.close(r));
    rm(dir);
  }
});

// ===== 규칙 1 보강(군사 검토 12/4): 수습 표시가 초안 경로에서 유실되지 않는다 =====
test('수습 표시 보존: order_draft 초안 행과 관문 asideDraft가 vanguard·rule_basis를 유지', () => {
  const dir = makeTmpDir();
  try {
    const orderDraft = require('../src/order_draft');
    const r = orderDraft.insertAiDraft({
      account_type: 'real', symbol: '069500', side: 'buy',
      entry_low: 79045, entry_high: 80635, stop_price: 76500, target_price: 86000,
      deadline: '2026-12-20', troops: 8, rationale: '선발대(장료)',
      hypothesis_ids: ['HYP-B2'], vanguard: true, rule_basis: ['RULE-VANGUARD-JANGRYO'],
    }, { dataDir: dir });
    assert.equal(r.saved, true);
    assert.equal(r.row.vanguard, true, '장부 행에 vanguard 보존');
    assert.deepEqual(r.row.rule_basis, ['RULE-VANGUARD-JANGRYO'], '장부 행에 rule_basis 보존');
    // 관문 검사에 그대로 걸린다(표시 유지 → probation_rule)
    assert.equal(probation.draftBlock(r.row, { dataDir: dir }).blocked, true, '장부 행 그대로 수습 차단 대상');
    // 일반 초안엔 필드가 생기지 않는다(기존 스키마 보존)
    const plain = orderDraft.insertAiDraft({
      account_type: 'real', symbol: '232140', side: 'buy',
      entry_low: 13500, entry_high: 14300, stop_price: 12700, target_price: 17000,
      deadline: '2026-12-20', troops: 8, rationale: '정규', hypothesis_ids: ['HYP-B7'],
    }, { dataDir: dir });
    assert.equal(plain.row.vanguard, undefined);
    assert.equal(plain.row.rule_basis, undefined);
    // aside_chat 경로(12/4 사고 경로)도 통과
    const gatekeeper = require('../src/gatekeeper');
    const d = gatekeeper.asideDraft('real', 'buy', '069500', 1, 80000, {
      stop_price: 76800, target_price: 86400, deadline: '2026-12-20',
      hypothesis_ids: ['HYP-B2'], vanguard: true, rule_basis: ['RULE-VANGUARD-JANGRYO'],
    });
    assert.equal(d.vanguard, true, 'asideDraft vanguard 통과');
    assert.deepEqual(d.rule_basis, ['RULE-VANGUARD-JANGRYO'], 'asideDraft rule_basis 통과');
  } finally {
    rm(dir);
  }
});

// ===== 규칙 2·3 보강(군사 검토 12/4): 선발대 초안 '생성'도 정책이 막는다 =====
test('draftFromSignal: 중지 중 → vanguard_inactive 거부, 재개+금지 조건 → vanguard_banned 거부', async () => {
  const dir = makeTmpDir();
  try {
    const data = { vanguard: true, watch: { symbol: '069500', entry_low: 79045, entry_high: 80635 }, signal5On: false, kospi5dPct: 12 };
    // 기본(중지) — 초안 생성 자체 거부
    const r1 = await gunshi.draftFromSignal(data, { dataDir: dir });
    assert.equal(r1.saved, false);
    assert.equal(r1.reason, 'vanguard_inactive');
    // 재개했어도 금지 조건(신호5 꺼짐·과열)이면 거부
    const r2 = await gunshi.draftFromSignal(data, { dataDir: dir, vanguardConfig: { active: true } });
    assert.equal(r2.saved, false);
    assert.equal(r2.reason, 'vanguard_banned');
    assert.ok(r2.reasons.length >= 1);
  } finally {
    rm(dir);
  }
});

// ===== 규칙 2: 선발대 금지 조건 =====
test('금지 조건: 신호5 꺼짐 또는 코스피 5일 +10% 초과 → banned', () => {
  assert.equal(vgPolicy.ban({ signal5On: true, kospi5dPct: 3 }).banned, false);
  const b1 = vgPolicy.ban({ signal5On: false, kospi5dPct: 3 });
  assert.equal(b1.banned, true);
  assert.ok(b1.reasons.join(' ').includes('신호5'));
  const b2 = vgPolicy.ban({ signal5On: true, kospi5dPct: 10.1 });
  assert.equal(b2.banned, true);
  assert.ok(b2.reasons.join(' ').includes('과열'));
  // 경계: +10 정확히는 '초과' 아님
  assert.equal(vgPolicy.ban({ signal5On: true, kospi5dPct: 10 }).banned, false);
  // 신호5 결측(undefined)은 보수적으로 꺼짐 취급
  assert.equal(vgPolicy.ban({ kospi5dPct: 0 }).banned, true);
});

// ===== 규칙 3: 일시 중지 플래그 =====
test('플래그: 기본 중지(config/vanguard.json active:false), 오버라이드로 재개', () => {
  assert.equal(vgPolicy.isActive({}), false, '기본 중지');
  assert.equal(vgPolicy.isActive({ vanguardConfig: { active: true } }), true);
});

test('계책 줄: 중지 중 → 참고 한 줄 / 재개+금지 → 금지 사유 / 재개+정상 → 출사표(수습 표기)', () => {
  const councilResult = { results: [
    { agenda_id: 'AG-1', vanguard: { required: true, spec: { qty: 1, price: 80000, stop: 76800, flag: 86400 }, confidence: 4 } },
    { agenda_id: 'AG-2', vanguard: null },
  ] };
  const agendas = [{ id: 'AG-1', ticker: '069500', name: 'KODEX 200' }, { id: 'AG-2', ticker: '232140' }];
  // 중지 중
  const stopped = gunshi.vanguardCouncilLines(councilResult, agendas, { active: false, ban: { banned: false, reasons: [] }, probation: true });
  assert.equal(stopped.length, 1);
  assert.ok(stopped[0].includes('참고: 선발대 조건 충족'));
  assert.ok(stopped[0].includes('중지 중'));
  assert.ok(!stopped[0].includes('출사표'), '중지 중엔 출사표 없음');
  // 재개 + 금지 조건
  const banned = gunshi.vanguardCouncilLines(councilResult, agendas, { active: true, ban: { banned: true, reasons: ['신호5(이벤트 통과) 꺼짐'] }, probation: false });
  assert.equal(banned.length, 1);
  assert.ok(banned[0].includes('금지 조건'));
  assert.ok(banned[0].includes('신호5'));
  // 재개 + 정상 + 수습 → 출사표 줄 + (수습)
  const live = gunshi.vanguardCouncilLines(councilResult, agendas, { active: true, ban: { banned: false, reasons: [] }, probation: true });
  assert.equal(live.length, 1);
  assert.ok(live[0].includes('선발대 출사표'));
  assert.ok(live[0].includes('(수습)'));
  assert.ok(live[0].includes('80000'));
});

// ===== 규칙 4: 신뢰도 표본 하한 20건 =====
test('신뢰도: 채점 20건 미만이면 rel 0.5 고정, 축소 적중률은 rel_shrunk로 기록만', () => {
  const dir = makeTmpDir();
  try {
    const rows = [];
    // 법정: 19건 채점 15적중(하한 미달 → 0.5) / 곽가: 20건 채점 16적중(하한 충족 → 축소식)
    for (let i = 0; i < 19; i++) {
      rows.push({ id: `v-b-${i}`, agenda_id: `AG-B-${i}`, advisor: '법정', date: '2026-11-26' });
      rows.push({ type: 'score', verdict_id: `v-b-${i}`, horizon: 5, score_result: i < 15 ? 'hit' : 'miss' });
    }
    for (let i = 0; i < 20; i++) {
      rows.push({ id: `v-g-${i}`, agenda_id: `AG-G-${i}`, advisor: '곽가', date: '2026-11-26' });
      rows.push({ type: 'score', verdict_id: `v-g-${i}`, horizon: 5, score_result: i < 16 ? 'hit' : 'miss' });
    }
    council.appendLines(rows, { dataDir: dir });
    const rel = council.computeReliability({ dataDir: dir });
    assert.equal(rel['법정'].timing.rel, 0.5, '19건은 50% 고정');
    assert.equal(rel['법정'].timing.rel_shrunk, Math.round(((15 + 5) / (19 + 10)) * 1000) / 1000, '축소 적중률 기록');
    assert.equal(rel['법정'].timing.provisional, true);
    assert.equal(rel['곽가'].timing.rel, Math.round(((16 + 5) / (20 + 10)) * 1000) / 1000, '20건부터 축소식 사용');
    assert.equal(rel['곽가'].timing.provisional, false);
  } finally {
    rm(dir);
  }
});

// ===== 규칙 6: 충족 기준 통일(신호등) =====
test('충족 추적: KODEX는 신호등 4/6 이상인 날만, 개별 성은 condition_met 수기 플래그만 — ±3% 근사 폐지', async () => {
  const dir = makeTmpDir();
  try {
    const date = '2026-12-07';
    const mkOpts = (quotePrice) => ({
      dataDir: dir, now: new Date(`${date}T08:40:00+09:00`),
      providers: { quote: () => ({ price: quotePrice }) },
    });
    state.write('watchlist', [
      { symbol: '069500', name: 'KODEX 200', status: 'ready', entry_low: 79045, entry_high: 80635 },
      { symbol: '240810', name: '원익IPS', status: 'ready', entry_low: 70000, entry_high: 72500 },
    ], { dataDir: dir });
    state.write('positions', [], { dataDir: dir });

    // 스냅샷 신호등 3/6 — KODEX 미충족, 개별 성도 플래그 없음 → 둘 다 추적 안 함(가격이 밴드 안이어도)
    const snapDir = path.join(dir, 'market_snapshot');
    fs.mkdirSync(snapDir, { recursive: true });
    const snap = (on) => ({ snapshot_date: date, signals: [1, 2, 3, 4, 5, 6].map((no) => ({ no, on: no <= on })), weather: '중립', stage: 's1' });
    fs.writeFileSync(path.join(snapDir, `${date}.json`), JSON.stringify(snap(3)), 'utf8');
    await shadow.buildCouncilAgendas(date, mkOpts(80000)); // KODEX 밴드 안 가격
    let tracker = state.read('entry_met_tracker', { dataDir: dir }) || {};
    assert.ok(!tracker['069500'], '신호등 3/6 — KODEX 미충족');
    assert.ok(!tracker['240810'], '개별 성 플래그 없음 — 미충족(±3% 근사 폐지)');

    // 신호등 4/6 → KODEX 충족(가격이 밴드 밖이어도), 개별 성은 여전히 플래그 필요
    fs.writeFileSync(path.join(snapDir, `${date}.json`), JSON.stringify(snap(4)), 'utf8');
    await shadow.buildCouncilAgendas(date, mkOpts(86900)); // 밴드 밖
    tracker = state.read('entry_met_tracker', { dataDir: dir }) || {};
    assert.ok(tracker['069500'], '신호등 4/6 — KODEX 충족');
    assert.equal(tracker['069500'].first_date, date);
    assert.ok(!tracker['240810'], '개별 성은 수기 플래그 전까지 미충족');

    // 개별 성 condition_met → 충족
    state.write('watchlist', [
      { symbol: '069500', name: 'KODEX 200', status: 'ready', entry_low: 79045, entry_high: 80635 },
      { symbol: '240810', name: '원익IPS', status: 'ready', entry_low: 70000, entry_high: 72500, condition_met: true },
    ], { dataDir: dir });
    await shadow.buildCouncilAgendas(date, mkOpts(78100));
    tracker = state.read('entry_met_tracker', { dataDir: dir }) || {};
    assert.ok(tracker['240810'], 'condition_met → 충족 추적 시작');
  } finally {
    rm(dir);
  }
});
