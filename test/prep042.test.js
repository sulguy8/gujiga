'use strict';

// 지령 042 — 분기 회의 자료 자동 생성 + 승인 카드 목록 테스트
//  핵심: 집계만(추정·보간 금지 — 없는 데이터는 '기록 없음'), 수기 검산 1건, 20건 미만 '참고 수준',
//  읽기 전용(운영 장부 무변경), 산출물 2개.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

const state = require('../src/state');
const ledger = require('../src/ledger');

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'gujiga-tst042-'));
}
function rm(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

function seed(dir) {
  // 책사 채점(곽가 3건 중 2 hit — 66.7%), 같은 안건 곽가/여몽 갈림 1건
  const d = path.join(dir, 'council');
  fs.mkdirSync(d, { recursive: true });
  const v = (id, advisor, stance, date, agenda) => JSON.stringify({ id, date, agenda_id: agenda, ticker: '069500', advisor, stance, rationale: 'x', created_at: `${date}T00:00:00Z` });
  const s = (vid, result, rel) => JSON.stringify({ type: 'score', verdict_id: vid, horizon: 5, score_result: result, rel_return: rel, scored_at: '2026-12-18' });
  fs.writeFileSync(path.join(d, 'verdicts.jsonl'), [
    v('g1', '곽가', '출병', '2026-12-01', 'A1'), s('g1', 'hit', 1.2),
    v('g2', '곽가', '관망', '2026-12-02', 'A2'), s('g2', 'hit', -0.5),
    v('g3', '곽가', '출병', '2026-12-03', 'A3'), s('g3', 'miss', -1.1),
    v('y1', '여몽', '관망', '2026-12-03', 'A3'), s('y1', 'hit', -1.1), // 같은 안건 갈림
  ].join('\n') + '\n', 'utf8');
  fs.writeFileSync(path.join(d, 'ranks.json'), JSON.stringify({ '곽가': { label: '종사', total_judged: 3, hit_rate: 66.7, recent10_hit_rate: 66.7 } }), 'utf8');
  // 기준선 원장·스냅샷·flow
  ledger.append('benchmark', { id: 'b1', date: '2026-12-01', kodex_close: 80000, source: 'krx_official', missing: false, real_units: 6.25, real_value: 500000, real_invested: 500000, nations: {}, created_at: '2026-12-01T00:00:00Z' }, { dataDir: dir });
  ledger.append('benchmark', { id: 'b2', date: '2026-12-22', kodex_close: 84000, source: 'krx_official', missing: false, real_units: 6.25, real_value: 525000, real_invested: 500000, nations: {}, created_at: '2026-12-22T00:00:00Z' }, { dataDir: dir });
  ledger.append('daily_account_snapshot', { snapshot_date: '2026-12-01', account_type: 'real', start_total_eval: 500000, start_cash: 500000, created_at: '2026-11-30T23:30:00Z' }, { dataDir: dir });
  ledger.append('daily_account_snapshot', { snapshot_date: '2026-12-22', account_type: 'real', start_total_eval: 512099, start_cash: 429689, created_at: '2026-12-21T23:30:00Z' }, { dataDir: dir });
  state.write('benchmark_flows', { items: [{ date: '2026-12-15', account: 'real', amount: -200000 }, { date: '2026-12-21', account: 'real', amount: 200000 }] }, { dataDir: dir });
  // 스냅샷 단계 전환(1차 발동 1회)
  const sd = path.join(dir, 'market_snapshot');
  fs.mkdirSync(sd, { recursive: true });
  const snap = (date, stage) => fs.writeFileSync(path.join(sd, `${date}.json`), JSON.stringify({ snapshot_date: date, weather: 'defense', stage, signals: [], sources: {}, missing: [] }), 'utf8');
  snap('2026-12-01', 'wait');
  snap('2026-12-02', 's1');
  snap('2026-12-03', 's1');
}

function run(dir, outDir, args) {
  return cp.spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'quarter-report.js'), ...(args || [])], {
    encoding: 'utf8',
    env: Object.assign({}, process.env, { GUJIGA_DATA_DIR: dir, GUJIGA_REPORT_DIR: outDir }),
  });
}

test('지령 042: 분기 자료 생성 — 수기 검산·참고 수준 표기·기록 없음 원칙·산출물 2개', () => {
  const dir = makeTmpDir();
  const out = makeTmpDir();
  try {
    seed(dir);
    const before = JSON.stringify(fs.readdirSync(path.join(dir, 'council')));
    const r = run(dir, out, ['2026-11-24', '2026-12-23']);
    assert.equal(r.status, 0, r.stderr);
    const f1 = path.join(out, '분기자료-20261223.md');
    const f2 = path.join(out, '승인카드-목록.md');
    assert.ok(fs.existsSync(f1) && fs.existsSync(f2), '산출물 2개');
    const md = fs.readFileSync(f1, 'utf8');
    // 안건 1 수기 검산: 곽가 3건 2적중 66.7%, 20건 미만 '참고 수준'
    assert.match(md, /곽가\(눌림\) \| 3 \(참고 수준 — 20건 미만\) \| 2 \| 66\.7%/);
    // 갈린 날 1건(A3: 곽가 출병 miss vs 여몽 관망 hit)
    assert.match(md, /곽가 출병\(miss\) \| 여몽 관망\(hit\)/);
    // 안건 2: 순투입 기록 그대로
    assert.match(md, /2026-12-15 -200,000 · 2026-12-21 \+200,000/);
    // 안건 3: 1차 발동 1회(12/2 wait→s1)
    assert.match(md, /2026-12-02\(1차\)/);
    // 추정 금지: 데이터 없는 곳 '기록 없음'
    assert.match(md, /기록 없음/);
    assert.ok(!/undefined|NaN/.test(md), 'undefined·NaN 0');
    // 읽기 전용: 운영 장부(council 폴더) 무변경 + growth_ledger 미생성
    assert.equal(JSON.stringify(fs.readdirSync(path.join(dir, 'council'))), before);
    assert.ok(!fs.existsSync(path.join(dir, 'ledger', 'growth_ledger')), '집계가 장부를 만들지 않는다');
  } finally {
    rm(dir); rm(out);
  }
});

test('지령 042: 승인 카드 목록 — 표 형식·승인 명령·승인 실행 없음', () => {
  const dir = makeTmpDir();
  const out = makeTmpDir();
  try {
    seed(dir);
    const r = run(dir, out, ['2026-11-24', '2026-12-23']);
    assert.equal(r.status, 0, r.stderr);
    const md = fs.readFileSync(path.join(out, '승인카드-목록.md'), 'utf8');
    // .octet 존재 환경(개발 PC)이면 표(+대기 있으면 명령), 없으면 안내문 — 전부 허용하되 형식 검증.
    // 대기 0건도 정상 상태다(군주가 일괄 승인한 뒤 — 12/23 실제 발생).
    if (md.includes('OCTET 문서 폴더 없음')) {
      assert.match(md, /읽을 수 없음/);
    } else {
      assert.match(md, /\| 카드 \| 상태 \|/);
      assert.match(md, /승인 실행은 군주만/);
      if (md.includes('대기 카드 없음')) {
        assert.match(md, /합계: 0건/);
      } else {
        assert.match(md, /`octet approve /, '복사용 명령');
      }
    }
    // 승인 자체는 하지 않는다 — 스크립트 소스에 approve 실행 호출 0(표면)
    const src = fs.readFileSync(path.join(__dirname, '..', 'bin', 'quarter-report.js'), 'utf8');
    assert.ok(!/execFileSync|execSync|spawnSync|spawn\(/.test(src), '외부 명령 실행 0(승인 포함)');
  } finally {
    rm(dir); rm(out);
  }
});
