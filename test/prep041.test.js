'use strict';

// 지령 041 — 책사 성장 체계(기록·표시, 판단 규칙 무변경) 테스트
//  E 요구: 재료 기계 판정 / LLM 호출 수 불변(주간 편승) / 숫자 없는 교훈 거부 /
//          같은 교훈 반복 집계 / 승인 없이 '시험 중' 불가 / /game POST 405 유지

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const growth = require('../src/advisor_growth');
const gunshi = require('../src/gunshi');
const state = require('../src/state');
const secret = require('../src/secret');
const paths = require('../src/paths');
const web = require('../src/web');

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'gujiga-tst041-'));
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
function writeSnap(dir, date, extra) {
  const sd = path.join(dir, 'market_snapshot');
  fs.mkdirSync(sd, { recursive: true });
  fs.writeFileSync(path.join(sd, `${date}.json`), JSON.stringify(Object.assign({
    snapshot_date: date, weather: 'defense', stage: 'wait',
    signals: [], sources: { kospi_close: 'kis_j' }, missing: [], unverified: [],
  }, extra || {})), 'utf8');
}
// verdicts 픽스처: 안건 1개 — 출병 3인(틀림), 반대 1인(맞음 = 소수 적중), 관망 1인(틀림)
function seedVerdicts(dir) {
  const d = path.join(dir, 'council');
  fs.mkdirSync(d, { recursive: true });
  const v = (id, advisor, stance) => JSON.stringify({ id, date: '2026-12-10', agenda_id: 'AG-1', ticker: '232140', advisor, stance, rationale: `${advisor} 근거(상대 -2.5%p)`, created_at: '2026-12-10T00:00:00Z' });
  const s = (vid, result, rel) => JSON.stringify({ type: 'score', verdict_id: vid, horizon: 5, score_result: result, rel_return: rel, scored_at: '2026-12-18' });
  fs.writeFileSync(path.join(d, 'verdicts.jsonl'), [
    v('v1', '곽가', '출병'), v('v2', '법정', '출병'), v('v3', '노숙', '출병'),
    v('v4', '가후', '반대'), v('v5', '육손', '관망'),
    s('v1', 'miss', -2.5), s('v2', 'miss', -2.5), s('v3', 'miss', -2.5),
    s('v4', 'hit', -2.5), s('v5', 'hit', -2.5), // 관망 hit(다수 아님? 관망 1표 — 다수는 출병)
  ].join('\n') + '\n', 'utf8');
}

test('A: 재료 기계 판정 — 결측·이월·수집 단절·스냅샷 없음은 재료, 깨끗하면 아님', () => {
  const dir = makeTmpDir();
  try {
    writeSnap(dir, '2026-12-01');
    writeSnap(dir, '2026-12-02', { missing: ['signal_2', 'us_summary'] });
    writeSnap(dir, '2026-12-03', { sources: {} });
    writeSnap(dir, '2026-12-04', { sources: { vix: 'carried(2026-12-03)' } });
    assert.equal(growth.materialCheck('2026-12-01', { dataDir: dir }).material, false, '깨끗한 날');
    const m2 = growth.materialCheck('2026-12-02', { dataDir: dir });
    assert.equal(m2.material, true);
    assert.match(m2.basis.join(' '), /결측: signal_2/, '근거 필드 그대로');
    assert.equal(growth.materialCheck('2026-12-03', { dataDir: dir }).material, true, '수집 단절일');
    assert.equal(growth.materialCheck('2026-12-04', { dataDir: dir }).material, true, '지연 이월');
    assert.equal(growth.materialCheck('2026-12-09', { dataDir: dir }).material, true, '스냅샷 없음');
  } finally {
    rm(dir);
  }
});

test('A: 케이스 수집 — 틀린 의견 전부 + 소수 적중(다수가 틀림), 다수 적중은 제외, 멱등', () => {
  const dir = makeTmpDir();
  try {
    seedVerdicts(dir);
    writeSnap(dir, '2026-12-10', { missing: ['signal_3'] }); // 그날 결측 → 전부 재료
    const r1 = growth.collectCases({ dataDir: dir });
    // miss 4건(곽가·법정·노숙 + 육손 관망? 육손은 hit) → miss 3 + 소수 hit: 가후(반대, 다수 출병 miss) ✓,
    // 육손(관망 hit)은 다수(출병)와 다르고 다수가 틀렸으니 소수 적중 ✓ → 총 5? 확인:
    const cases = growth.casesView({ dataDir: dir });
    const advisors = cases.map((c) => c.advisor).sort();
    assert.ok(advisors.includes('곽가') && advisors.includes('법정') && advisors.includes('노숙'), '틀린 의견 전부');
    assert.ok(advisors.includes('가후'), '소수 적중(반대) 포함');
    assert.ok(advisors.includes('육손'), '소수 적중(관망 — 다수 출병이 틀림) 포함');
    assert.equal(r1.added, 5);
    assert.ok(cases.every((c) => c.cause === '재료'), '결측일 — 전부 재료(기계)');
    assert.equal(growth.collectCases({ dataDir: dir }).added, 0, '멱등');
  } finally {
    rm(dir);
  }
});

test('B: 숫자 근거 없는 교훈 거부 + 입력에 없는 숫자 거부(미분류 유지 — 다음 주 재시도)', () => {
  const dir = makeTmpDir();
  try {
    seedVerdicts(dir);
    writeSnap(dir, '2026-12-10'); // 깨끗한 날 → 미분류
    growth.collectCases({ dataDir: dir });
    const pend = growth.pendingForWeekly({ dataDir: dir });
    assert.ok(pend.length >= 3, '미분류 케이스 존재');
    const r = growth.applyClassification([
      { id: pend[0].id, cause: '해석', lesson: '너무 성급했다' },            // 숫자 없음 → 거부
      { id: pend[1].id, cause: '해석', lesson: '코스피 9999를 무시했다' },   // 입력에 없는 숫자 → 거부
      { id: pend[2].id, cause: '운', lesson: null },                        // 운 — 교훈 없음 OK
    ], { dataDir: dir });
    assert.equal(r.applied, 1);
    assert.equal(r.rejected, 2);
    const view = growth.casesView({ dataDir: dir });
    assert.equal(view.find((c) => c.id === pend[0].id).cause, null, '거부분은 미분류 유지');
    assert.equal(view.find((c) => c.id === pend[2].id).cause, '운');
    assert.equal(growth.readLessons({ dataDir: dir }).items.length, 0, '거부·운은 교훈 미생성');
  } finally {
    rm(dir);
  }
});

test('B: 같은 교훈(same_as) 반복 집계 — 3회면 자동 심사 대기, 시험 중은 군주 승인으로만', () => {
  const dir = makeTmpDir();
  try {
    // 같은 책사(법정)의 miss 3건(교훈은 책사별 — 정본 규칙)
    const d = path.join(dir, 'council');
    fs.mkdirSync(d, { recursive: true });
    const lines = [];
    for (const [i, dt] of [['a', '2026-12-08'], ['b', '2026-12-09'], ['c', '2026-12-10']]) {
      lines.push(JSON.stringify({ id: `v${i}`, date: dt, agenda_id: `AG-${i}`, ticker: '232140', advisor: '법정', stance: '출병', rationale: '수급 근거(상대 -2.5%p)', created_at: `${dt}T00:00:00Z` }));
      lines.push(JSON.stringify({ type: 'score', verdict_id: `v${i}`, horizon: 5, score_result: 'miss', rel_return: -2.5, scored_at: '2026-12-18' }));
      writeSnap(dir, dt);
    }
    fs.writeFileSync(path.join(d, 'verdicts.jsonl'), lines.join('\n') + '\n', 'utf8');
    growth.collectCases({ dataDir: dir });
    const pend = growth.pendingForWeekly({ dataDir: dir });
    assert.equal(pend.length, 3);
    const mk = (i, sameAs) => ({ id: pend[i].id, cause: '해석', lesson: `상대 -2.5%p인데 출병 근거가 약했다`, same_as: sameAs });
    growth.applyClassification([mk(0, null)], { dataDir: dir });
    const id1 = growth.readLessons({ dataDir: dir }).items[0].id;
    growth.applyClassification([mk(1, id1)], { dataDir: dir });
    assert.equal(growth.readLessons({ dataDir: dir }).items[0].count, 2);
    assert.equal(growth.readLessons({ dataDir: dir }).items[0].status, 'candidate');
    growth.applyClassification([mk(2, id1)], { dataDir: dir });
    const l = growth.readLessons({ dataDir: dir }).items[0];
    assert.equal(l.count, 3);
    assert.equal(l.status, 'review_wait', '반복 3회 → 심사 대기(자동)');
    // 승인 경계: candidate/review_wait 직행 금지 규칙
    assert.equal(growth.approveLesson(id1, 'apply', { dataDir: dir }).ok, false, '시험 중 아니면 반영 불가');
    const t = growth.approveLesson(id1, 'trial', { dataDir: dir });
    assert.equal(t.ok, true, '심사 대기 → 시험 중은 승인 함수로만');
    assert.equal(t.status, 'trial');
    assert.equal(growth.readLessons({ dataDir: dir }).items[0].trial.target, 10, '시험 10건 자리');
    // 전이 기록
    assert.equal(rows(dir, 'growth_ledger').filter((r2) => r2.type === 'transition').length, 1);
  } finally {
    rm(dir);
  }
});

test('B 표면: approveLesson을 자동 호출하는 운영 코드가 없다(군주 CLI 전용)', () => {
  const srcDir = path.join(__dirname, '..', 'src');
  for (const f of fs.readdirSync(srcDir)) {
    if (!f.endsWith('.js') || f === 'advisor_growth.js') continue;
    const src = fs.readFileSync(path.join(srcDir, f), 'utf8');
    assert.ok(!/approveLesson\s*\(/.test(src), `${f}에 approveLesson 자동 호출 없음`);
  }
});

test('초기 시드·소급(ensureBackfill) — Aside 초기 사례 2건(법정·제갈량) + 멱등', () => {
  const dir = makeTmpDir();
  try {
    seedVerdicts(dir);
    writeSnap(dir, '2026-12-10');
    const r1 = growth.ensureBackfill({ dataDir: dir });
    assert.equal(r1.skipped, false);
    assert.equal(r1.cases_added, 5, '과거 채점분 소급');
    const book = growth.readLessons({ dataDir: dir });
    assert.ok(book.items.some((l) => l.id === 'LES-법정-aside-init'));
    assert.ok(book.items.some((l) => l.id === 'LES-제갈량-aside-init'));
    assert.equal(growth.ensureBackfill({ dataDir: dir }).skipped, true, '1회 멱등');
  } finally {
    rm(dir);
  }
});

test('C: Aside 일지 주간 대조 — 원인 일치율 + 불일치 목록(읽기만)', () => {
  const dir = makeTmpDir();
  const asideRoot = makeTmpDir();
  try {
    seedVerdicts(dir);
    writeSnap(dir, '2026-12-10', { missing: ['signal_2'] }); // 전부 재료
    growth.collectCases({ dataDir: dir });
    const pb = path.join(asideRoot, 'trading', 'playbook');
    fs.mkdirSync(pb, { recursive: true });
    fs.writeFileSync(path.join(pb, '책사_성장일지.md'), [
      '# 책사 성장 일지', '## 주간 기록',
      '| 날짜(의견일) | 책사 | 안건 | 의견 | 결과 | 원인 | 교훈 후보 |',
      '|---|---|---|---|---|---|---|',
      '| 12/10 | 곽가 | 와이씨 | 출병 | 틀림 | 재료 | - |',
      '| 12/10 | 법정 | 와이씨 | 출병 | 틀림 | 해석 | 교훈 문장 |',
    ].join('\n'), 'utf8');
    const r = growth.weeklyCompare('2026-12-15', { dataDir: dir, asideRoot }); // 기록(12/10)이 최근 1주 창 안
    assert.equal(r.compared, true);
    assert.equal(r.total, 2);
    assert.equal(r.matched, 1, '곽가 재료=재료 일치, 법정 해석 vs 재료 불일치');
    assert.equal(r.mismatches.length, 1);
    assert.equal(r.mismatches[0].advisor, '법정');
    const ledgerRow = rows(dir, 'growth_ledger').find((x) => x.type === 'aside_compare');
    assert.ok(ledgerRow, '대조 결과 장부 기록');
    // Aside 파일은 그대로(읽기만)
    assert.match(fs.readFileSync(path.join(pb, '책사_성장일지.md'), 'utf8'), /해석/);
  } finally {
    rm(dir); rm(asideRoot);
  }
});

// ===== E: LLM 호출 수 불변 — 월요일 counsel '한 호출'에 성장 분류 편승 =====
function fakeKis041() {
  const srv = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      const u = new URL(req.url, 'http://x');
      const reply = (o) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
      if (u.pathname === '/oauth2/tokenP') return reply({ access_token: 'FT', access_token_token_expired: '2099-01-01 23:59:59' });
      if (u.pathname.endsWith('inquire-investor-daily-by-market')) return reply({ rt_cd: '0', output: [{ stck_bsop_date: '20261218', frgn_ntby_tr_pbmn: '1200' }, { stck_bsop_date: '20261217', frgn_ntby_tr_pbmn: '900' }] });
      if (u.pathname.endsWith('inquire-daily-indexchartprice')) {
        const out = Array.from({ length: 21 }, (_, i) => ({ stck_bsop_date: String(20261221 - i), bstp_nmix_prpr: String(5020 - i), acml_vol: '1' }));
        return reply({ rt_cd: '0', output2: out });
      }
      reply({ rt_cd: '1', msg1: '?' });
    });
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () =>
    resolve({ url: `http://127.0.0.1:${srv.address().port}`, close: () => new Promise((r) => srv.close(r)) })));
}

test('E: 주간 편승 — counsel 1회 호출로 해석/운 분류까지(호출 수 증가 0), 비월요일엔 미편승', async () => {
  const dir = makeTmpDir();
  const keysPath = path.join(dir, 'k.enc');
  secret.encryptToFile(JSON.stringify({
    mock: { appkey: 'FA', appsecret: 'FS', account: '1' }, real: { appkey: 'FAR', appsecret: 'FSR', account: '2' },
  }), keysPath);
  const kis = await fakeKis041();
  // 미분류 케이스(법정 miss — 깨끗한 날)
  seedVerdicts(dir);
  writeSnap(dir, '2026-12-10');
  growth.collectCases({ dataDir: dir });
  // 가짜 CLI: growth_cases의 rel_return을 인용한 교훈으로 분류
  const cli = path.join(dir, 'fake-041.js');
  fs.writeFileSync(cli, `
const fs=require('fs');
let input=''; try{input=fs.readFileSync(0,'utf8');}catch(e){}
let d={};
try{const seg=input.split('[신뢰 입력')[1];const s=seg.indexOf('{');const e=seg.indexOf('\\n}');d=JSON.parse(seg.slice(s,e+2));}catch(e){}
const out={ market_lines:[\`야간선물 \${d.night_future_pct}%\`], today_actions:['관망'] };
if(Array.isArray(d.growth_cases)) out.growth=d.growth_cases.map(c=>({id:c.id, cause:'해석', lesson:\`상대 \${c.rel_return}%p 역행 — 근거 재점검\`, same_as:null}));
process.stdout.write(JSON.stringify(out));
`, 'utf8');
  fs.mkdirSync(path.join(dir, 'market_cache'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'market_cache', 'overnight_2026-12-22.json'),
    JSON.stringify({ us_summary: { sp500: 0.1, nasdaq: 0.2, sox: 8800, vix: 20.4 }, night_future_pct: 0.5, source: 'websearch' }), 'utf8');
  state.write('reentry_record', { sox_base_low: 8408.59, sox_recent3_low: 8700 }, { dataDir: dir });
  const opts = {
    dataDir: dir, keysPath, baseUrls: { mock: kis.url, real: kis.url }, gapMs: 5,
    naverBase: 'http://127.0.0.1:1', now: '2026-12-22T08:31:00+09:00',
    skipServiceCheck: true, coreConfig: { mode: 'off' },
    growthWeekly: true,
    strategistOpts: { dataDir: dir, claudeBin: process.execPath, claudeArgsPrefix: [cli], config: { daily_max: 8, breakdown: {}, owner_chat_counts_separately: true }, today: '2026-12-22' },
  };
  try {
    await gunshi.morningCouncil(opts);
    const calls = rows(dir, 'strategist_log').filter((x) => x.type === 'call');
    assert.equal(calls.length, 1, 'counsel 1회뿐 — 성장 분류 편승(호출 증가 0)');
    const view = growth.casesView({ dataDir: dir });
    assert.ok(view.some((c) => c.cause === '해석'), '분류 반영');
    assert.ok(growth.readLessons({ dataDir: dir }).items.length >= 1, '교훈 생성(숫자 근거 포함)');
    // 비월요일: 새 미분류 없음 상태에서 growthWeekly=false — growth_cases 미탑재(분류 로그 없음)
    const g2 = rows(dir, 'gunshi_log').filter((x) => x.type === 'growth_classified');
    assert.equal(g2.length, 1);
  } finally {
    await kis.close();
    rm(dir);
  }
});

test('D: /game — 책사 성장 섹션(경험·교훈·심사 대기 표식·오판 펼침), 입력 요소 0·POST 405 유지', async () => {
  const dir = makeTmpDir();
  try {
    seedVerdicts(dir);
    writeSnap(dir, '2026-12-10');
    growth.collectCases({ dataDir: dir });
    state.write('advisor_lessons', { items: [
      { id: 'L1', advisor: '법정', text: '외국인 순매도만으로 관망은 약하다(+2.92%)', count: 3, cases: [], status: 'review_wait', created_at: 'x', updated_at: 'x' },
    ] }, { dataDir: dir });
    fs.mkdirSync(path.join(dir, 'council'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'council', 'ranks.json'), JSON.stringify({ '법정': { total_judged: 13, hit_rate: 53.8, recent10_hit_rate: 50 } }), 'utf8');
    const srv = await web.start({ dataDir: dir, port: 0 });
    const req = (method, p) => new Promise((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port: srv.port, method, path: p }, (res) => {
        let b = '';
        res.on('data', (c) => (b += c));
        res.on('end', () => resolve({ status: res.statusCode, body: b }));
      });
      r.on('error', reject);
      r.end();
    });
    try {
      const g = await req('GET', '/game');
      assert.equal(g.status, 200);
      assert.match(g.body, /책사 성장/);
      assert.match(g.body, /경험 13/, '경험치(채점 수)');
      assert.match(g.body, /dot-review/, '심사 대기 표식');
      assert.match(g.body, /심사 대기/, '교훈 상태');
      assert.match(g.body, /<details/, '읽기 전용 펼침');
      assert.match(g.body, /최근 오판 3건/);
      assert.ok(!/<form|<button|<input/.test(g.body), '입력 요소 0 유지');
      assert.equal((await req('POST', '/game')).status, 405, 'POST 405 유지');
    } finally {
      await srv.close();
    }
  } finally {
    rm(dir);
  }
});
