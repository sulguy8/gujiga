'use strict';

// 척후 약식 책사 회의 (지령 017 단계 5 / spec_scout.md 6절 — 2026-11-27 군주 상책)
//
// 한 줄 요약: 척후가 [액션 필요]를 띄운 성(최대 2개)마다 숫자 책사만으로
// 빠른 판정을 내려 '관망 / 군주 판단 필요' 둘 중 하나로 보고한다.
// AI 호출 0회·주문 0·공식 채점(verdicts 장부) 제외 — 기록은 scout_last.json에만.
//
// 입력 데이터는 주입(providers/fetchData) — 운영은 네이버 JSON 조회(일봉 60개·투자자 동향),
// 테스트는 가짜 데이터. 조회 실패 성은 건너뛴다(척후 본대의 '그 종목만 건너뜀'과 동일).

const state = require('./state');

const MAX_TARGETS = 2; // 알림 대상 성 최대 2개(명세)

function sma(closes, n) {
  if (closes.length < n) return null;
  return closes.slice(-n).reduce((s, x) => s + x, 0) / n;
}

// 60일선 기울기. 봉이 넉넉하면(70개+) 진짜 MA60 기울기(오늘 MA60 − 5봉 전 MA60)와
// 가속(5봉 전 기울기보다 가파른 음수)을 쓰고, 60~69개면 3분할 평균(전·중·후 20봉) 근사,
// 60개 미만이면 null(곽가는 안전하게 '관망'으로 강하).
function ma60Slope(closes) {
  const mean = (a) => a.reduce((s, x) => s + x, 0) / a.length;
  if (closes.length >= 70) {
    const maAt = (off) => mean(closes.slice(closes.length - off - 60, closes.length - off));
    const slope = maAt(0) - maAt(5);
    // 70~74봉은 직전 기울기를 못 구해 MA60 하락이면 전부 '가속' 취급(보수 방향 — 신규 상장 직후만 해당)
    const slopePrev = closes.length >= 75 ? maAt(5) - maAt(10) : null;
    const accel = slope < 0 && (slopePrev == null || slope < slopePrev);
    return { slope, accel };
  }
  if (closes.length < 60) return { slope: null, accel: false };
  const last60 = closes.slice(-60);
  const a = mean(last60.slice(0, 20));
  const b = mean(last60.slice(20, 40));
  const c = mean(last60.slice(40, 60));
  const slope = c - a;
  const accel = (c - b) < 0 && (c - b) < (b - a); // 하락이 더 가팔라짐
  return { slope, accel };
}

// 약식 판정 1성. target: {symbol, kind:'position'|'watch', position?, hypothesis_ids, entry_low?, entry_high?}
// data: {bars:[{close,volume}...오름차순], price, indexChgPct?, investorNet?}
function judgeMini(target, data) {
  const votes = {};
  const notes = {};
  const closes = (data.bars || []).map((b) => b.close);
  const price = data.price != null ? data.price : (closes[closes.length - 1] || null);
  const prev = data.bars && data.bars.length >= 2 ? data.bars[data.bars.length - 2] : null;
  const today = data.bars && data.bars.length >= 1 ? data.bars[data.bars.length - 1] : null;
  const volOf = (b) => (b && (b.volume != null ? b.volume : b.vol)) || null; // KIS 일봉은 vol, 네이버는 volume
  const dayChgPct = prev && prev.close ? ((price / prev.close) - 1) * 100 : null;
  const volRatio = volOf(prev) ? (volOf(today) / volOf(prev)) * 100 : null;
  const ma5 = sma(closes, 5);
  const ma20 = sma(closes, 20);
  const { slope: slope60, accel: downAccel } = ma60Slope(closes);

  // 곽가 — 추세: 20일선 위 + 60일선 상승(또는 둔화 — 하락 가속만 아니면) + 5일선 아래 눌림 → 출병
  //          / 60일선 하락 가속 → 반대 / 그 밖 관망
  if (downAccel) votes['곽가'] = '반대';
  else if (ma20 != null && ma5 != null && slope60 != null && price > ma20 && price < ma5) votes['곽가'] = '출병';
  else votes['곽가'] = '관망';

  // 법정 — 수급: 지수 대비 상대 등락 ±2%p·거래량 150% 기준(+외국인 방향 한 단어)
  const relPct = dayChgPct != null && data.indexChgPct != null ? dayChgPct - data.indexChgPct : null;
  if (relPct != null && relPct >= 2 && volRatio != null && volRatio >= 150) votes['법정'] = '출병';
  else if (relPct != null && relPct <= -2) votes['법정'] = '반대';
  else votes['법정'] = '관망';
  if (data.investorNet) notes['법정'] = `시장 외국인 ${data.investorNet}`;

  // 가후 — 반대 조건: 성벽 -3% 이내(이탈 포함 — 이미 뚫렸으면 더 위험) / 당일 +10% 이상(화공)
  //          / 20일선 +20% 이상 / 근거 가설 없음
  const stop = target.position && target.position.stop_price;
  const stopNear = stop != null && price != null && ((price - stop) / stop) * 100 <= 3;
  const fireAttack = dayChgPct != null && dayChgPct >= 10;
  const overMa20 = ma20 != null && price != null && ((price / ma20) - 1) * 100 >= 20;
  const noHyp = !Array.isArray(target.hypothesis_ids) || target.hypothesis_ids.length === 0;
  votes['가후'] = (stopNear || fireAttack || overMa20 || noHyp) ? '반대' : '관망';

  // 주유(정식 — 지령 033) — 화공 감시: 당일 +10% 이상·거래량 300% 이상
  votes['주유'] = (fireAttack && volRatio != null && volRatio >= 300) ? '화공 의심' : '조용';

  // 장료 — 선발대(지령 023 / spec_scout 6절): 출병 조건 충족 성이 상단 +5% 이상이거나
  // 충족 3거래일 넘게 미진입이면 '선발대'. 충족 추적(waiting) 없는 성은 생략.
  if (target.kind !== 'position' && target.waiting) {
    const w = target.waiting;
    const notEntered = typeof w.overUpperPct === 'number' && w.overUpperPct > 0; // 밴드 안이면 정규 출사표 대상(군사 검토 12/4)
    const late = typeof w.metDays === 'number' && w.metDays > 3 && notEntered;
    const ranAway = typeof w.overUpperPct === 'number' && w.overUpperPct >= 5;
    votes['장료'] = (late || ranAway) ? '선발대' : '관망';
  }

  // 사마의(정식 — 12/2 승격) — 청산(보유 성만): 성벽 근접·깃발 도달·기한 D-1·최고 평가익 50% 반납
  if (target.kind === 'position') {
    const p = target.position || {};
    const flagHit = p.target_price != null && price != null && price >= p.target_price;
    const dday = p.deadlineDdays != null && p.deadlineDdays <= 1;
    const drawback = p.maxDrawbackPct != null && p.maxDrawbackPct >= 50;
    votes['사마의'] = (stopNear || flagHit || dday || drawback) ? '회군 검토' : '보유';
  }

  // 결론(명세 그대로 2택): ① 보유 성에서 사마의 회군 검토
  //  ② 진입 가격대 안의 성(관심 종목)이 근거 가설이 있고 곽가·법정 중 하나 이상 출병이며 가후 반대가 아님
  //  → '군주 판단 필요'. 그 밖은 '관망'. 보유 성은 ①만(명세 — 출병 조합 확장 없음).
  const inEntryBand = target.entry_low != null && target.entry_high != null && price != null
    && price >= target.entry_low && price <= target.entry_high;
  const bullVote = votes['곽가'] === '출병' || votes['법정'] === '출병';
  const entryCase = target.kind !== 'position' && inEntryBand && !noHyp && bullVote && votes['가후'] !== '반대';
  const result = (votes['사마의'] === '회군 검토' || entryCase) ? '군주 판단 필요' : '관망';

  return { votes, notes, result };
}

// 약식 회의 실행·기록. targets 최대 2개만. opts: {dataDir, now, fetchData(target)→data|Promise}
// scout_last.json(state 'scout_last')의 mini_council을 이번 회차 결과로 갱신(최신 상태 파일 — 누적 아님).
async function runMiniCouncil(targets, opts) {
  const nowIso = (opts.now instanceof Date ? opts.now : new Date(opts.now || Date.now())).toISOString();
  const judged = [];
  let skipped = 0;
  for (const t of (targets || []).slice(0, MAX_TARGETS + 1)) {
    if (judged.length >= MAX_TARGETS) break;
    let data;
    try {
      data = await opts.fetchData(t); // 동기·비동기 공급자 모두 허용(운영은 네이버 JSON — 비동기)
    } catch (e) {
      skipped++;
      continue; // 조회 실패 성은 건너뜀(척후 본대와 동일)
    }
    const r = judgeMini(t, data);
    judged.push({ time: nowIso, code: t.symbol, votes: r.votes, result: r.result, notes: r.notes });
  }
  // 전원 조회 실패 회차는 기록을 덮어쓰지 않는다(직전 유효 회차 보존)
  if (judged.length > 0) {
    const last = state.read('scout_last', opts) || {};
    last.mini_council = judged; // 최신 회차로 덮어쓰기 — 공식 채점(verdicts) 밖
    last.updated_at = nowIso;
    state.write('scout_last', last, opts);
  }
  return { judged, skipped };
}

module.exports = { judgeMini, runMiniCouncil };
