'use strict';

// 지령 023 — 장료·허유(정식)·여몽(견습)·선발대 규칙·근접 출사표·C4 예외·KODEX 재계산/근접 알림
// 실행: node --test — 실서버·실키·AI 호출 0.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const council = require('../src/council');
const scoutCouncil = require('../src/scout_council');
const proximity = require('../src/proximity');
const kodexBand = require('../src/kodex_band');
const scout = require('../src/scout');
const gunshi = require('../src/gunshi');
const benchmark = require('../src/benchmark');
const state = require('../src/state');
const secret = require('../src/secret');
const gate = require('../src/gate');
const paths = require('../src/paths');

function makeTmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'gujiga-c023-')); }
function rm(dir) { fs.rmSync(dir, { recursive: true, force: true }); }
function readVerdicts(dir) {
  const f = path.join(dir, 'council', 'verdicts.jsonl');
  if (!fs.existsSync(f)) return [];
  return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map(JSON.parse);
}
function ledgerRows(dir, name) {
  const d = paths.ledgerDir(dir, name);
  if (!fs.existsSync(d)) return [];
  return fs.readdirSync(d).flatMap((f) => fs.readFileSync(path.join(d, f), 'utf8').split('\n').filter(Boolean).map(JSON.parse));
}
// 시장 스냅샷(신호등) 픽스처 — 지령 034 C: KODEX 근접 알림은 신호 4/6 이상일 때만
function writeSnap(dir, date, onCount) {
  const sd = path.join(dir, 'market_snapshot');
  fs.mkdirSync(sd, { recursive: true });
  fs.writeFileSync(path.join(sd, date + '.json'), JSON.stringify({ snapshot_date: date, signals: [1, 2, 3, 4, 5, 6].map((no) => ({ no, on: no <= onCount })), weather: '중립', stage: 's1' }), 'utf8');
}

function upBars() {
  return Array.from({ length: 60 }, (_, i) => ({ close: 10000 + i * 100 }));
}
function agenda(over) {
  return Object.assign({
    id: 'AG-V1', date: '2026-12-04', ticker: '240810', name: '원익IPS', agenda_type: 'entry',
    inputs: {
      bars: upBars(), marketForeignStreak: 3,
      stopDistPct: 10, limitRoomWon: 100000, recentViolations: 0, captiveToday: false,
    },
  }, over || {});
}
function aiOk(agendas) {
  return JSON.stringify(agendas.flatMap((a) => ['노숙', '순욱', '육손', '장송'].map((adv) => ({
    agenda_id: a.id, advisor: adv, stance: '출병', confidence: 3, rationale: `${adv} 근거`,
  }))));
}

// ===== 명단: 정식 11인(장료·허유 포함)·견습 주유+여몽 =====
test('명단(지령 033): 정식 13인 — 주유·여몽 승격, 견습 없음', () => {
  assert.ok(council.ADVISORS_PROMOTED.includes('장료'));
  assert.ok(council.ADVISORS_PROMOTED.includes('허유'));
  assert.ok(council.ADVISORS_PROMOTED.includes('주유'), '주유 정식(지령 033)');
  assert.ok(council.ADVISORS_PROMOTED.includes('여몽'), '여몽 정식(지령 033)');
  // 지령 045(군주 12/24, 동결 예외 4번째): 견습 조운·등애 합류 — 명단은 config/strategist.json
  assert.deepEqual([...council.ADVISORS_APPRENTICE].sort(), ['등애', '조운'], '견습 2인(조운·등애)');
  // 정식 13인 = 규칙3 + AI4 + 승격6(사마의·서서·장료·허유·주유·여몽)
  assert.equal(council.ADVISORS_RULE.length + council.ADVISORS_AI.length + council.ADVISORS_PROMOTED.length, 13);
});

// ===== 장료: 선발대 판정(숫자, AI 0) =====
test('장료: ①3거래일 초과 미진입 또는 ②상단 +5% 이탈 → 출병(선발대) 확신 3(둘 다 4)', async () => {
  const dir = makeTmpDir();
  try {
    const mk = (waiting, id) => agenda({ id, inputs: Object.assign(agenda().inputs, { waiting }) });
    // ① metDays 4(>3) → 출병 3 + 선발대 표기
    await council.runCouncil([mk({ metDays: 4, overUpperPct: 1, price: 78100 }, 'AG-J1')], { dataDir: dir, aiCall: aiOk });
    let row = readVerdicts(dir).find((r) => r.agenda_id === 'AG-J1' && r.advisor === '장료');
    assert.equal(row.stance, '출병');
    assert.equal(row.confidence, 3);
    assert.equal(row.vanguard, true, '선발대 표기');
    assert.match(row.rationale, /선발대/);
    // 선발대 스펙: 성벽 -4%·깃발 +8%(선발대 전용)
    assert.equal(row.vanguard_spec.stop, Math.round(78100 * 0.96));
    assert.equal(row.vanguard_spec.flag, Math.round(78100 * 1.08));
    assert.equal(row.vanguard_spec.qty, 1, '최소 단위 1주');
    // ② overUpperPct 6(≥5) → 출병 3
    await council.runCouncil([mk({ metDays: 1, overUpperPct: 6, price: 78100 }, 'AG-J2')], { dataDir: dir, aiCall: aiOk });
    row = readVerdicts(dir).find((r) => r.agenda_id === 'AG-J2' && r.advisor === '장료');
    assert.equal(row.stance, '출병');
    assert.equal(row.confidence, 3);
    // 둘 다 → 확신 4
    await council.runCouncil([mk({ metDays: 5, overUpperPct: 7, price: 78100 }, 'AG-J3')], { dataDir: dir, aiCall: aiOk });
    row = readVerdicts(dir).find((r) => r.agenda_id === 'AG-J3' && r.advisor === '장료');
    assert.equal(row.confidence, 4, '둘 다 충족 확신 4');
    // 조건 미충족 → 관망
    await council.runCouncil([mk({ metDays: 1, overUpperPct: 1, price: 78100 }, 'AG-J4')], { dataDir: dir, aiCall: aiOk });
    row = readVerdicts(dir).find((r) => r.agenda_id === 'AG-J4' && r.advisor === '장료');
    assert.equal(row.stance, '관망');
    // 밴드 안(상단 아래)이면 경과 4일이라도 관망 — 정규 출사표 대상(군사 검토 12/4)
    await council.runCouncil([mk({ metDays: 4, overUpperPct: -1, price: 71000 }, 'AG-J5')], { dataDir: dir, aiCall: aiOk });
    row = readVerdicts(dir).find((r) => r.agenda_id === 'AG-J5' && r.advisor === '장료');
    assert.equal(row.stance, '관망', '밴드 안 4일 대기는 선발대 아님');
  } finally {
    rm(dir);
  }
});

test('장료·허유: waiting 데이터 없으면 해당 없음(레코드 생략 — 기존 안건 수 보존), hold에도 생략', async () => {
  const dir = makeTmpDir();
  try {
    await council.runCouncil([agenda({ id: 'AG-NOW' })], { dataDir: dir, aiCall: aiOk }); // waiting 없음
    const rows = readVerdicts(dir).filter((r) => r.agenda_id === 'AG-NOW');
    assert.ok(!rows.some((r) => r.advisor === '장료'), '장료 생략');
    assert.ok(!rows.some((r) => r.advisor === '허유'), '허유 생략');
    assert.ok(!rows.some((r) => r.advisor === '여몽'), '여몽 생략(trend 없음)');
    assert.equal(rows.length, 10, '기존 entry 레코드 수 10 보존');
  } finally {
    rm(dir);
  }
});

// ===== 허유: 기다림의 비용 =====
test('허유: n≥5 또는 대상 +5% → 출병 4 / n 2~4 → 출병 2 / 그 밖 관망 + 기다림 비용 한 줄', async () => {
  const dir = makeTmpDir();
  try {
    const mk = (waiting, id) => agenda({ id, inputs: Object.assign(agenda().inputs, { waiting }) });
    await council.runCouncil([mk({ metDays: 5, targetReturnPct: 1.2, kodexReturnPct: 0.4 }, 'AG-H1')], { dataDir: dir, aiCall: aiOk });
    let row = readVerdicts(dir).find((r) => r.agenda_id === 'AG-H1' && r.advisor === '허유');
    assert.equal(row.stance, '출병');
    assert.equal(row.confidence, 4, 'n≥5 → 확신 4');
    assert.match(row.rationale, /기다림 비용: 5일.*\+1\.2%.*\+0\.4%/, '기다림 비용 한 줄');

    await council.runCouncil([mk({ metDays: 1, targetReturnPct: 5.5, kodexReturnPct: 0 }, 'AG-H2')], { dataDir: dir, aiCall: aiOk });
    row = readVerdicts(dir).find((r) => r.agenda_id === 'AG-H2' && r.advisor === '허유');
    assert.equal(row.confidence, 4, '대상 +5% → 확신 4');

    await council.runCouncil([mk({ metDays: 3, targetReturnPct: 1, kodexReturnPct: 1 }, 'AG-H3')], { dataDir: dir, aiCall: aiOk });
    row = readVerdicts(dir).find((r) => r.agenda_id === 'AG-H3' && r.advisor === '허유');
    assert.equal(row.stance, '출병');
    assert.equal(row.confidence, 2, 'n 2~4 → 확신 2');

    await council.runCouncil([mk({ metDays: 1, targetReturnPct: 0.5, kodexReturnPct: 0 }, 'AG-H4')], { dataDir: dir, aiCall: aiOk });
    row = readVerdicts(dir).find((r) => r.agenda_id === 'AG-H4' && r.advisor === '허유');
    assert.equal(row.stance, '관망');
  } finally {
    rm(dir);
  }
});

// ===== 여몽(견습): 추세 추종 — 표결 제외 =====
test('여몽: 20일선 돌파 유지+신고가 또는 외국인 3일+거래량 1.5배 → 출병(정식 — 지령 033)', async () => {
  const dir = makeTmpDir();
  try {
    const mk = (trend, id) => agenda({ id, inputs: Object.assign(agenda().inputs, { trend }) });
    await council.runCouncil([mk({ breakoutHold: true, high20: true, close: 10500, ma20: 10000 }, 'AG-Y1')], { dataDir: dir, aiCall: aiOk });
    let row = readVerdicts(dir).find((r) => r.agenda_id === 'AG-Y1' && r.advisor === '여몽');
    assert.equal(row.stance, '출병');
    assert.ok(!row.apprentice, '여몽 정식 승격(지령 033) — 표결 참여');
    assert.equal(row.rank_at_time.weight, 1, '종사 x1');

    await council.runCouncil([mk({ breakoutHold: false, high20: false, foreignStreak: 3, volumeMult: 1.6, close: 10500, ma20: 10000 }, 'AG-Y2')], { dataDir: dir, aiCall: aiOk });
    row = readVerdicts(dir).find((r) => r.agenda_id === 'AG-Y2' && r.advisor === '여몽');
    assert.equal(row.stance, '출병', '수급 경로');

    await council.runCouncil([mk({ breakoutHold: false, high20: true, close: 9500, ma20: 10000 }, 'AG-Y3')], { dataDir: dir, aiCall: aiOk });
    row = readVerdicts(dir).find((r) => r.agenda_id === 'AG-Y3' && r.advisor === '여몽');
    assert.equal(row.stance, '관망', '20일선 아래 관망');
  } finally {
    rm(dir);
  }
});

// ===== 선발대 포함 규칙: 장료 출병 + 제갈량 합계 > -3 → 결과에 vanguard 필수 =====
test('선발대 포함: 장료 선발대 + 종합이 -3 이하가 아니면 결과에 vanguard 포함', async () => {
  const dir = makeTmpDir();
  try {
    const a = agenda({ id: 'AG-VG', inputs: Object.assign(agenda().inputs, { waiting: { metDays: 4, overUpperPct: 6, price: 78100 } }) });
    const r = await council.runCouncil([a], { dataDir: dir, aiCall: aiOk });
    const res = r.results[0];
    assert.ok(res.vanguard, 'vanguard 필드');
    assert.equal(res.vanguard.required, true, '계책에 선발대 출사표 필수');
    assert.equal(res.vanguard.spec.qty, 1);
    assert.equal(res.vanguard.spec.stop, Math.round(78100 * 0.96));
    assert.equal(res.vanguard.spec.flag, Math.round(78100 * 1.08));
  } finally {
    rm(dir);
  }
  // 반대 종합(-3 이하)이면 required=false — vanguardRequired 단위 판정
  assert.equal(council.vanguardRequired({ stance: '출병', vanguard: true }, { insufficient: false, sum: -3 }), false, '-3 이하 제외');
  assert.equal(council.vanguardRequired({ stance: '출병', vanguard: true }, { insufficient: false, sum: -2.9 }), true);
  assert.equal(council.vanguardRequired({ stance: '출병', vanguard: true }, { insufficient: true, sum: null }), true, '종합 생략 시 포함');
  assert.equal(council.vanguardRequired({ stance: '관망' }, { insufficient: false, sum: 5 }), false, '장료 관망이면 없음');
});

// ===== 척후 약식 회의: 장료 =====
test('약식 회의: 장료 — 상단 +5% 이상 또는 3거래일 미진입이면 선발대, 아니면 관망', () => {
  const bars = upBars().map((b, i) => ({ close: b.close, volume: 100 + i }));
  const base = { symbol: '240810', kind: 'watch', hypothesis_ids: ['HYP-C4'], entry_low: 70000, entry_high: 72500 };
  const r1 = scoutCouncil.judgeMini(Object.assign({}, base, { waiting: { metDays: 4, overUpperPct: 1 } }), { bars, price: 71000 });
  assert.equal(r1.votes['장료'], '선발대', '3거래일 초과');
  const r2 = scoutCouncil.judgeMini(Object.assign({}, base, { waiting: { metDays: 1, overUpperPct: 7 } }), { bars, price: 78100 });
  assert.equal(r2.votes['장료'], '선발대', '상단 +5%');
  const r3 = scoutCouncil.judgeMini(Object.assign({}, base, { waiting: { metDays: 1, overUpperPct: 1 } }), { bars, price: 71000 });
  assert.equal(r3.votes['장료'], '관망');
  const r4 = scoutCouncil.judgeMini(base, { bars, price: 71000 });
  assert.ok(!('장료' in r4.votes), 'waiting 없으면 장료 생략');
  const r5 = scoutCouncil.judgeMini(Object.assign({}, base, { waiting: { metDays: 4, overUpperPct: -1 } }), { bars, price: 71000 });
  assert.equal(r5.votes['장료'], '관망', '밴드 안 4일 대기는 선발대 아님(군사 검토 12/4)');
});

// ===== 척후: 미보유 보고 성은 entry 대상(watch)으로 — 장료 waiting 공급(군사 검토 12/4) =====
test('척후: KODEX 근접 보고가 miniTargets에 watch kind + waiting으로 들어간다', () => {
  const dir = makeTmpDir();
  try {
    const opts = { dataDir: dir, now: new Date('2026-12-04T10:00:00+09:00') };
    state.write('positions', [], opts);
    state.write('watchlist', [{ symbol: '069500', name: 'KODEX 200', status: 'ready', entry_low: 79045, entry_high: 80635 }], opts);
    state.write('kodex_band', { date: '2026-12-04', ma20: 79839, low: 79045, high: 80635 }, opts);
    writeSnap(dir, '2026-12-04', 4); // 신호 4/6(지령 034 C 전제)
    state.write('entry_met_tracker', { '069500': { first_date: '2026-12-01', base_price: 80000, kodex_base: 80000 } }, opts);
    const r = scout.runScout(Object.assign({}, opts, { providers: { quote: () => ({ price: 81000 }) } }));
    assert.equal(r.ran, true);
    const t = (r.miniTargets || []).find((x) => x.symbol === '069500');
    assert.ok(t, 'KODEX miniTarget 존재');
    assert.notEqual(t.kind, 'position', '미보유 성은 position 아님');
    assert.ok(t.waiting, 'waiting 공급');
    assert.equal(t.waiting.metDays, 2, '12/1 충족 → 12/2·12/3 두 거래일(충족일·오늘 제외)');
    assert.ok(t.waiting.overUpperPct > 0);
  } finally {
    rm(dir);
  }
});

// ===== 근접 출사표 규칙: 상단 +2% 이내만 =====
test('근접: 상단 +2% 이내 통과(경계 포함)·멀면 대기 — 상단까지 -x%', () => {
  const upper = 72500;
  assert.equal(proximity.checkEntryProximity({ price: 73950, entryHigh: upper }).ok, true, '정확 +2% 경계 통과');
  assert.equal(proximity.checkEntryProximity({ price: 72000, entryHigh: upper }).ok, true, '가격대 안');
  const far = proximity.checkEntryProximity({ price: 78100, entryHigh: upper });
  assert.equal(far.ok, false);
  assert.match(far.message, /대기.*상단까지 -7\.2%/, '원익IPS 12/4 실측 -7.2%');
  // 현재가 없으면 전일 종가로
  assert.equal(proximity.checkEntryProximity({ prevClose: 72000, entryHigh: upper }).ok, true);
});

test('근접: draftFromSignal — 멀면 LLM 호출 없이 대기(기록), 선발대는 예외', async () => {
  const dir = makeTmpDir();
  const strat = { dataDir: dir, claudeBin: path.join(dir, 'no-such-cli'), config: { daily_max: 8, breakdown: {} }, today: '2026-12-04' };
  try {
    const watch = { symbol: '240810', entry_low: 70000, entry_high: 72500, stop_price: 63500, target_price: 85000, deadline: '2026-12-20', troops: 8, price: 78100 };
    const r = await gunshi.draftFromSignal({ watch, signal_on: 4 }, strat);
    assert.equal(r.saved, false);
    assert.equal(r.waiting, true, '근접 미충족 — 출사표 내지 않음');
    assert.match(r.message, /대기/);
    const log = ledgerRows(dir, 'gunshi_log').filter((x) => x.type === 'proximity_wait');
    assert.equal(log.length, 1, '대기 기록');
    // 선발대(vanguard)는 근접 규칙 예외 — 게이트 통과 후 CLI 부재로 실패해야 정상(게이트 밖 증명)
    const r2 = await gunshi.draftFromSignal({ watch, vanguard: true, signal_on: 4 }, strat);
    assert.notEqual(r2.waiting, true, '선발대는 근접 게이트 비적용');
  } finally {
    rm(dir);
  }
});

// ===== C4 예외: 60일선 하락 필터 대신 C4 조건 =====
test('C4 예외: C4 근거 성은 60일선 금지 대신 C4 조건(20일선 회복+하락 둔화) 판정', () => {
  // 하락 추세(60일선 하락) 봉: 일반 성이면 매수 금지
  const downTrend = Array.from({ length: 80 }, (_, i) => ({ close: 30000 - i * 150 }));
  const normal = proximity.chartGate({ hypothesis_ids: ['HYP-A1'] }, downTrend);
  assert.equal(normal.pass, false);
  assert.match(normal.note, /60일선 하락/, '일반 성 매수 금지');
  // C4 근거: 60일선 필터 미적용 — C4 조건으로 판정(급락 후 20일선 회복 + 둔화)
  const crashRecover = [
    ...Array.from({ length: 50 }, (_, i) => ({ close: 30000 - i * 400 })), // 급락
    ...Array.from({ length: 30 }, (_, i) => ({ close: 10000 + i * 50 })),  // 회복(20일선 위·하락 멈춤)
  ];
  const c4 = proximity.chartGate({ hypothesis_ids: ['HYP-C4'] }, crashRecover);
  assert.equal(c4.pass, true, 'C4 조건 충족');
  assert.match(c4.note, /C4/, 'C4 판정 표기');
  // C4인데 조건 미충족(계속 급락)
  const stillFalling = Array.from({ length: 80 }, (_, i) => ({ close: 30000 - i * 300 }));
  const c4bad = proximity.chartGate({ hypothesis_ids: ['HYP-C4'] }, stillFalling);
  assert.equal(c4bad.pass, false);
  assert.match(c4bad.note, /미충족/);
});

// ===== KODEX 20일선 ±1% 재계산 =====
test('KODEX 재계산: 기준선 원장 20일 종가 → 가격대 ma20±1%·watchlist 갱신·부족 시 확인만', () => {
  const dir = makeTmpDir();
  try {
    state.write('watchlist', [{ symbol: '069500', name: 'KODEX 200', status: 'ready', entry_low: 79500, entry_high: 81000 }], { dataDir: dir });
    // 25일 종가(80000 고정 → ma20=80000)
    for (let i = 0; i < 25; i++) {
      benchmark.recordDay({ date: `2026-11-${String(i + 1).padStart(2, '0')}`, close: 80000, source: 'krx_official' }, { dataDir: dir });
    }
    const r = kodexBand.recalc({ dataDir: dir });
    assert.equal(r.ma20, 80000);
    assert.equal(r.low, 79200, 'ma20 -1%');
    assert.equal(r.high, 80800, 'ma20 +1%');
    const w = state.read('watchlist', { dataDir: dir }).find((x) => x.symbol === '069500');
    assert.equal(w.entry_low, 79200, 'watchlist 갱신');
    assert.equal(w.entry_high, 80800);
    const band = state.read('kodex_band', { dataDir: dir });
    assert.equal(band.high, 80800, '밴드 상태 기록');
  } finally {
    rm(dir);
  }
  // 종가 20개 미만 → 확인만(skip)
  const dir2 = makeTmpDir();
  try {
    for (let i = 0; i < 5; i++) benchmark.recordDay({ date: `2026-11-0${i + 1}`, close: 80000, source: 'krx_official' }, { dataDir: dir2 });
    const r2 = kodexBand.recalc({ dataDir: dir2 });
    assert.equal(r2.skipped, true, '표본 부족 — 갱신 안 함');
  } finally {
    rm(dir2);
  }
});

// ===== 척후 7절: KODEX 근접 알림 — 상단 +2% 이내 첫 진입 시 1회/일 =====
test('척후: KODEX 근접 — 상단의 +2% 이내 첫 진입 [액션 필요] 1회(하루 1회)', () => {
  const dir = makeTmpDir();
  try {
    state.write('kodex_band', { date: '2026-12-04', ma20: 80000, low: 79200, high: 80800 }, { dataDir: dir });
    state.write('positions', [], { dataDir: dir });
    writeSnap(dir, '2026-12-04', 4); // 신호 4/6 — 근접 알림 전제(지령 034 C)
    const notifies = [];
    const base = {
      dataDir: dir, notify: (e) => notifies.push(e),
      providers: { quote: (sym) => ({ symbol: sym, price: sym === '069500' ? 82000 : 10000 }) },
    };
    // 82,000 ≤ 80,800×1.02(=82,416) → 근접 보고 1회
    scout.runScout(Object.assign({}, base, { now: '2026-12-04T10:00:00+09:00' }));
    let reports = ledgerRows(dir, 'scout_log').filter((r) => r.type === 'report' && r.condition === 'kodex_proximity');
    assert.equal(reports.length, 1, '근접 보고 1회');
    assert.equal(notifies.filter((e) => e.condition === 'kodex_proximity').length, 1);
    // 같은 날 재실행 → 추가 보고 없음(하루 1회)
    scout.runScout(Object.assign({}, base, { now: '2026-12-04T10:10:00+09:00' }));
    reports = ledgerRows(dir, 'scout_log').filter((r) => r.type === 'report' && r.condition === 'kodex_proximity');
    assert.equal(reports.length, 1, '하루 1회');
  } finally {
    rm(dir);
  }
  // 신호 3/6(미달)이면 근접이어도 보고 없음(지령 034 C — 12/17 오판 재발 방지)
  const dir3 = makeTmpDir();
  try {
    state.write('kodex_band', { date: '2026-12-04', ma20: 80000, low: 79200, high: 80800 }, { dataDir: dir3 });
    state.write('positions', [], { dataDir: dir3 });
    writeSnap(dir3, '2026-12-04', 3);
    scout.runScout({ dataDir: dir3, now: '2026-12-04T10:00:00+09:00', providers: { quote: () => ({ price: 82000 }) } });
    assert.equal(ledgerRows(dir3, 'scout_log').filter((r) => r.type === 'report' && r.condition === 'kodex_proximity').length, 0, '신호 미달 — 근접 알림 없음');
  } finally { rm(dir3); }
  // 밖(상단 +2% 초과)이면 보고 없음
  const dir2 = makeTmpDir();
  try {
    state.write('kodex_band', { date: '2026-12-04', ma20: 80000, low: 79200, high: 80800 }, { dataDir: dir2 });
    state.write('positions', [], { dataDir: dir2 });
    scout.runScout({
      dataDir: dir2, now: '2026-12-04T10:00:00+09:00',
      providers: { quote: () => ({ price: 83000 }) }, // 82,416 초과
    });
    assert.equal(ledgerRows(dir2, 'scout_log').filter((r) => r.condition === 'kodex_proximity').length, 0);
  } finally {
    rm(dir2);
  }
});

// ===== 관문: 원익IPS(240810) 화이트리스트 + HYP-C4 인용 실전 10명 상한(1주) =====
test('관문: 240810 화이트리스트 통과·HYP-C4(가설) 인용 — 8명(1주) 통과·11명 grade_cap', async () => {
  const dir = makeTmpDir();
  const keysPath = path.join(dir, 'k.enc');
  secret.encryptToFile(JSON.stringify({ mock: { appkey: 'a', appsecret: 'b', account: '12345678' }, real: { appkey: 'c', appsecret: 'd', account: '87654321' } }), keysPath);
  state.write('guard_config', {
    id: 'default', per_order_limit_real: 200000, per_order_limit_paper: 500000,
    daily_loss_limit: -50000, stop_file_path: path.join(dir, 'STOP'),
    cash_ratio_min: 0.3, correlation_max: 0.7, sample_min: 10, updated_at: 'x',
  }, { dataDir: dir });
  state.write('watchlist', [{ symbol: '240810', name: '원익IPS', status: 'ready' }], { dataDir: dir });
  state.write('hypothesis_book', { items: [
    { id: 'HYP-C4', code: 'C4', category: 'C', statement: 'c4', status: 'hypothesis', citable: true, evidence_count: 1, trade_count: 0, reference_only: true, created_at: 'x' },
  ] }, { dataDir: dir });
  // 당일 실전 스냅샷(하루 손실 검사 통과용)
  const ledger = require('../src/ledger');
  ledger.append('daily_account_snapshot', { id: 's1', snapshot_date: '2026-12-04', account_type: 'real', start_total_eval: 2500000, start_cash: 2000000, created_at: new Date().toISOString() }, { dataDir: dir });

  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const reply = (o) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      if (u.pathname === '/oauth2/tokenP') return reply({ access_token: 'FT', access_token_token_expired: '2026-12-05 23:59:59' });
      if (u.pathname.endsWith('inquire-balance')) return reply({ rt_cd: '0', output1: [], output2: [{ dnca_tot_amt: '2000000', prvs_rcdl_excc_amt: '2000000', tot_evlu_amt: '2500000' }] });
      reply({ rt_cd: '1', msg1: '?' });
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${srv.address().port}`;
  const opts = { dataDir: dir, keysPath, baseUrls: { mock: url, real: url }, gapMs: 5, now: '2026-12-04T09:30:00+09:00' };
  const draft = (troops) => ({
    account_type: 'real', symbol: '240810', side: 'buy',
    entry_low: 70000, entry_high: 72500, stop_price: 63500, target_price: 85000,
    deadline: '2026-12-20', troops, qty: 1, price: Math.min(72500, troops * 10000),
    user_confirmed: true, created_by: 'aside_chat', reason: '선발대', hypothesis_ids: ['HYP-C4'],
  });
  try {
    // 1주(8명 = 80,000원) — 가설 상한 10명 이내: 7단계 전부 통과(실전 전송은 정책상 어댑터까지)
    const ok = await gate.submit(Object.assign(draft(8), { price: 80000, qty: 1 }), Object.assign({}, opts, { realOrderPolicy: { aside_chat: false } }));
    assert.notEqual(ok.reason, 'not_whitelisted', '화이트리스트 통과');
    assert.notEqual(ok.reason, 'grade_cap', '8명은 상한 내');
    assert.notEqual(ok.reason, 'no_rationale', 'HYP-C4 인용 가능');
    assert.notEqual(ok.reason, 'troops_mismatch', '병력=금액 정합');
    // 11명(1주 110,000원) → grade_cap(가설 10명 고정)
    const over = await gate.submit(Object.assign(draft(11), { price: 110000, qty: 1 }), Object.assign({}, opts, { realOrderPolicy: { aside_chat: false } }));
    assert.equal(over.reason, 'grade_cap');
  } finally {
    await new Promise((r) => srv.close(r));
    rm(dir);
  }
});
