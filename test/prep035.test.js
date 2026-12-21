'use strict';

// 지령 035 — 졸업 1단계(신호등 자체 판정) 테스트
//  A. 미국장 수집: FRED VIX·Stooq SOX(가짜 서버), 재시도 상한·캐시, collect 배선
//  B. 신호 1 LLM 판정: counsel 편승(호출 수 0 증가), 실패·숫자 불일치 시 보수 꺼짐
//  C. 신호 4: 산식 그대로(2일 연속 순매수) — 회귀 확인만
//  D. 신호 5: config/events.json 입력 파일화(잔존·통과 판정)
//  E. order_log 읽기 중복 제거(원장 불변)
// 외부 호출 0 — 전부 가짜 서버·가짜 CLI.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const usMarket = require('../src/us_market');
const events = require('../src/events');
const market = require('../src/market');
const gunshi = require('../src/gunshi');
const nation = require('../src/nation');
const judge = require('../src/judge');
const state = require('../src/state');
const secret = require('../src/secret');
const paths = require('../src/paths');

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'gujiga-tst035-'));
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

// ---- 가짜 FRED(JSON)·Stooq(CSV) 서버 ----
function fakeFred(obsByCall) {
  const hits = [];
  const srv = http.createServer((req, res) => {
    hits.push(req.url);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ observations: obsByCall }));
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () =>
    resolve({ url: `http://127.0.0.1:${srv.address().port}`, hits, close: () => new Promise((r) => srv.close(r)) })));
}
function fakeStooq(csv, statusCode) {
  const hits = [];
  const srv = http.createServer((req, res) => {
    hits.push(req.url);
    res.writeHead(statusCode || 200, { 'Content-Type': 'text/csv' });
    res.end(csv);
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () =>
    resolve({ url: `http://127.0.0.1:${srv.address().port}`, hits, close: () => new Promise((r) => srv.close(r)) })));
}

const SOX_CSV = [
  'Date,Open,High,Low,Close,Volume',
  '2026-12-15,8550,8650,8450,8600.00,100',
  '2026-12-16,8500,8600,8400,8550.25,100',
  '2026-12-17,8550,8700,8500,8657.78,100',
  '2026-12-18,8650,8800,8600,8774.86,100',
].join('\n');
const FRED_OBS = [
  { date: '2026-12-17', value: '24.10' },
  { date: '2026-12-18', value: '23.55' },
];

// ===== A. 미국장 수집 =====
test('A: VIX(FRED)·SOX(Stooq) 수집 — 최신값·3일 종가 최저, 날짜 캐시로 1회만', async () => {
  const dir = makeTmpDir();
  const fred = await fakeFred(FRED_OBS);
  const stooq = await fakeStooq(SOX_CSV);
  const opts = { dataDir: dir, fredApiKey: 'FAKEKEY', fredBase: fred.url, stooqBase: stooq.url };
  try {
    const r = await usMarket.collectUs('2026-12-21', opts);
    assert.equal(r.vix.value, 23.55, 'VIX 최신 종가');
    assert.equal(r.vix.asof, '2026-12-18');
    assert.equal(r.sox.close, 8774.86, 'SOX 최신 종가');
    assert.equal(r.sox.recent3_low, 8550.25, '당일 제외 직전 3 종가 최저(기존 창과 동일 정의 — 군사 심각 3)');
    const again = await usMarket.collectUs('2026-12-21', opts);
    assert.equal(again.cached, true, '같은 날짜 재호출은 캐시');
    assert.equal(fred.hits.length, 1, 'FRED 1회만');
    assert.equal(stooq.hits.length, 1, 'Stooq 1회만');
  } finally {
    await fred.close(); await stooq.close(); rm(dir);
  }
});

test('A: 실패 시 결측 유지 + 재시도 상한 — 상한 도달 후엔 서버를 더 두드리지 않는다', async () => {
  const dir = makeTmpDir();
  const stooq = await fakeStooq('oops', 500);
  const opts = { dataDir: dir, stooqBase: stooq.url, usMaxAttempts: 2 }; // 키 없음 → VIX도 결측
  try {
    const r1 = await usMarket.collectUs('2026-12-21', opts);
    assert.equal(r1.vix, null); assert.equal(r1.sox, null);
    await usMarket.collectUs('2026-12-21', opts);
    const r3 = await usMarket.collectUs('2026-12-21', opts);
    assert.equal(r3.skipped, 'attempt_cap', '상한 뒤 시도 중단');
    assert.equal(stooq.hits.length, 2, '서버 호출은 상한(2)까지만');
  } finally {
    await stooq.close(); rm(dir);
  }
});

test('A: 부분 실패는 빈 쪽만 재시도 — 성공분은 캐시 유지', async () => {
  const dir = makeTmpDir();
  const stooq = await fakeStooq(SOX_CSV);
  try {
    // 1차: 키 없음 → VIX 결측, SOX 성공
    const r1 = await usMarket.collectUs('2026-12-21', { dataDir: dir, stooqBase: stooq.url });
    assert.equal(r1.vix, null);
    assert.equal(r1.sox.close, 8774.86);
    // 2차: 키 공급 → VIX만 추가 수집, SOX는 캐시(서버 재호출 없음)
    const fred = await fakeFred(FRED_OBS);
    const r2 = await usMarket.collectUs('2026-12-21', { dataDir: dir, stooqBase: stooq.url, fredApiKey: 'K', fredBase: fred.url });
    assert.equal(r2.vix.value, 23.55);
    assert.equal(r2.sox.close, 8774.86);
    assert.equal(stooq.hits.length, 1, 'SOX는 캐시 재사용');
    await fred.close();
  } finally {
    await stooq.close(); rm(dir);
  }
});

// ===== D. 이벤트 파일 =====
test('D: 2거래일 안 이벤트 잔존이면 꺼짐 입력, 통과 뒤엔 다음 거래일 등락으로 판정', () => {
  const ev = [
    { date: '2026-12-18', name: '트리플위칭' },
    { date: '2026-12-23', name: '미 PCE' },
  ];
  const bars = [
    { date: '2026-12-17', close: 5100 },
    { date: '2026-12-18', close: 5150 },
    { date: '2026-12-21', close: 5050 }, // 이벤트(12/18) 다음 거래일 -1.94%
  ];
  // 12/21(월): 2거래일 창 = 12/22·12/23 → 12/23 PCE 잔존
  const a = events.judgeEventInputs('2026-12-21', ev, bars, {});
  assert.equal(a.event_within_2d, true, 'PCE 잔존');
  assert.ok(a.upcoming.some((u) => u.includes('미 PCE')));
  // 12/29(화): 창 안 이벤트 없음 → 통과. 마지막 과거 이벤트 12/23 — 봉 부족이면 결측(보수)
  const b = events.judgeEventInputs('2026-12-29', ev, bars, {});
  assert.equal(b.event_within_2d, false);
  assert.equal(b.post_event_drop_pct, null, '이벤트 뒤 봉 없음 — 결측(보수 꺼짐)');
  // 12/21 기준 과거 이벤트(12/18) 통과 검증: 창을 피해 12/18만 남긴 달력으로
  const c = events.judgeEventInputs('2026-12-21', [ev[0]], bars, {});
  assert.equal(c.event_within_2d, false);
  assert.ok(Math.abs(c.post_event_drop_pct - (-1.9)) < 0.11, `통과 다음 거래일 등락 ${c.post_event_drop_pct}`);
  // 과거 이벤트 자체가 없으면 결측(보수 꺼짐) — 갱신 실수로 자동 켜짐 방지(군사 권고 7)
  const d = events.judgeEventInputs('2026-12-21', [{ date: '2027-02-01', name: '먼 이벤트' }], bars, {});
  assert.equal(d.event_within_2d, false);
  assert.equal(d.post_event_drop_pct, null);
  assert.equal(d.no_past_event, true);
});

// 군사 심각 2 회귀: counsel 힌트에 signal1을 넣어도 책사단 편승(끝 '}' 벗기고 잇기)이 깨지지 않는다
test('B: counsel 힌트 — signal1 포함 + 책사단 편승 공존(형식 파손 없음)', () => {
  const strategist = require('../src/strategist');
  const plain = strategist.buildInput('counsel', { data: {} });
  assert.match(plain, /"signal1"/, 'signal1 요구 포함');
  assert.match(plain.trim(), /\}\s*$/, '힌트가 }로 끝남');
  const withCouncil = strategist.buildInput('counsel', { data: {}, councilRequested: true });
  assert.match(withCouncil, /"signal1"/, '편승 후에도 signal1 유지');
  assert.match(withCouncil, /council_voices/, '책사단 요구 포함');
  assert.ok(!/\(보수\)\.\s*,/.test(withCouncil), '프로즈 뒤 쉼표 파손 없음');
  // 힌트 줄의 중괄호 짝 확인(출력 형식 섹션만)
  const hintPart = withCouncil.split('[출력 형식]')[1];
  const open = (hintPart.match(/\{/g) || []).length;
  const close = (hintPart.match(/\}/g) || []).length;
  assert.equal(open, close, `중괄호 짝 ${open}/${close}`);
});

test('D: 파일 로드 — 없으면 null(수동 폴백 신호), 형식 불량 행은 거른다', () => {
  const dir = makeTmpDir();
  try {
    assert.equal(events.loadEvents({ eventsPath: path.join(dir, 'none.json') }), null);
    const p = path.join(dir, 'events.json');
    fs.writeFileSync(p, JSON.stringify({ events: [
      { date: '2026-12-23', name: '미 PCE' },
      { date: '12월말', name: '형식불량' },
      { name: '날짜없음' },
    ] }), 'utf8');
    const list = events.loadEvents({ eventsPath: p });
    assert.equal(list.length, 1);
    assert.equal(list[0].name, '미 PCE');
  } finally {
    rm(dir);
  }
});

// ===== E. order_log 읽기 중복 제거 =====
test('E: dedupeOrders — 같은 (계좌·주문번호·방향·상태)만 거르고 2행 패턴·차단 행은 보존', () => {
  const rowsIn = [
    { account_type: 'real', broker_order_no: '0001', side: 'buy', status: 'submitted' },
    { account_type: 'real', broker_order_no: '0001', side: 'buy', status: 'filled' },   // 2행 패턴 — 보존
    { account_type: 'real', broker_order_no: '0001', side: 'buy', status: 'filled' },   // 완전 중복 — 제거
    { account_type: 'real', broker_order_no: null, side: 'buy', status: 'blocked' },    // 차단(번호 없음) — 보존
    { account_type: 'real', broker_order_no: null, side: 'buy', status: 'blocked' },    // 차단 재시도 — 보존
    { account_type: 'paper', broker_order_no: '0001', side: 'buy', status: 'filled' },  // 다른 계좌 — 보존
  ];
  const out = nation.dedupeOrders(rowsIn);
  assert.equal(out.length, 5);
  assert.equal(out.filter((r) => r.status === 'filled' && r.account_type === 'real').length, 1);
  assert.equal(out.filter((r) => r.status === 'blocked').length, 2);
});

// ===== B·통합: 군의 한 호출에 신호 1 편승 =====
// 가짜 KIS(지수·투자자): gunshi.test.js 축약판
function fakeKis() {
  const srv = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      const u = new URL(req.url, 'http://x');
      const reply = (o) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
      if (u.pathname === '/oauth2/tokenP') return reply({ access_token: 'FT', access_token_token_expired: (new Date(Date.now() + 86400000).toISOString().slice(0, 10) + ' 23:59:59') });
      if (u.pathname.endsWith('inquire-investor-daily-by-market')) {
        return reply({ rt_cd: '0', output: [
          { stck_bsop_date: '20261218', frgn_ntby_tr_pbmn: '1200' },
          { stck_bsop_date: '20261217', frgn_ntby_tr_pbmn: '900' },
          { stck_bsop_date: '20261216', frgn_ntby_tr_pbmn: '-500' },
        ] });
      }
      if (u.pathname.endsWith('inquire-daily-indexchartprice')) {
        const code = u.searchParams.get('FID_INPUT_ISCD');
        const base = code === '1001' ? 900 : 5000;
        // 12/1~12/21 일봉, KIS 실응답처럼 '최신 먼저'(어댑터가 reverse — 이벤트 12/18 통과 판정에 12/19 봉 필요)
        const out = Array.from({ length: 21 }, (_, i) => ({
          stck_bsop_date: String(20261221 - i), bstp_nmix_prpr: String(base + 20 - i), acml_vol: '1',
        }));
        return reply({ rt_cd: '0', output2: out });
      }
      reply({ rt_cd: '1', msg1: '?' });
    });
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () =>
    resolve({ url: `http://127.0.0.1:${srv.address().port}`, close: () => new Promise((r) => srv.close(r)) })));
}

// 가짜 claude CLI: counsel 응답에 signal1 포함(mode별)
function writeCli(dir) {
  const p = path.join(dir, 'fake-035.js');
  fs.writeFileSync(p, `
const fs=require('fs');
const mode=process.argv[2];
let input=''; try{input=fs.readFileSync(0,'utf8');}catch(e){}
let d={};
try{const seg=input.split('[신뢰 입력')[1];const s=seg.indexOf('{');const e=seg.indexOf('\\n}');d=JSON.parse(seg.slice(s,e+2));}catch(e){}
const out=(o)=>process.stdout.write(JSON.stringify(o));
if(mode==='s1on') out({
  market_lines:[\`야간선물 \${d.night_future_pct}%\`], today_actions:['관망'],
  signal1:{on:true, rationale:\`나스닥 \${d.signal1_inputs.us_summary.nasdaq}% 하락에도 코스피 \${d.signal1_inputs.kospi_chg1d_pct}% 마감\`},
});
else if(mode==='s1badnum') out({
  market_lines:[\`야간선물 \${d.night_future_pct}%\`], today_actions:['관망'],
  signal1:{on:true, rationale:'코스피 7777 급등'},
});
else if(mode==='s1none') out({ market_lines:[\`야간선물 \${d.night_future_pct}%\`], today_actions:['관망'] });
else out({});
`, 'utf8');
  return p;
}

async function boot035(mode) {
  const dir = makeTmpDir();
  const keysPath = path.join(dir, 'k.enc');
  secret.encryptToFile(JSON.stringify({
    mock: { appkey: 'FA', appsecret: 'FS', account: '12345678' },
    real: { appkey: 'FAR', appsecret: 'FSR', account: '87654321' },
  }), keysPath);
  const kisSrv = await fakeKis();
  const cli = writeCli(dir);
  state.write('reentry_record', { sox_base_low: 8408.59, sox_base_low_date: '2026-11-20' }, { dataDir: dir });
  // Aside 복사값(비교용 — 판정 입력으로는 더 이상 쓰이지 않아야 한다)
  state.write('signal_inputs', { bad_news_resilient: true, signal1_source: 'aside_report' }, { dataDir: dir });
  // overnight 캐시(웹 검색 모사): vix·sox는 비워 FRED·Stooq 보충 경로를 태운다
  fs.mkdirSync(path.join(dir, 'market_cache'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'market_cache', 'overnight_2026-12-21.json'),
    JSON.stringify({ us_summary: { sp500: 0.4, nasdaq: -1.4, sox: null, vix: null }, night_future_pct: 0.5, source: 'websearch' }), 'utf8');
  const fred = await fakeFred(FRED_OBS);
  const stooq = await fakeStooq(SOX_CSV);
  const eventsPath = path.join(dir, 'events.json');
  fs.writeFileSync(eventsPath, JSON.stringify({ events: [
    { date: '2026-12-18', name: '트리플위칭' },
    { date: '2026-12-24', name: '미 PCE' }, // 12/21 기준 2거래일(22·23) 밖 — 잔존 아님
  ] }), 'utf8');
  const opts = {
    dataDir: dir, keysPath,
    baseUrls: { mock: kisSrv.url, real: kisSrv.url }, gapMs: 5,
    naverBase: 'http://127.0.0.1:1',
    now: '2026-12-21T08:31:00+09:00',
    usSources: true, fredApiKey: 'FAKEKEY', fredBase: fred.url, stooqBase: stooq.url,
    eventsPath,
    skipServiceCheck: true,
    coreConfig: { mode: 'off' },
    strategistOpts: {
      dataDir: dir, claudeBin: process.execPath, claudeArgsPrefix: [cli, mode],
      config: { daily_max: 8, breakdown: {}, owner_chat_counts_separately: true },
      today: '2026-12-21',
    },
  };
  return { dir, kisSrv, fred, stooq, opts };
}
async function down035(s) {
  await s.kisSrv.close(); await s.fred.close(); await s.stooq.close(); rm(s.dir);
}

test('B·A·D 통합: 군의 1회 — VIX·SOX 보충, 이벤트 파일 판정, 신호 1 LLM 켜짐(추가 호출 0)', async () => {
  const s = await boot035('s1on');
  try {
    const r = await gunshi.morningCouncil(s.opts);
    const sig = (n) => r.judgment.signals.find((x) => x.no === n);
    // A: 신호 2(VIX 23.55<30)·3(3일 최저 8550.25>기준 8408.59, 종가 8774.86 반등) 켜짐
    assert.equal(sig(2).on, true, `신호2: ${sig(2).basis}`);
    assert.equal(sig(3).on, true, `신호3: ${sig(3).basis}`);
    // C: 신호 4 — 외국인 2일 연속 순매수(+1200·+900) 켜짐(산식 그대로)
    assert.equal(sig(4).on, true, `신호4: ${sig(4).basis}`);
    // D: 신호 5 — 12/18 통과, 다음 거래일 등락 계산(가짜 지수 +0.02% 수준) → 켜짐
    assert.equal(sig(5).on, true, `신호5: ${sig(5).basis}`);
    // B: 신호 1 — LLM 판정 켜짐 + 근거 한 줄
    assert.equal(sig(1).on, true, `신호1: ${sig(1).basis}`);
    assert.match(sig(1).basis, /나스닥/, '근거에 LLM 한 줄');
    // 스냅샷에 출처·Aside 비교값
    const snap = JSON.parse(fs.readFileSync(r.snapshotFile, 'utf8'));
    assert.equal(snap.signal1_source, 'llm');
    assert.equal(snap.signal1_aside, true, 'Aside 복사값은 비교용으로 기록');
    assert.match(JSON.stringify(snap.sources), /fred_vixcls/, 'VIX 출처 표기');
    assert.match(JSON.stringify(snap.sources), /stooq_sox/, 'SOX 출처 표기');
    // 호출 수: counsel 1회뿐(신호 1 편승 — 추가 호출 0)
    const calls = rows(s.dir, 'strategist_log').filter((x) => x.type === 'call');
    assert.equal(calls.length, 1, 'AI 호출 1회');
  } finally {
    await down035(s);
  }
});

test('B: counsel에 signal1 없음·불리언 아님 → 꺼짐(보수) + 사유 기록, Aside 값 복사 안 함', async () => {
  const s = await boot035('s1none');
  try {
    const r = await gunshi.morningCouncil(s.opts);
    const s1 = r.judgment.signals.find((x) => x.no === 1);
    assert.equal(s1.on, false, 'Aside 복사값(true)이 있어도 보수 꺼짐 — 입력으로 쓰지 않는다');
    const snap = JSON.parse(fs.readFileSync(r.snapshotFile, 'utf8'));
    assert.equal(snap.signal1_source, 'conservative_off');
    assert.equal(snap.signal1_aside, true);
    const log = rows(s.dir, 'gunshi_log').filter((x) => x.type === 'signal1_conservative');
    assert.equal(log.length, 1, '보수 처리 사유 기록');
  } finally {
    await down035(s);
  }
});

test('B: signal1 근거의 숫자가 입력과 다르면 꺼짐(보수) + number_mismatch 기록', async () => {
  const s = await boot035('s1badnum');
  try {
    const r = await gunshi.morningCouncil(s.opts);
    assert.equal(r.judgment.signals.find((x) => x.no === 1).on, false);
    const log = rows(s.dir, 'gunshi_log').filter((x) => x.type === 'number_mismatch' && x.feature === 'signal1');
    assert.equal(log.length, 1);
    assert.ok(JSON.stringify(log[0].bad).includes('7777'));
  } finally {
    await down035(s);
  }
});

// 034 C 연계: 미국장 수집이 붙으면 신호 4/6 이상이 실제로 가능 → KODEX 근접 알림 발동 가능
test('A 연계: 보충 수집으로 신호 4개 이상 — 034 근접 알림의 신호등 문턱(4/6)이 실제로 열린다', async () => {
  const s = await boot035('s1on');
  try {
    const r = await gunshi.morningCouncil(s.opts);
    const onN = r.judgment.signals.filter((x) => x.on).length;
    assert.ok(onN >= 4, `켜진 신호 ${onN}/6 ≥ 4 — 근접 알림 발동 가능 상태`);
  } finally {
    await down035(s);
  }
});
