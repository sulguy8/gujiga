'use strict';

// 장송용 DART 공시 수집 (TSK-029 본설계 — 지령 017 단계 1)
// 실행: node --test — 실서버 0(가짜 DART http 서버). 키 없으면 수집 생략('정보 없음' 유지).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const zlib = require('node:zlib');

const dart = require('../src/dart');
const state = require('../src/state');

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'gujiga-dart-'));
}
function rm(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

// 최소 zip(단일 파일, deflate) 수제작 — DART corpCode.xml 응답 형태
function makeZip(filename, content) {
  const data = zlib.deflateRawSync(Buffer.from(content, 'utf8'));
  const name = Buffer.from(filename, 'utf8');
  const header = Buffer.alloc(30);
  header.writeUInt32LE(0x04034b50, 0); // local file header signature
  header.writeUInt16LE(20, 4); // version
  header.writeUInt16LE(0, 6); // flags (사이즈 명시형)
  header.writeUInt16LE(8, 8); // compression = deflate
  header.writeUInt32LE(0, 10); // time/date
  header.writeUInt32LE(0, 14); // crc(파서는 검증 안 함)
  header.writeUInt32LE(data.length, 18); // compressed size
  header.writeUInt32LE(Buffer.byteLength(content), 22); // uncompressed size
  header.writeUInt16LE(name.length, 26);
  header.writeUInt16LE(0, 28); // extra len
  return Buffer.concat([header, name, data]);
}

const CORP_XML = `<?xml version="1.0" encoding="UTF-8"?>
<result>
  <list><corp_code>00126380</corp_code><corp_name>삼성전자</corp_name><stock_code>005930</stock_code></list>
  <list><corp_code>00164779</corp_code><corp_name>SK하이닉스</corp_name><stock_code>000660</stock_code></list>
  <list><corp_code>00999999</corp_code><corp_name>비상장사</corp_name><stock_code> </stock_code></list>
</result>`;

function fakeDart(listByCorp) {
  const received = [];
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    received.push({ path: u.pathname, query: Object.fromEntries(u.searchParams) });
    if (u.pathname === '/api/corpCode.xml') {
      res.writeHead(200, { 'Content-Type': 'application/zip' });
      return res.end(makeZip('CORPCODE.xml', CORP_XML));
    }
    if (u.pathname === '/api/list.json') {
      const corp = u.searchParams.get('corp_code');
      const rows = (listByCorp && listByCorp[corp]) || [];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(rows.length > 0
        ? { status: '000', list: rows }
        : { status: '013', message: '조회된 데이타가 없습니다.' }));
    }
    res.writeHead(404); res.end();
  });
  return new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => resolve({
      url: `http://127.0.0.1:${srv.address().port}`, received,
      close: () => new Promise((r) => srv.close(r)),
    }));
  });
}

// ===== zip 해제·corp_code 매핑 =====
test('corpCode.xml zip 해제·종목코드 매핑 — 비상장(stock_code 공백) 제외', async () => {
  const dir = makeTmpDir();
  const srv = await fakeDart({});
  try {
    const map = await dart.loadCorpCodes({ dataDir: dir, dartApiKey: 'FAKE-KEY', dartBase: srv.url });
    assert.equal(map['005930'], '00126380');
    assert.equal(map['000660'], '00164779');
    assert.ok(!Object.values(map).includes('00999999'), '비상장 제외');
    // 캐시: 재호출 시 다시 다운로드하지 않음
    const n = srv.received.filter((r) => r.path === '/api/corpCode.xml').length;
    await dart.loadCorpCodes({ dataDir: dir, dartApiKey: 'FAKE-KEY', dartBase: srv.url });
    assert.equal(srv.received.filter((r) => r.path === '/api/corpCode.xml').length, n, '캐시 사용');
  } finally { await srv.close(); rm(dir); }
});

// ===== 공시 분류 =====
test('공시 분류: 공급계약·증자/CB·보호예수·실적·기타', () => {
  assert.equal(dart.classify('단일판매ㆍ공급계약체결'), 'supply_contract');
  assert.equal(dart.classify('주요사항보고서(유상증자결정)'), 'capital_change');
  assert.equal(dart.classify('전환사채권발행결정'), 'capital_change');
  assert.equal(dart.classify('의무보유사항등에관한신고서'), 'lockup');
  assert.equal(dart.classify('연결재무제표기준영업(잠정)실적(공정공시)'), 'earnings');
  assert.equal(dart.classify('분기보고서 (2026.09)'), 'earnings');
  assert.equal(dart.classify('임원ㆍ주요주주특정증권등소유상황보고서'), 'other');
});

// ===== 일일 수집: 멱등·저장·키 없으면 생략 =====
test('collectDaily: 종목별 최근 공시 수집 → state 저장·분류, 당일 멱등, 키 없으면 skipped', async () => {
  const dir = makeTmpDir();
  const srv = await fakeDart({
    '00126380': [
      { corp_code: '00126380', stock_code: '005930', report_nm: '단일판매ㆍ공급계약체결', rcept_no: 'R1', rcept_dt: '20261127' },
      { corp_code: '00126380', stock_code: '005930', report_nm: '전환사채권발행결정', rcept_no: 'R2', rcept_dt: '20261128' },
    ],
  });
  try {
    const out = await dart.collectDaily(['005930', '000660'], {
      dataDir: dir, now: '2026-11-30T08:25:00+09:00', dartApiKey: 'FAKE-KEY', dartBase: srv.url, dartDays: 14,
    });
    assert.equal(out.ok, true);
    assert.equal(out.items.length, 2, '삼성전자 2건·하이닉스 0건');
    const saved = state.read('dart_disclosures', { dataDir: dir });
    assert.equal(saved.date, '2026-11-30');
    assert.ok(saved.items.some((i) => i.stock === '005930' && i.kind === 'supply_contract'));
    assert.ok(saved.items.some((i) => i.kind === 'capital_change'));
    // 멱등: 같은 날 재호출 → API 재호출 없음
    const n = srv.received.filter((r) => r.path === '/api/list.json').length;
    const out2 = await dart.collectDaily(['005930'], { dataDir: dir, now: '2026-11-30T08:26:00+09:00', dartApiKey: 'FAKE-KEY', dartBase: srv.url });
    assert.equal(out2.cached, true);
    assert.equal(srv.received.filter((r) => r.path === '/api/list.json').length, n, '당일 1회');
    // 키 없음 → skipped(오류 아님 — '정보 없음' 유지 경로)
    const dir2 = makeTmpDir();
    const out3 = await dart.collectDaily(['005930'], { dataDir: dir2, now: '2026-11-30T08:25:00+09:00', dartBase: srv.url });
    assert.equal(out3.skipped, 'no_key');
    rm(dir2);
  } finally { await srv.close(); rm(dir); }
});

// ===== 안건 주입: disclosuresFor·supplyFlags =====
test('disclosuresFor: 당일 수집분에서 종목 공시 — supplyFlags는 CB·보호예수를 서서 입력으로', () => {
  const dir = makeTmpDir();
  try {
    state.write('dart_disclosures', {
      date: '2026-11-30',
      items: [
        { stock: '005930', kind: 'capital_change', title: '전환사채권발행결정', date: '20261128' },
        { stock: '005930', kind: 'supply_contract', title: '공급계약', date: '20261127' },
        { stock: '000660', kind: 'lockup', title: '의무보유', date: '20261128' },
      ],
    }, { dataDir: dir });
    const d = dart.disclosuresFor('005930', { dataDir: dir });
    assert.equal(d.length, 2);
    const f1 = dart.supplyFlags('005930', { dataDir: dir });
    assert.equal(f1.cbOverhang, true, 'CB 발행 → 서서 cbOverhang');
    assert.equal(f1.lockupRelease, false);
    const f2 = dart.supplyFlags('000660', { dataDir: dir });
    assert.equal(f2.lockupRelease, true, '의무보유 공시 → lockupRelease');
    // 수집 없음 → null(입력 자체가 없음 — '확인 필요' 유지)
    assert.equal(dart.disclosuresFor('035720', { dataDir: dir }).length, 0);
    assert.equal(dart.supplyFlags('035720', { dataDir: makeTmpDir() }), null, '수집 전엔 null');
  } finally { rm(dir); }
});

// ===== API 오류 안전: 서버 죽음 → ok:false, 기존 저장 보존 =====
test('수집 실패(서버 불가) → ok:false·기존 수집분 보존', async () => {
  const dir = makeTmpDir();
  try {
    state.write('dart_disclosures', { date: '2026-11-27', items: [{ stock: '005930', kind: 'earnings' }] }, { dataDir: dir });
    const out = await dart.collectDaily(['005930'], {
      dataDir: dir, now: '2026-11-30T08:25:00+09:00', dartApiKey: 'FAKE-KEY', dartBase: 'http://127.0.0.1:1',
    });
    assert.equal(out.ok, false);
    const saved = state.read('dart_disclosures', { dataDir: dir });
    assert.equal(saved.date, '2026-11-27', '실패 시 기존 보존');
  } finally { rm(dir); }
});

// ===== 배선: 안건 주입 → 장송 AI 경유(dartEnabled)·서서 supply 자동 채움 =====
test('배선: 수집분이 있으면 안건 inputs에 disclosures·supply 주입, runCouncil 장송 AI 경유', async () => {
  const dir = makeTmpDir();
  try {
    state.write('dart_disclosures', {
      date: '2026-11-30',
      items: [{ stock: '005930', kind: 'capital_change', title: '전환사채권발행결정', date: '20261128', rcept_no: 'R2' }],
    }, { dataDir: dir });
    const council = require('../src/council');
    const agenda = {
      id: 'AG-1', date: '2026-11-30', ticker: '005930', name: '삼성전자', agenda_type: 'entry',
      inputs: { disclosures: dart.disclosuresFor('005930', { dataDir: dir }), supply: dart.supplyFlags('005930', { dataDir: dir }) },
    };
    assert.equal(agenda.inputs.supply.cbOverhang, true, 'CB → 서서 입력');
    const voices = JSON.stringify([
      { agenda_id: 'AG-1', advisor: '노숙', stance: '관망', confidence: 2, rationale: 'x' },
      { agenda_id: 'AG-1', advisor: '순욱', stance: '관망', confidence: 2, rationale: 'x' },
      { agenda_id: 'AG-1', advisor: '육손', stance: '관망', confidence: 2, rationale: 'x' },
      { agenda_id: 'AG-1', advisor: '장송', stance: '반대', confidence: 3, rationale: 'CB 발행 물량 부담' },
    ]);
    await council.runCouncil([agenda], { dataDir: dir, dartEnabled: true, aiCall: () => voices });
    const rows = council.readVerdicts({ dataDir: dir }).filter((r) => !r.type);
    const jang = rows.find((r) => r.advisor === '장송');
    assert.equal(jang.source, 'ai', '장송 AI 경유(폴백 아님)');
    assert.equal(jang.stance, '반대');
    const seosu = rows.find((r) => r.advisor === '서서');
    assert.ok(/전환사채|CB/.test(seosu.rationale) || seosu.stance === '관망', '서서가 supply 입력으로 판정');
  } finally { rm(dir); }
});

// ===== 군사 지적 반영(2026-11-30): 실패를 성공으로 찍지 않기·신규 상장 매핑 =====
test('비정상 status(미등록 키 010) → ok:false·당일 성공 도장 금지·기존 보존', async () => {
  const dir = makeTmpDir();
  const srv = await (async () => {
    const received = [];
    const s = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://x');
      received.push({ path: u.pathname });
      if (u.pathname === '/api/corpCode.xml') {
        res.writeHead(200, { 'Content-Type': 'application/zip' });
        return res.end(makeZip('CORPCODE.xml', CORP_XML));
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: '010', message: '등록되지 않은 키입니다.' }));
    });
    return new Promise((resolve) => s.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${s.address().port}`, received, close: () => new Promise((r) => s.close(r)) })));
  })();
  try {
    state.write('dart_disclosures', { date: '2026-11-27', items: [] }, { dataDir: dir });
    const out = await dart.collectDaily(['005930'], { dataDir: dir, now: '2026-11-30T08:25:00+09:00', dartApiKey: 'BAD-KEY', dartBase: srv.url });
    assert.equal(out.ok, false, '빈 수집을 성공으로 찍지 않음');
    assert.match(out.error, /010/, '사유에 status');
    assert.equal(state.read('dart_disclosures', { dataDir: dir }).date, '2026-11-27', '기존 보존 — 다음 틱 재시도 가능');
  } finally { await srv.close(); rm(dir); }
});

test('미매핑 종목(신규 상장) → corp_code 1회 재다운로드 후 재조회', async () => {
  const dir = makeTmpDir();
  try {
    // 낡은 캐시(하이닉스 없음)를 미리 심음
    fs.mkdirSync(path.join(dir, 'dart'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'dart', 'corp_codes.json'), JSON.stringify({ '005930': '00126380' }), 'utf8');
    const srv = await fakeDart({ '00164779': [{ corp_code: '00164779', stock_code: '000660', report_nm: '단일판매ㆍ공급계약체결', rcept_no: 'R9', rcept_dt: '20261128' }] });
    try {
      const out = await dart.collectDaily(['000660'], { dataDir: dir, now: '2026-11-30T08:25:00+09:00', dartApiKey: 'FAKE-KEY', dartBase: srv.url });
      assert.equal(out.ok, true);
      assert.equal(out.items.length, 1, '재다운로드로 매핑 찾아 수집');
      assert.equal(srv.received.filter((r) => r.path === '/api/corpCode.xml').length, 1, '재다운로드 1회');
      assert.deepEqual(out.unmapped, [], '미매핑 없음');
    } finally { await srv.close(); }
  } finally { rm(dir); }
});
