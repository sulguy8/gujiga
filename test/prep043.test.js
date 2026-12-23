'use strict';

// 지령 043 — /game 애니메이션 + three.js 3D 지도 테스트
//  장면 발동 조건(가짜 장부) · 한 번만 재생 · 외부 URL 0 · POST 405 · reduced-motion ·
//  three 로컬 경로만 · 무결성 해시 · WebGL 폴백 · 성→3D 매핑

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');

const web = require('../src/web');
const state = require('../src/state');
const ledger = require('../src/ledger');

const { pathToFileURL } = require('node:url');
const scenesP = import(pathToFileURL(path.join(__dirname, '..', 'src', 'game_scenes.mjs')).href);

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'gujiga-tst043-'));
}
function rm(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

// ===== 순수 로직(scenes) =====
test('장면: 한 번만 재생 — 본 사건은 큐에서 제외, 날짜순', async () => {
  const S = await scenesP;
  const ev = [
    { id: 'victory:a', type: 'victory', date: '2026-12-17' },
    { id: 'enter:b', type: 'enter', date: '2026-12-21' },
    { id: 'x', type: 'weather', date: '2026-12-22' }, // 큰 사건 아님 — 제외
  ];
  assert.deepEqual(S.filterUnseen(ev, []).map((e) => e.id), ['victory:a', 'enter:b']);
  assert.deepEqual(S.filterUnseen(ev, ['victory:a']).map((e) => e.id), ['enter:b'], '본 사건 제외');
  assert.deepEqual(S.filterUnseen(ev, ['victory:a', 'enter:b']), [], '전부 봤으면 빈 큐');
});

test('장면: 상시 발동 조건 — 성벽 2%·깃발 2%·동남풍·안개·척후·회의·개장', async () => {
  const S = await scenesP;
  const st = {
    windy: true, weather: 'defense', tradingDay: true,
    open: [
      { symbol: 'A', wallNearPct: 1.9, flagNearPct: 10 },  // 성벽 경보만
      { symbol: 'B', wallNearPct: 8, flagNearPct: 1.5 },   // 깃발 근접만
      { symbol: 'C', wallNearPct: 5, flagNearPct: 5 },     // 해당 없음
    ],
    watch: [{ symbol: 'D', fogNearPct: -1.2 }, { symbol: 'E', fogNearPct: 9 }],
    scoutNew: true, councilToday: true,
  };
  const types = (m) => S.ambientScenes(st, m).map((x) => x.type + (x.symbol ? ':' + x.symbol : ''));
  const at0905 = types(9 * 60 + 3);
  assert.ok(at0905.includes('southeast_wind'));
  assert.ok(at0905.includes('wall_alert:A') && !at0905.includes('wall_alert:B') && !at0905.includes('wall_alert:C'));
  assert.ok(at0905.includes('flag_near:B') && !at0905.includes('flag_near:A'));
  assert.ok(at0905.includes('fog_lift:D') && !at0905.includes('fog_lift:E'));
  assert.ok(at0905.includes('scout_arrive') && at0905.includes('council'));
  assert.ok(at0905.includes('market_open'), '09:03 개장');
  assert.ok(!types(9 * 60 + 10).includes('market_open'), '09:10엔 개장 장면 없음');
});

test('장면: 3D/2D 선택 — WebGL 불가·20fps 미만·수동 강제, reduced-motion 최소화', async () => {
  const S = await scenesP;
  assert.equal(S.shouldUse3D({ webglOk: false, avgFps: null, forced: '' }), false, 'WebGL 불가 → 2D');
  assert.equal(S.shouldUse3D({ webglOk: true, avgFps: 19.9, forced: '' }), false, '저사양 → 2D');
  assert.equal(S.shouldUse3D({ webglOk: true, avgFps: 45, forced: '' }), true);
  assert.equal(S.shouldUse3D({ webglOk: true, avgFps: 10, forced: '3d' }), true, '수동 3D 강제');
  assert.equal(S.shouldUse3D({ webglOk: true, avgFps: 60, forced: '2d' }), false, '수동 2D 강제');
  assert.equal(S.motionLevel(true), 'minimal');
  assert.equal(S.motionLevel(false), 'full');
});

test('장면: 성→3D 매핑 — 결정적 좌표·보유 깃발·관심 안개·중복 제외', async () => {
  const S = await scenesP;
  const open = [{ symbol: '069500', name: 'KODEX' }];
  const watch = [{ symbol: '240810', fogNearPct: 4.3 }, { symbol: '069500' }];
  const a = S.mapCastles(open, watch);
  const b = S.mapCastles(open, watch);
  assert.deepEqual(a, b, '결정적(같은 입력 → 같은 배치)');
  assert.equal(a.length, 2, '보유 성은 관심에서 중복 제외');
  const held = a.find((c) => c.symbol === '069500');
  assert.equal(held.kind, 'held');
  assert.equal(held.flag, true);
  const w = a.find((c) => c.symbol === '240810');
  assert.equal(w.kind, 'watch');
  assert.ok(w.fog > 0 && w.fog <= 0.85);
});

// ===== 서버·정적 파일 =====
function seed(dir) {
  state.write('positions', [
    { id: 'p1', account_type: 'real', symbol: '069500', name: 'KODEX 200', qty: 1, avg_price: 80725, stop_price: 77500, target_price: 87000, status: 'open' },
  ], { dataDir: dir });
  fs.mkdirSync(path.join(dir, 'market_cache'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'market_cache', 'quotes_latest.json'), JSON.stringify({ updated_at: 'x', quotes: { '069500': 81605 } }), 'utf8');
  ledger.append('order_log', { id: 'o1', account_type: 'real', side: 'buy', symbol: '069500', qty: 1, price: 80755, status: 'filled', broker_order_no: '0000203700', created_at: '2026-12-21T00:44:47Z', detail: { filled: 1, remain: 0, avgFill: 80725 } }, { dataDir: dir });
  ledger.append('trade_result', { id: 't1', date: '2026-12-17', trade_date: '2026-12-17', account_type: 'real', symbol: '232140', pnl: 16200, close_key: 'real:0000009700', created_at: '2026-12-17T01:00:00Z' }, { dataDir: dir });
  ledger.append('trade_result', { id: 't2', date: '2026-12-07', trade_date: '2026-12-07', account_type: 'real', symbol: '069500', pnl: -5150, close_key: 'real:0000073500', created_at: '2026-12-07T01:00:00Z' }, { dataDir: dir });
  fs.mkdirSync(path.join(dir, 'council'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'council', 'ranks.json'), JSON.stringify({
    '법정': { label: '참군', total_judged: 12, hit_rate: 66, history: [{ at: '2026-12-20', from: 'jongsa', to: 'chamgun', reason: '판정 12건·적중 66% — 참군 승진' }] },
  }), 'utf8');
}

test('서버: GAME_DATA 주입 — 입성·승전·회군·레벨업 사건 id가 장부 키로 고정', async () => {
  const dir = makeTmpDir();
  seed(dir);
  const srv = await web.start({ dataDir: dir, port: 0 });
  const get = (p) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: srv.port, path: p }, (res) => {
      let b = '';
      res.on('data', (c) => (b += c));
      res.on('end', () => resolve({ status: res.statusCode, body: b }));
    }).on('error', reject);
  });
  try {
    const r = await get('/game');
    assert.equal(r.status, 200);
    const m = r.body.match(/window\.GAME_DATA = (\{.*?\});<\/script>/s);
    assert.ok(m, 'GAME_DATA 인라인');
    const data = JSON.parse(m[1]);
    const ids = data.events.map((e) => e.id);
    assert.ok(ids.includes('enter:2026-12-21:0000203700'), '12/21 입성');
    assert.ok(ids.includes('victory:real:0000009700'), '12/17 와이씨 승전');
    assert.ok(ids.includes('retreat:real:0000073500'), '12/7 회군');
    assert.ok(ids.some((i) => i.startsWith('levelup:법정')), '레벨업(참군 승진)');
    // 상태: KODEX 성벽 여유 5.3%·깃발까지 6.6% → 4·5 장면 미발동 값
    const k = data.state.open.find((p) => p.symbol === '069500');
    assert.ok(k.wallNearPct > 2 && k.flagNearPct > 2, '현 장부로는 성벽·깃발 장면 미발동');
    // 마크업: module 로드·다시 보기·토글, button 태그 없음 유지
    assert.match(r.body, /<script type="module" src="\/game\/app\.js">/);
    assert.match(r.body, /data-replay="victory:real:0000009700"/, '연대기 다시 보기');
    assert.match(r.body, /toggle-sound/, '소리 토글(기본 꺼짐)');
    assert.match(r.body, /\[소리: 꺼짐\]/);
    assert.ok(!/<button|<form|<input/.test(r.body), '입력 요소 0 유지');
    assert.match(r.body, /prefers-reduced-motion/, 'reduced-motion CSS 분기');
    // 정적 3종 200 · POST 405
    for (const p of ['/game/app.js', '/game/scenes.js', '/game/vendor/three.module.min.js']) {
      assert.equal((await get(p)).status, 200, p);
    }
    const post = await new Promise((resolve, reject) => {
      const rq = http.request({ host: '127.0.0.1', port: srv.port, method: 'POST', path: '/game/app.js' }, (res) => resolve(res.statusCode));
      rq.on('error', reject);
      rq.end();
    });
    assert.equal(post, 405, '정적 파일도 GET만');
  } finally {
    await srv.close();
    rm(dir);
  }
});

test('오프라인·무결성: 외부 URL 0(우리 소스), three import는 로컬 경로만, vendoring 해시 일치', () => {
  const app = fs.readFileSync(path.join(__dirname, '..', 'src', 'game_app.mjs'), 'utf8');
  const scenes = fs.readFileSync(path.join(__dirname, '..', 'src', 'game_scenes.mjs'), 'utf8');
  assert.ok(!/https?:\/\//.test(app), 'app 외부 URL 0');
  assert.ok(!/https?:\/\//.test(scenes), 'scenes 외부 URL 0');
  for (const m of app.matchAll(/import[^'"]*['"]([^'"]+)['"]/g)) {
    assert.ok(m[1].startsWith('./') || m[1].startsWith('/game/'), `import 로컬 경로만: ${m[1]}`);
  }
  assert.match(app, /matchMedia\('\(prefers-reduced-motion: reduce\)'\)/, 'reduced-motion 분기');
  assert.match(app, /document\.hidden/, '백그라운드 렌더 정지');
  assert.match(app, /localStorage/, '본 사건은 localStorage(서버 쓰기 0)');
  assert.ok(!/fetch\(|XMLHttpRequest|WebSocket/.test(app), '네트워크 호출 0(보기 전용)');
  // three.js 무결성(지령 F: 고정 버전·해시 기록)
  const buf = fs.readFileSync(path.join(__dirname, '..', 'vendor', 'three', 'three.module.min.js'));
  const hash = crypto.createHash('sha256').update(buf).digest('hex');
  const readme = fs.readFileSync(path.join(__dirname, '..', 'vendor', 'three', 'README.md'), 'utf8');
  assert.ok(readme.includes(hash), '해시가 기록과 일치');
  assert.ok(fs.existsSync(path.join(__dirname, '..', 'vendor', 'three', 'LICENSE')), '라이선스 동봉');
});
