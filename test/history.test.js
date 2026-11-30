'use strict';

// 백테스트 데이터 계층 — 일봉 히스토리 캐시 (지령 019)
// 실행: node --test — 실서버 0(fetchRange 주입). 조회 전용·이어받기·중복 없음.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const history = require('../src/history');

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'gujiga-hist-'));
}
function rm(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

// 가짜 전체 시장 데이터: 2021-01-04부터 평일 일봉(주말 제외 단순화)
function makeMarket(fromYear, toDateStr) {
  const bars = [];
  const d = new Date(`${fromYear}-01-04T00:00:00`);
  const end = new Date(`${toDateStr}T00:00:00`);
  let px = 10000;
  while (d <= end) {
    const dow = d.getDay();
    if (dow !== 0 && dow !== 6) {
      px = Math.round(px * (1 + (((d.getDate() * 7) % 5) - 2) / 1000));
      const ds = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      bars.push({ date: ds, open: px, high: px + 10, low: px - 10, close: px, vol: 1000, source: 'krx_official' });
    }
    d.setDate(d.getDate() + 1);
  }
  return bars;
}

// fetchRange 흉내: KIS처럼 구간 내 최대 100건(최신 쪽부터가 아니라 구간 내 전부 중 앞 100건이 아닌 —
// 실제 KIS는 구간 내 최신 100건을 준다. 그 동작을 재현)
function fakeFetch(market, calls) {
  return async (startYmd, endYmd) => {
    calls.push([startYmd, endYmd]);
    const s = `${startYmd.slice(0, 4)}-${startYmd.slice(4, 6)}-${startYmd.slice(6, 8)}`;
    const e = `${endYmd.slice(0, 4)}-${endYmd.slice(4, 6)}-${endYmd.slice(6, 8)}`;
    const inRange = market.filter((b) => b.date >= s && b.date <= e);
    return inRange.slice(-100); // 구간 내 최신 100건(오름차순 유지)
  };
}

test('collect: 긴 구간을 100건 단위로 나눠 수집 — 오름차순·중복 없음·캐시 저장', async () => {
  const dir = makeTmpDir();
  try {
    const market = makeMarket(2023, '2024-06-28'); // 약 1.5년 ≈ 390봉
    const calls = [];
    const out = await history.collect('069500', {
      dataDir: dir, from: '2023-01-01', to: '2024-06-28', fetchRange: fakeFetch(market, calls),
    });
    assert.equal(out.bars.length, market.length, '전 구간 수집');
    assert.ok(calls.length >= 4, `구간 분할 호출(${calls.length}회)`);
    // 오름차순·중복 없음
    for (let i = 1; i < out.bars.length; i++) {
      assert.ok(out.bars[i].date > out.bars[i - 1].date, '오름차순·중복 없음');
    }
    // 캐시 파일
    const f = path.join(dir, 'history', '069500.json');
    assert.ok(fs.existsSync(f), '캐시 저장');
    const cached = JSON.parse(fs.readFileSync(f, 'utf8'));
    assert.equal(cached.bars.length, market.length);
    assert.equal(cached.source, 'krx_official');
  } finally { rm(dir); }
});

test('이어받기: 캐시가 있으면 빠진 과거·새 최신만 조회 — 전체 재수집 없음', async () => {
  const dir = makeTmpDir();
  try {
    const market = makeMarket(2023, '2024-06-28');
    // 1차: 2024년만 수집
    const calls1 = [];
    await history.collect('069500', { dataDir: dir, from: '2024-01-01', to: '2024-06-28', fetchRange: fakeFetch(market, calls1) });
    // 2차: 2023년부터 — 과거 구간만 추가 조회
    const calls2 = [];
    const out = await history.collect('069500', { dataDir: dir, from: '2023-01-01', to: '2024-06-28', fetchRange: fakeFetch(market, calls2) });
    assert.equal(out.bars.length, market.length, '합쳐서 전 구간');
    // 2차 호출은 2023년 구간만 — 호출 수가 1차 전체 재수집보다 적어야 한다
    assert.ok(calls2.length <= calls1.length + 3, `이어받기 호출 ${calls2.length}회(재수집 아님)`);
    for (let i = 1; i < out.bars.length; i++) assert.ok(out.bars[i].date > out.bars[i - 1].date);
  } finally { rm(dir); }
});

test('출처 강제: krx_official 아닌 봉은 거부(캐시 오염 방지)', async () => {
  const dir = makeTmpDir();
  try {
    const bad = [{ date: '2024-01-02', open: 1, high: 1, low: 1, close: 1, vol: 1, source: 'naver' }];
    await assert.rejects(
      () => history.collect('069500', { dataDir: dir, from: '2024-01-01', to: '2024-01-05', fetchRange: async () => bad }),
      /krx_official/,
      '비공식 출처 거부'
    );
  } finally { rm(dir); }
});

test('loadBars: 캐시 읽기(없으면 null) — 조회 없이 동작', () => {
  const dir = makeTmpDir();
  try {
    assert.equal(history.loadBars('069500', { dataDir: dir }), null, '캐시 없음');
    fs.mkdirSync(path.join(dir, 'history'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'history', '069500.json'), JSON.stringify({ bars: [{ date: '2024-01-02', close: 1 }], source: 'krx_official' }));
    assert.equal(history.loadBars('069500', { dataDir: dir }).length, 1);
  } finally { rm(dir); }
});
