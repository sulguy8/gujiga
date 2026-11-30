'use strict';

// 후보 탐색 (지령 017 단계 6 / spec_weekly.md '후보 탐색' — 2026-11-27 군주 상책)
//
// 한 줄 요약: 월요일 군의(또는 신호등이 전일보다 늘어난 날)에 후보 유니버스를
// 숫자 필터로 걸러 B7 외 근거의 출병 후보(최대 3개)를 찾는다. 결과는
// '관찰(후보·미승인)'로만 기록 — 진입 대기 규칙(watchlist)은 군주 승인 후에만.
//
// 데이터 경계(중요): 전 종목 시총·재무 스캔은 그림자 공급자(관문 조회)로 불가능하다.
//  - 유니버스(candidate_universe)는 군주·군사가 채우는 목록 — 시총 3,000억 이상 여부
//    (marketCapOk)·분기 영업이익 증가(operatingProfitUp)·순욱 체력 점수(staminaScore)는
//    입력된 값만 판정하고, 없으면 '확인 필요' 걸림돌로 보고한다(지어내지 않는다).
//  - 시세 필터(낙폭·20일선 회복·60일선 하락 둔화·가격)는 일봉으로 자동 판정.
//  - C3의 '급락일 상대 강도 상위 목록'(relative_strength_log)도 외부 시드 — 없으면 데이터 없음.

const state = require('./state');

const MAX_CANDIDATES = 3;

function sma(closes, n) {
  if (closes.length < n) return null;
  return closes.slice(-n).reduce((s, x) => s + x, 0) / n;
}

// C4(낙폭 큰 우량주 반등): 60일 고점 대비 -30% 이상 + 20일선 회복(종가) +
// 60일선 하락 둔화(최근 5일 하락폭이 직전 5일의 절반 이하) + 재무 3종(입력값만).
// 걸러내기 공통: 1,000원 미만(D2)·도박판 신호 3개 이상(D1 — 입력값만).
function evaluateC4(dailyBars, meta) {
  meta = meta || {};
  const closes = (dailyBars || []).map((b) => b.close);
  const blockers = [];
  if (closes.length < 65) {
    return {
      pass: false, blockers: ['일봉 부족(65봉 미만) — 판정 불가'], cautions: [],
      drawdownPct: null, price: closes.length > 0 ? closes[closes.length - 1] : null,
      ma20: sma(closes, 20), ma5: sma(closes, 5),
    };
  }
  const price = closes[closes.length - 1];
  const cautions = []; // 탈락은 아니지만 보고에 노출할 참고 걸림돌
  if (price < 1000) blockers.push('1,000원 미만(D2 걸러내기)');
  if (meta.d1Count != null && meta.d1Count >= 3) blockers.push(`도박판 신호 ${meta.d1Count}개(D1 걸러내기)`);
  if (meta.d1Count == null) cautions.push('D1 도박판 신호 확인 필요');

  // 60일 고점은 '종가' 최고 기준(장중 고가 미사용) — 낙폭이 보수적(더 엄격)으로 측정되는 의도
  const high60 = Math.max(...closes.slice(-60));
  const drawdownPct = Math.round(((price / high60) - 1) * 1000) / 10;
  if (drawdownPct > -30) blockers.push(`60일 고점 대비 ${drawdownPct}% — -30% 미달`);

  const ma20 = sma(closes, 20);
  if (!(ma20 != null && price > ma20)) blockers.push('20일선 회복(종가) 아님');

  // 60일선 하락 둔화 — 명세 괄호 풀이 그대로 "최근 5일 하락폭이 직전 5일의 절반 이하"를
  // 종가 기준으로 판정(2026-11-27 군주 상책, 종가 해석은 2026-11-30 군주 승인 — Aside 명세 동기화 완료).
  // MA60 자체의 5봉 시프트로 재면 창에 남은
  // 급락 전 고점 봉들 때문에 -30% 낙폭 조건과 구조적으로 상충해 조건이 영구 비활성이 됨
  // — 종가 5일 하락폭이 명세 의도(급락 후 안정화)에 맞는 살아있는 지표다(보고에 해석 명시).
  const d1 = closes[closes.length - 6] - closes[closes.length - 1]; // 최근 5일(양수 = 하락)
  const d2 = closes[closes.length - 11] - closes[closes.length - 6]; // 직전 5일
  const easing = d1 <= 0 || (d2 > 0 && d1 <= d2 / 2);
  if (!easing) blockers.push('60일선 하락 둔화 아님(최근 5일 하락폭 > 직전 5일의 절반)');

  // 재무 3종 — 입력된 값만 판정, 없으면 '확인 필요'
  if (meta.marketCapOk !== true) blockers.push(meta.marketCapOk === false ? '시총 3,000억 미만' : '시총 확인 필요');
  if (meta.operatingProfitUp !== true) blockers.push(meta.operatingProfitUp === false ? '영업이익 감소' : '분기 영업이익 확인 필요');
  if (!(typeof meta.staminaScore === 'number' && meta.staminaScore >= 3)) {
    blockers.push(meta.staminaScore != null ? `순욱 체력 ${meta.staminaScore}점 — 3점 미달` : '순욱 체력 점수 확인 필요');
  }

  return { pass: blockers.length === 0, blockers, cautions, drawdownPct, price, ma20, ma5: sma(closes, 5) };
}

// C3(급락일 상대 강도): 상대 강도 상위 목록(rsLog: [{date, symbols:[]}])에 2회 이상 등장.
// 직전 반등일(코스피 +2% 이상) 지수 대비 -3%p 이하 소외면 제외하고 사유 기록(반증 증거 — 11/27 오리온·KT&G).
function evaluateC3(symbol, rsLog, reboundDay) {
  const blockers = [];
  const hits = (rsLog || []).filter((r) => Array.isArray(r.symbols) && r.symbols.includes(symbol));
  if (hits.length < 2) {
    return { pass: false, blockers: [`상대 강도 목록 등장 ${hits.length}회 — 2회 미만`], hits: hits.length };
  }
  if (reboundDay && reboundDay.relPct && typeof reboundDay.relPct[symbol] === 'number' && reboundDay.relPct[symbol] <= -3) {
    blockers.push(`반등일(${reboundDay.date}) 지수 대비 ${reboundDay.relPct[symbol]}%p 소외 — 제외(C3 반증 증거로 기록)`);
  }
  return { pass: blockers.length === 0, blockers, hits: hits.length };
}

// 가격대·성벽·깃발·기한 '초안'(군주 승인 전 참고용): 기준선 눌림 부근 진입,
// 성벽 -7%·깃발 +15%·기한 약 4주 — 단순 규칙, 승인 시 군주가 확정.
// 기준선: C4 = 20일선(회복 후 눌림) / C3 = 5일선(반등 국면 눌림 — 명세). 둘 다 없으면 현재가.
function draftLevels(baseLine, price, date) {
  const base = baseLine != null ? Math.round(baseLine) : (price != null ? Math.round(price) : null);
  if (base == null || base <= 0) return null; // 가격대 초안 불가(일봉 부족) — 0원 초안을 만들지 않는다
  const d = new Date(`${date}T00:00:00`);
  d.setDate(d.getDate() + 28);
  const deadline = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  return {
    entry_low: Math.round(base * 0.98), entry_high: Math.round(base * 1.02),
    stop_price: Math.round(base * 0.93), target_price: Math.round(base * 1.15),
    deadline,
  };
}

// 트리거: 주 첫 거래일(월요일 — 휴장이면 그 주 첫 거래일, 주간 초과수익과 같은 기준)
// 또는 신호등이 전일보다 늘어난 날. 하루 1회(candidates.date 멱등).
// isFirstTradingDay는 호출자(그림자)가 캘린더로 판정해 전달 — 없으면 요일(월) 폴백.
function candidateSearchDue(date, opts) {
  opts = opts || {};
  const prev = state.read('candidates', opts);
  if (prev && prev.date === date) return false; // 하루 1회
  if (opts.isFirstTradingDay != null) {
    if (opts.isFirstTradingDay === true) return true;
  } else if (new Date(`${date}T00:00:00`).getDay() === 1) {
    return true;
  }
  if (typeof opts.signalsToday === 'number' && typeof opts.signalsPrev === 'number') {
    return opts.signalsToday > opts.signalsPrev;
  }
  return false;
}

// 유니버스 스캔 — opts: {dataDir, now, providers:{dailyBars(symbol)→bars(120봉 권장)}, rsLog?, reboundDay?}
async function searchCandidates(opts) {
  const date = (opts.now ? new Date(opts.now) : new Date()).toISOString().slice(0, 10);
  const universe = state.read('candidate_universe', opts) || [];
  if (universe.length === 0) {
    const out = { date, items: [], none: true, reason: '후보 유니버스(candidate_universe) 비어 있음 — 군주·군사가 채운 뒤 재탐색' };
    state.write('candidates', Object.assign({ status: '관찰(후보·미승인)' }, out), opts);
    return out;
  }
  const rsLog = opts.rsLog || state.read('relative_strength_log', opts) || [];
  // 직전 반등일 소외 기록(C3 반증 — 예: 11/27 오리온·KT&G)도 장부에서 읽는다(없으면 미적용)
  const reboundDay = opts.reboundDay || state.read('rebound_day', opts) || null;
  // 전수 평가 후 상위 최대 3개 — 침묵 탈락 없음(탈락 전원 rejected에 사유 기록)
  const passed = [];
  const rejected = [];
  for (const u of universe) {
    let bars;
    try {
      bars = await opts.providers.dailyBars(u.symbol);
    } catch (e) {
      rejected.push({ symbol: u.symbol, reason: '일봉 조회 실패' });
      continue;
    }
    const c4 = evaluateC4(bars, u);
    const c3 = evaluateC3(u.symbol, rsLog, reboundDay);
    if (!c4.pass && !c3.pass) {
      // C3 반등장 소외는 반증 증거로 명세가 기록을 요구 — 사유에 항상 포함
      const c3Snub = c3.blockers.find((b) => /소외/.test(b));
      rejected.push({ symbol: u.symbol, reason: [c4.blockers[0], c3Snub || c3.blockers[0]].filter(Boolean).join(' / ') || '기준 미달' });
      continue;
    }
    const basis = c4.pass ? 'C4' : 'C3';
    passed.push({
      symbol: u.symbol, name: u.name || null,
      hypothesis: `HYP-${basis}`, basis,
      // 성장·체력·숨은 물량은 입력된 값만 — 없으면 '확인 필요'(지어내지 않는다, 명세 5항)
      growth: u.growthScore != null ? `성장 ${u.growthScore}점` : '확인 필요',
      stamina: u.staminaScore != null ? `체력 ${u.staminaScore}점` : '확인 필요',
      growth_stamina: u.staminaScore != null ? `체력 ${u.staminaScore}점` : '확인 필요', // 하위 호환
      hidden_supply: u.hiddenSupply || '확인 필요(신용·CB·보호예수·매물벽 — 서서 점검)',
      blockers: c4.pass ? c3.blockers : c4.blockers, // 다른 축의 걸림돌은 참고로 남김
      cautions: c4.cautions || [],
      drawdownPct: c4.drawdownPct,
      // 기준선: C4 = 20일선 / C3 = 5일선(반등 눌림). 가격 정보가 없으면 초안 불가(null)
      draft: draftLevels(basis === 'C4' ? c4.ma20 : c4.ma5, c4.price, date),
    });
  }
  const items = passed.slice(0, MAX_CANDIDATES);
  for (const p of passed.slice(MAX_CANDIDATES)) rejected.push({ symbol: p.symbol, reason: `적격이나 상한 ${MAX_CANDIDATES}개 초과(미선정)` });
  const out = {
    date, items, rejected,
    none: items.length === 0,
    reason: items.length === 0 ? '유니버스 전원 기준 미달(사유는 rejected 참조)' : null,
  };
  // '관찰(후보·미승인)'로만 기록 — watchlist(진입 대기)는 군주 승인 후에만(여기서 절대 쓰지 않는다)
  state.write('candidates', Object.assign({ status: '관찰(후보·미승인)' }, out), opts);
  return out;
}

module.exports = { evaluateC4, evaluateC3, candidateSearchDue, searchCandidates };
