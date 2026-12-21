'use strict';

// 지령 037 — 036 후속 정리 테스트
//  A. 유령 성: fix-037 스크립트(드라이런 무변경·--apply 소급 닫기·멱등), 전량 매도 체결 시 close(재발 방지),
//     장부-실잔고 대조 플래그(자동 정정 없음)
//  B. 관심 성: watchlist 동기화(승인 가격대·초안·접기), /game 접힘 기본 숨김·전체 보기·배지

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const http = require('node:http');

const state = require('../src/state');
const ledger = require('../src/ledger');
const shadow = require('../src/shadow');
const web = require('../src/web');
const paths = require('../src/paths');

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'gujiga-tst037-'));
}
function rm(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}
function rows(dir, name) {
  const d = paths.ledgerDir(dir, name);
  if (!fs.existsSync(d)) return [];
  const out = [];
  for (const f of fs.readdirSync(d)) {
    for (const line of fs.readFileSync(path.join(d, f), 'utf8').split('\n')) {
      if (line.trim()) out.push(JSON.parse(line));
    }
  }
  return out;
}
function runFix(dir, apply) {
  const args = [path.join(__dirname, '..', 'bin', 'fix-037.js')];
  if (apply) args.push('--apply');
  const r = cp.spawnSync(process.execPath, args, {
    encoding: 'utf8',
    env: Object.assign({}, process.env, { GUJIGA_DATA_DIR: dir }),
  });
  assert.equal(r.status, 0, `스크립트 종료 0 (stderr: ${r.stderr})`);
  return r.stdout;
}

// 유령 성 픽스처: 12/4 매수 open + 12/7 전량 매도 체결(order_log) — 당시 자동 반영 부재 재현
function seedGhost(dir) {
  state.write('positions', [
    { id: 'g1', account_type: 'real', symbol: '069500', qty: 1, avg_price: 89065, stop_price: 85500, target_price: 96190, deadline: '2027-01-29', status: 'open', opened_at: '2026-12-04T00:39:49.000Z', hypothesis_ids: ['HYP-C2'] },
    { id: 'g2', account_type: 'real', symbol: '069500', qty: 1, avg_price: 80725, stop_price: 77500, target_price: 87000, deadline: '2027-01-29', status: 'open', opened_at: '2026-12-21T00:44:47.000Z' },
  ], { dataDir: dir });
  ledger.append('order_log', {
    id: 'o1', account_type: 'real', side: 'sell', symbol: '069500', qty: 1, price: 83155,
    status: 'submitted', broker_order_no: '0000073500', created_at: '2026-12-07T00:01:04.000Z',
  }, { dataDir: dir });
  ledger.append('order_log', {
    id: 'o2', account_type: 'real', side: 'sell', symbol: '069500', qty: 1, price: 83155,
    status: 'filled', broker_order_no: '0000073500', created_at: '2026-12-07T00:01:05.000Z',
    detail: { filled: 1, remain: 0, avgFill: 83915 }, source: 'gate_fill_async',
  }, { dataDir: dir });
  state.write('watchlist', [
    { symbol: '232140', status: 'ready' },
    { symbol: '007810', status: 'ready' },
    { symbol: '240810', name: '원익IPS', status: 'ready' },
  ], { dataDir: dir });
}

test('A: fix-037 드라이런 — 유령 성을 찾아 보여주되 아무것도 바꾸지 않는다', () => {
  const dir = makeTmpDir();
  seedGhost(dir);
  try {
    const out = runFix(dir, false);
    assert.match(out, /유령 성: 069500/, '유령 성 식별');
    assert.match(out, /0000073500/, '원 체결 odno 표시');
    assert.match(out, /드라이런/);
    const pos = state.read('positions', { dataDir: dir });
    assert.equal(pos[0].status, 'open', '드라이런은 무변경');
    assert.equal(rows(dir, 'trade_result').length, 0);
    assert.equal(rows(dir, 'position_fix_log').length, 0);
  } finally {
    rm(dir);
  }
});

test('A: fix-037 --apply — 소급 닫기(사유·odno·손익)·trade_result·fix_log 기록, 재실행 멱등', () => {
  const dir = makeTmpDir();
  seedGhost(dir);
  try {
    runFix(dir, true);
    const pos = state.read('positions', { dataDir: dir });
    const ghost = pos.find((p) => p.id === 'g1');
    assert.equal(ghost.status, 'closed');
    assert.equal(ghost.closed_reason, 'fix_037_backfill');
    assert.equal(ghost.close_odno, '0000073500');
    assert.match(ghost.fix_note, /정정\(지령 037\)/, '정정 사유 기록');
    // 현 보유(12/21 매수)는 그 체결(12/7)보다 뒤에 열렸으므로 건드리지 않는다
    assert.equal(pos.find((p) => p.id === 'g2').status, 'open', '현 보유 무변경');
    const tr = rows(dir, 'trade_result');
    assert.equal(tr.length, 1);
    assert.equal(tr[0].close_key, 'real:0000073500');
    assert.equal(tr[0].pnl, 83915 - 89065, '손익 = 체결가 - 평단');
    assert.equal(tr[0].shadow, true, 'captive 미반영(기록만)');
    assert.equal(rows(dir, 'position_fix_log').length, 1);
    // 멱등: 재실행해도 추가 기록 0
    runFix(dir, true);
    assert.equal(rows(dir, 'trade_result').length, 1, 'trade_result 중복 없음');
    assert.equal(rows(dir, 'position_fix_log').length, 1, 'fix_log 중복 없음');
  } finally {
    rm(dir);
  }
});

test('B: fix-037 --apply — 관심 성 동기화(승인 가격대·초안 추가·접기, 삭제 없음)', () => {
  const dir = makeTmpDir();
  seedGhost(dir);
  try {
    runFix(dir, true);
    const wl = state.read('watchlist', { dataDir: dir });
    const by = (s) => wl.find((w) => w.symbol === s);
    // 승인 가격대(Aside portfolio 기준)
    assert.equal(by('240810').entry_low, 70000);
    assert.equal(by('240810').entry_high, 72500);
    assert.equal(by('240810').stop_price, 63500);
    assert.equal(by('232140').entry_high, 14300, '와이씨 B7 가격대');
    assert.equal(by('232140').draft, undefined, '와이씨는 승인(초안 아님)');
    // 초안 4종(디케이티 포함 — portfolio 상태 "관찰"이라 승인 기록 불충분, 군사 지적 4 보수 분류)
    for (const s of ['290550', '403870', '080220', '005290']) {
      assert.ok(by(s), `초안 ${s} 추가`);
      assert.equal(by(s).draft, true, '초안 표시');
    }
    assert.equal(by('290550').entry_high, 29000, '디케이티 가격대(초안)');
    // 접기(삭제 아님)
    assert.equal(by('007810').status, 'archived');
    assert.ok(wl.length >= 7, '행 삭제 없음');
  } finally {
    rm(dir);
  }
});

test('A 오탐 가드: 같은 성 open 2건 + 체결 1건 → 1건만 닫힌다(이중 닫기 금지)', () => {
  const dir = makeTmpDir();
  state.write('positions', [
    { id: 'a', account_type: 'real', symbol: '069500', qty: 1, avg_price: 89065, status: 'open', opened_at: '2026-12-04T00:00:00.000Z' },
    { id: 'b', account_type: 'real', symbol: '069500', qty: 1, avg_price: 86000, status: 'open', opened_at: '2026-12-05T00:00:00.000Z' },
  ], { dataDir: dir });
  ledger.append('order_log', {
    id: 'o1', account_type: 'real', side: 'sell', symbol: '069500', qty: 1, price: 83155,
    status: 'filled', broker_order_no: '0000073500', created_at: '2026-12-07T00:01:05.000Z',
    detail: { filled: 1, remain: 0, avgFill: 83915 },
  }, { dataDir: dir });
  try {
    runFix(dir, true);
    const pos = state.read('positions', { dataDir: dir });
    const closed = pos.filter((p) => p.status === 'closed');
    assert.equal(closed.length, 1, '체결 1건으로 1건만 닫힘');
    assert.equal(rows(dir, 'trade_result').length, 1);
    // 재실행해도 남은 open을 같은 체결로 닫지 않는다(close_odno 재사용 금지)
    runFix(dir, true);
    assert.equal(state.read('positions', { dataDir: dir }).filter((p) => p.status === 'closed').length, 1);
  } finally {
    rm(dir);
  }
});

test('A 재발 방지: 전량 매도 체결이면 watchRealRetreats가 포지션을 닫는다', async () => {
  const dir = makeTmpDir();
  state.write('positions', [
    { id: 'p1', account_type: 'real', symbol: '069500', qty: 1, avg_price: 80725, stop_price: 77500, target_price: 87000, deadline: '2027-01-29', status: 'open' },
  ], { dataDir: dir });
  try {
    await shadow.watchRealRetreats('2026-12-22', {
      dataDir: dir,
      providers: { fillsReal: () => [{ odno: '0000300000', symbol: '069500', side: 'sell', filled: 1, remain: 0, avgFill: 87000 }] },
    });
    const pos = state.read('positions', { dataDir: dir });
    assert.equal(pos[0].status, 'closed', '전량 매도 체결 = close');
    assert.equal(pos[0].closed_reason, 'flag_filled_external', '깃발가 매도 인지');
    const tr = rows(dir, 'trade_result');
    assert.equal(tr.length, 1);
    assert.equal(tr[0].close_key, 'real:0000300000');
  } finally {
    rm(dir);
  }
});

test('A3: 장부-실잔고 대조 — 불일치 플래그 켜기/거두기, 자동 정정 없음, 하루 1회 기록', async () => {
  const dir = makeTmpDir();
  state.write('positions', [
    { id: 'p1', account_type: 'real', symbol: '069500', qty: 1, avg_price: 89065, status: 'open' },
    { id: 'p2', account_type: 'real', symbol: '232140', qty: 6, avg_price: 14300, status: 'open' },
  ], { dataDir: dir });
  const holdings = [{ code: '232140', qty: 6, avg: 14300 }]; // 069500은 실보유 없음
  const notices = [];
  const opts = { dataDir: dir, providers: { holdingsReal: async () => holdings }, notify: (e) => notices.push(e) };
  try {
    const r = await shadow.checkPositionBalanceMismatch('2026-12-22', opts);
    assert.equal(r.checked, true);
    assert.equal(r.mismatches.length, 1);
    const pos = state.read('positions', { dataDir: dir });
    assert.equal(pos.find((p) => p.symbol === '069500').balance_mismatch, true, '불일치 플래그');
    assert.equal(pos.find((p) => p.symbol === '232140').balance_mismatch, false, '일치는 false');
    assert.equal(pos.find((p) => p.symbol === '069500').status, 'open', '자동 정정 없음 — open 유지');
    const log1 = rows(dir, 'shadow_job_log').filter((x) => x.job === 'position_mismatch');
    assert.equal(log1.length, 1, '하루 1회 기록');
    await shadow.checkPositionBalanceMismatch('2026-12-22', opts);
    assert.equal(rows(dir, 'shadow_job_log').filter((x) => x.job === 'position_mismatch').length, 1, '같은 날 중복 기록 없음');
    // 조회 거절(null)이면 대조 생략 — 전원 오탐 방지(군사 지적 6)
    const r2 = await shadow.checkPositionBalanceMismatch('2026-12-23', { dataDir: dir, providers: { holdingsReal: async () => null } });
    assert.equal(r2.checked, false, 'rt 거절(null)은 대조 생략');
    // 잔고가 맞으면 플래그를 거둔다
    holdings.push({ code: '069500', qty: 1, avg: 89065 });
    await shadow.checkPositionBalanceMismatch('2026-12-23', opts);
    assert.equal(state.read('positions', { dataDir: dir }).find((p) => p.symbol === '069500').balance_mismatch, false, '해소 시 플래그 해제');
  } finally {
    rm(dir);
  }
});

test('B3: /game — 접힌 성 기본 숨김, ?all=1 펼침, 초안·잔고 불일치 배지', async () => {
  const dir = makeTmpDir();
  state.write('positions', [
    { id: 'p1', account_type: 'real', symbol: '069500', qty: 1, avg_price: 89065, stop_price: 85500, target_price: 96190, status: 'open', balance_mismatch: true },
  ], { dataDir: dir });
  state.write('watchlist', [
    { symbol: '240810', name: '원익IPS', entry_low: 70000, entry_high: 72500, status: 'ready' },
    { symbol: '403870', name: 'HPSP', entry_low: 38500, entry_high: 40000, draft: true, status: 'ready' },
    { symbol: '007810', status: 'archived' },
    { symbol: '356860', status: 'archived' },
  ], { dataDir: dir });
  const srv = await web.start({ dataDir: dir, port: 0 });
  const get = (p) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: srv.port, path: p }, (res) => {
      let b = '';
      res.on('data', (c) => (b += c));
      res.on('end', () => resolve(b));
    }).on('error', reject);
  });
  try {
    const h = await get('/game');
    assert.match(h, /70,000~72,500/, '승인 가격대 표시');
    assert.match(h, /초안\(미승인\)/, '초안 배지');
    assert.ok(!h.includes('007810'), '접힌 성 기본 숨김');
    assert.match(h, /접힌 성 2개/, '접힘 수 안내');
    assert.match(h, /\/game\?all=1/, '전체 보기 링크');
    assert.match(h, /잔고 불일치 - 정정 필요/, '불일치 배지');
    const h2 = await get('/game?all=1');
    assert.ok(h2.includes('007810'), '전체 보기에선 표시');
    assert.match(h2, /접힘\(청산·탈락\)/, '접힘 배지');
  } finally {
    await srv.close();
    rm(dir);
  }
});
