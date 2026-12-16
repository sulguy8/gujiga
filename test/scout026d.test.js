'use strict';

// 지령 026 D — 정찰대 제도(기본 꺼짐): scout 출사표 제한·예산·장부 분리·현황판 표시

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const scoutCorps = require('../src/scout_corps');
const gate = require('../src/gate');
const state = require('../src/state');
const secret = require('../src/secret');

function makeTmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'gujiga-c026d-')); }
function rm(dir) { fs.rmSync(dir, { recursive: true, force: true }); }

const ON = { scoutConfig: { active: true } };

// ===== 단위: checkBuy 규칙 =====
test('정찰대: 기본 꺼짐 — scout 매수는 scout_inactive', () => {
  const dir = makeTmpDir();
  try {
    const d = { qty: 1, hypothesis_ids: ['HYP-B2'] };
    assert.equal(scoutCorps.checkBuy(d, '2026-12-08', { dataDir: dir, scoutConfig: { active: false } }).reason, 'scout_inactive'); // 꺼짐 명시 주입(12/15 발효 후 운영 config 의존 제거)
    assert.equal(scoutCorps.checkBuy(d, '2026-12-08', Object.assign({ dataDir: dir }, ON)).blocked, false, '켜면 통과');
  } finally { rm(dir); }
});

test('정찰대: 1주 초과·근거 1개 아님·버림 전술·부대 상한·분기 예산 각각 차단', () => {
  const dir = makeTmpDir();
  const opts = Object.assign({ dataDir: dir }, ON);
  try {
    assert.equal(scoutCorps.checkBuy({ qty: 2, hypothesis_ids: ['HYP-B2'] }, '2026-12-08', opts).reason, 'scout_qty');
    assert.equal(scoutCorps.checkBuy({ qty: 1, hypothesis_ids: [] }, '2026-12-08', opts).reason, 'scout_rationale');
    assert.equal(scoutCorps.checkBuy({ qty: 1, hypothesis_ids: ['HYP-B2', 'HYP-B7'] }, '2026-12-08', opts).reason, 'scout_rationale');
    assert.equal(scoutCorps.checkBuy({ qty: 1, hypothesis_ids: ['HYP-B2'], vanguard: true }, '2026-12-08', opts).reason, 'scout_banned_rule', '버림 전술(장료 선발대)');
    assert.equal(scoutCorps.checkBuy({ qty: 1, hypothesis_ids: ['HYP-B2'], rule_basis: ['RULE-VANGUARD-JANGRYO'] }, '2026-12-08', opts).reason, 'scout_banned_rule');
    // 부대 상한: fill 2건(미청산) → 차단
    scoutCorps.recordFill({ unit_id: 'u1', date: '2026-12-01', symbol: 'A', limit_price: 100, fill_price: 101 }, opts);
    scoutCorps.recordFill({ unit_id: 'u2', date: '2026-12-02', symbol: 'B', limit_price: 100, fill_price: 100 }, opts);
    assert.equal(scoutCorps.openUnits(opts), 2);
    assert.equal(scoutCorps.checkBuy({ qty: 1, hypothesis_ids: ['HYP-B2'] }, '2026-12-08', opts).reason, 'scout_unit_limit');
    // 청산 1건 → 통과, 분기 손실 집계
    scoutCorps.recordClose({ unit_id: 'u1', date: '2026-12-05', realized_pnl: -15000, stop_followed: true }, opts);
    assert.equal(scoutCorps.openUnits(opts), 1);
    assert.equal(scoutCorps.checkBuy({ qty: 1, hypothesis_ids: ['HYP-B2'] }, '2026-12-08', opts).blocked, false);
    // 분기 손실 한도: 추가 -6,000 → 누적 -21,000 → 차단(매수만)
    scoutCorps.recordClose({ unit_id: 'u2', date: '2026-12-06', realized_pnl: -6000, stop_followed: false }, opts);
    const b = scoutCorps.budget('2026-12-08', opts);
    assert.equal(b.used_won, 21000);
    assert.equal(b.left_won, 0);
    assert.equal(scoutCorps.checkBuy({ qty: 1, hypothesis_ids: ['HYP-B2'] }, '2026-12-08', opts).reason, 'scout_budget');
    // 분기가 바뀌면 리셋
    assert.equal(scoutCorps.checkBuy({ qty: 1, hypothesis_ids: ['HYP-B2'] }, '2027-01-05', opts).blocked, false, '새 분기 예산 리셋');
  } finally { rm(dir); }
});

test('정찰대: 측정 장부 — 미끄러짐 자동 계산·분기 실현 손익 순합(이익 상쇄)', () => {
  const dir = makeTmpDir();
  const opts = { dataDir: dir };
  try {
    scoutCorps.recordFill({ unit_id: 'u1', date: '2026-12-01', symbol: 'A', limit_price: 80000, fill_price: 80050 }, opts);
    const fill = scoutCorps.readRows(opts).find((r) => r.type === 'fill');
    assert.equal(fill.slippage_won, 50, '지정가 대비 체결가');
    scoutCorps.recordClose({ unit_id: 'u1', date: '2026-12-02', realized_pnl: -5000, stop_followed: true }, opts);
    scoutCorps.recordClose({ unit_id: 'u9', date: '2026-12-03', realized_pnl: 3000, stop_followed: true }, opts);
    assert.equal(scoutCorps.quarterRealized('2026-12-08', opts), -2000, '순실현(이익 상쇄)');
  } finally { rm(dir); }
});

// ===== 군사 검토 반영(12/8): 멱등·매도 자동 청산·유령 부대 방지 =====
test('정찰대: fill 멱등(이중 계수 방지)·매도 체결은 부대 아님 + 자동 청산 연결', () => {
  const dir = makeTmpDir();
  const opts = { dataDir: dir };
  try {
    // 같은 (unit_id, 주문번호) fill 2회 → 1회만 기록(관문·그림자 경로 중복 방어)
    scoutCorps.recordFill({ unit_id: 'u1', broker_order_no: 'o1', date: '2026-12-01', symbol: 'A', side: 'buy', limit_price: 80000, fill_price: 80000, filled_qty: 1 }, opts);
    const dup = scoutCorps.recordFill({ unit_id: 'u1', broker_order_no: 'o1', date: '2026-12-01', symbol: 'A', side: 'buy', limit_price: 80000, fill_price: 80000, filled_qty: 1 }, opts);
    assert.equal(dup.skipped, true, '멱등');
    assert.equal(scoutCorps.openUnits(opts), 1);
    // 매도 체결: 부대로 계수되지 않고, 같은 종목 매수 부대를 자동 청산(손익 근사)
    scoutCorps.recordFill({ unit_id: 's1', broker_order_no: 'o2', date: '2026-12-03', symbol: 'A', side: 'sell', limit_price: 79000, fill_price: 78900, filled_qty: 1 }, opts);
    assert.equal(scoutCorps.openUnits(opts), 0, '매도는 유령 부대 아님 + 매수 부대 청산');
    const close = scoutCorps.readRows(opts).find((r) => r.type === 'close');
    assert.ok(close && close.auto === true, '자동 청산 행');
    assert.equal(close.realized_pnl, 78900 - 80000, '실현 손익 근사(체결가 차)');
    assert.equal(scoutCorps.quarterRealized('2026-12-08', opts), -1100, '분기 손실 한도에 자동 반영');
  } finally { rm(dir); }
});

// ===== 관문 통합 =====
test('관문: scout 매수 — 꺼짐이면 scout_inactive 차단, 매도는 scout이어도 통과', async () => {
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
  ledger.append('daily_account_snapshot', { id: 's1', snapshot_date: '2026-12-08', account_type: 'real', start_total_eval: 2500000, start_cash: 2000000, created_at: new Date().toISOString() }, { dataDir: dir });
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const reply = (o) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      if (u.pathname === '/oauth2/tokenP') return reply({ access_token: 'FT', access_token_token_expired: '2026-12-09 23:59:59' });
      if (u.pathname.endsWith('inquire-balance')) return reply({ rt_cd: '0', output1: [{ prdt_name: 'K', pdno: '069500', hldg_qty: '1', pchs_avg_pric: '80000' }], output2: [{ dnca_tot_amt: '2000000', prvs_rcdl_excc_amt: '2000000', tot_evlu_amt: '2500000' }] });
      reply({ rt_cd: '0', output: { odno: '1', ord_tmd: '090001' } });
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${srv.address().port}`;
  const opts = { dataDir: dir, keysPath, baseUrls: { mock: url, real: url }, gapMs: 5, now: '2026-12-08T10:00:00+09:00' };
  const draft = (over) => Object.assign({
    account_type: 'real', symbol: '069500', side: 'buy', order_type: 'scout',
    entry_low: 79000, entry_high: 80000, stop_price: 76500, target_price: 86000,
    deadline: '2026-12-20', troops: 8, qty: 1, price: 80000,
    user_confirmed: true, created_by: 'aside_chat', reason: '정찰', hypothesis_ids: ['HYP-B2'],
  }, over || {});
  try {
    const blocked = await gate.submit(draft(), Object.assign({}, opts, { realOrderPolicy: { aside_chat: false }, scoutConfig: { active: false } }));
    assert.equal(blocked.reason, 'scout_inactive', '꺼짐 주입 — scout 매수 차단(12/15 발효 후 운영 config 의존 제거)');
    const sell = await gate.submit(draft({ side: 'sell' }), Object.assign({}, opts, { realOrderPolicy: { aside_chat: false }, scoutConfig: { active: false } }));
    assert.notEqual(sell.reason, 'scout_inactive', 'scout 매도는 통과(회군 보장)');
    // 켜면(설정 주입) scout 검사는 통과하고 다음 단계(실전 전송 정책 등)로 넘어간다
    const on = await gate.submit(draft(), Object.assign({}, opts, { realOrderPolicy: { aside_chat: false }, scoutConfig: { active: true } }));
    assert.ok(!String(on.reason || '').startsWith('scout_'), `켜짐 — scout 사유 아님(${on.reason})`);
  } finally {
    await new Promise((r) => srv.close(r));
    rm(dir);
  }
});

// ===== 초안 경로 표시 보존 =====
test('scout 표시 보존: order_draft 행·관문 asideDraft가 order_type=scout 유지', () => {
  const dir = makeTmpDir();
  try {
    const orderDraft = require('../src/order_draft');
    const r = orderDraft.insertAiDraft({
      account_type: 'real', symbol: '069500', side: 'buy', order_type: 'scout',
      entry_low: 79000, entry_high: 80000, stop_price: 76500, target_price: 86000,
      deadline: '2026-12-20', troops: 8, rationale: '정찰', hypothesis_ids: ['HYP-B2'],
    }, { dataDir: dir });
    assert.equal(r.row.order_type, 'scout', '장부 행 보존');
    const gatekeeper = require('../src/gatekeeper');
    const d = gatekeeper.asideDraft('real', 'buy', '069500', 1, 80000, {
      stop_price: 76800, target_price: 86400, deadline: '2026-12-20', hypothesis_ids: ['HYP-B2'], order_type: 'scout',
    });
    assert.equal(d.order_type, 'scout', 'asideDraft 통과');
  } finally { rm(dir); }
});

// ===== 현황판 =====
test('현황판: 정찰대 칩 — 꺼짐 상태 표시', async () => {
  const dir = makeTmpDir();
  try {
    const web = require('../src/web');
    const srv = await web.start({ dataDir: dir, port: 0, today: '2026-12-08', scoutConfig: { active: false } }); // 꺼짐 주입(운영 config 의존 제거)
    try {
      const body = await new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port: srv.port, path: '/' }, (res) => {
          let b = '';
          res.on('data', (c) => (b += c));
          res.on('end', () => resolve(b));
        }).on('error', reject);
      });
      assert.match(body, /정찰대 꺼짐/, '꺼짐 칩');
    } finally {
      await srv.close();
    }
  } finally { rm(dir); }
});
