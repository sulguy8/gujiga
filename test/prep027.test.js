'use strict';

// 지령 027 — B(매도 dry-run·씨어스 점검) / C(코어 설정·계책 줄·장부 분리) / D([정지] 머리줄·기동 문구)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const corePlan = require('../src/core_plan');
const gunshi = require('../src/gunshi');
const gate = require('../src/gate');
const state = require('../src/state');
const secret = require('../src/secret');
const paths = require('../src/paths');

function makeTmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'gujiga-c027-')); }
function rm(dir) { fs.rmSync(dir, { recursive: true, force: true }); }
function orderLog(dir) {
  const d = paths.ledgerDir(dir, 'order_log');
  if (!fs.existsSync(d)) return [];
  return fs.readdirSync(d).flatMap((f) => fs.readFileSync(path.join(d, f), 'utf8').split('\n').filter(Boolean).map(JSON.parse));
}

// ===== C. 코어 설정·계책 줄 =====
test('C 코어: 기본 off는 줄 없음, hold/signal/mix는 신호 수 반영 + 분리 표기', () => {
  assert.equal(corePlan.adviceLine(5, { coreConfig: { mode: 'off' } }), null, 'off 주입 — 줄 없음(12/15 발효 후 운영 config 의존 제거, 군사 심각 2)');
  const hold = corePlan.adviceLine(2, { coreConfig: { mode: 'hold', budget_won: 500000 } });
  assert.ok(hold.includes('그냥 보유') && hold.includes('500,000원'), hold);
  assert.ok(hold.includes('분리'), '장부·채점 분리 표기');
  const sigOn = corePlan.adviceLine(4, { coreConfig: { mode: 'signal', budget_won: 300000 } });
  assert.ok(sigOn.includes('4/6') && sigOn.includes('보유'), sigOn);
  const sigOff = corePlan.adviceLine(3, { coreConfig: { mode: 'signal', budget_won: 300000 } });
  assert.ok(sigOff.includes('현금 대기'), sigOff);
  const mix = corePlan.adviceLine(5, { coreConfig: { mode: 'mix', mix_ratio: 30, budget_won: 1000000 } });
  assert.ok(mix.includes('30/70') && mix.includes('보유 몫') && mix.includes('신호등 몫'), mix);
  // 코어 장부는 별도 원장(core_ledger) — 채점(council)과 무관
  const dir = makeTmpDir();
  try {
    corePlan.record({ type: 'draft', symbol: '069500', core: true }, { dataDir: dir });
    const d = paths.ledgerDir(dir, 'core_ledger');
    assert.ok(fs.existsSync(d), 'core_ledger 분리 저장');
  } finally { rm(dir); }
});

// ===== D. [정지] 머리줄 =====
test('D 점검: 관문·현황판 꺼짐 감지 + 기동 문구 통일', async () => {
  // 닫힌 포트 → 둘 다 꺼짐
  const down = await gunshi.checkServicesDown({ servicePorts: { gate: 1, dash: 2 } });
  assert.deepEqual(down, ['관문', '현황판']);
  assert.equal(gunshi.START_CMD, 'cd C:\\workspace\\gujiga; npm start; npm run status', '기동 문구 통일');
  // 떠 있는 가짜 관문 → 관문은 정상, 현황판만 꺼짐
  const srv = http.createServer((req, res) => { res.writeHead(200); res.end('{"ok":true}'); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const down2 = await gunshi.checkServicesDown({ servicePorts: { gate: srv.address().port, dash: 1 } });
    assert.deepEqual(down2, ['현황판']);
  } finally {
    await new Promise((r) => srv.close(r));
  }
});

// ===== B. 매도 dry-run — 씨어스 모의 18주 전량 매도 =====
test('B 점검: 씨어스(458870) 모의 18주 전량 매도 dry-run — 7단계 통과·전송 0·12/7 재발 없음', async () => {
  const dir = makeTmpDir();
  const keysPath = path.join(dir, 'k.enc');
  secret.encryptToFile(JSON.stringify({ mock: { appkey: 'a', appsecret: 'b', account: '12345678' }, real: { appkey: 'c', appsecret: 'd', account: '87654321' } }), keysPath);
  state.write('guard_config', {
    id: 'default', per_order_limit_real: 200000, per_order_limit_paper: 500000,
    daily_loss_limit: -50000, stop_file_path: path.join(dir, 'STOP'),
    cash_ratio_min: 0.3, correlation_max: 0.7, sample_min: 10, updated_at: 'x',
  }, { dataDir: dir });
  const hit = [];
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    hit.push(u.pathname);
    const reply = (o) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      if (u.pathname === '/oauth2/tokenP') return reply({ access_token: 'FT', access_token_token_expired: '2026-12-10 23:59:59' });
      // 모의 잔고: 씨어스 18주 보유(운영 모의 장부와 동일 상황)
      if (u.pathname.endsWith('inquire-balance')) return reply({ rt_cd: '0', output1: [{ prdt_name: '씨어스', pdno: '458870', hldg_qty: '18', pchs_avg_pric: '13250' }], output2: [{ dnca_tot_amt: '500000', prvs_rcdl_excc_amt: '500000', tot_evlu_amt: '800000' }] });
      reply({ rt_cd: '0', output: { odno: '9', ord_tmd: '140001' } });
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${srv.address().port}`;
  const opts = { dataDir: dir, keysPath, baseUrls: { mock: url, real: url }, gapMs: 5, now: '2026-12-10T14:00:00+09:00' };
  // 12/7 사고 형태 그대로: 성벽·깃발·기한 없는 전량 매도(회군)
  const draft = {
    account_type: 'paper', symbol: '458870', side: 'sell',
    entry_low: 17000, entry_high: 17000, troops: 30, qty: 18, price: 17000,
    user_confirmed: true, created_by: 'aside_chat', reason: '씨어스 12/10 매도(점검)',
  };
  try {
    const r = await gate.submit(draft, Object.assign({}, opts, { dryRun: true }));
    assert.equal(r.ok, true, `dry-run 통과(${r.reason || r.error || 'ok'})`);
    assert.equal(r.dryRun, true);
    assert.equal(r.sent, false, '전송 안 함');
    assert.ok(!hit.some((p) => /order-cash|order-rvsecncl/.test(p)), '주문 API 호출 0');
    const rows = orderLog(dir);
    assert.ok(rows.some((x) => x.status === 'dryrun_pass' && x.symbol === '458870'), '장부에 dryrun_pass 증적');
    assert.ok(!rows.some((x) => x.status === 'submitted'), 'submitted 없음(체결 감시 미발동)');
    // 보유 초과(19주)는 dry-run에서도 oversell로 걸린다(잔고 조회 가능 시)
    const over = await gate.submit(Object.assign({}, draft, { qty: 19 }), Object.assign({}, opts, { dryRun: true }));
    assert.equal(over.reason, 'oversell', '초과 매도는 dry-run에서도 차단');
  } finally {
    await new Promise((r) => srv.close(r));
    rm(dir);
  }
});

// ===== B. dry-run은 키 없이도 매도 검사를 돈다(운영 bin 사용 조건) =====
test('B dry-run: 어댑터 생성 실패(키 없음)에도 매도 검사 통과(잔고 검사는 조회 실패 경로)', async () => {
  const dir = makeTmpDir();
  state.write('guard_config', {
    id: 'default', per_order_limit_real: 200000, per_order_limit_paper: 500000,
    daily_loss_limit: -50000, stop_file_path: path.join(dir, 'STOP'),
    cash_ratio_min: 0.3, correlation_max: 0.7, sample_min: 10, updated_at: 'x',
  }, { dataDir: dir });
  try {
    const r = await gate.submit({
      account_type: 'paper', symbol: '458870', side: 'sell',
      entry_low: 17000, entry_high: 17000, troops: 30, qty: 18, price: 17000,
      user_confirmed: true, created_by: 'aside_chat', reason: '점검',
    }, { dataDir: dir, keysPath: path.join(dir, '없는키.enc'), dryRun: true });
    assert.equal(r.ok, true, `키 없이 통과(${r.reason || r.error || 'ok'})`);
    assert.equal(r.dryRun, true);
  } finally { rm(dir); }
});
