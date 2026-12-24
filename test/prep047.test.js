'use strict';

// 지령 047 — 4칸 구조 gujiga 이식 테스트
//  A 장기 몫 출사표: 눌림·급락·월말 안전판·건너뜀(이월 없음)·몫 소진·초안 내용(주문 0)
//  B 등애: 4칸 비율·되맞춤 건의·안건 ration 공급
//  C 조운: 한 줄·장기 칸 회군 미발생·재난선 재심사 건의
//  D 군의 보고 줄은 gunshi 조립(four_slot) — 폴백·멱등 포함

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const corePlan = require('../src/core_plan');
const state = require('../src/state');
const ledger = require('../src/ledger');
const shadow = require('../src/shadow');

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'gujiga-tst047-'));
}
function rm(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}
function coreRows(dir) {
  const d = path.join(dir, 'ledger', 'core_ledger');
  if (!fs.existsSync(d)) return [];
  return fs.readdirSync(d).flatMap((f) =>
    fs.readFileSync(path.join(d, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)));
}

// 종가 배열 생성기: 20일선 근처 평탄(기본), 마지막 값 조정으로 눌림/급락 연출
function flatCloses(n, base) {
  return Array.from({ length: n }, () => base);
}

test('A-1: 판정 — 눌림(20일선 ±1% 안)·급락(전일 -1.5% 이하)·그 외 null', () => {
  // 평탄 — 20일선과 같음 → 눌림
  assert.equal(corePlan.judgeLongTrigger(flatCloses(25, 82000)).trigger, 'dip');
  // 20일선 위 3% — 눌림 아님·급락 아님
  const up = flatCloses(24, 82000).concat([84460]);
  assert.equal(corePlan.judgeLongTrigger(up).trigger, null);
  // 급락: 전일 대비 -2%(20일선에서도 멀게 — 평균 위에서 떨어뜨림)
  const drop = flatCloses(23, 86000).concat([88000, 86240]); // -2.0%, 20일선 대비 +0.1%? → 눌림 우선 가능
  const t = corePlan.judgeLongTrigger(drop);
  assert.ok(t.trigger === 'drop' || t.trigger === 'dip', `급락 또는 눌림: ${JSON.stringify(t)}`);
  // 순수 급락(평균보다 한참 위에서 -2%)
  const drop2 = flatCloses(23, 80000).concat([90000, 88200]);
  assert.equal(corePlan.judgeLongTrigger(drop2).trigger, 'drop');
  // 표본 부족
  assert.equal(corePlan.judgeLongTrigger(flatCloses(10, 82000)).trigger, null);
});

test('A-2: 월말 안전판일 — 2027-01은 01-25(마지막 5거래일의 첫날)', () => {
  assert.equal(corePlan.monthEndSafetyDay('2027-01', {}), '2027-01-25');
  assert.equal(corePlan.monthEndSafetyDay('2027-02', {}), '2027-02-22');
});

test('A-3: 출사표 초안 — 조건일에 그 달 몫·지정가(호가 5원)·HYP-CORE·request_id, 당일 멱등·주문 0', () => {
  const dir = makeTmpDir();
  try {
    // 2027-01: 069500 1주 + 360750 2주(기본 설정). 둘 다 눌림 연출.
    const closes = { '069500': flatCloses(25, 82153), '360750': flatCloses(25, 24483) };
    const r1 = corePlan.longSortieDrafts('2027-01-05', closes, { dataDir: dir });
    assert.equal(r1.drafts.length, 2);
    const k = r1.drafts.find((d) => d.symbol === '069500');
    assert.equal(k.qty, 1);
    assert.equal(k.price, 82155, '호가 5원 반올림');
    assert.deepEqual(k.hypothesis_ids, ['HYP-CORE']);
    assert.equal(k.request_id, 'core-long-20270105-069500');
    assert.equal(k.slot, 'long');
    const s = r1.drafts.find((d) => d.symbol === '360750');
    assert.equal(s.qty, 2);
    assert.equal(s.price, 24485);
    assert.ok(r1.lines.every((l) => l.includes("군주 '실행' 필요")), '주문 아님 — 결정 항목 문구');
    // 당일 멱등(core_ledger long_draft 기록) — 재호출 시 초안 0
    const r2 = corePlan.longSortieDrafts('2027-01-05', closes, { dataDir: dir });
    assert.equal(r2.drafts.length, 0);
    assert.equal(coreRows(dir).filter((r) => r.type === 'long_draft').length, 2);
  } finally { rm(dir); }
});

test('A-4: 조건 없는 날 초안 0 · 월말 안전판은 그날(01-25)만 · 넘기면 다음 거래일에 skip(재상신 없음)', () => {
  const dir = makeTmpDir();
  try {
    const noTrig = { '069500': flatCloses(24, 82000).concat([85000]), '360750': flatCloses(24, 24400).concat([25500]) };
    assert.equal(corePlan.longSortieDrafts('2027-01-06', noTrig, { dataDir: dir }).drafts.length, 0);
    const r = corePlan.longSortieDrafts('2027-01-25', noTrig, { dataDir: dir });
    assert.equal(r.drafts.length, 2);
    assert.ok(r.drafts.every((d) => d.trigger === 'month_end'));
    assert.ok(r.lines.every((l) => /상책 오늘/.test(l)), '상중하책 표기(spec 145행)');
    // 군주가 넘김(체결 없음) — 안전판 다음 거래일(01-26): 재상신 없음(원문 '그날'만)
    const dir2 = makeTmpDir();
    try {
      assert.equal(corePlan.longSortieDrafts('2027-01-26', noTrig, { dataDir: dir2 }).drafts.length, 0, '안전판 지난 뒤 재상신 없음');
      // 다음 거래일 아침 recordMonthlySkips가 당월 미완 몫을 건너뜀 기록(멱등)
      assert.equal(corePlan.recordMonthlySkips('2027-01-26', { dataDir: dir2 }).added, 2);
      assert.equal(corePlan.recordMonthlySkips('2027-01-26', { dataDir: dir2 }).added, 0);
      assert.deepEqual(corePlan.remainingMonthlyPlan('2027-01', { dataDir: dir2 }), {});
    } finally { rm(dir2); }
  } finally { rm(dir); }
});

test('A-4b: 종가 결측 보호(군사 지적 047 중1) — 결측 종목만 생략, 다른 종목 결정 줄 유실 없음', () => {
  const dir = makeTmpDir();
  try {
    // 안전판일 + 360750 일봉 결측: 069500만 초안, NaN 지정가 0건, 예외 없음
    const partial = { '069500': flatCloses(24, 82000).concat([85000]) }; // 360750 없음
    const r = corePlan.longSortieDrafts('2027-01-25', partial, { dataDir: dir });
    assert.equal(r.drafts.length, 1);
    assert.equal(r.drafts[0].symbol, '069500');
    assert.ok(Number.isFinite(r.drafts[0].price));
    // 같은 날 다음 틱에 360750 일봉이 오면 보충(069500은 당일 멱등으로 생략)
    const full = { '069500': flatCloses(25, 82000), '360750': flatCloses(24, 24400).concat([25500]) };
    const r2 = corePlan.longSortieDrafts('2027-01-25', full, { dataDir: dir });
    assert.equal(r2.drafts.length, 1);
    assert.equal(r2.drafts[0].symbol, '360750');
  } finally { rm(dir); }
});

test('A-5: 몫 소진 — 그 달 체결(order_log slot long)만큼 빠지고, 완료되면 초안 없음', () => {
  const dir = makeTmpDir();
  try {
    ledger.append('order_log', {
      id: 'f1', account_type: 'real', symbol: '069500', side: 'buy', slot: 'long',
      status: 'filled', qty: 1, price: 82000, detail: { filled: 1 },
      filled_at: '2027-01-07T10:00:00+09:00', created_at: '2027-01-07T10:00:00+09:00',
    }, { dataDir: dir });
    const remain = corePlan.remainingMonthlyPlan('2027-01', { dataDir: dir });
    assert.equal(remain['069500'], undefined, 'KODEX 1주 몫 완료');
    assert.equal(remain['360750'], 2, '360750은 2주 남음');
  } finally { rm(dir); }
});

test('A-6: 건너뜀 — 달이 지나면 미완 몫을 long_skip 기록(멱등·이월 없음)', () => {
  const dir = makeTmpDir();
  try {
    // 2027-02-01 시점: 01월 몫 전부 미체결 → skip 2건
    const r1 = corePlan.recordMonthlySkips('2027-02-01', { dataDir: dir });
    assert.equal(r1.added, 2);
    // 재실행 멱등(remaining이 skip 반영 → 0)
    assert.equal(corePlan.recordMonthlySkips('2027-02-01', { dataDir: dir }).added, 0);
    const skips = coreRows(dir).filter((r) => r.type === 'long_skip');
    assert.equal(skips.length, 2);
    // 이월 없음: 02월 남은 몫은 02월 계획(360750 3주)만
    assert.deepEqual(corePlan.remainingMonthlyPlan('2027-02', { dataDir: dir }), { '360750': 3 });
  } finally { rm(dir); }
});

test('B-1: 등애 4칸 비율·되맞춤 건의 — 범위 이탈 칸·금액, 채우는 기간 장기 미달은 filling', () => {
  const positions = [
    { id: 'a', account_type: 'real', symbol: '069500', qty: 1, avg_price: 80725, slot: 'long', status: 'open' },
    { id: 'b', account_type: 'real', symbol: '232140', qty: 10, avg_price: 14000, slot: 'flow', status: 'open' },
  ];
  const r = corePlan.slotRatios({ positions, quotes: { '069500': 82000, '232140': 14000 }, cash: 300000 });
  assert.equal(r.total, 82000 + 140000 + 300000);
  assert.ok(Math.abs(r.pct.long - 15.7) < 0.2, `장기 ${r.pct.long}%`);
  // 채우는 기간: 장기 미달은 filling, 현금(57.5%)은 하한 위 — 흐름 26.8%도 범위 안
  const adv = corePlan.rebalanceAdvice(r, { filling: true });
  assert.ok(adv.find((a) => a.slot === 'long' && a.state === 'filling'));
  assert.ok(!adv.find((a) => a.state === 'under' && a.slot === 'long'));
  // 채우는 기간 뒤: 장기 미달이 under + 부족 원화
  const adv2 = corePlan.rebalanceAdvice(r, { filling: false });
  const under = adv2.find((a) => a.slot === 'long' && a.state === 'under');
  assert.ok(under && under.diffWon > 0);
});

test('B-2: shadow entry 안건에 ration(매수 뒤 현금 비중) 공급 — 등애 판정 입력', async () => {
  const dir = makeTmpDir();
  try {
    state.write('positions', [], { dataDir: dir });
    state.write('watchlist', [{ symbol: '240810', name: '원익IPS', status: 'ready', entry_low: 70000, entry_high: 72500 }], { dataDir: dir });
    ledger.append('daily_account_snapshot', {
      id: 's1', snapshot_date: '2027-01-05', account_type: 'real', start_total_eval: 510000, start_cash: 429000,
    }, { dataDir: dir });
    const agendas = await shadow.buildCouncilAgendas('2027-01-05', {
      dataDir: dir, providers: { quote: () => ({ price: 71000 }) },
    });
    const entry = agendas.find((a) => a.agenda_type === 'entry');
    assert.ok(entry, 'entry 안건 생성');
    assert.ok(entry.inputs.ration, 'ration 공급');
    // (429000 - 72500) / 510000 = 69.9%
    assert.ok(Math.abs(entry.inputs.ration.cashAfterPct - 69.9) < 0.2, `${entry.inputs.ration.cashAfterPct}%`);
  } finally { rm(dir); }
});

test('C-1: 조운 한 줄 — 보유·평손·재난선 거리·이번 달 몫 상태(완료/대기), 재난선 이탈 시 재심사 건의', () => {
  const dir = makeTmpDir();
  try {
    const positions = [
      { id: 'a', account_type: 'real', symbol: '069500', qty: 2, avg_price: 81863, slot: 'long', status: 'open' },
    ];
    // 01월: KODEX 몫 1주 체결 완료 처리
    ledger.append('order_log', {
      id: 'f1', account_type: 'real', symbol: '069500', side: 'buy', slot: 'long',
      status: 'filled', qty: 1, price: 82000, detail: { filled: 1 },
      filled_at: '2027-01-05T10:00:00+09:00', created_at: '2027-01-05T10:00:00+09:00',
    }, { dataDir: dir });
    const line = corePlan.jounLine('2027-01-07', {
      positions, quotes: { '069500': 83000 }, tradingDaysElapsed: 3,
    }, { dataDir: dir });
    assert.match(line, /^조운\(장기\):/);
    assert.match(line, /KODEX 2주 \+1\.4%/);
    assert.match(line, /KODEX[^/]*완료/);
    assert.match(line, /S&P500 0주[^/]*대기\(조건 3일째 · 안전판 01-25\)/);
    assert.ok(!/재심사/.test(line), '정상 구간 — 재심사 없음');
    // 재난선 이탈(-31%)
    const crash = corePlan.jounLine('2027-01-07', {
      positions, quotes: { '069500': Math.round(81863 * 0.69) }, tradingDaysElapsed: 3,
    }, { dataDir: dir });
    assert.match(crash, /군주 재심사 건의/);
  } finally { rm(dir); }
});

test('C-2: 장기 칸 회군 미발생 — hold 안건 0(성벽 없음)·기한 만료 무시(045 가드 재확인)', async () => {
  const dir = makeTmpDir();
  try {
    state.write('positions', [
      { id: 'a', account_type: 'real', symbol: '069500', qty: 2, avg_price: 81863, slot: 'long', stop_price: null, target_price: null, deadline: null, status: 'open' },
    ], { dataDir: dir });
    state.write('watchlist', [], { dataDir: dir });
    const agendas = await shadow.buildCouncilAgendas('2027-01-07', {
      dataDir: dir, providers: { quote: () => ({ price: 60000 }) }, // 폭락 상황에도
    });
    assert.equal(agendas.length, 0, '장기 칸은 회군(hold) 안건 대상 아님');
  } finally { rm(dir); }
});

test('D: gunshi 군의 — 4칸 줄·조운 줄·장기 출사표 결정 항목 조립(soure 정적 — 주문 함수 0)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'gunshi.js'), 'utf8');
  assert.ok(/4칸: 장기 \$\{longQty\}주/.test(src), '4칸 줄(spec 형식)');
  assert.ok(/corePlan\.jounLine/.test(src), '조운 줄');
  assert.ok(/corePlan\.longSortieDrafts/.test(src), '장기 출사표 판정');
  assert.ok(/corePlan\.recordMonthlySkips/.test(src), '건너뜀 기록 배선');
  assert.ok(/isFirstTradingDay/.test(src), '되맞춤 건의는 매달 첫 거래일만');
  // 군의는 주문 함수 호출 금지 — gate.submit·api.order 호출 없음
  assert.ok(!/gate\.submit|\.order\(/.test(src), '주문 경로 0');
});
