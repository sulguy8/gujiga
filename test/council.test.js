'use strict';

// TST-024 — 책사단 엔진(TSK-025): 의견 형식·숫자 규칙 재현성·호출 상한·폴백·종합
// 실행: node --test — AI는 스텁(문자열 반환 함수), 실계좌·관문·실서버 0.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const council = require('../src/council');

function makeTmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'gujiga-tst024-')); }
function rm(dir) { fs.rmSync(dir, { recursive: true, force: true }); }
function readVerdicts(dir) {
  const f = path.join(dir, 'council', 'verdicts.jsonl');
  if (!fs.existsSync(f)) return [];
  return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map(JSON.parse);
}

// 곽가 상승 추세(last > ma5 > ma20)용 일봉 60개
function upBars() {
  return Array.from({ length: 60 }, (_, i) => ({ close: 10000 + i * 100 }));
}
function downBars() {
  return Array.from({ length: 60 }, (_, i) => ({ close: 20000 - i * 100 }));
}

function agenda(over) {
  return Object.assign({
    id: 'AG-1', date: '2026-11-26', ticker: '232140', name: '와이씨', agenda_type: 'entry',
    inputs: {
      bars: upBars(), marketForeignStreak: 3,
      stopDistPct: 10, limitRoomWon: 100000, recentViolations: 0, captiveToday: false,
    },
  }, over || {});
}

// AI 스텁: 4목소리 JSON 문자열(장송 포함 — DART 전이라 엔진이 폴백으로 대체)
function aiOk(agendas) {
  return JSON.stringify(agendas.flatMap((a) => ['노숙', '순욱', '육손', '장송'].map((adv) => ({
    agenda_id: a.id, advisor: adv, stance: '출병', confidence: 3, rationale: `${adv} 근거`,
  }))));
}

function run(dir, agendas, over) {
  return council.runCouncil(agendas, Object.assign({
    dataDir: dir, aiCall: aiOk, now: '2026-11-26T08:31:00+09:00',
  }, over || {}));
}

// ===== 1. 정상 안건 → 7건 + 종합 1건, 형식 검증 통과 =====
test('시나리오1: 안건 1건 → 의견 7건+synthesis 1건, 전부 형식 OK', async () => {
  const dir = makeTmpDir();
  try {
    await run(dir, [agenda()]);
    const rows = readVerdicts(dir);
    assert.equal(rows.length, 10, '정식 8(7+서서 승격)+견습 1(주유)+제갈량 1 — 승격 2026-12-02');
    const advisors = rows.map((r) => r.advisor).sort();
    assert.deepEqual(advisors, ['가후', '곽가', '노숙', '법정', '순욱', '육손', '장송', '제갈량', '주유', '서서'].sort(), 'entry: 정식 8+견습 1+제갈량(사마의는 hold 전용이라 없음)');
    const seosuRow = rows.find((r) => r.advisor === '서서');
    assert.ok(!seosuRow.apprentice, '서서 승격 — apprentice 표식 없음');
    assert.deepEqual(seosuRow.rank_at_time, { rank: 'jongsa', weight: 1 }, '서서 종사 x1');
    const juyuRow = rows.find((r) => r.advisor === '주유');
    assert.ok(!juyuRow.apprentice, '주유 정식 승격(지령 033) — apprentice 표식 없음');
    assert.deepEqual(juyuRow.rank_at_time, { rank: 'jongsa', weight: 1 }, '주유 종사 x1');
    const synRow = rows.find((r) => r.advisor === '제갈량');
    assert.ok(!/AI 책사 응답 없음/.test(synRow.rationale) && !synRow.ai_all_fallback, 'AI 정상인 날엔 폴백 표시 없음(대조군)');
    for (const r of rows) {
      assert.ok(['출병', '관망', '반대', '회군'].includes(r.stance), '입장 4종');
      assert.ok(Number.isInteger(r.confidence) && r.confidence >= 1 && r.confidence <= 5, '확신 1~5');
      assert.ok(typeof r.rationale === 'string' && r.rationale.trim().length > 0, '근거 비공백');
      assert.ok(r.rank_at_time && r.rank_at_time.weight >= 0, '기록 시점 관직');
    }
    const syn = rows.find((r) => r.advisor === '제갈량');
    assert.equal(syn.source, 'synthesis');
    assert.ok(typeof syn.disagreement === 'number', '불일치율 기록');
  } finally { rm(dir); }
});

// ===== 2. 규칙 책사 재현성 =====
test('시나리오2: 같은 입력 2회 — 곽가·법정·가후 의견 동일', async () => {
  const d1 = makeTmpDir(); const d2 = makeTmpDir();
  try {
    await run(d1, [agenda()]);
    await run(d2, [agenda()]);
    for (const adv of ['곽가', '법정', '가후']) {
      const a = readVerdicts(d1).find((r) => r.advisor === adv);
      const b = readVerdicts(d2).find((r) => r.advisor === adv);
      assert.equal(a.stance, b.stance, `${adv} 입장 재현`);
      assert.equal(a.confidence, b.confidence, `${adv} 확신 재현`);
      assert.equal(a.rationale, b.rationale, `${adv} 근거 재현`);
      assert.equal(a.source, 'rule');
    }
  } finally { rm(d1); rm(d2); }
});

// ===== 3. AI 호출 ≤1회 =====
test('시나리오3: 안건 1건 처리에 AI 호출 최대 1회', async () => {
  const dir = makeTmpDir();
  try {
    let calls = 0;
    await run(dir, [agenda()], { aiCall: (a) => { calls++; return aiOk(a); } });
    assert.ok(calls <= 1, `호출 ${calls} ≤ 1`);
  } finally { rm(dir); }
});

// ===== 4. 깨진 JSON → 4인 폴백, 예외 전파 없음 =====
test('시나리오4: AI 깨진 응답 — 폴백 기록·처리 완료', async () => {
  const dir = makeTmpDir();
  try {
    await run(dir, [agenda()], { aiCall: () => '이건 JSON이 아님{{{' });
    const rows = readVerdicts(dir);
    const fb = rows.filter((r) => r.source === 'fallback');
    assert.equal(fb.length, 4, 'AI 4인 폴백');
    for (const r of fb) {
      assert.equal(r.stance, '관망');
      assert.equal(r.confidence, 1);
    }
  } finally { rm(dir); }
});

// ===== 5. 상한 소진 → AI 미호출·폴백 =====
test('시나리오5: 상한 소진 — callCount 0·4인 폴백', async () => {
  const dir = makeTmpDir();
  try {
    let calls = 0;
    await run(dir, [agenda()], { aiCall: (a) => { calls++; return aiOk(a); }, aiBudgetExhausted: true });
    assert.equal(calls, 0, 'AI 미호출');
    assert.equal(readVerdicts(dir).filter((r) => r.source === 'fallback').length, 4);
  } finally { rm(dir); }
});

// ===== 6. 신뢰도 합산식(지령 017 — 가중 다수결 대체) =====
test('시나리오6: Σ 방향×확신×신뢰도×입력품질 — +3 출병 / -3 반대 / 사이 관망·기본 50%', () => {
  const mk = (advisor, stance, confidence, source, iq) => ({ advisor, stance, confidence, source: source || 'rule', input_quality: iq, rank_at_time: { rank: 'jongsa', weight: 1 } });
  const rel = (t) => ({ timing: { rel: t }, direction: { rel: t } });
  // 곽가 출병 conf5 × rel0.9 × iq1 = +4.5, 나머지 관망 0 → 출병
  const r1 = council.synthesize([
    mk('곽가', '출병', 5), mk('법정', '관망', 2), mk('가후', '관망', 2), mk('노숙', '관망', 2, 'ai'),
  ], { '곽가': rel(0.9) }, 'entry');
  assert.equal(r1.stance, '출병', `+4.5 ≥ +3 (실제 ${r1.sum})`);
  // 가후 반대 conf5 × rel0.8 = -4 → 반대
  const r2 = council.synthesize([
    mk('가후', '반대', 5), mk('곽가', '관망', 2), mk('법정', '관망', 2), mk('노숙', '관망', 2, 'ai'),
  ], { '가후': rel(0.8) }, 'entry');
  assert.equal(r2.stance, '반대', `-4 ≤ -3 (실제 ${r2.sum})`);
  // 신뢰도 미주입 → 기본 50%: 출병 conf5 × 0.5 = +2.5 < 3 → 관망
  const r3 = council.synthesize([
    mk('곽가', '출병', 5), mk('법정', '관망', 2), mk('가후', '관망', 2), mk('노숙', '관망', 2, 'ai'),
  ], undefined, 'entry');
  assert.equal(r3.stance, '관망', `+2.5 < +3 (실제 ${r3.sum})`);
  // 입력 품질 반영: conf5 × rel0.9 × iq0.5 = +2.25 → 관망
  const r4 = council.synthesize([
    mk('곽가', '출병', 5, 'rule', 0.5), mk('법정', '관망', 2), mk('가후', '관망', 2), mk('노숙', '관망', 2, 'ai'),
  ], { '곽가': rel(0.9) }, 'entry');
  assert.equal(r4.stance, '관망', `입력 0.5 → +2.25 (실제 ${r4.sum})`);
  // hold 안건은 방향 신뢰도 사용
  const r5 = council.synthesize([
    mk('곽가', '출병', 5), mk('법정', '관망', 2), mk('가후', '관망', 2), mk('노숙', '관망', 2, 'ai'),
  ], { '곽가': { timing: { rel: 0.5 }, direction: { rel: 0.9 } } }, 'hold');
  assert.equal(r5.stance, '출병', 'hold → direction 신뢰도(0.9) 사용');
});

// ===== 7. 폴백 가중 0 =====
test('시나리오7: 폴백은 합산·머릿수 모두 0 — 결론을 흔들지 못함', () => {
  const mk = (advisor, stance, confidence, source) => ({ advisor, stance, confidence, source: source || 'rule', rank_at_time: { rank: 'jongsa', weight: 1 } });
  // 유효 3건뿐이면 종합 생략(REQ-032 — 폴백은 유효 수에도 안 들어감)
  const r0 = council.synthesize([
    mk('곽가', '관망', 3), mk('법정', '관망', 3), mk('가후', '반대', 3),
    mk('노숙', '출병', 5, 'fallback'), mk('순욱', '출병', 5, 'fallback'), mk('육손', '출병', 5, 'fallback'), mk('장송', '출병', 5, 'fallback'),
  ], undefined, 'entry');
  assert.ok(r0.insufficient, '유효 3건 — 의견 불충분');
  // 유효 4건 + 폴백 3건(전부 출병 conf5) — 폴백 합산 0 기여
  const r1 = council.synthesize([
    mk('곽가', '관망', 3), mk('법정', '관망', 3), mk('가후', '반대', 2), mk('노숙', '관망', 3, 'ai'),
    mk('순욱', '출병', 5, 'fallback'), mk('육손', '출병', 5, 'fallback'), mk('장송', '출병', 5, 'fallback'),
  ], undefined, 'entry');
  assert.equal(r1.stance, '관망', '폴백 출병 3이 결론을 못 바꿈');
  assert.ok(!('출병' in r1.counts), '폴백 머릿수 0');
});

// ===== 8. 가후 항상 포함 =====
test('시나리오8: 종합 출력에 가후 의견 항상 포함', async () => {
  const dir = makeTmpDir();
  try {
    const res = await run(dir, [agenda()]);
    assert.ok(res.results[0].gahu, '가후 영역 존재');
    assert.equal(res.results[0].gahu.advisor, '가후');
  } finally { rm(dir); }
});

// ===== 9. 주문 경로 0(정적 검사) =====
test('시나리오9: council 소스에 주문 모듈·실행 플래그 접근 없음', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'council.js'), 'utf8');
  for (const mod of ['./gate', './kis_adapter', './gatekeeper', './order_draft']) {
    assert.ok(!src.includes(`require('${mod}')`), `주문 모듈 금지: ${mod}`);
  }
  assert.ok(!/\.(order|submit|amend|revoke)\s*\(/.test(src), '주문류 호출 0');
  assert.ok(!src.includes('user_confirmed'), '실행 플래그 접근 0');
});

// ===== 10. 복수 아침 안건 → 호출 1회 공유 =====
test('시나리오10: 안건 3건 동시 처리 — AI 호출 ≤1회·레코드 24건', async () => {
  const dir = makeTmpDir();
  try {
    let calls = 0;
    await run(dir, [agenda(), agenda({ id: 'AG-2', ticker: '007810' }), agenda({ id: 'AG-3', ticker: '458870', agenda_type: 'hold' })],
      { aiCall: (a) => { calls++; return aiOk(a); } });
    assert.ok(calls <= 1, `호출 ${calls} ≤ 1(공유)`);
    assert.equal(readVerdicts(dir).length, 32, 'entry 2건 × 10 + hold 1건 × 12(사마의·견습 조운(지령 045) 포함)');
  } finally { rm(dir); }
});

// ===== 경계: 형식 위반 거부·폴백 대체 =====
test('경계1: 확신 0/6·입장 오탈자·근거 빈 문자열 → 폴백 대체', async () => {
  const dir = makeTmpDir();
  try {
    const bad = (agendas) => JSON.stringify([
      { agenda_id: agendas[0].id, advisor: '노숙', stance: '출병', confidence: 0, rationale: 'x' },
      { agenda_id: agendas[0].id, advisor: '순욱', stance: '출병입니다', confidence: 3, rationale: 'x' },
      { agenda_id: agendas[0].id, advisor: '육손', stance: '출병', confidence: 6, rationale: 'x' },
      { agenda_id: agendas[0].id, advisor: '장송', stance: '출병', confidence: 3, rationale: '   ' },
    ]);
    await run(dir, [agenda()], { aiCall: bad });
    const rows = readVerdicts(dir);
    for (const adv of ['노숙', '순욱', '육손', '장송']) {
      assert.equal(rows.find((r) => r.advisor === adv).source, 'fallback', `${adv} 폴백`);
    }
  } finally { rm(dir); }
});

// ===== 경계: 유효 3건 → 종합 생략 =====
test('경계2: AI 전원 폴백이어도 유효 4건(규칙 3+서서 승격) → synthesis 생성, 유효 3건이면 불충분', async () => {
  const dir = makeTmpDir();
  try {
    // 승격(2026-12-02) 뒤: AI 전원 폴백이어도 규칙 3인+서서(정식 rule)로 유효 4건 → 종합이 선다
    const res = await run(dir, [agenda()], { aiCall: () => { throw new Error('엔진 불가'); } });
    assert.ok(!res.results[0].insufficient, 'AI 폴백이어도 유효 4건 — 종합 생성(승격 효과)');
    const rows = readVerdicts(dir);
    assert.equal(rows.filter((r) => r.advisor === '제갈량').length, 1, 'synthesis 기록');
    assert.equal(rows.length, 10, '정식 8(폴백 포함)+견습 1(주유)+제갈량 1');
    // AI 전원 폴백 표시(군주 명 2026-12-02): 숫자 책사만의 종합임을 근거·장부 필드로 명시
    const syn = rows.find((r) => r.advisor === '제갈량');
    assert.match(syn.rationale, /^AI 책사 응답 없음 — 숫자 책사만의 종합\. /, '종합 근거 머리에 표시');
    assert.equal(syn.ai_all_fallback, true, '장부 필드 ai_all_fallback');
    // '유효 <4 → 불충분' 로직 자체는 synthesize 직접 검증으로 유지
    const mk = (advisor, stance) => ({ advisor, stance, confidence: 2, source: 'rule', rank_at_time: { rank: 'jongsa', weight: 1 } });
    const few = council.synthesize([mk('곽가', '관망'), mk('법정', '관망'), mk('가후', '관망')], {}, 'entry');
    assert.ok(few.insufficient, '유효 3건이면 여전히 불충분');
  } finally { rm(dir); }
});

// ===== 경계: 미보유 안건 '회군' → '반대' 정규화 =====
test('경계3: entry 안건의 회군 응답 → 반대로 정규화', async () => {
  const dir = makeTmpDir();
  try {
    const ai = (agendas) => JSON.stringify(['노숙', '순욱', '육손', '장송'].map((adv) => ({
      agenda_id: agendas[0].id, advisor: adv, stance: '회군', confidence: 2, rationale: `${adv}`,
    })));
    await run(dir, [agenda({ agenda_type: 'entry' })], { aiCall: ai });
    const rows = readVerdicts(dir);
    for (const adv of ['노숙', '순욱', '육손']) { // 장송은 DART 전 폴백
      assert.equal(rows.find((r) => r.advisor === adv).stance, '반대', `${adv} 회군→반대`);
    }
  } finally { rm(dir); }
});

// ===== 멱등(AC6): 같은 안건 재실행 → 중복 0 =====
test('멱등: 같은 안건 2회 실행 — 레코드 8건 유지·정상 종료', async () => {
  const dir = makeTmpDir();
  try {
    await run(dir, [agenda()]);
    await run(dir, [agenda()]);
    assert.equal(readVerdicts(dir).length, 10, '중복 0');
  } finally { rm(dir); }
});

// ===== 장송: DART 수집 전 '정보 없음' =====
test('장송: DART 전 — AI 응답과 무관하게 정보 없음 폴백', async () => {
  const dir = makeTmpDir();
  try {
    await run(dir, [agenda()]);
    const j = readVerdicts(dir).find((r) => r.advisor === '장송');
    assert.equal(j.source, 'fallback');
    assert.match(j.rationale, /정보 없음|수집 전/, 'DART 전 표기');
  } finally { rm(dir); }
});

// ===== 군주 결정 2026-11-30: 보유 stance·정보 없음 입력 품질 =====
test('결정①②: 보유 +1(hold 전용·entry는 출병 정규화)·AI 정보 없음 입력 품질 0.5', async () => {
  // 보유 방향 +1: 사마의 보유 conf5 × rel0.9 = +4.5 → 출병 쪽
  const mk = (advisor, stance, confidence, source) => ({ advisor, stance, confidence, source: source || 'rule', rank_at_time: { rank: 'jongsa', weight: 1 } });
  const r = council.synthesize([
    mk('사마의', '보유', 5), mk('곽가', '관망', 2), mk('법정', '관망', 2), mk('가후', '관망', 2),
  ], { '사마의': { timing: { rel: 0.9 }, direction: { rel: 0.9 } } }, 'hold');
  assert.equal(r.stance, '출병', `보유 +1 반영(실제 ${r.sum})`);
  // normalizeStance: entry의 보유 → 출병, hold의 보유 → 유지
  assert.equal(council.normalizeStance('보유', 'entry'), '출병');
  assert.equal(council.normalizeStance('보유', 'hold'), '보유');
  // AI '정보 없음'(raw_view) → input_quality 0.5 기록
  const dir = makeTmpDir();
  try {
    await run(dir, [agenda()]); // 장송은 DART 전 '정보 없음' 폴백
    const jang = readVerdicts(dir).find((x) => x.advisor === '장송');
    assert.equal(jang.input_quality, 0.5, '정보 없음 → 0.5');
  } finally { rm(dir); }
});

// ===== 지령 017 단계 4 → 승격(군주 명 2026-12-02): 사마의·서서 정식(종사 x1·표결 참여), 주유만 견습 =====
test('단계4-1(승격): 사마의(hold 전용) — 정식 종사 x1·표결 참여, 주유만 표결 제외', async () => {
  const dir = makeTmpDir();
  try {
    const hold = agenda({
      id: 'AG-HOLD', agenda_type: 'hold',
      inputs: {
        bars: upBars(), marketForeignStreak: 3, stopDistPct: 10, captiveToday: false,
        holding: { stopDistPct: 10, flagDistPct: 2, deadlineDdays: 5, maxDrawbackPct: 55, eventSoon: false },
      },
    });
    const res = await run(dir, [hold]);
    const rows = readVerdicts(dir);
    const sma = rows.find((r) => r.advisor === '사마의');
    assert.ok(sma, 'hold 안건에 사마의 존재');
    assert.ok(!sma.apprentice, '승격 — apprentice 표식 없음');
    assert.deepEqual(sma.rank_at_time, { rank: 'jongsa', weight: 1 }, '정식 종사 x1');
    assert.equal(sma.stance, '회군', '최고 평가익 대비 55% 반납 → 회군 검토');
    // 표결: 사마의·서서는 세어지고 주유(견습)만 제외 — synthesize 직접 검증
    const mk = (advisor, stance, confidence, ap) => ({ advisor, stance, confidence, source: 'rule', apprentice: ap, rank_at_time: { rank: ap ? 'apprentice' : 'jongsa', weight: ap ? 0 : 1 } });
    const base = [
      mk('곽가', '관망', 2), mk('법정', '관망', 2), mk('가후', '관망', 2), mk('노숙', '관망', 2),
      mk('사마의', '보유', 5), mk('서서', '출병', 5),
    ];
    const r = council.synthesize(base.concat([mk('주유', '출병', 5, true)]), { '주유': { timing: { rel: 0.9 }, direction: { rel: 0.9 } } }, 'hold');
    assert.ok(r.sum > 0, '승격 2인의 표가 본 합계에 반영');
    assert.ok(typeof r.apprenticeSum === 'number' && r.apprenticeSum > 0, '견습(주유) 참고 합계는 별도 양수');
    const r2 = council.synthesize(base, {}, 'hold');
    assert.equal(r2.sum, r.sum, '주유 유무와 본 합계 무관(견습 유지)');
  } finally { rm(dir); }
});

test('단계4-2: 주유·서서 — 데이터 없으면 정보 없음(iq 0.5), 서서 12월 대주주 시즌 근거', async () => {
  const dir = makeTmpDir();
  try {
    await run(dir, [agenda({ id: 'AG-DEC', date: '2026-12-05' })]); // 12월 안건·테마/물량 데이터 없음
    const rows = readVerdicts(dir);
    const juyu = rows.find((r) => r.advisor === '주유');
    assert.equal(juyu.raw_view, '정보 없음', '테마 데이터 없음');
    assert.equal(juyu.input_quality, 0.5);
    assert.ok(!juyu.apprentice, '주유 정식(지령 033)');
    const seosu = rows.find((r) => r.advisor === '서서');
    assert.equal(seosu.stance, '관망');
    assert.match(seosu.rationale, /대주주|12월/, '12월 양도세 시즌 근거');
    assert.ok(!seosu.apprentice, '서서 승격 — apprentice 아님');
    // entry 안건 — 사마의 없음(해당 없음)
    assert.ok(!rows.some((r) => r.advisor === '사마의'), 'entry엔 사마의 제외');
  } finally { rm(dir); }
});

test('단계4-3: 주유 명세 1:1 — 상위 테마·대장주·거래량 2배 이상이면 출병, 과열이면 반대. 견습 합계는 제갈량 행에 보존', async () => {
  const dir = makeTmpDir();
  try {
    const a1 = agenda({ id: 'AG-THEME', inputs: Object.assign(agenda().inputs, { theme: { inTopTheme: true, isLeader: true, volumeMult: 3 } }) });
    const res = await run(dir, [a1]);
    const rows = readVerdicts(dir);
    const juyu = rows.find((r) => r.advisor === '주유');
    assert.equal(juyu.stance, '출병', '상위 테마 대장주 · 거래량 3배 — 화공 적기');
    assert.match(juyu.rationale, /거래량 3배/);
    // 과열이면 거래량과 무관하게 반대
    const a2 = agenda({ id: 'AG-HOT', inputs: Object.assign(agenda().inputs, { theme: { inTopTheme: true, isLeader: true, volumeMult: 5, overheat: true } }) });
    await run(dir, [a2]);
    const hot = readVerdicts(dir).find((r) => r.agenda_id === 'AG-HOT' && r.advisor === '주유');
    assert.equal(hot.stance, '반대', '과열 — 화공 금지');
    // 견습 참고 합계가 반환·장부(제갈량 행)에 남는다
    assert.ok(typeof res.results[0].apprenticeSum === 'number', 'runCouncil 반환에 apprenticeSum');
    const syn = readVerdicts(dir).find((r) => r.agenda_id === 'AG-THEME' && r.advisor === '제갈량');
    if (syn) assert.ok('apprentice_sum' in syn, '제갈량 행에 apprentice_sum 보존');
  } finally { rm(dir); }
});

test('단계4-4: 서서 매물벽 — 52주 고점 부근 + 신용 8% = 악재 2개 → 반대', async () => {
  const dir = makeTmpDir();
  try {
    const a = agenda({ id: 'AG-WALL', inputs: Object.assign(agenda().inputs, { supply: { creditRatio: 9, nearHigh52w: true } }) });
    await run(dir, [a]);
    const seosu = readVerdicts(dir).find((r) => r.advisor === '서서');
    assert.equal(seosu.stance, '반대', '물량 부담 2개 이상');
    assert.match(seosu.rationale, /매물벽/);
  } finally { rm(dir); }
});

// ===== 지령 017 단계 2: 법정 종목별 수급 — 완전 판정(iq 1.0) =====
test('단계2: 법정 — 종목 쌍끌이(외국인·기관 2일+) + 추세 상승 → 출병 conf3·iq 1.0, 결측이면 제한 판정 0.75', async () => {
  const dir = makeTmpDir();
  try {
    // 쌍끌이 출병
    const a1 = agenda({ id: 'AG-SI', inputs: Object.assign(agenda().inputs, { stockInvestor: { foreignStreak: 3, organStreak: 2 } }) });
    await run(dir, [a1]);
    const b1 = readVerdicts(dir).find((r) => r.agenda_id === 'AG-SI' && r.advisor === '법정');
    assert.equal(b1.stance, '출병');
    assert.equal(b1.confidence, 3, '쌍끌이 확신 3');
    assert.equal(b1.input_quality, 1.0, '완전 판정');
    assert.match(b1.rationale, /쌍끌이/);
    // 동반 이탈 — hold면 회군
    const a2 = agenda({ id: 'AG-SI2', agenda_type: 'hold', inputs: Object.assign(agenda({ agenda_type: 'hold' }).inputs, { bars: downBars(), stockInvestor: { foreignStreak: -2, organStreak: -3 } }) });
    await run(dir, [a2]);
    const b2 = readVerdicts(dir).find((r) => r.agenda_id === 'AG-SI2' && r.advisor === '법정');
    assert.equal(b2.stance, '회군', '보유 점검 동반 이탈');
    // 결측이면 기존 제한 판정 유지
    const a3 = agenda({ id: 'AG-SI3' });
    await run(dir, [a3]);
    const b3 = readVerdicts(dir).find((r) => r.agenda_id === 'AG-SI3' && r.advisor === '법정');
    assert.equal(b3.input_quality, 0.75, '종목 수급 결측 — 제한 판정');
    assert.match(b3.rationale, /제한 판정/);
  } finally { rm(dir); }
});

// ===== 군주 결정(2026-11-30): 법정 매도 단독도 대칭 — 반대/회군 conf2 =====
test('단계2 대칭: 한쪽만 2일+ 순매도 + 추세 하락 → entry 반대 conf2 / hold 회군 conf2', async () => {
  const dir = makeTmpDir();
  try {
    const a1 = agenda({ id: 'AG-SYM', inputs: Object.assign(agenda().inputs, { bars: downBars(), stockInvestor: { foreignStreak: -3, organStreak: 1 } }) });
    await run(dir, [a1]);
    const b1 = readVerdicts(dir).find((r) => r.agenda_id === 'AG-SYM' && r.advisor === '법정');
    assert.equal(b1.stance, '반대');
    assert.equal(b1.confidence, 2, '매도 단독 — 쌍끌이(3)보다 약한 확신');
    const a2 = agenda({ id: 'AG-SYM2', agenda_type: 'hold', inputs: Object.assign(agenda({ agenda_type: 'hold' }).inputs, { bars: downBars(), stockInvestor: { foreignStreak: 1, organStreak: -2 } }) });
    await run(dir, [a2]);
    const b2 = readVerdicts(dir).find((r) => r.agenda_id === 'AG-SYM2' && r.advisor === '법정');
    assert.equal(b2.stance, '회군', 'hold는 회군');
  } finally { rm(dir); }
});
