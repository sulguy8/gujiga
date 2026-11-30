'use strict';

// 척후 약식 책사 회의 (지령 017 단계 5 / spec_scout.md 6절)
// 실행: node --test — 실서버 0(시세는 주입). 숫자 책사만(AI 0회), 주문 0, 공식 채점 제외.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const sc = require('../src/scout_council');
const state = require('../src/state');

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'gujiga-scoutcouncil-'));
}
function rm(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

// 일봉 n개(오름차순, 마지막이 당일): closes·volumes 지정 가능
function bars(closes, volumes) {
  return closes.map((c, i) => ({ close: c, volume: volumes ? volumes[i] : 1000 }));
}
// 완만 상승 추세 60개 — 당일 종가 last
function upBars(last) {
  const out = [];
  for (let i = 0; i < 60; i++) out.push(10000 + i * 20);
  if (last != null) out[59] = last;
  return bars(out);
}

// ===== 곽가: 20일선 위 + 60일선 상승·둔화 + 5일선 아래 눌림 → 출병 =====
test('곽가: 추세 위 눌림 → 출병 / 60일선 하락 가속 → 반대 / 그 밖 관망', () => {
  // 상승 추세에서 당일만 눌림(5일선 아래, 20일선 위)
  const press = upBars(11100); // 5일선(약 11130) 아래, 20일선(약 10985) 위
  const r1 = sc.judgeMini({ symbol: '005930', kind: 'position' }, { bars: press, price: 11100 });
  assert.equal(r1.votes['곽가'], '출병', '추세 위 눌림');
  // 60일선 하락 가속: 내림 추세 가속
  const down = [];
  for (let i = 0; i < 60; i++) down.push(12000 - i * i * 0.6); // 점점 가파른 하락
  const r2 = sc.judgeMini({ symbol: '005930', kind: 'position' }, { bars: bars(down), price: down[59] });
  assert.equal(r2.votes['곽가'], '반대', '60일선 하락 가속');
  // 평평 — 관망
  const flat = bars(new Array(60).fill(10000));
  const r3 = sc.judgeMini({ symbol: '005930', kind: 'position' }, { bars: flat, price: 10000 });
  assert.equal(r3.votes['곽가'], '관망');
});

// ===== 법정: 지수 대비 +2%p·거래량 150% → 출병 / -2%p → 반대 =====
test('법정: 상대 +2%p·거래량 150% → 출병(외국인 한 단어) / 상대 -2%p → 반대', () => {
  const b = upBars();
  b[58] = { close: 10000, volume: 1000 };
  b[59] = { close: 10350, volume: 1600 }; // +3.5%·거래량 160%
  const r1 = sc.judgeMini({ symbol: '005930', kind: 'position' }, { bars: b, price: 10350, indexChgPct: 1.0, investorNet: '매수' });
  assert.equal(r1.votes['법정'], '출병');
  assert.match(r1.notes['법정'] || '', /매수/, '외국인 방향 한 단어');
  const b2 = upBars();
  b2[58] = { close: 10000, volume: 1000 };
  b2[59] = { close: 9900, volume: 900 }; // -1% vs 지수 +1.5% → 상대 -2.5%p
  const r2 = sc.judgeMini({ symbol: '005930', kind: 'position' }, { bars: b2, price: 9900, indexChgPct: 1.5 });
  assert.equal(r2.votes['법정'], '반대');
});

// ===== 가후: 반대 조건 4종 =====
test('가후: 성벽 -3% 이내·당일 +10%·20일선 +20%·가설 없음 → 반대', () => {
  const b = upBars();
  // 성벽 근접(가설은 있음)
  const r1 = sc.judgeMini(
    { symbol: '005930', kind: 'position', position: { stop_price: 11000 }, hypothesis_ids: ['HYP-1'] },
    { bars: b, price: 11200 } // 성벽까지 약 1.8%
  );
  assert.equal(r1.votes['가후'], '반대', '성벽 근접');
  // 근거 가설 없음만으로도 반대
  const r2 = sc.judgeMini({ symbol: '005930', kind: 'position', hypothesis_ids: [] }, { bars: b, price: b[58].close });
  assert.equal(r2.votes['가후'], '반대', '근거 가설 없음');
  // 모두 아님 → 관망
  const r3 = sc.judgeMini(
    { symbol: '005930', kind: 'position', position: { stop_price: 9000 }, hypothesis_ids: ['HYP-1'] },
    { bars: b, price: b[59].close }
  );
  assert.equal(r3.votes['가후'], '관망');
});

// ===== 견습 주유·사마의 =====
test('주유: +10%·거래량 300% → 화공 의심 / 사마의: 50% 반납 → 회군 검토(보유 성만)', () => {
  const b = upBars();
  b[58] = { close: 10000, volume: 1000 };
  b[59] = { close: 11100, volume: 3500 }; // +11%·거래량 350%
  const r1 = sc.judgeMini({ symbol: '005930', kind: 'position', hypothesis_ids: ['H'] }, { bars: b, price: 11100 });
  assert.equal(r1.votes['주유'], '화공 의심');
  const r2 = sc.judgeMini(
    { symbol: '005930', kind: 'position', hypothesis_ids: ['H'], position: { stop_price: 5000, maxDrawbackPct: 60 } },
    { bars: upBars(), price: 11180 }
  );
  assert.equal(r2.votes['사마의'], '회군 검토', '이익 반납 50%+');
  // 관심 종목(watch)엔 사마의 없음
  const r3 = sc.judgeMini({ symbol: '005930', kind: 'watch', hypothesis_ids: ['H'] }, { bars: upBars(), price: 11180 });
  assert.ok(!('사마의' in r3.votes), 'watch엔 사마의 제외');
});

// ===== 군사 지적 반영(2026-11-30): 성벽 이탈·보유 성 결론·봉 수·기한 =====
test('성벽 이탈(price < stop)도 가후 반대·사마의 회군 검토 — 관망 역전 방지', () => {
  const r = sc.judgeMini(
    { symbol: '005930', kind: 'position', position: { stop_price: 11500 }, hypothesis_ids: ['H'] },
    { bars: upBars(), price: 11000 } // 성벽 아래
  );
  assert.equal(r.votes['가후'], '반대', '이탈은 근접보다 더 위험');
  assert.equal(r.votes['사마의'], '회군 검토');
  assert.equal(r.result, '군주 판단 필요');
});

test('보유 성은 출병 조합이어도 결론 확장 없음(명세 ①만) — 관망', () => {
  const press = upBars(11100); // 곽가 출병 모양
  const r = sc.judgeMini(
    { symbol: '005930', kind: 'position', position: { stop_price: 9000 }, hypothesis_ids: ['H'] },
    { bars: press, price: 11100 }
  );
  assert.equal(r.votes['곽가'], '출병');
  assert.equal(r.votes['사마의'], '보유');
  assert.equal(r.result, '관망', '보유 성 결론은 사마의 경로만');
});

test('봉 수 부족(40봉) → 곽가 안전 강하(관망) / 70봉+ 진짜 MA60 기울기 하락 가속 → 반대', () => {
  const short = bars(Array.from({ length: 40 }, (_, i) => 10000 + i * 20));
  const r1 = sc.judgeMini({ symbol: 'X', kind: 'watch', hypothesis_ids: ['H'] }, { bars: short, price: 10700 });
  assert.equal(r1.votes['곽가'], '관망', '60봉 미만 — 출병·반대 불가');
  const down = [];
  for (let i = 0; i < 80; i++) down.push(15000 - i * i * 0.5); // 가속 하락 80봉
  const r2 = sc.judgeMini({ symbol: 'Y', kind: 'watch', hypothesis_ids: ['H'] }, { bars: bars(down), price: down[79] });
  assert.equal(r2.votes['곽가'], '반대', '진짜 MA60 기울기 하락 가속');
});

test('기한 D-1(deadlineDdays ≤ 1) → 사마의 회군 검토', () => {
  const r = sc.judgeMini(
    { symbol: '005930', kind: 'position', position: { stop_price: 9000, deadlineDdays: 1 }, hypothesis_ids: ['H'] },
    { bars: upBars(), price: 11180 }
  );
  assert.equal(r.votes['사마의'], '회군 검토');
});

// ===== 결론 2종 =====
test('결론: 사마의 회군 검토 → 군주 판단 필요 / 그 밖 관망. 출병 조건 조합도 군주 판단 필요', () => {
  // 보유 성 사마의 회군 검토
  const r1 = sc.judgeMini(
    { symbol: 'A', kind: 'position', hypothesis_ids: ['H'], position: { stop_price: 5000, maxDrawbackPct: 55 } },
    { bars: upBars(), price: 11180 }
  );
  assert.equal(r1.result, '군주 판단 필요');
  // 진입 가격대 안 + 가설 + 곽가 출병 + 가후 비반대
  const press = upBars(11100);
  const r2 = sc.judgeMini(
    { symbol: 'B', kind: 'watch', hypothesis_ids: ['H'], entry_low: 11000, entry_high: 11200 },
    { bars: press, price: 11100 }
  );
  assert.equal(r2.votes['곽가'], '출병');
  assert.equal(r2.result, '군주 판단 필요');
  // 아무 조건 없음 → 관망
  const flat = bars(new Array(60).fill(10000));
  const r3 = sc.judgeMini({ symbol: 'C', kind: 'watch', hypothesis_ids: ['H'] }, { bars: flat, price: 10000 });
  assert.equal(r3.result, '관망');
});

// ===== 기록: scout_last.json mini_council — 최대 2성·주문 0·공식 장부 밖 =====
test('runMiniCouncil: scout_last.json에 {time, code, votes, result} 기록 — 최대 2성, verdicts 장부 미기록', async () => {
  const dir = makeTmpDir();
  try {
    const mkTarget = (sym) => ({ symbol: sym, kind: 'position', hypothesis_ids: ['H'], position: { stop_price: 9000 } });
    const dataFor = () => ({ bars: upBars(), price: 11180 });
    const out = await sc.runMiniCouncil(
      [mkTarget('005930'), mkTarget('000660'), mkTarget('035720')], // 3개 → 2개만
      { dataDir: dir, now: '2026-11-30T10:05:00+09:00', fetchData: dataFor }
    );
    assert.equal(out.judged.length, 2, '최대 2성');
    const last = state.read('scout_last', { dataDir: dir });
    assert.ok(Array.isArray(last.mini_council), 'mini_council 배열');
    assert.equal(last.mini_council.length, 2);
    const row = last.mini_council[0];
    assert.ok(row.time && row.code && row.votes && row.result, '{time, code, votes, result}');
    // 공식 채점 장부(verdicts) 미기록
    assert.ok(!fs.existsSync(path.join(dir, 'ledger', 'council_verdicts')), '공식 장부 밖');
    // 같은 회차 재호출 시 mini_council은 덮어쓰기(최신 회차 상태 파일 — 누적 아님)
    await sc.runMiniCouncil([mkTarget('005930')], { dataDir: dir, now: '2026-11-30T10:10:00+09:00', fetchData: dataFor });
    const last2 = state.read('scout_last', { dataDir: dir });
    assert.equal(last2.mini_council.length, 1, '최신 회차로 갱신');
  } finally { rm(dir); }
});

// ===== 척후 본대 배선: 보고 회차가 miniTargets를 내고, 비동기 회의가 기록까지 =====
test('runScout 배선: 성벽 접근 보고 → miniTargets 반환 → 비동기 약식 회의로 scout_last 기록', async () => {
  const scout = require('../src/scout');
  const dir = makeTmpDir();
  try {
    // 성벽 접근 + 깃발 도달 동시 — 같은 성 2건 보고여도 대상은 1개(중복 제거)
    state.write('positions', [{ symbol: '005930', status: 'open', stop_price: 10900, target_price: 11150, deadline: '2026-12-01', hypothesis_ids: ['H'] }], { dataDir: dir });
    fs.writeFileSync(path.join(dir, 'calendar.json'), JSON.stringify({ holidays: [], half_days: [] }));
    const r = scout.runScout({
      dataDir: dir, now: '2026-11-30T10:05:00+09:00', calendarPath: path.join(dir, 'calendar.json'),
      providers: { quote: () => ({ price: 11180 }) }, // 성벽 10900까지 약 2.6% + 깃발 11150 돌파
    });
    assert.equal(r.reports, 2, '성벽 접근 + 깃발 도달 2건 보고');
    assert.ok(Array.isArray(r.miniTargets) && r.miniTargets.length === 1, '같은 성은 1회만(중복 제거)');
    assert.equal(r.miniTargets[0].symbol, '005930');
    assert.equal(r.miniTargets[0].position.stop_price, 10900, '보유 정보 동봉');
    assert.equal(r.miniTargets[0].price, 11180, '척후 현재가 동봉');
    assert.equal(r.miniTargets[0].position.deadlineDdays, 1, '기한 D-일수 산출(11-30 → 12-01)');
    // 호출자(그림자)가 비동기 일봉으로 회의 실행
    const mini = await sc.runMiniCouncil(r.miniTargets, {
      dataDir: dir, now: '2026-11-30T10:05:30+09:00',
      fetchData: async () => ({ bars: upBars(11180), price: 11180, indexChgPct: 0.5, investorNet: '매수' }),
    });
    assert.equal(mini.judged.length, 1);
    const last = state.read('scout_last', { dataDir: dir });
    assert.equal(last.mini_council[0].code, '005930');
    // 성벽 -3% 이내 → 가후 반대·사마의 회군 검토 → 군주 판단 필요
    assert.equal(last.mini_council[0].result, '군주 판단 필요');
  } finally { rm(dir); }
});

// ===== 전원 조회 실패 회차: 직전 유효 기록 보존 =====
test('전원 조회 실패 회차는 scout_last.mini_council을 덮어쓰지 않는다', async () => {
  const dir = makeTmpDir();
  try {
    const t = { symbol: '005930', kind: 'position', hypothesis_ids: ['H'], position: { stop_price: 9000 } };
    await sc.runMiniCouncil([t], { dataDir: dir, now: '2026-11-30T10:05:00+09:00', fetchData: () => ({ bars: upBars(), price: 11180 }) });
    assert.equal(state.read('scout_last', { dataDir: dir }).mini_council.length, 1, '유효 회차 기록');
    await sc.runMiniCouncil([t], { dataDir: dir, now: '2026-11-30T10:10:00+09:00', fetchData: () => { throw new Error('조회 실패'); } });
    const last = state.read('scout_last', { dataDir: dir });
    assert.equal(last.mini_council.length, 1, '직전 유효 기록 보존');
  } finally { rm(dir); }
});

// ===== 데이터 실패 안전: fetchData 예외 → 그 성 건너뜀 =====
test('시세 조회 실패 성은 건너뛰고 나머지는 판정', async () => {
  const dir = makeTmpDir();
  try {
    let n = 0;
    const out = await sc.runMiniCouncil(
      [{ symbol: 'BAD', kind: 'position', hypothesis_ids: ['H'] }, { symbol: 'OK', kind: 'position', hypothesis_ids: ['H'], position: { stop_price: 9000 } }],
      {
        dataDir: dir, now: '2026-11-30T10:05:00+09:00',
        fetchData: (t) => { n++; if (t.symbol === 'BAD') throw new Error('조회 실패'); return { bars: upBars(), price: 11180 }; },
      }
    );
    assert.equal(out.judged.length, 1, '실패 성 제외');
    assert.equal(out.judged[0].code, 'OK');
    assert.equal(out.skipped, 1);
  } finally { rm(dir); }
});
