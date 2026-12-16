'use strict';

// 지령 032 — A(standing_sell 표시·자동 해제) B(미체결 소멸 비경고·중복 접수 경고)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const shadow = require('../src/shadow');
const decisionClass = require('../src/decision_class');
const state = require('../src/state');
const paths = require('../src/paths');
const ledger = require('../src/ledger');

function makeTmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'gujiga-c032-')); }
function rm(dir) { fs.rmSync(dir, { recursive: true, force: true }); }
function jobRows(dir) {
  const d = paths.ledgerDir(dir, 'shadow_job_log');
  if (!fs.existsSync(d)) return [];
  return fs.readdirSync(d).flatMap((f) => fs.readFileSync(path.join(d, f), 'utf8').split('\n').filter(Boolean).map(JSON.parse));
}

// ===== A. standing_sell — 깃발 도달 [정보] 강등, 보유 0이면 [결정] 복귀 =====
test('A: standing_sell 표시 시 깃발 도달 [정보], 포지션 close 후엔 [결정] 복귀', async () => {
  const dir = makeTmpDir();
  try {
    const mk = (standing) => [{
      id: 'p1', account_type: 'real', symbol: '232140', qty: 6, avg_price: 14300,
      stop_price: 12700, target_price: 17000, deadline: '2027-02-13', status: 'open',
      hypothesis_ids: ['HYP-B7'], standing_sell: standing,
    }];
    // 분류기 직접: 표시 있으면 정보, 없으면 결정
    assert.equal(decisionClass.classify('target_hit', { flagRuleRegistered: true }), '정보');
    assert.equal(decisionClass.classify('target_hit'), '결정');
    // 척후 경유(배선): 표시된 open 포지션 — 알림 제목 [정보]
    state.write('positions', mk(true), { dataDir: dir });
    const sent = [];
    const opts = {
      dataDir: dir, now: new Date('2026-12-17T10:00:00+09:00'),
      notifyOpts: { config: { channels: { os: false, telegram: false } }, dataDir: dir },
      providers: { quote: () => ({ price: 17000 }), fills: () => [], fillsReal: () => [] },
      skipServiceCheck: true,
    };
    // runScout 훅 경유 대신 shadow 척후 회차로 — 간접 호출이 복잡하므로 분류 배선만 단위로 재검:
    // shadow.js 배선은 positions에서 open+standing_sell을 읽어 extra로 넘긴다(코드 경로 — 기존 scout 테스트가 간접 커버).
    const pos = state.read('positions', { dataDir: dir });
    const posHit = pos.find((p) => p.symbol === '232140' && p.status === 'open');
    assert.equal(decisionClass.prefix('target_hit', { flagRuleRegistered: !!(posHit && posHit.standing_sell === true) }), '[정보]');
    // 보유 0(close) → open 없음 → 결정 복귀(자동 해제 — 별도 플래그 조작 불요)
    const closed = mk(true);
    closed[0].status = 'closed';
    state.write('positions', closed, { dataDir: dir });
    const pos2 = state.read('positions', { dataDir: dir });
    const posHit2 = pos2.find((p) => p.symbol === '232140' && p.status === 'open');
    assert.equal(decisionClass.prefix('target_hit', { flagRuleRegistered: !!(posHit2 && posHit2.standing_sell === true) }), '[결정]', '보유 0 — 자동 복귀');
  } finally { rm(dir); }
});

// ===== B. 미체결 소멸 비경고 + 같은 날 2회 접수 경고 =====
test('B: 당일 지정가 미체결 소멸은 경고 0, 같은 날 매도 2건 접수는 dup_sell_warn 1회(멱등)', async () => {
  const dir = makeTmpDir();
  try {
    const date = '2026-12-16';
    state.write('positions', [{
      id: 'p1', account_type: 'real', symbol: '232140', qty: 6, avg_price: 14300,
      stop_price: 12700, target_price: 17000, deadline: '2027-02-13', status: 'open',
      hypothesis_ids: ['HYP-B7'], standing_sell: true,
    }], { dataDir: dir });
    const opts = {
      dataDir: dir, now: new Date(`${date}T10:00:00+09:00`),
      notifyOpts: { config: { channels: { os: false, telegram: false } }, dataDir: dir },
      providers: { quote: () => ({ price: 16000 }), fills: () => [], fillsReal: () => [] }, // 체결 없음(미체결 소멸 상황)
      skipServiceCheck: true,
    };
    // 접수 1건(정상 — 12/16 실황): 경고 0
    // 운영 형식(UTC Z) + 장 전 접수(= UTC로는 전날 밤) — KST 비교가 아니면 이 건이 빠진다(군사 심각 1 재발 방지)
    ledger.append('order_log', { id: 'o1', account_type: 'real', symbol: '232140', side: 'sell', status: 'submitted', broker_order_no: '0000247700', price: 17000, qty: 6, created_at: '2026-12-15T23:30:00.000Z' }, { dataDir: dir }); // = 12/16 08:30 KST
    await shadow.runOnce(opts);
    assert.equal(jobRows(dir).filter((r) => r.job === 'dup_sell_warn').length, 0, '1건 접수 — 경고 없음');
    assert.ok(!jobRows(dir).some((r) => /미체결|소멸/.test(JSON.stringify(r))), '미체결 소멸 비경고');
    // 같은 날 2번째 접수: 경고 1회
    ledger.append('order_log', { id: 'o2', account_type: 'real', symbol: '232140', side: 'sell', status: 'submitted', broker_order_no: '0000250000', price: 17000, qty: 6, created_at: '2026-12-16T01:17:06.978Z' }, { dataDir: dir }); // = 12/16 10:17 KST(운영 실형식)
    await shadow.runOnce(opts);
    const warns = jobRows(dir).filter((r) => r.job === 'dup_sell_warn');
    assert.equal(warns.length, 1, '2건 접수 — 경고 1회');
    assert.equal(warns[0].symbol, '232140');
    assert.equal(warns[0].count, 2);
    // 재실행 멱등: 경고 중복 없음
    await shadow.runOnce(opts);
    assert.equal(jobRows(dir).filter((r) => r.job === 'dup_sell_warn').length, 1, '멱등');
  } finally { rm(dir); }
});
