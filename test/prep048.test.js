'use strict';

// 지령 048 — 3월 앞당김 테스트
//  A 자유 질문·소집(조회 전용 — 주문 모듈 require 0·일일 상한 30)
//  B [실행]/[보류] 버튼(1회용 토큰·15:00 만료·2단계 확인·수습 10거래일 모의·관문 경로)
//  C 전황 GIF(생성·멱등·GIF89a 형식) · D 연말 결산 · E/F 분기 카드 · 배선 정적

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const state = require('../src/state');
const ledger = require('../src/ledger');
const chat = require('../src/telegram_chat');
const exec = require('../src/telegram_exec');
const dv = require('../src/daily_video');
const yr = require('../src/year_report');
const qc = require('../src/quarter_cards');

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'gujiga-tst048-'));
}
function rm(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

test('A-1: telegram_chat는 주문 모듈 require 0 (gate·kis_adapter·gatekeeper) — 테스트로 강제', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'telegram_chat.js'), 'utf8');
  assert.ok(!/require\(['"]\.\/gate['"]\)/.test(src), 'gate require 없음');
  assert.ok(!/require\(['"]\.\/kis_adapter['"]\)/.test(src), 'kis_adapter require 없음');
  assert.ok(!/require\(['"]\.\/gatekeeper['"]\)/.test(src), 'gatekeeper require 없음');
  assert.ok(!/\.submit\(|\.order\(/.test(src), '주문 함수 호출 없음');
});

test('A-2: 자유 질문 — 일일 상한(설정 chat_daily_max) 도달 시 거절, 엔진 부재 시 안내', async () => {
  const dir = makeTmpDir();
  try {
    // 상한 2로 줄여 검증(설정 주입)
    const opts = { dataDir: dir, config: { daily_max: 8, chat_daily_max: 2 }, claudeBin: 'no-such-cli-048' };
    const r1 = await chat.handleQuestion('KODEX 지금 어때', opts);
    assert.match(r1.reply, /군사 엔진 응답 없음/, 'CLI 부재 — degrade 안내');
    await chat.handleQuestion('ETF가 뭐야', opts);
    const r3 = await chat.handleQuestion('세 번째 질문', opts);
    assert.match(r3.reply, /상한\(2회\) 도달/, '상한 초과 거절');
  } finally { rm(dir); }
});

test('A-3: 소집 — council 경로로 의견 표(정식 + 견습 조운), 주문 불가 문구', async () => {
  const dir = makeTmpDir();
  try {
    const opts = { dataDir: dir, config: { daily_max: 8, chat_daily_max: 30 }, today: '2026-12-24' };
    const r = await chat.handleCouncilCall('KODEX 추가 매수', opts);
    assert.match(r.reply, /^\[소집\] KODEX 추가 매수/);
    assert.match(r.reply, /곽가/, '규칙 책사 의견');
    assert.match(r.reply, /조운\(견습\)/, '견습 조운 의견(hold 안건 — 가중 0)');
    assert.match(r.reply, /주문은 이 경로로 못 한다/);
  } finally { rm(dir); }
});

test('B-1: 토큰 — 1회용·같은 request_id 재사용·당일 15:00 만료', async () => {
  const dir = makeTmpDir();
  try {
    const draft = { account_type: 'real', symbol: '069500', side: 'buy', qty: 1, price: 82000, request_id: 'core-long-20270105-069500' };
    const now = new Date('2027-01-05T09:00:00+09:00');
    const t1 = exec.issueToken(draft, { dataDir: dir, now });
    assert.ok(/^[0-9a-f]{18}$/.test(t1.token));
    assert.equal(t1.buttons[0][0].callback_data, `exec:${t1.token}`);
    const t2 = exec.issueToken(draft, { dataDir: dir, now });
    assert.equal(t2.token, t1.token, '같은 request_id 미사용 토큰 재사용(중복 발급 없음)');
    // 15:00 이후 만료
    const r = await exec.handleCallback(`exec:${t1.token}`, { dataDir: dir, now: new Date('2027-01-05T15:01:00+09:00') });
    assert.match(r.reply, /만료/);
  } finally { rm(dir); }
});

test('B-2: 2단계 확인 — exec 1단계는 확인 질문+버튼, 보류는 기록만, 재사용 차단', async () => {
  const dir = makeTmpDir();
  try {
    const draft = { account_type: 'real', symbol: '069500', side: 'buy', qty: 1, price: 82000, request_id: 'r1' };
    const now = new Date('2027-01-05T09:00:00+09:00');
    const { token } = exec.issueToken(draft, { dataDir: dir, now });
    const s1 = await exec.handleCallback(`exec:${token}`, { dataDir: dir, now });
    assert.match(s1.reply, /정말 실행\? 069500 매수 1주 지정가 82,000원/);
    assert.ok(s1.buttons[0][0].callback_data === `exec2:${token}`, '확인 버튼');
    assert.match(s1.reply, /수습 .*모의 계좌로 실행/, '수습 안내');
    const h = await exec.handleCallback(`hold:${token}`, { dataDir: dir, now });
    assert.match(h.reply, /\[보류\]/);
    const again = await exec.handleCallback(`exec:${token}`, { dataDir: dir, now });
    assert.match(again.reply, /이미 처리된 출사표/, '1회용');
  } finally { rm(dir); }
});

test('B-3: 수습 — 실전 출사표가 모의로 전환 제출(관문 경로), 관문 차단은 오작동 아님', async () => {
  const dir = makeTmpDir();
  try {
    // guard 없음 → 관문 ①(guard_missing) 차단 — '정상 동작'으로 기록(오작동 0)
    const draft = {
      account_type: 'real', symbol: '069500', side: 'buy', qty: 1, price: 82000,
      entry_low: 82000, entry_high: 82000, stop_price: 57400, target_price: 106600,
      deadline: '2027-12-31', troops: 8, hypothesis_ids: ['HYP-CORE'],
      reason: '장기 몫', request_id: 'r2', slot: 'long',
    };
    const now = new Date('2027-01-05T09:00:00+09:00');
    const { token } = exec.issueToken(draft, { dataDir: dir, now });
    const r = await exec.handleCallback(`exec2:${token}`, { dataDir: dir, now, dryRun: true });
    assert.match(r.reply, /\[관문 차단\] guard_missing/, '차단은 정상 동작');
    const prob = state.read('telegram_exec_probation', { dataDir: dir });
    assert.equal((prob.incidents || []).length, 0, '차단은 오작동 아님');
    assert.equal(prob.cleared, false, '수습 중');
    // 제출된 draft가 모의로 전환됐는지 — order_log 확인
    const logDir = path.join(dir, 'ledger', 'order_log');
    const rows = fs.readdirSync(logDir).flatMap((f) =>
      fs.readFileSync(path.join(logDir, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)));
    assert.equal(rows[0].account_type, 'paper', '수습 — 모의 계좌 전환');
    assert.equal(rows[0].created_by, 'telegram');
  } finally { rm(dir); }
});

test('B-4: 수습 자동 개방 — 10거래일 넘김 + 오작동 0 → cleared·알림 플래그, 오작동 있으면 보류', () => {
  const dir = makeTmpDir();
  try {
    state.write('telegram_exec_probation', { registered_at: '2027-01-05', incidents: [], cleared: false }, { dataDir: dir });
    // 10거래일 안(01-16: 9거래일째) — 유지
    const p1 = exec.probationStatus({ dataDir: dir, now: new Date('2027-01-15T09:00:00+09:00') });
    assert.equal(p1.cleared, false);
    // 11거래일째(01-19) — 개방
    const p2 = exec.probationStatus({ dataDir: dir, now: new Date('2027-01-19T09:00:00+09:00') });
    assert.equal(p2.cleared, true);
    assert.equal(p2.justCleared, true, '개방 순간 알림 플래그');
    assert.equal(exec.probationStatus({ dataDir: dir, now: new Date('2027-01-19T10:00:00+09:00') }).justCleared, false, '알림은 1회');
    // 오작동 있으면 보류
    const dir2 = makeTmpDir();
    try {
      state.write('telegram_exec_probation', { registered_at: '2027-01-05', incidents: [{ at: 'x', reason: 'submit_fail' }], cleared: false }, { dataDir: dir2 });
      const p3 = exec.probationStatus({ dataDir: dir2, now: new Date('2027-02-10T09:00:00+09:00') });
      assert.equal(p3.cleared, false, '오작동 1건 — 개방 보류');
    } finally { rm(dir2); }
  } finally { rm(dir); }
});

test('B-5: gate — created_by telegram 실전은 수습 cleared 전 거부(fail-closed 2중)', () => {
  const gate = require('../src/gate');
  const dir = makeTmpDir();
  try {
    const draft = { created_by: 'telegram', user_confirmed: true, reason: '장기 몫' };
    const policy = { telegram: true };
    assert.equal(gate.realOrderAllowed(draft, { dataDir: dir, realOrderPolicy: policy }), false, '수습 전 — 실전 불가');
    state.write('telegram_exec_probation', { registered_at: '2027-01-05', incidents: [], cleared: true }, { dataDir: dir });
    assert.equal(gate.realOrderAllowed(draft, { dataDir: dir, realOrderPolicy: policy }), true, '수습 통과 — 정책 true면 허용');
    assert.equal(gate.realOrderAllowed({ created_by: 'telegram', user_confirmed: false, reason: 'x' }, { dataDir: dir, realOrderPolicy: policy }), false, '확인 없음 거부');
  } finally { rm(dir); }
});

test('C: 전황 GIF — GIF89a 형식·120프레임·멱등, 숫자 장면(장부 그대로)', () => {
  const dir = makeTmpDir();
  try {
    state.write('positions', [{ id: 'a', account_type: 'real', symbol: '069500', qty: 1, avg_price: 80725, slot: 'long', status: 'open' }], { dataDir: dir });
    fs.mkdirSync(path.join(dir, 'market_cache'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'market_cache', 'quotes_latest.json'), JSON.stringify({ quotes: { '069500': 82410 } }), 'utf8');
    const r = dv.generate('2026-12-24', { dataDir: dir });
    assert.equal(r.created, true);
    const buf = fs.readFileSync(r.file);
    assert.equal(buf.subarray(0, 6).toString('ascii'), 'GIF89a');
    assert.ok(buf.length > 10000, `GIF 크기 ${buf.length}`);
    assert.equal(dv.generate('2026-12-24', { dataDir: dir }).created, false, '멱등');
    const scene = dv.buildScene('2026-12-24', { dataDir: dir });
    assert.equal(scene.castles[0].pnlPct, 2.1, '손익 = 장부·시세 그대로');
  } finally { rm(dir); }
});

test('D: 연말 결산 — 직전 거래일이 작년일 때만, 파일 멱등, 숫자 집계', async () => {
  const dir = makeTmpDir();
  const rep = fs.mkdtempSync(path.join(os.tmpdir(), 'gujiga-rep048-'));
  try {
    assert.equal(yr.isYearEndNext('2026-12-24', {}), false, '연중 — 아님');
    assert.equal(yr.isYearEndNext('2027-01-04', {}), true, '새해 첫 거래일(직전 거래일 2026-12-30)');
    state.write('positions', [{ id: 'a', account_type: 'real', symbol: '069500', qty: 1, avg_price: 80725, slot: 'long', status: 'open' }], { dataDir: dir });
    ledger.append('trade_result', { id: 't1', account_type: 'real', symbol: '360750', trade_date: '2026-11-01', pnl: 10000 }, { dataDir: dir });
    const g = yr.generate('2026', { dataDir: dir, reportDir: rep });
    assert.equal(g.created, true);
    const md = fs.readFileSync(g.file, 'utf8');
    assert.match(md, /연말 결산 2026/);
    assert.match(md, /과세분 추정\(15\.4%\): 1,540원/, '해외 ETF 과세 추정');
    assert.equal(yr.generate('2026', { dataDir: dir, reportDir: rep }).created, false, '멱등');
  } finally { rm(dir); fs.rmSync(rep, { recursive: true, force: true }); }
});

test('E·F: 분기 카드 — 자동 채점(데이터 없으면 보류)·md·일괄 승인은 기록만(설정 변경 0)', async () => {
  const dir = makeTmpDir();
  const rep = fs.mkdtempSync(path.join(os.tmpdir(), 'gujiga-rep048q-'));
  try {
    const cards = qc.buildCards('2027-03-02', { dataDir: dir });
    assert.ok(cards.length >= 6, `카드 ${cards.length}장`);
    assert.ok(cards.find((c) => c.id === 'Q1' && /판정 보류/.test(c.title)), '곽가vs여몽 — 데이터 없음 보류');
    assert.ok(cards.find((c) => c.id === 'QC' && /전환 카드/.test(c.title)), '현금 하한 — 발동 0이면 전환 카드');
    assert.ok(cards.find((c) => c.id === 'Q9' && /동결 종료/.test(c.title)));
    const r = await qc.runMarch('2027-03-02', { dataDir: dir, reportDir: rep });
    assert.equal(r.created, true);
    assert.ok(fs.existsSync(path.join(rep, '분기카드-20270302.md')));
    assert.equal((await qc.runMarch('2027-03-02', { dataDir: dir, reportDir: rep })).created, false, '멱등');
    // 일괄 승인: 1단계 확인 → 2단계 기록(설정 파일 무변경)
    const s1 = qc.handleQuarterCallback('qall:1', { dataDir: dir });
    assert.match(s1.reply, /정말 전부 추천대로\?/);
    const s2 = qc.handleQuarterCallback('qall:2', { dataDir: dir });
    assert.match(s2.reply, /\[승인 기록\]/);
    assert.match(s2.reply, /quarter-apply/, '규칙 카드 적용은 군주 수동');
    assert.match(qc.handleQuarterCallback('qall:2', { dataDir: dir }).reply, /이미 승인 기록됨/, '멱등');
  } finally { rm(dir); fs.rmSync(rep, { recursive: true, force: true }); }
});

test('배선: shadow 잡(video_1540·연말·3/2 카드)·listener 라우팅(콜백·소집·자유 질문)·버튼 발송', () => {
  const sh = fs.readFileSync(path.join(__dirname, '..', 'src', 'shadow.js'), 'utf8');
  assert.ok(/video_1540/.test(sh), '전황 영상 15:40 잡');
  assert.ok(/runIfYearEnd/.test(sh), '연말 결산 배선');
  assert.ok(/2027-03-01/.test(sh) && /runMarch/.test(sh), '3월 첫 가동 거래일 분기 카드 배선(하드코딩 3/2 제거 — 군사 지적 중4)');
  const li = fs.readFileSync(path.join(__dirname, '..', 'src', 'telegram_listener.js'), 'utf8');
  assert.ok(/callback_query/.test(li), '콜백 라우팅');
  assert.ok(/handleCouncilCall/.test(li), '소집 라우팅');
  assert.ok(/handleQuestion/.test(li), '자유 질문 라우팅');
  assert.ok(/qall:/.test(li), '분기 일괄 승인 라우팅');
  const gu = fs.readFileSync(path.join(__dirname, '..', 'src', 'gunshi.js'), 'utf8');
  assert.ok(/issueToken/.test(gu) && /buttons: tk.buttons/.test(gu), '장기 출사표 버튼 발송');
  // STOP 최우선: listener의 STOP 처리가 콜백·질문보다 앞 — 텍스트 분기 순서 확인
  assert.ok(li.indexOf("text === 'STOP'") < li.indexOf('handleQuestion'), 'STOP 분기가 자유 질문보다 앞');
});
