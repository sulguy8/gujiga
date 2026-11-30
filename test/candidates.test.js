'use strict';

// 후보 탐색 (지령 017 단계 6 / spec_weekly.md '후보 탐색' — 2026-11-27 군주 상책)
// 실행: node --test — 실서버 0(일봉 주입). 결과는 '관찰(후보·미승인)'만 — 진입 대기 규칙 불변.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const cand = require('../src/candidates');
const state = require('../src/state');

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'gujiga-cand-'));
}
function rm(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}
function bars(closes, volumes) {
  return closes.map((c, i) => ({ close: c, volume: volumes ? volumes[i] : 1000 }));
}

// C4 모양 일봉 120개: 급락 -35%(60봉 창 내 고점 12000) → 횡보 안정화 → 20일선 회복 반등
function c4Bars() {
  const out = [];
  for (let i = 0; i < 55; i++) out.push(14000 + i * 18); // 상승 ~14972
  for (let i = 55; i < 70; i++) out.push(15000 - (i - 54) * 500); // 급락 14500→7500
  for (let i = 70; i < 115; i++) out.push(7400 + (i % 3) * 20); // 저점 횡보(하락 둔화)
  for (let i = 115; i < 120; i++) out.push(7500 + (i - 114) * 60); // 반등 → 7800(20일선 회복)
  return bars(out);
}

// ===== C4 판정 =====
test('C4: 60일 고점 -30%+ · 20일선 회복 · 60일선 하락 둔화 → 적격. 재무는 입력값만 판정', () => {
  const meta = { marketCapOk: true, operatingProfitUp: true, staminaScore: 3 };
  const r = cand.evaluateC4(c4Bars(), meta);
  assert.equal(r.pass, true, 'C4 적격');
  assert.ok(r.drawdownPct <= -30, '낙폭 기록');
  // 재무 미입력 → 걸림돌 '확인 필요'로 통과 보류
  const r2 = cand.evaluateC4(c4Bars(), {});
  assert.equal(r2.pass, false);
  assert.match(r2.blockers.join(' '), /확인 필요/, '재무 미확인 걸림돌');
  // 낙폭 부족 → 탈락
  const shallow = bars(Array.from({ length: 120 }, (_, i) => 10000 + i * 5));
  const r3 = cand.evaluateC4(shallow, meta);
  assert.equal(r3.pass, false, '낙폭 -30% 미달');
});

// ===== C3 판정 =====
test('C3: 급락일 상대 강도 2회+ 등장 → 적격, 직전 반등일 -3%p 소외는 제외(증거 기록)', () => {
  const rsLog = [
    { date: '2026-11-20', symbols: ['005930', '000660'] },
    { date: '2026-11-23', symbols: ['005930'] },
    { date: '2026-11-25', symbols: ['000660'] },
  ];
  const r1 = cand.evaluateC3('005930', rsLog, null);
  assert.equal(r1.pass, true, '2회 등장');
  const r2 = cand.evaluateC3('035720', rsLog, null);
  assert.equal(r2.pass, false, '0회');
  // 반등일 소외 제외
  const rebound = { date: '2026-11-27', relPct: { '005930': -4.2 } };
  const r3 = cand.evaluateC3('005930', rsLog, rebound);
  assert.equal(r3.pass, false, '반등장 소외 제외');
  assert.match(r3.blockers.join(' '), /소외/, '제외 사유 기록');
});

// ===== 걸러내기 D2 =====
test('걸러내기: 1,000원 미만(D2) 제외 — 사유 한 줄', () => {
  const cheap = bars(Array.from({ length: 120 }, () => 900));
  const r = cand.evaluateC4(cheap, { marketCapOk: true, operatingProfitUp: true, staminaScore: 3 });
  assert.equal(r.pass, false);
  assert.match(r.blockers.join(' '), /1,?000원 미만|D2/, 'D2 사유');
});

// ===== searchCandidates: 유니버스 스캔·최대 3개·관찰만 =====
test('searchCandidates: 유니버스에서 C4 적격 추출 — 최대 3개·관찰(미승인) 기록·가격대 초안', async () => {
  const dir = makeTmpDir();
  try {
    const uni = ['A', 'B', 'C', 'D'].map((s) => ({
      symbol: s, name: `성${s}`, marketCapOk: true, operatingProfitUp: true, staminaScore: 3,
    }));
    state.write('candidate_universe', uni, { dataDir: dir });
    const out = await cand.searchCandidates({
      dataDir: dir, now: '2026-11-30T08:40:00+09:00',
      providers: { dailyBars: async () => c4Bars() },
    });
    assert.equal(out.items.length, 3, '최대 3개');
    const saved = state.read('candidates', { dataDir: dir });
    assert.equal(saved.status, '관찰(후보·미승인)');
    assert.equal(saved.items.length, 3);
    const it = saved.items[0];
    assert.ok(it.hypothesis && /HYP-/.test(it.hypothesis), '근거 가설 ID(HYP- 형식)');
    assert.ok(it.draft && it.draft.entry_low && it.draft.stop_price && it.draft.target_price && it.draft.deadline, '가격대·성벽·깃발·기한 초안');
    // 진입 대기 규칙(watchlist)은 건드리지 않는다
    assert.equal(state.read('watchlist', { dataDir: dir }), null, '진입 대기 불변(군주 승인 전)');
  } finally { rm(dir); }
});

test('searchCandidates: 유니버스 없음 → 해당 없음 + 이유 한 줄', async () => {
  const dir = makeTmpDir();
  try {
    const out = await cand.searchCandidates({ dataDir: dir, now: '2026-11-30T08:40:00+09:00', providers: { dailyBars: async () => c4Bars() } });
    assert.equal(out.items.length, 0);
    assert.ok(out.none && typeof out.reason === 'string', '해당 없음 + 이유');
  } finally { rm(dir); }
});

// ===== 군사 지적 반영(2026-11-30) =====
test('C3만 적격 + 일봉 부족 → 0원 초안 대신 draft null, 서서 점검·성장은 확인 필요로 노출', async () => {
  const dir = makeTmpDir();
  try {
    state.write('candidate_universe', [{ symbol: '005930', name: '성A' }], { dataDir: dir });
    state.write('relative_strength_log', [
      { date: '2026-11-20', symbols: ['005930'] }, { date: '2026-11-23', symbols: ['005930'] },
    ], { dataDir: dir });
    const out = await cand.searchCandidates({
      dataDir: dir, now: '2026-11-30T08:40:00+09:00',
      providers: { dailyBars: async () => bars([5000, 5100, 5050]) }, // 3봉뿐 — C4 판정 불가
    });
    assert.equal(out.items.length, 1, 'C3 적격');
    assert.equal(out.items[0].basis, 'C3');
    assert.ok(out.items[0].draft === null || out.items[0].draft.entry_low > 0, '0원 초안 금지');
    assert.match(out.items[0].hidden_supply, /확인 필요/, '서서 숨은 물량 점검 노출');
    assert.match(out.items[0].growth, /확인 필요/, '성장 점수 노출');
  } finally { rm(dir); }
});

test('전수 평가: 적격 4개 → 상위 3 + 초과 1은 rejected에 미선정 사유', async () => {
  const dir = makeTmpDir();
  try {
    const uni = ['A', 'B', 'C', 'D'].map((s) => ({ symbol: s, marketCapOk: true, operatingProfitUp: true, staminaScore: 3 }));
    state.write('candidate_universe', uni, { dataDir: dir });
    const out = await cand.searchCandidates({ dataDir: dir, now: '2026-11-30T08:40:00+09:00', providers: { dailyBars: async () => c4Bars() } });
    assert.equal(out.items.length, 3);
    assert.ok(out.rejected.some((r) => /초과|미선정/.test(r.reason)), '침묵 탈락 없음');
  } finally { rm(dir); }
});

test('isFirstTradingDay 전달 시 요일 대신 그 값 사용(월요일 휴장 — 화요일이 주 첫 거래일)', () => {
  const dir = makeTmpDir();
  try {
    // 2026-12-01은 화요일 — 주 첫 거래일로 전달되면 true
    assert.equal(cand.candidateSearchDue('2026-12-01', { dataDir: dir, isFirstTradingDay: true }), true);
    // 월요일이어도 주 첫 거래일 아님(명시 false)이고 신호등 증가 없으면 false
    assert.equal(cand.candidateSearchDue('2026-11-30', { dataDir: dir, isFirstTradingDay: false }), false);
  } finally { rm(dir); }
});

// ===== 트리거: 월요일 군의 / 신호등 증가일, 하루 1회 멱등 =====
test('candidateSearchDue: 월요일이면 true, 화요일은 신호등 증가일만 true, 같은 날 재실행 false', () => {
  const dir = makeTmpDir();
  try {
    // 2026-11-30은 월요일
    assert.equal(cand.candidateSearchDue('2026-11-30', { dataDir: dir }), true, '월요일');
    // 화요일(12-01): 신호등 증가 없으면 false
    assert.equal(cand.candidateSearchDue('2026-12-01', { dataDir: dir }), false, '화요일·증가 없음');
    // 신호등 증가(전일 1 → 당일 3)
    assert.equal(cand.candidateSearchDue('2026-12-01', { dataDir: dir, signalsToday: 3, signalsPrev: 1 }), true, '신호등 증가일');
    // 같은 날 이미 실행 → false(멱등)
    state.write('candidates', { date: '2026-11-30', status: '관찰(후보·미승인)', items: [] }, { dataDir: dir });
    assert.equal(cand.candidateSearchDue('2026-11-30', { dataDir: dir }), false, '하루 1회');
  } finally { rm(dir); }
});
