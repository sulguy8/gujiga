'use strict';

// 지령 036 — 게임 화면 1단계 '적벽 군영' 테스트 (보기 전용, 동결 예외 조건 검증)
//  - GET /game 200 · POST 405 · 외부 URL 0 · 매매 모듈 미참조(표면) · 빈 장부에도 무오류
//  - /game/asset 화이트리스트(경로 조작 차단)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const web = require('../src/web');
const state = require('../src/state');
const ledger = require('../src/ledger');

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'gujiga-tst036-'));
}
function rm(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}
function req(port, method, p) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path: p }, (res) => {
      let b = '';
      res.on('data', (c) => (b += c));
      res.on('end', () => resolve({ status: res.statusCode, body: b }));
    });
    r.on('error', reject);
    r.end();
  });
}

function seed(dir) {
  // 스냅샷(날씨 방어·신호 4개 켜짐 — 동남풍)
  fs.mkdirSync(path.join(dir, 'market_snapshot'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'market_snapshot', '2026-12-21.json'), JSON.stringify({
    snapshot_date: '2026-12-21', weather: 'defense', stage: 's1',
    signals: [1, 2, 3, 4, 5, 6].map((no) => ({ no, on: no <= 4, basis: `신호${no} 근거` })),
  }), 'utf8');
  // 시세 캐시·보유·관심
  fs.mkdirSync(path.join(dir, 'market_cache'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'market_cache', 'quotes_latest.json'),
    JSON.stringify({ updated_at: '2026-12-21T03:00:00Z', quotes: { '069500': 81605, '232140': 16500 } }), 'utf8');
  state.write('positions', [
    { id: 'p1', account_type: 'real', symbol: '069500', qty: 1, avg_price: 80755, stop_price: 77500, target_price: 87000, deadline: '2027-01-29', status: 'open' },
    { id: 'p0', account_type: 'paper', symbol: '458870', qty: 18, avg_price: 13250, status: 'closed' },
  ], { dataDir: dir });
  state.write('watchlist', [
    { symbol: '232140', entry_low: 13500, entry_high: 14300 },
    { symbol: '069500' },
  ], { dataDir: dir });
  state.write('kodex_band', { low: 79160, high: 80755 }, { dataDir: dir });
  // 잔고 스냅샷(실전)
  ledger.append('daily_account_snapshot', { snapshot_date: '2026-12-21', account_type: 'real', start_total_eval: 310524, start_cash: 229769, created_at: '2026-12-20T23:30:00Z' }, { dataDir: dir });
  // 책사단 장부(파일 직접 — 엔진 미사용)
  fs.mkdirSync(path.join(dir, 'council'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'council', 'verdicts.jsonl'), [
    JSON.stringify({ date: '2026-12-21', advisor: '곽가', stance: '관망', rationale: '20일선 위 2점' }),
    JSON.stringify({ date: '2026-12-21', advisor: '가후', stance: '반대', rationale: '성벽 -12%' }),
    JSON.stringify({ date: '2026-12-21', advisor: '법정', stance: '출병', rationale: '외국인 순매수' }),
    JSON.stringify({ date: '2026-12-21', advisor: '제갈량', stance: '관망', rationale: '합계 +1' }),
  ].join('\n') + '\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'council', 'ranks.json'), JSON.stringify({
    '곽가': { rank: 'jongsa', label: '종사', recent10_hit_rate: 50 },
    '가후': { rank: 'jongsa', label: '종사', recent10_hit_rate: 80 },
    '법정': { rank: 'jongsa', label: '종사', recent10_hit_rate: 40 },
  }), 'utf8');
  // 척후·전투 기록
  ledger.append('scout_log', { type: 'report', date: '2026-12-21', symbol: '069500', condition: 'kodex_proximity', price: 80500, created_at: '2026-12-21T01:00:00Z' }, { dataDir: dir });
  ledger.append('scout_log', { type: 'report', date: '2026-12-18', symbol: '232140', condition: 'target_hit', price: 17000, created_at: '2026-12-18T02:00:00Z' }, { dataDir: dir });
  ledger.append('trade_result', { date: '2026-12-14', trade_date: '2026-12-14', account_type: 'paper', symbol: '458870', pnl: 48600, created_at: '2026-12-14T00:00:00Z' }, { dataDir: dir });
  ledger.append('trade_result', { date: '2026-12-07', trade_date: '2026-12-07', account_type: 'real', symbol: '069500', pnl: -5910, created_at: '2026-12-07T00:01:00Z' }, { dataDir: dir });
}

test('지령 036: GET /game 200 — 하늘·등불·성·원탁·병력·척후·연대기·삼국 전부 표시', async () => {
  const dir = makeTmpDir();
  seed(dir);
  const srv = await web.start({ dataDir: dir, port: 0 });
  try {
    const r = await req(srv.port, 'GET', '/game');
    assert.equal(r.status, 200);
    const h = r.body;
    assert.match(h, /적벽 군영/);
    assert.match(h, /sky-rain/, '방어 = 비 하늘');
    assert.match(h, /동남풍이 분다/, '신호 4개 이상 — 바람');
    assert.equal((h.match(/class="lantern-slot/g) || []).length, 6, '등불 6개');
    assert.match(h, /windy/, '켜진 등불 흔들림');
    // 출병 성: 성벽·깃발·진행
    assert.match(h, /069500/);
    assert.match(h, /77,500/, '성벽 숫자(장부 그대로)');
    assert.match(h, /87,000/, '깃발 숫자');
    assert.match(h, /깃발까지 43%/, '진행 막대 (81605-77500)/(87000-77500)=43%');
    assert.ok(!h.includes('458870</span>') || !/458870.*출병/.test(h), 'closed 포지션은 출병 성에 없음');
    // 관심 성(안개)·길목 — 보유 중(069500)은 관심 성에서 제외(지령 038 C2)
    assert.match(h, /13,500~14,300/, '관심 성 가격대');
    const watchSection = h.split('관심 성')[1] || '';
    assert.ok(!watchSection.includes('79,160~80,755'), '보유 성은 관심 성 목록에 없음');
    // 병력(1만원당 1명 '버림' — 병법서 규칙): 310,524 → 31명, 출병 80,755 → 8명, 본진 229,769 → 22명
    assert.match(h, /총병력 31명/);
    assert.match(h, /출병 8명/);
    assert.match(h, /본진 22명/);
    // 책사 원탁·말풍선·별
    assert.match(h, /곽가/); assert.match(h, /가후/);
    assert.match(h, /st-go/, '출병 말풍선');
    assert.match(h, /st-no/, '반대 말풍선');
    assert.match(h, /종합: 관망/, '제갈량 종합');
    assert.match(h, /★★★★☆/, '가후 80% = 별 4');
    // 척후·연대기·삼국
    assert.match(h, /KODEX 근접/);
    assert.match(h, /깃발 도달/);
    assert.match(h, /승전 \+48,600원/);
    assert.match(h, /회군 -5,910원/);
    assert.match(h, /위·촉·오/);
    // 이모지 금지(군주 규칙) — 별 문자는 허용
    assert.ok(!/[\u{1F300}-\u{1FAFF}]/u.test(h), '이모지 0');
  } finally {
    await srv.close();
    rm(dir);
  }
});

test('지령 036: 쓰기 차단 — POST/PUT/DELETE 405, 주문·실행 버튼 없음', async () => {
  const dir = makeTmpDir();
  seed(dir);
  const srv = await web.start({ dataDir: dir, port: 0 });
  try {
    for (const m of ['POST', 'PUT', 'DELETE']) {
      const r = await req(srv.port, m, '/game');
      assert.equal(r.status, 405, `${m} 405`);
    }
    const g = await req(srv.port, 'GET', '/game');
    assert.ok(!/<form|<button|<input/.test(g.body), '입력 요소 0(보기 전용)');
    assert.ok(!/\[실행\]|주문하기/.test(g.body), '실행·주문 버튼 0');
  } finally {
    await srv.close();
    rm(dir);
  }
});

test('지령 036: 완전 오프라인 — 외부 URL 참조 0(정적 검사)', async () => {
  const dir = makeTmpDir();
  seed(dir);
  const srv = await web.start({ dataDir: dir, port: 0 });
  try {
    const r = await req(srv.port, 'GET', '/game');
    assert.ok(!/https?:\/\//.test(r.body), 'http(s) 절대 URL 0');
    assert.ok(!/@import|url\(/.test(r.body), '외부 폰트·리소스 0');
    // 소스 파일 자체도 외부 주소 0
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'web_game.js'), 'utf8');
    assert.ok(!/https?:\/\//.test(src), '소스에 외부 주소 0');
  } finally {
    await srv.close();
    rm(dir);
  }
});

test('지령 036: 표면 — 매매·판단 모듈 미참조, 쓰기 API 미사용', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'web_game.js'), 'utf8');
  assert.ok(!/require\(['"]\.\/(gate|gatekeeper|kis_adapter|guard|judge|scout|council|gunshi|strategist)['"]\)/.test(src), '매매·판단 모듈 require 0');
  assert.ok(!/state\.write|ledger\.append|writeFileSync|appendFileSync|mkdirSync/.test(src), '쓰기 호출 0');
  const webGame = require('../src/web_game');
  assert.equal(typeof webGame.renderGame, 'function');
});

test('지령 036: 빈 장부·결측 스냅샷에서도 200 + 정보 없음 표시', async () => {
  const dir = makeTmpDir(); // 아무것도 안 심음
  const srv = await web.start({ dataDir: dir, port: 0 });
  try {
    const r = await req(srv.port, 'GET', '/game');
    assert.equal(r.status, 200, '빈 데이터에도 200');
    assert.match(r.body, /정보 없음/);
    assert.match(r.body, /출병 중인 성 없음/);
    assert.match(r.body, /책사단 기록 없음/);
  } finally {
    await srv.close();
    rm(dir);
  }
});

test('지령 036: /game/asset — 없는 파일 404, 경로 조작 차단', async () => {
  const dir = makeTmpDir();
  const srv = await web.start({ dataDir: dir, port: 0 });
  try {
    assert.equal((await req(srv.port, 'GET', '/game/asset?f=no-such.png')).status, 404);
    assert.equal((await req(srv.port, 'GET', '/game/asset?f=..%2F..%2Fconfig%2Fweb.json')).status, 404, '경로 조작 차단');
    assert.equal((await req(srv.port, 'GET', '/game/asset?f=secret.enc')).status, 404, '확장자 화이트리스트');
    assert.equal((await req(srv.port, 'GET', '/game/asset')).status, 404, '이름 없음');
  } finally {
    await srv.close();
    rm(dir);
  }
});
