'use strict';

// 지령 044 — /game 손질 테스트
//  A1 fps 측정(보일 때만·숨김 리셋) · A2 두루마리 위치 · A3 원탁 겹침 0 · B1 하늘(검정 금지·높이) ·
//  B2 이름표(현재가) · B4 카메라 상수 — 전부 보기 전용 원칙 유지

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { pathToFileURL } = require('node:url');

const web = require('../src/web');
const state = require('../src/state');

const scenesP = import(pathToFileURL(path.join(__dirname, '..', 'src', 'game_scenes.mjs')).href);

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'gujiga-tst044-'));
}
function rm(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

test('A1: fps 측정은 보이는 동안만 — 숨김 구간이 끼면 리셋, 보인 뒤 2초 연속 관측으로 판정', async () => {
  const S = await scenesP;
  const m = S.createFpsMeter(2000);
  // 백그라운드로 열림: 숨김 틱만 3초 — 결과 없음(저fps 오판 금지)
  for (let t = 0; t <= 3000; t += 100) assert.equal(m.tick(t, true), null);
  // 보이기 시작: 2초 동안 60fps 틱 → 평균 ~60 반환(2D 폴백 안 됨)
  let avg = null;
  for (let t = 3000; t <= 5200 && avg == null; t += 16.7) avg = m.tick(t, false);
  assert.ok(avg != null && avg > 50, `보인 뒤 측정 평균 ${avg}`);
  // 중간에 숨김이 끼면 리셋되어 다시 2초 필요
  const m2 = S.createFpsMeter(2000);
  for (let t = 0; t < 1500; t += 16.7) assert.equal(m2.tick(t, false), null);
  m2.tick(1500, true); // 숨김 — 리셋
  let avg2 = null;
  for (let t = 1600; t < 3500 && avg2 == null; t += 16.7) avg2 = m2.tick(t, false);
  assert.equal(avg2, null, '리셋 후 1.9초로는 아직 판정 안 함');
});

test('A3: 원탁 13석 — 사각형(72x86) 교차 0이 되는 반지름 스캔, 1366 폭 수용', async () => {
  const S = await scenesP;
  const SEAT_W = 72;
  const SEAT_H = 86; // 실측 좌석 높이 84.7px(폰트 렌더링) + 여유 — 서브픽셀 겹침 방지
  const r = S.seatRadius(13, SEAT_W, SEAT_H, 150);
  assert.equal(r, 219, '13석 산출 반지름(서버와 동일 스캔)');
  const posn = S.seatPositions(13, r);
  assert.equal(posn.length, 13);
  assert.equal(S.seatsOverlap(posn, SEAT_W, SEAT_H), false, '전 쌍 사각형 교차 0');
  // 1px 작은 반지름에선 겹침 — 스캔이 최소값을 찾았음을 확인
  assert.equal(S.seatsOverlap(S.seatPositions(13, r - 1), SEAT_W, SEAT_H), true);
  // 1366 폭: 판 지름(2r+110=538)이 2열 전환 시 책사 패널(~568px)에 수용(max-width:100% 축소 겸비)
  assert.ok(r * 2 + 110 <= 560, `판 지름 ${r * 2 + 110}px`);
});

test('서버: 좌석 반지름 주입·배너 우하단·하늘(검정 금지·최소 420px)·이름표 가격·토글 유지', async () => {
  const dir = makeTmpDir();
  state.write('positions', [
    { id: 'p1', account_type: 'real', symbol: '069500', name: 'KODEX 200', qty: 1, avg_price: 80725, stop_price: 77500, target_price: 87000, status: 'open' },
  ], { dataDir: dir });
  state.write('watchlist', [{ symbol: '240810', name: '원익IPS', entry_low: 70000, entry_high: 72500, status: 'ready' }], { dataDir: dir });
  fs.mkdirSync(path.join(dir, 'market_cache'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'market_cache', 'quotes_latest.json'), JSON.stringify({ updated_at: 'x', quotes: { '069500': 81605, '240810': 69900 } }), 'utf8');
  fs.mkdirSync(path.join(dir, 'council'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'council', 'ranks.json'), JSON.stringify({ '곽가': { total_judged: 18, hit_rate: 44.4 } }), 'utf8');
  const srv = await web.start({ dataDir: dir, port: 0 });
  const get = (p) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: srv.port, path: p }, (res) => {
      let b = '';
      res.on('data', (c) => (b += c));
      res.on('end', () => resolve({ status: res.statusCode, body: b }));
    }).on('error', reject);
  });
  try {
    const h = (await get('/game')).body;
    // A3: 좌석 반지름 주입(스캔값 — 지령 045 견습 2인 합류로 15석 r=259), 판 크기 inline
    assert.match(h, /--r:259px/, '좌석 반지름 주입');
    assert.match(h, /style="width:628px;height:628px"/, '판 크기(2r+110)');
    // A2: 배너 우하단 + 반투명
    assert.match(h, /#banner\{position:absolute;right:18px;bottom:14px/, '두루마리 우하단');
    assert.match(h, /rgba\(20,16,10,0\.72\)/, '반투명 배경');
    // B1: 하늘 — 완전 검정 금지(하늘 클래스에 #000·#14 계열 단색 금지), 높이 50vh·min 420
    assert.match(h, /\.sky\{height:50vh;min-height:420px\}/);
    assert.ok(!/\.sky-rain\{background:linear-gradient\(#1b2330/.test(h), '어두운 옛 그라데이션 제거');
    assert.match(h, /\.sky-clear\{background:linear-gradient\(#7db3e8/, '맑은 낮 하늘');
    // B2: 3D 이름표용 가격이 GAME_DATA watch에 포함
    const gm = h.match(/window\.GAME_DATA = (\{.*?\});<\/script>/s);
    const data = JSON.parse(gm[1]);
    assert.equal(data.state.watch[0].price, 69900, '관심 성 현재가 포함');
    // 원칙 유지
    assert.ok(!/<button|<form|<input/.test(h));
  } finally {
    await srv.close();
    rm(dir);
  }
});

test('클라 소스: 보일 때만 측정·수동 선택 기억·자동 회전 60초+·조작 시 회전 멈춤·알파 하늘', () => {
  const app = fs.readFileSync(path.join(__dirname, '..', 'src', 'game_app.mjs'), 'utf8');
  assert.match(app, /createFpsMeter\(2000\)/, 'fps 측정기 사용');
  assert.match(app, /meter\.tick\(now, true\)/, '숨김 틱 전달(리셋)');
  assert.match(app, /localStorage\.setItem\(LS_MODE/, '수동 3D/2D 기억');
  assert.match(app, /theta \+= dt \* 0\.084/, '자동 회전 시간 기반(0.084rad/s — 주사율 무관 약 75초/바퀴)');
  assert.match(app, /userTheta != null \? userTheta : theta/, '마우스 조작 시 자동 회전 멈춤');
  // 자동 fps 폴백이 looping을 리셋해야 이후 수동 3D 재토글이 동결되지 않는다(군사 재확인 지적)
  assert.match(app, /looping = false; \/\/ 체인 종료 표시/, 'fps 폴백 경로의 루프 플래그 리셋');
  assert.match(app, /alpha: true/, '하늘은 CSS 그라데이션 투과');
  assert.match(app, /CanvasTexture/, '이름표 스프라이트(외부 자원 0)');
  assert.ok(!/https?:\/\//.test(app), '외부 URL 0 유지');
});
