'use strict';

// 지령 038 — 신호 3 대체 소스·불일치 수정·게임 화면 손질 테스트
//  A. SOX KIS 해외지수 폴백(Stooq 실패 시) + 값 체계 가드(다른 지수 채택 금지)
//  B. 신호 4 산식 수정 — 당일 미집계(0) 행이 연속 계산을 끊던 버그
//  C. /game: 종목명·보유 성 중복 제외·13인 원탁·병력 현 보유 기준·gujiga 판정 표기

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const market = require('../src/market');
const secret = require('../src/secret');
const state = require('../src/state');
const web = require('../src/web');

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'gujiga-tst038-'));
}
function rm(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

// 가짜 KIS: 지수 일봉·투자자(당일 0 행 포함)·해외지수(SOX) — 지령 038 재현 픽스처
function fakeKis(cfg) {
  cfg = cfg || {};
  const srv = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      const u = new URL(req.url, 'http://x');
      const reply = (o) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
      if (u.pathname === '/oauth2/tokenP') return reply({ access_token: 'FT', access_token_token_expired: '2099-01-01 23:59:59' });
      if (u.pathname.endsWith('inquire-investor-daily-by-market')) {
        // 12/1 아침 재현: 맨 앞이 '당일(12/1) 미집계 0' — 전일까지는 11/30 +, 11/27 +, 11/26 -
        return reply({ rt_cd: '0', output: [
          { stck_bsop_date: '20261201', frgn_ntby_tr_pbmn: '0' },
          { stck_bsop_date: '20261130', frgn_ntby_tr_pbmn: '2959567' },
          { stck_bsop_date: '20261127', frgn_ntby_tr_pbmn: '1162456' },
          { stck_bsop_date: '20261126', frgn_ntby_tr_pbmn: '-88558' },
        ] });
      }
      if (u.pathname.endsWith('inquire-daily-indexchartprice')) {
        const out = Array.from({ length: 21 }, (_, i) => ({
          stck_bsop_date: String(20261130 - i), bstp_nmix_prpr: String(5220 - i), acml_vol: '1',
        })).filter((x) => +x.stck_bsop_date >= 20261110);
        return reply({ rt_cd: '0', output2: out });
      }
      if (u.pathname.endsWith('overseas-price/v1/quotations/inquire-daily-chartprice')) {
        if (cfg.soxFail) return reply({ rt_cd: '1', msg1: '조회 실패' });
        const closes = cfg.soxCloses || [8550.25, 8657.78, 8774.86, 8800.10];
        return reply({ rt_cd: '0', output2: closes.map((c, i) => ({
          stck_bsop_date: String(20261125 + i), ovrs_nmix_prpr: String(c),
        })) });
      }
      reply({ rt_cd: '1', msg1: '?' });
    });
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () =>
    resolve({ url: `http://127.0.0.1:${srv.address().port}`, close: () => new Promise((r) => srv.close(r)) })));
}

async function boot038(cfg) {
  const dir = makeTmpDir();
  const keysPath = path.join(dir, 'k.enc');
  secret.encryptToFile(JSON.stringify({
    mock: { appkey: 'FA', appsecret: 'FS', account: '12345678' },
    real: { appkey: 'FAR', appsecret: 'FSR', account: '87654321' },
  }), keysPath);
  const kis = await fakeKis(cfg);
  state.write('reentry_record', { sox_base_low: 8408.59, sox_base_low_date: '2026-11-20' }, { dataDir: dir });
  // 웹 검색 캐시: vix만 있고 sox는 결측 → 폴백 경로(Stooq 죽은 포트 → KIS)
  fs.mkdirSync(path.join(dir, 'market_cache'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'market_cache', 'overnight_2026-12-01.json'),
    JSON.stringify({ us_summary: { sp500: 0.1, nasdaq: 0.2, sox: null, vix: 21.85 }, night_future_pct: 0.3, source: 'websearch' }), 'utf8');
  const opts = {
    dataDir: dir, keysPath,
    baseUrls: { mock: kis.url, real: kis.url }, gapMs: 5,
    naverBase: 'http://127.0.0.1:1',
    now: '2026-12-01T08:31:00+09:00',
    usSources: true, stooqBase: 'http://127.0.0.1:1', usMaxAttempts: 1, // Stooq 접속 불가 재현
  };
  return { dir, kis, opts };
}

test('A: Stooq 실패 시 KIS 해외지수 폴백 — SOX 종가·3일 창(당일 제외) 공급 + 미검증 표기', async () => {
  const s = await boot038();
  try {
    const c = await market.collect(s.opts);
    assert.equal(c.judgeInputs.us_summary.sox, 8800.10, 'KIS 폴백 종가');
    assert.equal(c.judgeInputs.sox_recent3_low, 8550.25, '당일 제외 직전 3 종가 최솟값');
    assert.match(String(c.sources.sox), /kis_overseas/, '출처 표기');
    assert.match(String(c.sources.sox), /미검증/, '미검증-실응답 태그');
  } finally {
    await s.kis.close(); rm(s.dir);
  }
});

test('A: 값 체계 가드 — 기준 저점과 자릿수가 다른 지수는 채택 금지(결측 유지 + 기록)', async () => {
  const s = await boot038({ soxCloses: [500.1, 505.2, 510.3, 512.4] }); // 다른 지수(예: 500대)
  try {
    const c = await market.collect(s.opts);
    assert.equal(c.judgeInputs.us_summary.sox, null, '채택 금지 — 결측 유지');
    assert.ok(c.unverified.some((u) => /값 체계 불일치/.test(u)), '사유 기록');
  } finally {
    await s.kis.close(); rm(s.dir);
  }
});

test('A: KIS 폴백도 실패하면 결측(보수) — 예외 없이 수집 계속', async () => {
  const s = await boot038({ soxFail: true });
  try {
    const c = await market.collect(s.opts);
    assert.equal(c.judgeInputs.us_summary.sox, null);
    assert.equal(c.judgeInputs.us_summary.vix, 21.85, '다른 입력은 정상');
  } finally {
    await s.kis.close(); rm(s.dir);
  }
});

test('B: 신호 4 — 당일 미집계(0) 행을 제외하고 전일까지 연속을 센다(12/1 재현: +2일 켜짐)', async () => {
  const s = await boot038();
  try {
    const inv = await market.investorKis(s.opts);
    assert.equal(inv.net_days, 2, '11/30·11/27 연속 순매수 — 당일 0 행이 끊지 않는다');
    const c = await market.collect(s.opts);
    assert.equal(c.judgeInputs.foreign_net_days, 2);
  } finally {
    await s.kis.close(); rm(s.dir);
  }
});

// ===== C. /game 손질 =====
test('C: /game — 종목명 표시·보유 성 관심 제외·13인 원탁+제갈량·병력 현 보유 기준·gujiga 판정 표기', async () => {
  const dir = makeTmpDir();
  state.write('positions', [
    { id: 'p1', account_type: 'real', symbol: '069500', name: 'KODEX 200', qty: 1, avg_price: 80725, stop_price: 77500, target_price: 87000, status: 'open' },
  ], { dataDir: dir });
  state.write('watchlist', [
    { symbol: '240810', name: '원익IPS', entry_low: 70000, entry_high: 72500, status: 'ready' },
    { symbol: '069500', name: 'KODEX 200', status: 'ready' }, // 보유 중 — 관심 성에서 빠져야 함
  ], { dataDir: dir });
  fs.mkdirSync(path.join(dir, 'ledger'), { recursive: true });
  const ledger = require('../src/ledger');
  ledger.append('daily_account_snapshot', { snapshot_date: '2026-12-22', account_type: 'real', start_total_eval: 310524, start_cash: 310524, created_at: '2026-12-21T23:30:00Z' }, { dataDir: dir });
  // 표결 없음 — 그래도 ranks만으로 13인 원탁이 떠야 한다
  fs.mkdirSync(path.join(dir, 'council'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'council', 'ranks.json'), JSON.stringify({ '곽가': { recent10_hit_rate: 50 } }), 'utf8');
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
    // C1: 이름(사전에 없으면 장부 name 폴백)
    assert.match(h, /원익IPS/, '관심 성 이름 표시');
    // C2: 보유 성 중복 제외
    const watchSection = h.split('관심 성')[1].split('책사 원탁')[0];
    assert.ok(!watchSection.includes('069500'), '보유 KODEX는 관심 성에 없음');
    // C3: 13인 전원 + 가운데 제갈량(표결 없어도 자리)
    for (const a of ['곽가', '노숙', '순욱', '법정', '육손', '장송', '가후', '사마의', '서서', '장료', '허유', '주유', '여몽']) {
      assert.ok(h.includes(a), `원탁에 ${a}`);
    }
    assert.match(h, /제갈량/, '가운데 제갈량');
    // C4: 병력 — 아침 스냅샷 현금은 매수 전(출병 0)이지만 현 보유 기준으로 출병 8명
    assert.match(h, /출병 8명/, '현 보유 투입 원가 기준');
    assert.match(h, /본진 22명/);
    // C5: 출처 표기
    assert.match(h, /gujiga 판정/, '머리말 출처 표기');
  } finally {
    await srv.close();
    rm(dir);
  }
});
