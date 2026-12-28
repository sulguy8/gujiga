'use strict';

// 군사 엔진 4기능 (TSK-014 / REQ-016~019 / spec_morning.md 6장 보고 형식)
//
//  counsel(군의 해석) — collect→judge→snapshot→보고 조립→LLM 해석. 숫자 변조 금지.
//  draft(출사표 초안) — 5항목 완전 + 근거 필수, ai·false 고정(strategist 코어가 강제).
//  advise(전략 건의) — 군주 상시 명령 4기준에 걸릴 때만. 같은 원인 연속 건의 금지.
//  insight(통찰) — 일화 1~2개(각 2줄 이내·오늘 숫자 연결) + 상중하책(얻는 것·잃는 것) + 추천 1 + 군주 문구.
//
// 출력 검증기: LLM 출력의 숫자는 입력 값과 100% 일치해야 한다 — 다르면 해당 기능을
// '생략'하고 gunshi_log에 기록한다(보고는 규칙 엔진 숫자만으로). 호출은 전부 strategist
// 경유라 하루 상한(8회) 집계가 유지된다.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const http = require('node:http');

const market = require('./market');
const proximity = require('./proximity');
const judge = require('./judge');
const strategist = require('./strategist');
const state = require('./state');
const ledger = require('./ledger');
const paths = require('./paths');
const { kstParts } = require('./kst');
const council = require('./council');
const probation = require('./probation');
const vanguardPolicy = require('./vanguard_policy');
const corePlan = require('./core_plan');
const calendar = require('./market_calendar'); // 4칸 체계(지령 047) — 첫 거래일·경과 거래일 판정
const advisorCorps = require('./advisor_corps');
const orderDraftMod = require('./order_draft');

// ---------- 숫자 검증기 ----------
// 입력(판정값·스냅샷)에 있는 숫자만 출력에 허용한다.
// 허용 예외: 작은 정수(≤12 — 신호 번호·개수), 관용 상수(15·20·30·60·100), 날짜·시각.
const COMMON_INTS = new Set(['15', '20', '30', '60', '100']);

function collectNumbers(obj, out) {
  out = out || new Set();
  if (obj == null) return out;
  if (typeof obj === 'number' && Number.isFinite(obj)) {
    out.add(String(obj));
    out.add(String(Math.abs(obj)));
    return out;
  }
  if (typeof obj === 'string') {
    for (const m of obj.replace(/,/g, '').match(/\d+(?:\.\d+)?/g) || []) out.add(m);
    return out;
  }
  if (Array.isArray(obj)) {
    for (const v of obj) collectNumbers(v, out);
    return out;
  }
  if (typeof obj === 'object') {
    for (const v of Object.values(obj)) collectNumbers(v, out);
  }
  return out;
}

function verifyNumbers(text, inputs) {
  const allowed = collectNumbers(inputs);
  // 날짜·시각은 검증 대상에서 제거.
  // 지수·상품 '명칭'의 숫자도 제거(지령 050 — 12/24·12/28 사고): LLM rationale의
  // 'S&P500' 같은 명칭 속 500을 미지 수치로 오판해 signal1이 통째로 버려지고
  // '미확인(보수)'로 떨어졌다. 명칭은 수치 인용이 아니다 — 단독 수치 500은 계속 차단.
  const cleaned = String(text)
    .replace(/,/g, '')
    // 뒤 경계 (?!\.?\d) 필수(군사 지적 050 상·재확인): 없으면 "S&P 5006"의 '500'만 삼켜져
    // 미지 수치가 잔여 "6"으로 쪼개져 통과 — 명칭 '그 자체'만 지운다. 숫자로 이어질 때만
    // 경계 발동("500.5" 차단), 문장 끝 마침표("코스피200.")는 명칭으로 허용.
    .replace(/(?:S&P ?500|나스닥 ?100|코스피 ?200|KODEX ?200|TIGER ?200|러셀 ?2000|닛케이 ?225|CSI ?300|FTSE ?100|다우 ?30)(?!\.?\d)/gi, ' ')
    .replace(/\d{4}-\d{2}-\d{2}/g, ' ')
    .replace(/\d{8}/g, ' ')
    .replace(/\d{1,2}:\d{2}/g, ' ');
  const bad = [];
  for (const tok of cleaned.match(/\d+(?:\.\d+)?/g) || []) {
    if (allowed.has(tok)) continue;
    if (!tok.includes('.') && Number(tok) <= 12) continue; // 신호 번호·개수류
    if (COMMON_INTS.has(tok)) continue;
    bad.push(tok);
  }
  return { ok: bad.length === 0, bad };
}

function logGunshi(type, feature, extra, opts) {
  // extra가 type/feature를 덮지 못하게 기본 필드를 마지막에 둔다
  ledger.append('gunshi_log', Object.assign({}, extra || {}, {
    id: crypto.randomUUID(), type, feature, created_at: new Date().toISOString(),
  }), opts);
}

// 계책의 선발대 줄 조립(지령 024 규칙 2·3 — 순수 함수, 테스트 대상).
// policy: { active(플래그), ban:{banned,reasons}, probation(수습 여부) }
function vanguardCouncilLines(councilResult, agendas, policy) {
  const out = [];
  for (const r of councilResult.results) {
    if (!(r.vanguard && r.vanguard.required)) continue;
    const a = agendas.find((x) => x.id === r.agenda_id) || {};
    const name = a.name || a.ticker || r.agenda_id;
    if (!policy.active) {
      out.push(`참고: 선발대 조건 충족(${name}) — 중지 중(장료 선발대 수습, 재개는 백테스트+군주 승인)`);
      continue;
    }
    if (policy.ban && policy.ban.banned) {
      out.push(`참고: 선발대 조건 충족(${name}) — 금지 조건: ${policy.ban.reasons.join(' · ')}`);
      continue;
    }
    const sp = r.vanguard.spec || {};
    const tag = policy.probation ? '(수습)' : '';
    out.push(`선발대 출사표(장료)${tag}: ${name} 1주 지정가 ${sp.price != null ? sp.price : '현재가 근처'} · 성벽 ${sp.stop != null ? sp.stop : '진입가 -4%(종가)'} · 깃발 ${sp.flag != null ? sp.flag : '진입가 +8%(선발대 전용)'} - 채택은 군주`);
  }
  return out;
}

// 기동 명령 문구(지령 027 D — 통일 상수): 군의 [정지] 줄·안내가 모두 이 문구를 쓴다
const START_CMD = 'cd C:\\workspace\\gujiga; npm start; npm run status';

// 관문·현황판 생존 점검(루프백 /ping·/ 1초). 반환: 꺼진 서비스 이름 배열.
// 포트는 config가 정본(기본 48910·48900). 테스트는 opts.servicePorts로 주입.
function pingPort(port, pathName) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: pathName, timeout: 1000 }, (res) => {
      res.resume();
      // '응답 수신 = 생존'(상태코드 무관 — 군사 지적 12/9): 현황판 '/'는 집계 실패 시 500이어도
      // 프로세스는 떠 있는 것. [정지]는 '프로세스 꺼짐'만 알리는 표시다.
      resolve(true);
    });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
  });
}
function readPort(file, fallback) {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', file), 'utf8'));
    return cfg.port != null ? cfg.port : fallback;
  } catch (e) {
    return fallback;
  }
}
async function checkServicesDown(opts) {
  if (opts && opts.skipServiceCheck) return [];
  const ports = (opts && opts.servicePorts) || { gate: readPort('gatekeeper.json', 48910), dash: readPort('web.json', 48900) };
  // 병렬 점검(군사 지적 12/9) — 최악 지연 2초 → 1초
  const [gateUp, dashUp] = await Promise.all([pingPort(ports.gate, '/ping'), pingPort(ports.dash, '/')]);
  const down = [];
  if (!gateUp) down.push('관문');
  if (!dashUp) down.push('현황판');
  return down;
}

const WEATHER_KO = { defense: '방어', attack: '공격', neutral: '중립' };
const STAGE_KO = { wait: '대기', s1: '1차', s2: '2차', s3: '3차', halt: '중단' };

// ---------- 군의 해석(REQ-016): 조립 파이프라인 ----------
// market.collect → (신호 1·5 수동 입력 자리) → judge.judgeAll → recordStage → saveSnapshot
// → LLM 해석(숫자 검증) → spec_morning 6장 형식 보고 → 파일 기록.
async function morningCouncil(opts) {
  const collected = await market.collect(opts);

  // 수동 입력 자리(state 'signal_inputs'): 신호 5는 config/events.json 계산(collect)이 우선,
  // 파일 없을 때만 수동 폴백. 신호 1의 Aside 복사값은 입력에 쓰지 않고 '비교용'으로만
  // 스냅샷에 남긴다(지령 035 B — 자체 판정 전환).
  const manual = state.read('signal_inputs', opts) || {};
  const judgeInBase = Object.assign({}, collected.judgeInputs);
  if (judgeInBase.event_within_2d === undefined) judgeInBase.event_within_2d = manual.event_within_2d;
  if (judgeInBase.post_event_drop_pct === undefined) judgeInBase.post_event_drop_pct = manual.post_event_drop_pct;

  const history = judge.getStageHistory(opts);

  // 예비 판정(신호 1 보수 꺼짐): LLM에 보여줄 수치·책사단 입력을 만들기 위한 것.
  // 신호 1 확정은 counsel 응답 후 본판정에서 — counsel '한 호출'에 편승(호출 수 증가 0, 지령 035 B).
  const prelim = judge.judgeAll(Object.assign({}, judgeInBase, { bad_news_resilient: null }), history);

  // 책사단 편승(ARC-010 / 지령 013): 안건이 주입되면 counsel '같은 호출'에 4목소리를 함께
  // 요구한다 — 별도 AI 회차 0, 상한(8회) 집계도 이 한 번에 공유. 안건 없으면 책사단 생략.
  const agendas = Array.isArray(opts.councilAgendas) ? opts.councilAgendas : [];
  for (const a of agendas) {
    // 법정(수급) 입력: 군의가 방금 수집한 시장 전체 외국인 연속 일수를 보강(제한 판정)
    a.inputs = a.inputs || {};
    if (a.inputs.marketForeignStreak === undefined && typeof judgeInBase.foreign_net_days === 'number') {
      a.inputs.marketForeignStreak = judgeInBase.foreign_net_days;
    }
  }

  // LLM 해석 — 신뢰 입력은 판정값·수치만(장부·계좌 없음)
  const llmData = {
    weather: prelim.weather, stage: prelim.stage,
    night_future_pct: judgeInBase.night_future_pct,
    us_summary: judgeInBase.us_summary,
    kospi_close: judgeInBase.kospi_close, kospi_ma20: judgeInBase.kospi_ma20,
    signals: prelim.signals.map((s) => ({ no: s.no, on: s.on, basis: s.basis })),
    // 신호 1 판정 입력(지령 035 B): 전일 등락·미국장·야간선물 — 공시 제목은 아래 <data>로
    signal1_inputs: {
      kospi_chg1d_pct: judgeInBase.kospi_chg1d_pct != null ? judgeInBase.kospi_chg1d_pct : null,
      kosdaq_chg1d_pct: judgeInBase.kosdaq_chg1d_pct != null ? judgeInBase.kosdaq_chg1d_pct : null,
      us_summary: judgeInBase.us_summary,
      night_future_pct: judgeInBase.night_future_pct,
    },
  };
  if (agendas.length > 0) {
    llmData.council_agendas = agendas.map((a) => ({
      id: a.id, ticker: a.ticker, name: a.name || null, agenda_type: a.agenda_type,
      // 장송 입력(TSK-029): 수집된 공시만 — 없으면 필드 생략(장송은 '정보 없음'으로 답하게 지시됨)
      disclosures: a.inputs && Array.isArray(a.inputs.disclosures) ? a.inputs.disclosures : undefined,
    }));
  }
  // 책사 성장 분류 편승(지령 041): 주 첫 거래일(opts.growthWeekly)에만 미분류 케이스를
  // counsel '같은 호출'에 실어 해석/운 판정 — 호출 수 증가 0, daily_max 그대로.
  const advisorGrowth = require('./advisor_growth');
  let growthCases = [];
  if (opts.growthWeekly === true) {
    try { growthCases = advisorGrowth.pendingForWeekly(opts); } catch (e) { /* 성장 기록 실패는 군의를 막지 않는다 */ }
    if (growthCases.length > 0) {
      llmData.growth_cases = growthCases;
      llmData.existing_lessons = advisorGrowth.readLessons(opts).items
        .filter((l) => l.status !== 'discarded')
        .map((l) => ({ id: l.id, advisor: l.advisor, text: l.text }));
    }
  }

  // 신호 1 외부 자료: 당일 수집된 DART 공시 제목(있으면) — <data> 블록으로 격리(인젝션 방지).
  // 무료 뉴스 헤드라인은 고정 소스 부재로 생략(수집되면 같은 자리에 추가).
  const dartState = state.read('dart_disclosures', opts);
  const external = dartState && Array.isArray(dartState.items) && dartState.items.length > 0
    ? [`당일 수집 공시 제목(${dartState.date}): ` + dartState.items.slice(0, 20).map((i) => i.title).join(' / ')]
    : undefined;

  let marketLines = null;
  let todayActions = null;
  let counselUsed = false;
  const res = strategist.call('counsel', { data: llmData, external, councilRequested: agendas.length > 0, growthRequested: growthCases.length > 0 }, opts.strategistOpts || opts);
  // 성장 분류 반영(지령 041) — 응답 불량·숫자 근거 없는 교훈은 모듈이 거부(미분류 유지 → 다음 주 재시도)
  if (growthCases.length > 0 && res.ok && res.data && Array.isArray(res.data.growth)) {
    try {
      const gr = advisorGrowth.applyClassification(res.data.growth, opts);
      logGunshi('growth_classified', 'counsel', { applied: gr.applied, rejected: gr.rejected }, opts);
    } catch (e) {
      logGunshi('growth_failed', 'counsel', { error: String(e.message).slice(0, 80) }, opts);
    }
  }
  // 숫자 검증용 사본: 성장 분류 입력(growth_cases·existing_lessons)은 제외 — 그 수치가
  // allowed set에 들어가면 월요일마다 market_lines·signal1 검증이 느슨해진다(군사 지적 041 중간 2)
  const verifyBase = Object.assign({}, llmData);
  delete verifyBase.growth_cases;
  delete verifyBase.existing_lessons;
  if (res.ok && res.data) {
    const outText = JSON.stringify([res.data.market_lines, res.data.today_actions]);
    const check = verifyNumbers(outText, verifyBase);
    if (check.ok) {
      marketLines = (res.data.market_lines || []).slice(0, 2);
      todayActions = (res.data.today_actions || []).slice(0, 3);
      counselUsed = true;
    } else {
      logGunshi('number_mismatch', 'counsel', { bad: check.bad }, opts);
    }
  }

  // --- 신호 1 확정(지령 035 B): LLM 판정 — 실패·불리언 아님·숫자 불일치면 꺼짐(보수) ---
  let signal1 = { on: false, source: 'conservative_off', rationale: null };
  if (res.ok && res.data && res.data.signal1 && typeof res.data.signal1.on === 'boolean') {
    const s1 = res.data.signal1;
    const chk1 = verifyNumbers(JSON.stringify(s1), verifyBase);
    if (chk1.ok) {
      signal1 = {
        on: s1.on, source: 'llm',
        rationale: typeof s1.rationale === 'string' ? s1.rationale.slice(0, 120) : null,
      };
    } else {
      logGunshi('number_mismatch', 'signal1', { bad: chk1.bad }, opts);
    }
  } else {
    logGunshi('signal1_conservative', 'counsel', { reason: res.ok ? 'signal1_missing_or_invalid' : (res.reason || 'degraded') }, opts);
  }

  // 본판정 + 기록. Aside 복사값(manual.bad_news_resilient)은 스냅샷에 비교용으로만 싣는다.
  const judgeIn = Object.assign({}, judgeInBase, {
    bad_news_resilient: signal1.on, bad_news_rationale: signal1.rationale,
  });
  const j = judge.judgeAll(judgeIn, history);
  judge.recordStage(j.stage, opts);
  collected.judgeInputs.signal1_source = signal1.source;
  collected.judgeInputs.signal1_aside = manual.bad_news_resilient != null ? manual.bad_news_resilient : null;
  const snapshotFile = market.saveSnapshot(collected, j, opts);

  // ---- spec_morning 6장 형식(15줄 이내·이모지·em dash 금지) ----
  const onN = j.signals.filter((s) => s.on).length;
  const positions = (state.read('positions', opts) || []).filter((p) => p.status === 'open');
  const mode = positions.length > 0 ? '운용' : '대기';
  const action = judge.canSortieChok(j) || j.stage === 'halt' ? '[액션 필요]' : '[계획 유지]';

  const L = [];
  // [정지] 머리줄(지령 027 D): 관문·현황판이 꺼져 있으면 보고 '첫 줄'에 기동 명령과 함께.
  // 점검은 루프백 /ping 1초 — 실패·타임아웃 = 꺼짐. 포트는 각 config가 정본.
  const down = await checkServicesDown(opts);
  if (down.length > 0) {
    L.push(`[정지] ${down.join('·')} 꺼짐 - 기동: ${START_CMD}`);
  }
  L.push(`${action} 모드 ${mode} · 날씨 ${WEATHER_KO[j.weather]}`);
  L.push(`재진입 신호등 ${onN}/6 → ${STAGE_KO[j.stage]}`);
  // ---- 4칸 체계(지령 047 — 12/24 군주 결정이 '코어 혼합 50/50'을 대체) ----
  // 전부 숫자 판정(AI 0회)·주문 함수 호출 0. slots 설정이 없으면 기존 코어 줄로 폴백(하위 호환).
  const coreCfg4 = corePlan.config(opts);
  if (coreCfg4.slots) {
    try {
      // 지난 달 미완 몫 건너뜀 기록(이월 없음 — 멱등: 이미 기록되면 added 0)
      try { corePlan.recordMonthlySkips(collected.date, opts); } catch (e) { /* 기록 실패는 군의를 막지 않는다 */ }
      // 시세 맵(조회 전용 — 보유·장기 종목)
      const qmap = {};
      const symsForQ = new Set([...positions.map((p) => p.symbol), ...Object.keys(coreCfg4.long_units || {})]);
      for (const sym of symsForQ) {
        try { qmap[sym] = opts.providers.quote(sym).price; } catch (e) { /* 결측 — 평단 폴백 */ }
      }
      // 등애: 4칸 한 줄(spec 형식 — 병력 줄 아래). cash는 당일 아침 스냅샷(근사).
      const snapRows = (function readSnaps() {
        try {
          const d0 = paths.ledgerDir(paths.resolveDataDir(opts), 'daily_account_snapshot');
          if (!fs.existsSync(d0)) return [];
          return fs.readdirSync(d0).sort().flatMap((f0) => fs.readFileSync(path.join(d0, f0), 'utf8').split('\n').filter(Boolean).map((l0) => JSON.parse(l0)));
        } catch (e) { return []; }
      })().filter((r) => r.account_type === 'real');
      const cash0 = snapRows.length ? snapRows[snapRows.length - 1].start_cash : null;
      const cashUnknown = typeof cash0 !== 'number'; // 스냅샷 없음(군사 지적 047 하3) — 비율 왜곡 방지
      const ratios = corePlan.slotRatios({ positions, quotes: qmap, cash: cash0 });
      const longQty = positions.filter((p) => p.account_type === 'real' && p.slot === 'long').reduce((s, p) => s + p.qty, 0);
      // 채우는 기간 문구(spec 129행): 흐름 몫 '대기 현금'은 흐름 칸으로 센다 — 집계는 현금에
      // 들어 있으므로 문구로 표기(흐름 집계 반영은 매수 뒤).
      L.push(`4칸: 장기 ${longQty}주(${Math.round(ratios.value.long).toLocaleString('en-US')}원, ${ratios.pct.long}%) / 흐름 ${ratios.pct.flow}% / 정찰 ${ratios.pct.scout}% / 현금 ${cashUnknown ? '미상(스냅샷 없음)' : ratios.pct.cash + '%'} (목표 50/30/10/10${collected.date <= '2027-02-28' ? ' · 흐름 대기 현금은 현금 칸에 포함 표시' : ''})`);
      // 등애 되맞춤 건의: 매달 첫 거래일에만(범위 이탈 칸·금액 — 매도·매수 모두 군주 '실행')
      const isFirstTradingDay = (function () {
        const m0 = collected.date.slice(0, 7);
        for (let d0 = 1; d0 <= 31; d0++) {
          const ds0 = `${m0}-${String(d0).padStart(2, '0')}`;
          if (calendar.isTradingDay(ds0, opts)) return ds0 === collected.date;
        }
        return false;
      })();
      const filling = collected.date <= '2027-02-28'; // 장기 채우는 기간(~2027-02 말)
      const advice = corePlan.rebalanceAdvice(ratios, { filling });
      const fillingNote = advice.find((a) => a.state === 'filling');
      if (fillingNote) L.push('등애: 장기 칸 채우는 중(~2027-02 말) - 되맞춤 건의 없음');
      if (isFirstTradingDay && !cashUnknown) { // 현금 미상이면 건의 생략(틀린 건의 방지 — 군사 지적 047 하3)
        for (const a of advice.filter((x) => x.state === 'under' || x.state === 'over')) {
          L.push(`[결정] 등애 되맞춤 건의: ${a.slot} 칸 ${a.state === 'under' ? '늘림' : '줄임'} 약 ${a.diffWon.toLocaleString('en-US')}원 (${a.note}) - 군주 '실행' 필요`);
        }
      }
      // 조운 한 줄: 장기 보유·평손·재난선 거리·이번 달 몫 상태
      const elapsed = (function () {
        const m0 = collected.date.slice(0, 7);
        let n0 = 0;
        for (let d0 = 1; d0 <= 31; d0++) {
          const ds0 = `${m0}-${String(d0).padStart(2, '0')}`;
          if (ds0 > collected.date) break;
          if (calendar.isTradingDay(ds0, opts)) n0++;
        }
        return n0;
      })();
      const jl = corePlan.jounLine(collected.date, { positions, quotes: qmap, tradingDaysElapsed: elapsed }, opts);
      if (jl) L.push(jl);
      // 장기 몫 출사표(결정 항목): 종목별 20일선·급락·월말 안전판 판정 — 일봉은 조회 전용 공급자
      if (opts.providers.dailyBars) {
        const remain = corePlan.remainingMonthlyPlan(collected.date.slice(0, 7), opts);
        const closesBySymbol = {};
        for (const sym of Object.keys(remain)) {
          try {
            const bars = await opts.providers.dailyBars(sym);
            closesBySymbol[sym] = (bars || []).map((b) => b.close);
          } catch (e) { /* 결측 — 그 종목 판정 생략(표본 부족 처리) */ }
        }
        const sortie = corePlan.longSortieDrafts(collected.date, closesBySymbol, opts);
        for (const ln of sortie.lines) L.push(ln);
        // 등애 확인(spec 145행 — 군사 지적 047 하8): 출사표마다 '주문 뒤 현금 30% 이상' 한 줄
        if (sortie.drafts.length && !cashUnknown && ratios.total > 0) {
          for (const dr of sortie.drafts) {
            const cashAfterPct = Math.round(((cash0 - dr.qty * dr.price) / ratios.total) * 1000) / 10;
            L.push(`등애 확인: ${dr.symbol} 주문 뒤 현금 ${cashAfterPct}% (30% 이상 ${cashAfterPct >= 30 ? '충족' : '미달 - 관문이 차단한다'})`);
          }
        }
        // [실행]/[보류] 버튼 발송(지령 048 B): 출사표 1건당 1회용 토큰 — 주문은 군주가
        // 버튼 2단계 확인을 거쳐야만(관문 정상 경로). 발송 실패는 군의를 막지 않는다.
        for (const dr of sortie.drafts) {
          try {
            const exec = require('./telegram_exec');
            const notify2 = require('./notify');
            const full = Object.assign({
              account_type: 'real', side: 'buy', entry_low: dr.price, entry_high: dr.price,
              troops: Math.max(1, Math.floor((dr.qty * dr.price) / 10000)),
              reason: `장기 몫 출사표(${dr.trigger}) — 지령 047·048`,
            }, dr);
            const tk = exec.issueToken(full, opts);
            await notify2.send({
              kind: 'long_sortie', title: '장기 몫 출사표',
              body: `${dr.symbol} ${dr.qty}주 지정가 ${dr.price.toLocaleString('en-US')}원 (${dr.trigger === 'dip' ? '눌림' : dr.trigger === 'drop' ? '급락' : '월말 적립'}) - [실행] 2단계 확인 후 관문 경유`,
              buttons: tk.buttons,
            }, opts);
          } catch (e) { /* 버튼 발송 실패 — 군의 보고 줄은 이미 남음 */ }
        }
        // 수습 자동 개방 알림(10거래일 오작동 0 → 실전 개방)
        try {
          const exec = require('./telegram_exec');
          const prob = exec.probationStatus(opts);
          if (prob.justCleared) {
            const notify2 = require('./notify');
            await notify2.send({ kind: 'exec_open', title: '실전 [실행] 개방', body: `텔레그램 [실행] 수습 ${exec.PROBATION_DAYS}거래일 오작동 0 - 실전 자동 개방` }, opts);
          }
        } catch (e) { /* 알림 실패 무시 */ }
      }
    } catch (e) { logGunshi('four_slot_fail', 'counsel', { error: String(e.message || '').slice(0, 120) }, opts); }
  }
  // 코어 몫(지령 027 C / 031 B2): 혼합 50/50 설정(slots 없음)일 때만 — 047로 대체됨(하위 호환 유지).
  const coreLine = coreCfg4.slots ? null : corePlan.adviceLine(onN, opts);
  if (coreLine) {
    L.push(coreLine);
    try {
      const band = state.read('kodex_band', opts);
      const kPrice = opts.providers && opts.providers.quote ? (() => { try { return opts.providers.quote('069500').price; } catch (e) { return null; } })() : null;
      // 보유 반영(지령 039): 현 보유 KODEX(실전 open)의 투입 원가를 코어 몫으로 센다(군주 상책)
      const heldWon = positions.filter((p) => p.account_type === 'real' && p.symbol === '069500')
        .reduce((s, p) => s + (typeof p.avg_price === 'number' && typeof p.qty === 'number' ? p.avg_price * p.qty : 0), 0);
      const plan = corePlan.draftPlan({ signalsOn: onN, price: kPrice, band: band ? { symbol: '069500', low: band.low, high: band.high } : null, heldWon }, opts);
      for (const pl of plan.lines) L.push(pl);
      // 당일 멱등(군사 권고 7): 같은 날 코어 초안이 이미 있으면 중복 기록하지 않는다.
      // 2차 트랜치 자동 생성은 미구현(1차 체결 확인 후 — 다음 지령 명기).
      if (plan.draft) {
        const dir0 = paths.ledgerDir(paths.resolveDataDir(opts), 'core_ledger');
        const already = fs.existsSync(dir0) && fs.readdirSync(dir0).some((f) =>
          fs.readFileSync(path.join(dir0, f), 'utf8').split('\n').filter(Boolean)
            .some((l0) => { try { const r0 = JSON.parse(l0); return r0.type === 'draft' && r0.date === collected.date; } catch (e0) { return false; } }));
        if (!already) corePlan.record(Object.assign({ type: 'draft', date: collected.date }, plan.draft), opts);
      }
    } catch (e) { /* 코어 초안 실패 — 계책 줄만 유지 */ }
  }
  if (marketLines) L.push(...marketLines);
  else L.push('밤사이 해석 생략(군사 부재·숫자 불일치) — 숫자만 보고');
  for (const s of j.signals) L.push(`신호 ${s.no} ${s.on ? '켜짐' : '꺼짐'} · ${s.basis}`);
  L.push('오늘 할 일:');
  for (const a of (todayActions || ['규칙 외 행동 없음 · 관심 종목 점검'])) L.push(`- ${a}`);
  L.push('참고용, 최종 결정은 본인');

  // spec_morning 관습: 이모지·em dash 금지 — 내부 근거 문구에 섞인 em dash를 치환
  const report = L.join('\n').replace(/—/g, '-');
  const dir = path.join(paths.resolveDataDir(opts), 'briefings');
  fs.mkdirSync(dir, { recursive: true });
  const reportFile = path.join(dir, `${collected.date}-gunui.md`);
  fs.writeFileSync(reportFile, report + '\n', 'utf8');

  // 책사단 실행(편승한 응답의 council_voices 재사용 — 추가 호출 0).
  // counsel 실패·상한 초과·형식 오류면 voices가 비어 AI 4인은 폴백으로 기록된다(규칙 3인은 영향 없음).
  let councilResult = null;
  if (agendas.length > 0) {
    const voices = res.ok && res.data && Array.isArray(res.data.council_voices) ? res.data.council_voices : null;
    councilResult = await council.runCouncil(agendas, {
      dataDir: opts.dataDir,
      // DART 수집이 당일분으로 존재하면 장송을 AI 경유로(아니면 '정보 없음' 폴백 유지 — TSK-029)
      dartEnabled: agendas.some((a) => a.inputs && Array.isArray(a.inputs.disclosures)),
      aiBudgetExhausted: res.reason === 'daily_cap', // 상한 소진은 그 사유로 기록(사후 분석용)
      aiCall: () => JSON.stringify(voices), // null이면 파싱 후 비배열 — 전원 폴백
    });
  }

  // 선발대 출사표 포함(지령 023) + 운용 정책(지령 024 규칙 2·3):
  //  중지 중이거나 금지 조건(신호5 꺼짐·코스피 5일 +10% 초과)이면 출사표 대신 '참고' 한 줄.
  //  장료 의견·채점은 runCouncil에서 이미 계속되고 있다 — 여기는 계책 표기만.
  let finalReport = report;
  if (councilResult) {
    const sig5 = (j.signals || []).find((s) => s.no === 5);
    const policy = {
      active: vanguardPolicy.isActive(opts),
      ban: vanguardPolicy.ban({ signal5On: !!(sig5 && sig5.on), kospi5dPct: collected.judgeInputs.kospi_5d_pct }),
      probation: probation.isProbation(probation.VANGUARD_RULE_ID, opts),
    };
    const vg = vanguardCouncilLines(councilResult, agendas, policy);

    // 책사 부대 모의 출사표(지령 031 B3): entry 안건의 병권 5인 '출병'(가후 반대 없을 때)마다
    // 모의 초안 생성 + corps_ledger 기록. 제출·확정은 기존 실행 창 흐름(모의) — 실전 미연결.
    const corpsLines = [];
    try {
      const verdicts = council.readVerdicts(opts).filter((r) => !r.type && r.date === collected.date);
      const wl = state.read('watchlist', opts) || [];
      const agendaRows = agendas.filter((a) => a.agenda_type === 'entry' && a.ticker).map((a) => ({
        agendaType: 'entry', ticker: a.ticker, date: collected.date,
        votes: verdicts.filter((v) => v.agenda_id === a.id).map((v) => ({ advisor: v.advisor, stance: v.stance })),
        hypothesisIds: (wl.find((w) => w.symbol === a.ticker) || {}).hypothesis_ids || null,
      }));
      const quotes = {};
      for (const a of agendaRows) {
        try { quotes[a.ticker] = opts.providers.quote(a.ticker).price; } catch (e) { /* 시세 결측 — 그 성만 생략 */ }
      }
      const corps = advisorCorps.planFromCouncil(agendaRows, quotes, opts);
      for (const d of corps.drafts) {
        const ins = orderDraftMod.insertSystemDraft(d, opts);
        if (ins.saved) {
          advisorCorps.recordDraft({ advisor: d.corps, date: collected.date, symbol: d.symbol, qty: d.qty, price: d.price, draft_id: ins.row.id }, opts);
          corpsLines.push(`부대 출사표(모의·${d.corps}): ${d.symbol} ${d.qty}주 지정가 ${d.price} - 확정은 실행 창(실전 미연결)`);
        }
      }
    } catch (e) { /* 부대 초안 실패 — 계책 본문 유지 */ }

    const extra = [...vg, ...corpsLines];
    if (extra.length > 0) {
      finalReport = report + '\n' + extra.join('\n');
      fs.writeFileSync(reportFile, finalReport + '\n', 'utf8');
    }
  }

  return { report: finalReport, reportFile, snapshotFile, judgment: j, counselUsed, collected, council: councilResult };
}

// ---------- 출사표 초안(REQ-017): 근거·숫자 검증 포함 ----------
// data: { watch: {symbol, entry_low, entry_high, stop_price, target_price, deadline, troops}, signal_on }
async function draftFromSignal(data, strategistOpts) {
  // 근접 출사표 규칙(지령 023): 모든 성의 '정규' 출사표는 현재가(없으면 전일 종가)가
  // 가격대 상단 +2% 이내일 때만. 멀면 출사표를 내지 않고 '대기 — 상단까지 -x%' 기록.
  // 선발대(vanguard)는 예외(가격대 밖 진입이 목적). 현재가·전일 종가가 모두 없으면
  // 판단 불가 — 종전대로 진행(운영 경로는 가격을 공급한다).
  if (data && data.watch && data.vanguard !== true) {
    const w = data.watch;
    if ((w.price != null || w.prevClose != null) && w.entry_high != null) {
      const prox = proximity.checkEntryProximity({ price: w.price, prevClose: w.prevClose, entryHigh: w.entry_high });
      if (!prox.ok) {
        logGunshi('proximity_wait', 'draft', { symbol: w.symbol, gapPct: prox.gapPct, message: prox.message }, strategistOpts);
        return { saved: false, waiting: true, message: prox.message, gapPct: prox.gapPct };
      }
    }
  }
  // 선발대 초안 생성 금지(지령 024 규칙 2·3 — 군사 검토 12/4): 계책 줄 억제만으론 1중 방어.
  // 중지 중이면 생성 거부, 재개 후에도 금지 조건(신호5 꺼짐·결측, 코스피 5일 +10% 초과)이면 거부.
  if (data && data.vanguard === true) {
    if (!vanguardPolicy.isActive(strategistOpts)) {
      logGunshi('vanguard_inactive', 'draft', { symbol: data.watch && data.watch.symbol }, strategistOpts);
      return { saved: false, reason: 'vanguard_inactive' };
    }
    const vb = vanguardPolicy.ban({ signal5On: data.signal5On, kospi5dPct: data.kospi5dPct });
    if (vb.banned) {
      logGunshi('vanguard_banned', 'draft', { symbol: data.watch && data.watch.symbol, reasons: vb.reasons }, strategistOpts);
      return { saved: false, reason: 'vanguard_banned', reasons: vb.reasons };
    }
  }
  const res = strategist.call('draft', { data }, strategistOpts);
  if (!res.ok || !res.saved) {
    logGunshi('draft_rejected', 'draft', { reason: res.reason || 'llm_failed' }, strategistOpts);
    return { saved: false, reason: res.reason || 'llm_failed' };
  }
  // 숫자 검증: 초안의 5항목 수치가 입력(watch)과 일치해야 한다
  const check = verifyNumbers(JSON.stringify(res.row), data);
  if (!check.ok) {
    logGunshi('number_mismatch', 'draft', { bad: check.bad, draft_id: res.row.id }, strategistOpts);
    return { saved: true, warned: true, row: res.row, bad: check.bad };
  }
  return { saved: true, row: res.row };
}

// ---------- 전략 건의(REQ-018): 군주 상시 명령 4기준 ----------
// situation: { condition_impossible_all_day, wall_breached:{symbol,close,stop}, index_move_vs_expected_pct, major_news }
function detectCriterion(situation) {
  if (situation.condition_impossible_all_day === true) {
    return { criterion: 1, cause: 'condition_impossible', evidence_value: '출병 조건 종일 충족 불가' };
  }
  if (situation.wall_breached) {
    const w = situation.wall_breached;
    return { criterion: 2, cause: `wall:${w.symbol}`, evidence_value: `${w.symbol} 종가 ${w.close} < 성벽 ${w.stop}` };
  }
  const pct = situation.index_move_vs_expected_pct;
  if (typeof pct === 'number' && Math.abs(pct) >= 2) {
    return { criterion: 3, cause: `index:${pct}`, evidence_value: `지수 예상 반대 ${pct}%` };
  }
  if (situation.major_news) {
    return { criterion: 4, cause: `news:${String(situation.major_news).slice(0, 40)}`, evidence_value: String(situation.major_news) };
  }
  return null;
}

async function advise(situation, strategistOpts) {
  const hit = detectCriterion(situation || {});
  if (!hit) return { triggered: false }; // 4기준 미해당 — 침묵(호출 0)

  // 같은 기준·같은 원인 연속 건의 금지(해소 후 재발 시에만 다시)
  const dedupKey = `${hit.criterion}:${hit.cause}`;
  const st = state.read('advise_state', strategistOpts) || {};
  if (st.lastKey === dedupKey) return { triggered: true, deduped: true };

  const res = strategist.call('advise', { data: hit }, strategistOpts);
  if (!res.ok || !res.data) {
    logGunshi('degraded', 'advise', { criterion: hit.criterion }, strategistOpts);
    return { triggered: true, degraded: true, criterion: hit.criterion };
  }
  const advice = res.data;
  // 형식: 기준 번호·근거 수치·변경안·유지안
  if (advice.criterion !== hit.criterion || !advice.evidence || !advice.change_plan || !advice.keep_plan) {
    logGunshi('format_invalid', 'advise', { criterion: hit.criterion }, strategistOpts);
    return { triggered: true, degraded: true, criterion: hit.criterion };
  }
  const check = verifyNumbers(JSON.stringify(advice), hit);
  if (!check.ok) {
    logGunshi('number_mismatch', 'advise', { bad: check.bad }, strategistOpts);
    return { triggered: true, degraded: true, criterion: hit.criterion };
  }

  state.write('advise_state', { lastKey: dedupKey, at: new Date().toISOString() }, strategistOpts);
  ledger.append('advise_log', Object.assign({
    id: crypto.randomUUID(), created_at: new Date().toISOString(),
  }, advice), strategistOpts);
  return { triggered: true, advice };
}

// ---------- 통찰(REQ-019): 형식 고정·degrade 생략 ----------
// decision: { type: 'execute_wait'|'advise'|'judgment_needed', data: {숫자…} }
// opts.councilAgendas(선택): 장중 안건 — 척후 몫의 '이 호출'에 책사단 4목소리를 편승(지령 013 2항).
//   별도 AI 회차를 만들지 않는다. insight가 degrade여도 책사단은 폴백으로 기록된다.
async function insight(decision, strategistOpts, opts) {
  opts = opts || {};
  const agendas = Array.isArray(opts.councilAgendas) ? opts.councilAgendas : [];
  const data = agendas.length > 0
    ? Object.assign({}, decision.data, {
      council_agendas: agendas.map((a) => ({
        id: a.id, ticker: a.ticker, name: a.name || null, agenda_type: a.agenda_type,
        disclosures: a.inputs && Array.isArray(a.inputs.disclosures) ? a.inputs.disclosures : undefined, // 장송 입력(TSK-029)
      })),
    })
    : decision.data;
  const res = strategist.call('insight', { data, councilRequested: agendas.length > 0 }, strategistOpts);
  if (agendas.length > 0) {
    const voices = res.ok && res.data && Array.isArray(res.data.council_voices) ? res.data.council_voices : null;
    await council.runCouncil(agendas, {
      dataDir: opts.dataDir,
      dartEnabled: agendas.some((a) => a.inputs && Array.isArray(a.inputs.disclosures)), // 공시 수집 시 장송 AI 경유
      aiBudgetExhausted: res.reason === 'daily_cap',
      aiCall: () => JSON.stringify(voices),
    });
  }
  if (!res.ok || !res.data) return null; // degrade — 결정은 숫자만으로 가능(REQ-019 AC4)

  const d = res.data;
  const formatOk =
    Array.isArray(d.anecdotes) && d.anecdotes.length >= 1 && d.anecdotes.length <= 2 &&
    d.anecdotes.every((a) => typeof a === 'string' && a.split('\n').length <= 2) &&
    d.options && ['top', 'mid', 'low'].every((k) => d.options[k] && d.options[k].action && d.options[k].gain && d.options[k].lose) &&
    typeof d.recommend === 'string' &&
    typeof d.note === 'string' && d.note.includes('최종 선택은 군주');
  if (!formatOk) {
    logGunshi('format_invalid', 'insight', { decision_type: decision.type }, strategistOpts);
    return null;
  }
  // 숫자 검증은 통찰 고유 필드만 — 편승된 council_voices의 자유 텍스트 숫자로
  // 통찰 전체가 버려지는 것을 막는다(군사 지적 2026-11-26. voices는 위에서 이미 기록됨).
  const check = verifyNumbers(JSON.stringify({ anecdotes: d.anecdotes, options: d.options, recommend: d.recommend, note: d.note }), decision.data);
  if (!check.ok) {
    logGunshi('number_mismatch', 'insight', { bad: check.bad }, strategistOpts);
    return null;
  }
  return d;
}

module.exports = { morningCouncil, draftFromSignal, advise, insight, verifyNumbers, vanguardCouncilLines, checkServicesDown, START_CMD };
