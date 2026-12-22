'use strict';

// 지령 040 — 입출금 추정 오탐 수정(정산일 모델) + 이관 패키지 표면 테스트
//  A. detectUnexplainedFlow: D+2 정산 시차를 입출금으로 오인하던 버그(12월 7건 전부) 재현·수정 검증
//  B. check-migration·install-autostart: 표면(주문 경로 0·드라이런 기본)만 — 실행 검증은 군주 새 PC

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const shadow = require('../src/shadow');
const state = require('../src/state');
const ledger = require('../src/ledger');
const paths = require('../src/paths');

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'gujiga-tst040-'));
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
function snap(dir, date, cash) {
  ledger.append('daily_account_snapshot', { snapshot_date: date, account_type: 'real', start_total_eval: cash, start_cash: cash, created_at: `${date}T23:30:00Z` }, { dataDir: dir });
}
function fill(dir, date, side, amount, odno) {
  ledger.append('order_log', {
    id: odno + side, account_type: 'real', side, symbol: '069500', qty: 1, price: amount, amount,
    status: 'filled', broker_order_no: odno, created_at: `${date}T00:40:00.000Z`,
    detail: { filled: 1, remain: 0, avgFill: amount },
  }, { dataDir: dir });
}

// 12월 오탐 1호 재현(12/4 금 매수 → 12/7 월 아침): 예수금은 아직 그대로(D+2 정산 전)
test('A: 체결~정산 시차(D+2)는 입출금으로 오인하지 않는다(12/7 +89,253 오탐 재현·수정)', () => {
  const dir = makeTmpDir();
  try {
    fill(dir, '2026-12-04', 'buy', 89065, '0000137900');
    snap(dir, '2026-12-04', 500000);
    snap(dir, '2026-12-07', 500188); // 매수 대금 미정산 — 현금 거의 그대로(+188 잡음)
    assert.equal(shadow.settleDate('2026-12-04', { dataDir: dir }), '2026-12-08', '금요일 체결의 D+2 영업일 = 화요일');
    shadow.detectUnexplainedFlow('2026-12-07', { dataDir: dir });
    assert.equal(rows(dir, 'flow_pending').length, 0, '정산 전 시차는 추정 안 띄움(구모델은 +89,253 오탐)');
    // 정산일(12/8) 아침: 현금에서 매수 대금이 빠짐 — 설명돼 추정 없음
    snap(dir, '2026-12-08', 411123);
    shadow.detectUnexplainedFlow('2026-12-08', { dataDir: dir });
    assert.equal(rows(dir, 'flow_pending').length, 0, '정산일 반영분은 체결로 설명됨');
  } finally {
    rm(dir);
  }
});

test('A: 진짜 미설명 입금은 여전히 감지한다(기록 없을 때 pending 생성)', () => {
  const dir = makeTmpDir();
  try {
    snap(dir, '2026-12-21', 310524);
    snap(dir, '2026-12-22', 510524); // +200,000 — 체결 없음
    shadow.detectUnexplainedFlow('2026-12-22', { dataDir: dir });
    const p = rows(dir, 'flow_pending');
    assert.equal(p.length, 1, '미설명 +20만은 감지 유지');
    assert.equal(p[0].amount, 200000);
    assert.match(p[0].note, /정산일 기준/);
  } finally {
    rm(dir);
  }
});

test('A: record-flow로 이미 기록된 입출금(±1영업일·같은 금액)은 추정을 띄우지 않는다', () => {
  const dir = makeTmpDir();
  try {
    state.write('benchmark_flows', { items: [{ date: '2026-12-21', account: 'real', amount: 200000, note: '입금(지령 039)' }] }, { dataDir: dir });
    snap(dir, '2026-12-21', 310524);
    snap(dir, '2026-12-22', 510524);
    shadow.detectUnexplainedFlow('2026-12-22', { dataDir: dir });
    assert.equal(rows(dir, 'flow_pending').length, 0, '정식 기록과 일치 — 추정 생략');
    const sup = rows(dir, 'shadow_job_log').filter((r) => r.job === 'flow_suppressed');
    assert.equal(sup.length, 1, '생략도 장부에 남긴다(감사 추적)');
    assert.equal(sup[0].reason, 'recorded_flow');
  } finally {
    rm(dir);
  }
});

test('A: 정산일 편차(브로커가 하루 먼저 반영)는 미정산 체결과 상계해 생략', () => {
  const dir = makeTmpDir();
  try {
    fill(dir, '2026-12-21', 'buy', 80725, '0000203700'); // settle 12/23 — 아직 미정산
    snap(dir, '2026-12-21', 510524);
    snap(dir, '2026-12-22', 429799); // 그런데 현금이 벌써 -80,725 (D+1 반영 편차)
    shadow.detectUnexplainedFlow('2026-12-22', { dataDir: dir });
    assert.equal(rows(dir, 'flow_pending').length, 0);
    const sup = rows(dir, 'shadow_job_log').filter((r) => r.job === 'flow_suppressed');
    assert.equal(sup.length, 1);
    assert.equal(sup[0].reason, 'settlement_lag');
  } finally {
    rm(dir);
  }
});

test('A: 부호 가드 — 미정산 "매수"가 같은 금액의 진짜 "입금"을 삼키지 않는다(군사 지적 1)', () => {
  const dir = makeTmpDir();
  try {
    fill(dir, '2026-12-21', 'buy', 80725, '0000203700'); // 미정산 매수 -80,725
    snap(dir, '2026-12-21', 310524);
    snap(dir, '2026-12-22', 391249); // +80,725 — 금액은 같지만 '입금'(+)
    shadow.detectUnexplainedFlow('2026-12-22', { dataDir: dir });
    const p = rows(dir, 'flow_pending');
    assert.equal(p.length, 1, '부호가 다르면 상계 금지 — 입금으로 감지');
    assert.equal(p[0].amount, 80725);
  } finally {
    rm(dir);
  }
});

test('A: 1기록 1소진 — 옛 기록이 같은 금액의 "기록 안 된" 신규 입금을 또 삼키지 않는다(군사 지적 2)', () => {
  const dir = makeTmpDir();
  try {
    state.write('benchmark_flows', { items: [{ date: '2026-12-21', account: 'real', amount: 200000 }] }, { dataDir: dir });
    snap(dir, '2026-12-21', 310524);
    snap(dir, '2026-12-22', 510524);
    shadow.detectUnexplainedFlow('2026-12-22', { dataDir: dir }); // 기록 소진(suppressed)
    assert.equal(rows(dir, 'flow_pending').length, 0);
    snap(dir, '2026-12-23', 710524); // 같은 금액 신규 +200,000 — 기록 없음
    shadow.detectUnexplainedFlow('2026-12-23', { dataDir: dir });
    assert.equal(rows(dir, 'flow_pending').length, 1, '소진된 기록 재사용 금지 — 신규 입금 감지');
  } finally {
    rm(dir);
  }
});

test('A: 매도 대금 D+2 — 매도 후 이틀 뒤 입금은 체결로 설명(오탐 0)', () => {
  const dir = makeTmpDir();
  try {
    fill(dir, '2026-12-16', 'sell', 102000, '0000247700'); // 수 매도 → settle 12/18 금
    snap(dir, '2026-12-17', 208868);
    snap(dir, '2026-12-18', 310868); // +102,000 = 매도 대금 정산
    shadow.detectUnexplainedFlow('2026-12-18', { dataDir: dir });
    assert.equal(rows(dir, 'flow_pending').length, 0, '정산 입금은 매도 체결로 설명');
  } finally {
    rm(dir);
  }
});

test('A: 외부 체결(Aside 접수 — filled 행 없음)도 trade_result 인지분으로 설명(12/21 잔존 오탐)', () => {
  const dir = makeTmpDir();
  try {
    // 12/17 08:32 KST 상시 깃발 매도 접수(submitted만 — 체결 행 없음)
    ledger.append('order_log', {
      id: 'ext1', account_type: 'real', side: 'sell', symbol: '232140', qty: 6, price: 17000, amount: 102000,
      status: 'submitted', broker_order_no: '0000009700', created_at: '2026-12-16T23:32:07.000Z',
    }, { dataDir: dir });
    // watchRealRetreats가 남긴 인지 기록(trade_result close_key)
    ledger.append('trade_result', { id: 't1', date: '2026-12-17', account_type: 'real', symbol: '232140', pnl: 16200, close_key: 'real:0000009700', shadow: true, created_at: '2026-12-17T01:00:00Z' }, { dataDir: dir });
    // 12/17(목) 체결 → 정산 12/21(월): 아침 현금 +101,656(수수료·세 차감 — 102,000의 0.34% 잔차)
    snap(dir, '2026-12-18', 208868);
    snap(dir, '2026-12-21', 310524);
    shadow.detectUnexplainedFlow('2026-12-21', { dataDir: dir });
    assert.equal(rows(dir, 'flow_pending').length, 0, '외부 매도 정산도 설명됨(잔차는 허용 오차)');
  } finally {
    rm(dir);
  }
});

// ===== B. 이관 패키지 표면 =====
test('B: check-migration — 조회 전용(주문 함수 미참조), install-autostart — 드라이런 기본·-Apply·-Uninstall', () => {
  const chk = fs.readFileSync(path.join(__dirname, '..', 'bin', 'check-migration.js'), 'utf8');
  assert.ok(!/fn:\s*'order'|'order'\s*,|submit\(/.test(chk), '주문 호출 0(조회 전용)');
  assert.match(chk, /mock/, '잔고는 모의 계좌');
  const ps = fs.readFileSync(path.join(__dirname, '..', 'bin', 'install-autostart.ps1'), 'utf8');
  assert.match(ps, /param\(\[switch\]\$Apply, \[switch\]\$Uninstall/, '-Apply·-Uninstall 지원');
  assert.match(ps, /드라이런/, '드라이런 기본');
  assert.match(ps, /PartOfDomain/, '회사 PC 가드');
  assert.match(ps, /RestartCount 3/, '실패 시 재시도');
  assert.match(ps, /WindowStyle Hidden/, '숨김 실행');
});
