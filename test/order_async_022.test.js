'use strict';

// 지령 022 — 주문 응답 상한 미작동 + orderResult 빈 응답 수정 검증
// 사건(2026-12-02 10:42, 실전 KODEX200): KIS 접수 후 pollFill(최대 60초)을 응답 전에
// 동기로 돌려 관문 응답이 73초 — Aside 45초 상한 초과로 '[결과 불명]'.
// 수정 계약:
//  (a) KIS 접수 즉시 order_log 'submitted' 기록 + 즉시 응답(fill 감시는 비동기 fillPromise)
//  (b) 주문 경로 전체 상한(기본 30초) — 초과 시 '전송 전' 안전 중단(미전송 명시)
//  (c) 체결 도달 시 비동기로 filled 행 추가(watchSorties와 같은 2행 패턴·멱등)
// 실행: node --test (Node 내장, 외부 패키지 0). 실서버 0·실키 0.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const gate = require('../src/gate');
const secret = require('../src/secret');
const state = require('../src/state');
const ledger = require('../src/ledger');
const paths = require('../src/paths');

function makeTmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'gujiga-ord022-')); }
function rm(dir) { fs.rmSync(dir, { recursive: true, force: true }); }
function logRows(dir) {
  const d = paths.ledgerDir(dir, 'order_log');
  if (!fs.existsSync(d)) return [];
  const out = [];
  for (const f of fs.readdirSync(d)) {
    for (const line of fs.readFileSync(path.join(d, f), 'utf8').split('\n')) {
      if (line.trim()) out.push(JSON.parse(line));
    }
  }
  return out;
}

// 가짜 KIS 서버 — gate.test.js 패턴 + 응답 지연 주입(delayMs: 경로 상한 테스트용)
function fakeKis(cfg) {
  cfg = cfg || {};
  const received = [];
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const u = new URL(req.url, 'http://x');
      received.push({ path: u.pathname, ts: Date.now() });
      const reply = (o) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
      const send = () => {
        if (u.pathname === '/oauth2/tokenP') return reply({ access_token: 'FAKE-T', access_token_token_expired: `${new Date(Date.now() + 24 * 3600 * 1000).toISOString().slice(0, 10)} 23:59:59` });
        if (u.pathname.endsWith('inquire-balance')) {
          return reply({ rt_cd: '0', msg1: '정상', output1: [], output2: [{ dnca_tot_amt: '900000', prvs_rcdl_excc_amt: '900000', tot_evlu_amt: '1000000' }] });
        }
        if (u.pathname.endsWith('itemchartprice')) {
          // 일봉(검사용 — 미구현 시 어댑터 재시도 1초가 응답시간 측정을 오염)
          const closes = Array.from({ length: 61 }, (_, i) => 10000 + (i % 2 ? 100 : -100));
          const out = closes.map((c, i) => ({ stck_bsop_date: String(20260101 + i), stck_oprc: String(c), stck_hgpr: String(c), stck_lwpr: String(c), stck_clpr: String(c), acml_vol: '1' })).reverse();
          return reply({ rt_cd: '0', msg1: '정상', output2: out });
        }
        if (u.pathname.endsWith('order-cash')) return reply({ rt_cd: '0', msg1: '정상', output: { KRX_FWDG_ORD_ORGNO: '00950', ODNO: '0000117057' } });
        if (u.pathname.endsWith('inquire-daily-ccld')) {
          return reply({ rt_cd: '0', msg1: '정상', output1: cfg.noFill ? [] : [{ ord_gno_brno: '00950', odno: '0000117057', orgn_odno: '', sll_buy_dvsn_cd_name: '매수', prdt_name: 'x', ord_qty: '3', ord_unpr: '61500', tot_ccld_qty: '3', avg_prvs: '61500', rmn_qty: '0', cncl_yn: 'N', ord_tmd: '093001' }] });
        }
        reply({ rt_cd: '1', msg1: '?' });
      };
      const delay = u.pathname === '/oauth2/tokenP' ? 0 : (cfg.delayMs || 0); // 토큰은 즉시(상한은 경로 검사용)
      if (delay > 0) setTimeout(send, delay); else send();
    });
  });
  return new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${srv.address().port}`, received, close: () => new Promise((r) => srv.close(r)) }));
  });
}

function setupKeys(dir) {
  const p = path.join(dir, 'fake_kis.json.enc');
  secret.encryptToFile(JSON.stringify({
    mock: { appkey: 'FK-AK-M', appsecret: 'FK-AS-M', account: '12345678' },
    real: { appkey: 'FK-AK-R', appsecret: 'FK-AS-R', account: '87654321' },
  }), p);
  return p;
}

async function boot(cfg) {
  cfg = cfg || {};
  const dir = makeTmpDir();
  const keysPath = setupKeys(dir);
  state.write('guard_config', {
    id: 'default', per_order_limit_real: 200000, per_order_limit_paper: 500000,
    daily_loss_limit: -50000, stop_file_path: path.join(dir, 'STOP'),
    cash_ratio_min: 0.3, correlation_max: 0.7, sample_min: 10,
    updated_at: '2026-11-25T00:00:00+09:00',
  }, { dataDir: dir });
  state.write('watchlist', [{ symbol: '005930', status: 'ready' }], { dataDir: dir });
  state.write('hypothesis_book', { items: [{ id: 'HYP-FIX-V', code: 'FV', category: 'A', statement: 'f', status: 'verified', evidence_count: 12, trade_count: 4, reference_only: false, created_at: 'x' }] }, { dataDir: dir });
  ledger.append('daily_account_snapshot', {
    id: 's1', snapshot_date: '2026-11-25', account_type: 'real',
    start_total_eval: 1000000, start_cash: 900000, created_at: '2026-11-25T08:30:30+09:00',
  }, { dataDir: dir });
  const mockSrv = await fakeKis(cfg.mock);
  const realSrv = await fakeKis(cfg.real);
  const opts = Object.assign({
    dataDir: dir, keysPath,
    baseUrls: { mock: mockSrv.url, real: realSrv.url },
    gapMs: 5, fillPollMs: 150, fillPollMax: 1200,
    now: '2026-11-25T09:30:00+09:00',
  }, cfg.opts || {});
  return { dir, mockSrv, realSrv, opts };
}
async function down(s) { await s.mockSrv.close(); await s.realSrv.close(); rm(s.dir); }

function draft(over) {
  return Object.assign({
    account_type: 'paper', nation: 'chok', symbol: '005930', side: 'buy',
    entry_low: 61000, entry_high: 62000, stop_price: 59000, target_price: 66000,
    deadline: '2026-12-05', troops: 18,
    qty: 3, price: 61500, user_confirmed: true, created_by: 'human', reason: '지령022 테스트',
    hypothesis_ids: ['HYP-FIX-V'],
  }, over || {});
}

// ===== (a) 접수 즉시 응답 — 미체결이어도 pollFill을 기다리지 않는다 =====
test('지령022-a: KIS 접수 즉시 submitted 기록·즉시 응답, 체결 감시는 비동기(미체결이면 추가 행 없음)', async () => {
  // 체결조회 항상 빈손(noFill) + 감시 최대 20초 → 옛 코드는 20초 블록, 새 코드는 검사+전송만.
  // (시간창은 전체 스위트 병렬 부하에 둔감하게 — 한도 12초 « 감시 20초. 결정 단언은 아래 '행 상태'가 주력)
  const s = await boot({ mock: { noFill: true }, opts: { fillPollMs: 500, fillPollMax: 20000 } });
  try {
    const t0 = Date.now();
    const r = await gate.submit(draft(), s.opts);
    const elapsed = Date.now() - t0;
    assert.equal(r.ok, true);
    assert.equal(r.result.odno, '0000117057');
    assert.ok(elapsed < 12000, `접수 후 즉시 응답(${elapsed}ms < 12000ms — fillPollMax 20000ms를 기다리면 실패)`);
    assert.equal(r.fill, null, '응답 시점 체결 정보 없음(비동기)');
    assert.equal(r.fill_status, 'pending', 'fill_status=pending 명시');
    assert.ok(r.fillPromise && typeof r.fillPromise.then === 'function', 'fillPromise 노출');
    // 접수 즉시 submitted 행
    const subs = logRows(s.dir).filter((x) => x.status === 'submitted');
    assert.equal(subs.length, 1, '접수 즉시 submitted 1행');
    assert.equal(subs[0].broker_order_no, '0000117057');
    // 감시 종료 후: 미체결이면 행 추가 없음(최종 상태 = submitted 유지, 옛 단일행 의미와 동일)
    const fill = await r.fillPromise;
    assert.equal(fill.status, 'submitted', '미체결 종료 상태');
    assert.equal(logRows(s.dir).filter((x) => x.status !== 'blocked').length, 1, '미체결은 여전히 1행');
  } finally {
    await down(s);
  }
});

// ===== (c) 체결 도달 — 비동기로 filled 행 추가(2행 패턴·소비자 호환) =====
test('지령022-c: 체결 도달 시 비동기 filled 행 추가 — submitted+filled 2행, filled는 1행뿐(멱등 소비)', async () => {
  const s = await boot(); // 기본: 체결조회 즉시 전량 체결
  try {
    const r = await gate.submit(draft(), s.opts);
    assert.equal(r.ok, true);
    const fill = await r.fillPromise;
    assert.equal(fill.status, 'filled');
    const rows = logRows(s.dir).filter((x) => x.status !== 'blocked');
    const subs = rows.filter((x) => x.status === 'submitted');
    const fills = rows.filter((x) => ['filled', 'partial'].includes(x.status));
    assert.equal(subs.length, 1, 'submitted 1행');
    assert.equal(fills.length, 1, 'filled 1행(소비자는 filled만 집계 — nation 호환)');
    assert.equal(fills[0].broker_order_no, '0000117057');
    assert.ok(fills[0].filled_at, 'filled_at 기록');
    assert.equal(fills[0].reason, '지령022 테스트', '출사표 필드 보존');
  } finally {
    await down(s);
  }
});

// ===== (c-멱등) watchSorties가 먼저 filled를 썼으면 추가 기록 없음 =====
test('지령022-c2: 같은 주문번호 filled 행이 이미 있으면(watchSorties 선기록) 비동기 기록 생략', async () => {
  const s = await boot({ opts: { fillPollMs: 100, fillPollMax: 400 } });
  try {
    const r = await gate.submit(draft(), s.opts);
    assert.equal(r.ok, true);
    // 감시 완료 전에 watchSorties가 먼저 체결 행을 썼다고 가정
    ledger.append('order_log', {
      id: 'sortie-1', account_type: 'paper', nation: 'chok', symbol: '005930', side: 'buy',
      order_type: 'limit', price: 61500, qty: 3, amount: 184500,
      status: 'filled', broker_order_no: '0000117057', filled_at: new Date().toISOString(),
      created_at: new Date().toISOString(), source: 'sortie_watch',
    }, s.opts);
    await r.fillPromise;
    const fills = logRows(s.dir).filter((x) => ['filled', 'partial'].includes(x.status) && x.broker_order_no === '0000117057');
    assert.equal(fills.length, 1, '체결 행 중복 없음(멱등)');
  } finally {
    await down(s);
  }
});

// ===== (b) 주문 경로 전체 상한 — 초과 시 '전송 전' 안전 중단 =====
test('지령022-b: 경로 상한 초과 시 KIS 전송 없이 안전 중단(미전송 명시·재주문 안전)', async () => {
  // 검사(잔고 등) 응답을 300ms 지연시키고 상한을 1ms로 — 검사만으로 상한 초과
  const s = await boot({ mock: { delayMs: 300, noFill: true }, opts: { orderDeadlineMs: 1 } });
  try {
    const r = await gate.submit(draft(), s.opts);
    assert.equal(r.ok, false);
    assert.equal(r.timeout, true, 'timeout 표식');
    assert.ok(/미전송|전송 전/.test(r.error), `미전송 명시: ${r.error}`);
    assert.ok(!s.mockSrv.received.some((x) => x.path.endsWith('order-cash')), 'KIS 주문 전송 0건');
    const last = logRows(s.dir).pop();
    assert.equal(last.status, 'rejected', '전송 전 중단은 rejected(unknown 아님 — 재주문 안전)');
    assert.ok(last.detail && /미전송/.test(String(last.detail.error || '')), '장부에 미전송 기록');
  } finally {
    await down(s);
  }
});
