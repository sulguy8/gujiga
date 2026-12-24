'use strict';

// 책사단 엔진 (TSK-025 / ARC-010 / REQ-028·032, 짝 시험 TST-024)
//
// 한 줄 요약: 매매 안건을 넣으면 책사 7인(규칙 3 + AI 4)의 의견과 제갈량 종합이
// 판정 장부(verdicts.jsonl, append-only)에 쌓인다. 최종 결정은 언제나 군주.
//
// 불변식:
//  - 주문 경로(gate·kis_adapter·gatekeeper·order_draft) 미접근 — 읽기 + 장부 append만(REQ-002).
//  - 곽가·법정·가후는 숫자 규칙(AI 0회, 같은 입력 → 같은 의견).
//  - AI 4인(노숙·순욱·육손·장송)은 한 번에 묶음 — 별도 회차 없음(편승, 2026-11-26 군주 확정).
//    aiCall은 호출자가 주입(군의·척후 호출에 실어 보냄). 상한 소진이면 호출 0·폴백.
//  - 폴백은 가중 0, 유효(비폴백) 4건 미만이면 종합 생략("의견 불충분").
//  - 멱등: (agenda_id, advisor) 조합당 레코드 1건 — 재실행 시 중복 0.
//  - 장송은 DART 공시 수집(TSK-029) 전까지 '정보 없음' 폴백 고정.
//
// 파일 구조 메모: ARC-010은 advisor별 파일 분리를 예시했으나, 한글 파일명의
// Windows 인코딩 위험을 피해 한 모듈 안의 함수로 구현한다(결정은 카드에 되먹임).

const fs = require('node:fs');
const path = require('node:path');

const paths = require('./paths');

const ADVISORS_RULE = ['곽가', '법정', '가후'];
const ADVISORS_AI = ['노숙', '순욱', '육손', '장송'];
const STANCES = ['출병', '관망', '반대', '회군', '보유']; // 보유: hold 전용(군주 결정 2026-11-30 — 방향 +1, 초과수익 >0 적중)
// 동률 시 보수 우선(REQ-032): 회군 > 반대 > 관망 > 출병
const CONSERVATIVE_ORDER = ['회군', '반대', '관망', '출병'];

// ---------- 장부(append-only — DAT-014) ----------
function verdictsFile(opts) {
  return path.join(paths.resolveDataDir(opts), 'council', 'verdicts.jsonl');
}
function readVerdicts(opts) {
  const f = verdictsFile(opts);
  if (!fs.existsSync(f)) return [];
  return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map(JSON.parse);
}
function appendLines(rows, opts) {
  if (rows.length === 0) return;
  // 유일성(DAT-014): 의견 행은 (agenda_id, advisor) 조합당 1건 — 위반 append는 거부
  const key = (r) => `${r.agenda_id}|${r.advisor}`;
  const have = new Set(readVerdicts(opts).filter((r) => !r.type).map(key));
  for (const r of rows) {
    if (r.type) continue; // score 이벤트 행은 별도(verdict_id당 1건 — 채점 배치가 보장)
    if (have.has(key(r))) throw new Error(`중복 거부(유일성): ${key(r)} — (agenda_id, advisor)당 의견 1건`);
    have.add(key(r));
  }
  const f = verdictsFile(opts);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.appendFileSync(f, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
}

// ---------- 관직(가중치) — <dataDir>\council\ranks.json(DAT-015 정본 경로, 없으면 전원 종사 x1) ----------
const DEFAULT_RANK = { rank: 'jongsa', weight: 1 };
function ranksFile(opts) {
  return path.join(paths.resolveDataDir(opts), 'council', 'ranks.json');
}
function readRanks(opts) {
  const f = ranksFile(opts);
  if (!fs.existsSync(f)) return null;
  return JSON.parse(fs.readFileSync(f, 'utf8'));
}
function writeRanks(ranks, opts) {
  const f = ranksFile(opts);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(ranks, null, 2) + '\n', 'utf8'); // 파생 캐시 — 장부에서 언제든 복원
  return f;
}
function rankOf(advisor, opts) {
  const ranks = readRanks(opts);
  const r = ranks && ranks[advisor];
  return r ? { rank: r.rank, weight: r.weight } : Object.assign({}, DEFAULT_RANK);
}

// ---------- 숫자 규칙 책사 3인(결정적 — AI 0회) ----------
function ma(closes, n) {
  if (closes.length < n) return null;
  const s = closes.slice(-n);
  return s.reduce((a, b) => a + b, 0) / n;
}

// 곽가 — 차트·타이밍: KIS 일봉에서 이동평균 직접 산출(ARC-010)
function adviseGwakga(agenda) {
  const bars = agenda.inputs && agenda.inputs.bars;
  if (!Array.isArray(bars) || bars.length < 20) return null; // 결측 → 폴백
  const closes = bars.map((b) => b.close);
  const last = closes[closes.length - 1];
  const ma5 = ma(closes, 5);
  const ma20 = ma(closes, 20);
  const hold = agenda.agenda_type === 'hold';
  if (last > ma5 && ma5 > ma20) {
    return hold
      ? { stance: '관망', confidence: 3, rationale: `추세 양호(현재가>5일선>20일선) — 보유 유지` }
      : { stance: '출병', confidence: 4, rationale: `정배열(현재가>5일선>20일선) — 진입 시점 양호` };
  }
  if (last < ma20) {
    return hold
      ? { stance: '회군', confidence: 3, rationale: `20일선 아래(${Math.round(last)} < ${Math.round(ma20)}) — 추세 이탈` }
      : { stance: '반대', confidence: 3, rationale: `20일선 아래 — 진입 시점 아님` };
  }
  return { stance: '관망', confidence: 2, rationale: '추세 혼조(5·20일선 사이) — 신호 대기' };
}

// 법정 — 수급: 종목별 수급 TR 확정 전까지 제한 판정(시장 전체 외국인 + 종목 5일 추세)
function adviseBeopjeong(agenda) {
  const inp = agenda.inputs || {};
  const streak = inp.marketForeignStreak;
  const bars = inp.bars;
  if (!Array.isArray(bars) || bars.length < 6) return null;
  const closes = bars.map((b) => b.close);
  const trend5 = closes[closes.length - 1] - closes[closes.length - 6];
  const hold = agenda.agenda_type === 'hold';

  // 종목별 수급(지령 017 단계 2 — TSK-029와 같은 되먹임 구조): 외국인·기관 연속 순매수(+)/순매도(-)
  // 일수가 주어지면 '완전 판정'(입력 품질 1.0). 쌍끌이(둘 다 2일+)가 가장 세다.
  const si = inp.stockInvestor;
  if (si && typeof si.foreignStreak === 'number' && typeof si.organStreak === 'number') {
    const f = si.foreignStreak;
    const o = si.organStreak;
    const tag = si.unverified ? ' (수급 TR 실응답 확인 전)' : ''; // 미검증 표기 — 장부에 남겨 사후 추적(관례)
    const mkt = (typeof streak === 'number' ? ` (시장 전체 외국인 ${streak >= 0 ? '+' : ''}${streak}일)` : '') + tag;
    if (f >= 2 && o >= 2 && trend5 > 0) {
      return { stance: '출병', confidence: 3, rationale: `종목 수급 쌍끌이: 외국인 ${f}일·기관 ${o}일 연속 순매수 + 5일 추세 상승${mkt}` };
    }
    if (f <= -2 && o <= -2 && trend5 < 0) {
      const r = `종목 수급 동반 이탈: 외국인 ${-f}일·기관 ${-o}일 연속 순매도 + 5일 추세 하락${mkt}`;
      return { stance: hold ? '회군' : '반대', confidence: 3, rationale: r };
    }
    if ((f >= 2 || o >= 2) && trend5 > 0) {
      return { stance: '출병', confidence: 2, rationale: `종목 수급: ${f >= 2 ? `외국인 ${f}일` : `기관 ${o}일`} 연속 순매수 + 5일 추세 상승${mkt}` };
    }
    // 매도 단독도 대칭(군주 결정 2026-11-30): 한쪽만 2일+ 순매도 + 추세 하락 → 반대(hold 회군) conf2
    if ((f <= -2 || o <= -2) && trend5 < 0) {
      const r = `종목 수급: ${f <= -2 ? `외국인 ${-f}일` : `기관 ${-o}일`} 연속 순매도 + 5일 추세 하락${mkt}`;
      return { stance: hold ? '회군' : '반대', confidence: 2, rationale: r };
    }
    const lean = (f >= 2 && o >= 2) ? '순매수 쏠림 있으나 5일 추세 미상승' : `뚜렷한 쏠림 없음(외국인 ${f}·기관 ${o}일)`;
    return { stance: '관망', confidence: 2, rationale: `종목 수급 ${lean}${mkt}` };
  }

  // 종목별 수급 결측 시 기존 '제한 판정'(시장 전체) — 입력 품질 0.75(일부 미확인, 지령 017)
  if (typeof streak !== 'number') return null;
  if (streak >= 2 && trend5 > 0) {
    return { stance: '출병', confidence: 2, rationale: `제한 판정(시장 전체 수급): 외국인 ${streak}일 연속 순매수 + 5일 추세 상승`, input_quality: 0.75 };
  }
  if (streak <= -2 && trend5 < 0) {
    return hold
      ? { stance: '회군', confidence: 2, rationale: `제한 판정: 외국인 ${-streak}일 연속 순매도 + 5일 추세 하락`, input_quality: 0.75 }
      : { stance: '반대', confidence: 2, rationale: `제한 판정: 외국인 ${-streak}일 연속 순매도 + 5일 추세 하락`, input_quality: 0.75 };
  }
  return { stance: '관망', confidence: 2, rationale: '제한 판정(시장 전체 수급): 뚜렷한 쏠림 없음', input_quality: 0.75 };
}

// 가후 — 리스크·반대 전담: "왜 하면 안 되나" 체크리스트
function adviseGahu(agenda) {
  const inp = agenda.inputs || {};
  const known = ['stopDistPct', 'limitRoomWon', 'recentViolations', 'captiveToday'].some((k) => inp[k] !== undefined);
  if (!known) return null; // 확인 불가 — 폴백
  const risks = [];
  if (inp.captiveToday === true) risks.push('포로일(복수 매매 금지)');
  if (typeof inp.stopDistPct === 'number' && inp.stopDistPct <= 3) risks.push(`성벽(손절선) ${inp.stopDistPct}% 이내`);
  if (typeof inp.limitRoomWon === 'number' && inp.limitRoomWon <= 0) risks.push('병력 한도 소진');
  if (typeof inp.recentViolations === 'number' && inp.recentViolations > 0) risks.push(`군령 위반 이력 ${inp.recentViolations}건`);
  const hold = agenda.agenda_type === 'hold';
  if (risks.length > 0) {
    const stance = hold && risks.some((r) => r.includes('성벽')) ? '회군' : '반대';
    return { stance, confidence: Math.min(5, 2 + risks.length), rationale: `반대 사유: ${risks.join(' · ')}` };
  }
  return { stance: '관망', confidence: 2, rationale: '반대 사유 없음(리스크 체크리스트 통과) — 그래도 긍정은 남의 몫' };
}

const RULE_FNS = { '곽가': adviseGwakga, '법정': adviseBeopjeong, '가후': adviseGahu };

// ---------- 로컬 숫자 책사(지령 017 단계 4 출신 — AI 호출 0회·결정적) ----------
// 승격 이력: 사마의·서서(12/2) → 장료·허유(지령 023) → 주유·여몽(지령 033, 군주 12/17) —
// 정식 13인, 견습 없음. 신뢰도는 채점 20건 전까지 50% 고정(지령 024 규칙 4 그대로).
// 기존 견습 시절 채점 기록은 같은 이름으로 이어서 누적(장부 변경 없음).
// 이 명부는 2027년 3월 분기 회의까지 동결(_동결원칙.md).
// 견습 명단(지령 045 — 군주 결정 12/24, 동결 예외 4번째): config/strategist.json apprentices에서
// 읽는다(설정 기반 — 수정에 배포 불필요). 표결 가중 0(참고 의견만). 판정 함수가 없는 이름은 건너뛴다.
function apprenticeRoster() {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'strategist.json'), 'utf8'));
    if (Array.isArray(j.apprentices)) {
      return j.apprentices.map((a) => (a && typeof a === 'object' ? a.name : a)).filter((n) => typeof n === 'string' && n);
    }
  } catch (e) { /* 설정 없음·파싱 실패 — 견습 없음(보수) */ }
  return [];
}
const ADVISORS_APPRENTICE = apprenticeRoster();
const ADVISORS_PROMOTED = ['사마의', '서서', '장료', '허유', '주유', '여몽']; // 정식: rank_at_time은 관직 장부(기본 종사 x1)

// 주유 — 테마 순환(숫자): 테마 데이터 공급자 확정 전까지 '정보 없음'
function adviseJuyu(agenda) {
  const th = agenda.inputs && agenda.inputs.theme;
  if (!th) {
    return { stance: '관망', confidence: 1, rationale: '테마 데이터 미연결 — 정보 없음(출처·약관 검토 후 연결)', raw_view: '정보 없음', input_quality: 0.5 };
  }
  if (th.overheat) {
    return { stance: '반대', confidence: 3, rationale: `화공 금지 — 과열(${th.overheatReason || '20일선 +20% 또는 테마 2일 연속 +5%'})` };
  }
  // 명세(지령 017): 테마 등락 상위 · 대장주 · 거래량 배수(평소 대비) — 셋 다 갖춰야 출병
  if (th.inTopTheme && th.isLeader && typeof th.volumeMult === 'number' && th.volumeMult >= 2) {
    return { stance: '출병', confidence: 3, rationale: `상위 테마 대장주 · 거래량 ${th.volumeMult}배 — 화공 적기` };
  }
  return { stance: '관망', confidence: 2, rationale: th.inTopTheme ? '상위 테마 소속 — 대장주·거래량 배수 추가 확인' : '상위 테마 아님' };
}

// 사마의 — 청산 전담(hold 전용): 보유가 없으면 '해당 없음'(레코드 생략 — undefined)
function adviseSamaui(agenda) {
  if (agenda.agenda_type !== 'hold') return undefined;
  const h = agenda.inputs && agenda.inputs.holding;
  if (!h) {
    return { stance: '관망', confidence: 1, rationale: '보유 지표 미연결 — 정보 없음', raw_view: '정보 없음', input_quality: 0.5 };
  }
  const flags = [];
  if (typeof h.stopDistPct === 'number' && h.stopDistPct <= 3) flags.push('성벽 근접');
  if (h.flagReached === true) flags.push('깃발 도달·돌파');
  if (typeof h.deadlineDdays === 'number' && h.deadlineDdays <= 1) flags.push('기한 임박(D-1 이내)');
  if (typeof h.maxDrawbackPct === 'number' && h.maxDrawbackPct >= 50) flags.push(`최고 평가익 대비 ${h.maxDrawbackPct}% 반납`);
  if (h.eventSoon === true) flags.push('근거 이벤트 전후');
  if (flags.length > 0) {
    return { stance: '회군', confidence: Math.min(5, 2 + flags.length), rationale: `회군 검토: ${flags.join(' · ')}` };
  }
  return { stance: '보유', confidence: 2, rationale: '청산 사유 없음 — 보유 유지' };
}

// 서서 — 숨은 매도 물량(숫자): 공급 데이터 확정 전까지 '정보 없음'. 12월 대주주 시즌은 날짜로 판정
function adviseSeosu(agenda) {
  const s = agenda.inputs && agenda.inputs.supply;
  const taxSeason = Number(String(agenda.date || '').slice(5, 7)) === 12;
  if (!s) {
    return {
      stance: '관망', confidence: 1,
      rationale: taxSeason
        ? '공급 데이터 미연결(정보 없음) — 단 12월 대주주 양도세 매도 시즌, 물량 부담 주의'
        : '공급 데이터 미연결(신용·공매도·CB·보호예수) — 정보 없음',
      raw_view: '정보 없음', input_quality: 0.5,
    };
  }
  const flags = [];
  if (typeof s.creditRatio === 'number' && s.creditRatio >= 8) flags.push(`신용잔고 ${s.creditRatio}%`);
  if (typeof s.shortRatio === 'number' && s.shortRatio >= 5) flags.push(`공매도 비중 ${s.shortRatio}%`);
  if (s.cbOverhang === true) flags.push('CB·BW 전환 물량');
  if (s.lockupRelease === true) flags.push('보호예수 해제 임박');
  if (s.nearHigh52w === true) flags.push('매물벽(52주 고점 부근)'); // 고점 물림 물량 — 명세(지령 017)
  if (taxSeason) flags.push('12월 대주주 양도세 시즌');
  if (flags.length >= 2) return { stance: '반대', confidence: Math.min(5, 1 + flags.length), rationale: `물량 부담: ${flags.join(' · ')}` };
  if (flags.length === 1) return { stance: '관망', confidence: 2, rationale: `물량 주의: ${flags[0]}` };
  return { stance: '관망', confidence: 2, rationale: '뚜렷한 물량 부담 없음' };
}

// 장료 — 선발대 전담(entry 전용, 지령 023): 출병 조건 충족 성이 ① 충족 후 3거래일 넘게
// 길목(가격대) 미진입 또는 ② 현재가가 가격대 상단 +5% 이상 달아남 → '출병(선발대)' 확신 3(둘 다 4).
// 선발대 = 최소 단위 1주·현재가 근처 지정가·성벽 진입가 -4%(종가)·깃발 진입가 +8%(선발대 전용).
// 충족 추적 데이터(inputs.waiting)가 없는 안건은 '해당 없음'(레코드 생략 — 사마의 선례).
function adviseJangryo(agenda) {
  if (agenda.agenda_type !== 'entry') return undefined;
  const w = agenda.inputs && agenda.inputs.waiting;
  if (!w) return undefined; // 충족 경과 추적 없음 — 해당 없음
  // ① 3거래일 '넘게' 미진입 — '미진입'은 현재가가 상단 위(overUpperPct > 0)일 때만.
  //    밴드 안이면 정규 출사표 대상이지 선발대가 아니다(군사 검토 2026-12-04).
  const notEntered = typeof w.overUpperPct === 'number' && w.overUpperPct > 0;
  const late = typeof w.metDays === 'number' && w.metDays > 3 && notEntered;
  const ranAway = typeof w.overUpperPct === 'number' && w.overUpperPct >= 5; // ② 상단 +5% 이상
  if (late || ranAway) {
    const conf = late && ranAway ? 4 : 3;
    const why = [late ? `충족 후 ${w.metDays}거래일 길목 미진입` : null, ranAway ? `상단 +${w.overUpperPct}% 이탈` : null]
      .filter(Boolean).join(' · ');
    const voice = {
      stance: '출병', confidence: conf,
      rationale: `선발대 — ${why}. 최소 1주·현재가 근처 지정가·성벽 -4%(종가)·깃발 +8%(선발대 전용)`,
      vanguard: true,
    };
    if (typeof w.price === 'number' && Number.isFinite(w.price)) {
      voice.vanguardSpec = {
        qty: 1, price: w.price,
        stop: Math.round(w.price * 0.96),  // 성벽 = 진입가 -4%(종가 판정)
        flag: Math.round(w.price * 1.08),  // 깃발 = 진입가 +8%(선발대 전용 — 기존 성의 깃발 미사용)
      };
    }
    return voice;
  }
  return { stance: '관망', confidence: 2, rationale: `선발대 사유 없음(경과 ${w.metDays != null ? w.metDays : '?'}일 · 상단 대비 ${w.overUpperPct != null ? w.overUpperPct : '?'}%)` };
}

// 허유 — 기다림의 비용 감시(entry 전용, 지령 023): 충족 경과 n거래일과 그 사이
// 대상·KODEX 수익률로 '기다림 비용' 판정. n≥5 또는 대상 +5% → 출병 4 / n 2~4 → 출병 2 / 그 밖 관망.
function adviseHeoyu(agenda) {
  if (agenda.agenda_type !== 'entry') return undefined;
  const w = agenda.inputs && agenda.inputs.waiting;
  if (!w) return undefined; // 해당 없음
  const n = typeof w.metDays === 'number' ? w.metDays : 0;
  const tgt = typeof w.targetReturnPct === 'number' ? w.targetReturnPct : 0;
  const kdx = typeof w.kodexReturnPct === 'number' ? w.kodexReturnPct : 0;
  const cost = `기다림 비용: ${n}일, 대상 ${tgt >= 0 ? '+' : ''}${tgt}%, 지수 ${kdx >= 0 ? '+' : ''}${kdx}%`;
  if (n >= 5 || tgt >= 5) return { stance: '출병', confidence: 4, rationale: `${cost} — 기다림이 수익을 갉아먹는 중` };
  if (n >= 2 && n <= 4) return { stance: '출병', confidence: 2, rationale: `${cost} — 길목 대기 장기화 조짐` };
  return { stance: '관망', confidence: 2, rationale: `${cost} — 아직 기다릴 만함` };
}

// 여몽 — 추세 추종(견습 가중 0, entry 전용, 지령 023): 눌림을 기다리지 않는 시각.
// 종가 20일선 돌파 유지 + 20일 신고가, 또는 외국인 3일 연속 순매수 + 거래량 1.5배 → 출병.
function adviseYeomong(agenda) {
  if (agenda.agenda_type !== 'entry') return undefined;
  const t = agenda.inputs && agenda.inputs.trend;
  if (!t) return undefined; // 해당 없음(추세 데이터 미공급)
  if (typeof t.close === 'number' && typeof t.ma20 === 'number' && t.close < t.ma20) {
    return { stance: '관망', confidence: 2, rationale: '20일선 아래 — 추세 아님' };
  }
  const pathA = t.breakoutHold === true && t.high20 === true;
  const pathB = typeof t.foreignStreak === 'number' && t.foreignStreak >= 3
    && typeof t.volumeMult === 'number' && t.volumeMult >= 1.5;
  if (pathA || pathB) {
    return {
      stance: '출병', confidence: 3,
      rationale: pathA ? '20일선 돌파 유지 + 20일 신고가 — 추세 진행' : `외국인 ${t.foreignStreak}일 연속 + 거래량 ${t.volumeMult}배 — 수급 추세`,
    };
  }
  return { stance: '관망', confidence: 2, rationale: '추세 조건 미충족(돌파 유지·신고가·수급 모두 부족)' };
}

// 조운 — 장기 몫 수호(견습 가중 0, hold 전용, 지령 045): 장기 칸 관점의 참고 의견.
// 성벽 여유가 있으면 '보유'(단기 등락으로 장기 칸을 헐지 않는다), 이탈이면 판단을 다른
// 책사에 넘긴다(장기 칸 자체는 성벽 판정 대상이 아니다 — 재난선은 군주 몫).
function adviseJoun(agenda) {
  if (agenda.agenda_type !== 'hold') return undefined;
  const d = agenda.inputs && typeof agenda.inputs.stopDistPct === 'number' ? agenda.inputs.stopDistPct : null;
  if (d == null) return undefined; // 해당 없음(성벽 거리 미공급)
  if (d <= 0) return { stance: '관망', confidence: 1, rationale: `성벽 이탈(${d}%) — 흐름 칸 규율 판단은 다른 책사 몫. 장기 칸이라면 재난선(원금 -30%)만 본다` };
  return { stance: '보유', confidence: 2, rationale: `장기 몫 수호 — 성벽까지 ${d}% 여유. 단기 등락으로 장기 칸을 헐지 않는다` };
}

// 등애 — 군량·비중(견습 가중 0, entry 전용, 지령 045): 매수 뒤 현금 비중(inputs.ration.cashAfterPct)
// 공급 시에만 판정 — 10% 미만 반대(4칸 군량 하한), 20% 미만 관망, 그 밖 출병(비중 규율 안).
function adviseDeungae(agenda) {
  if (agenda.agenda_type !== 'entry') return undefined;
  const r = agenda.inputs && agenda.inputs.ration;
  if (!r || typeof r.cashAfterPct !== 'number') return undefined; // 해당 없음(군량 데이터 미공급)
  const pct = Math.round(r.cashAfterPct * 10) / 10;
  if (pct < 10) return { stance: '반대', confidence: 3, rationale: `군량 부족 — 매수 뒤 현금 ${pct}%(4칸 군량 하한 10%)` };
  if (pct < 20) return { stance: '관망', confidence: 2, rationale: `군량 빠듯 — 매수 뒤 현금 ${pct}%(여유 20% 미만)` };
  return { stance: '출병', confidence: 1, rationale: `군량 여유 — 매수 뒤 현금 ${pct}%, 비중 규율 안` };
}

// (이름 유래: 견습 출신 로컬 책사 판정 함수 — 지령 033부터 전원 정식. 동결 중이라 리네임 보류.
//  지령 045: 견습 조운·등애 합류 — 설정 명단에 있으나 함수가 없는 이름은 호출부에서 건너뛴다)
const APPRENTICE_FNS = {
  '주유': adviseJuyu, '사마의': adviseSamaui, '서서': adviseSeosu,
  '장료': adviseJangryo, '허유': adviseHeoyu, '여몽': adviseYeomong,
  '조운': adviseJoun, '등애': adviseDeungae,
};

// 선발대 출사표 포함 판정(지령 023): 장료가 선발대를 외치고 제갈량 종합이 -3 이하가 아니면
// 군의 계책에 선발대 출사표를 반드시 포함한다(채택은 군주). 종합 생략(insufficient)도 포함.
function vanguardRequired(jangryoRow, syn) {
  if (!jangryoRow || jangryoRow.stance !== '출병' || jangryoRow.vanguard !== true) return false;
  if (syn && syn.insufficient !== true && typeof syn.sum === 'number' && syn.sum <= -SYNTH_THRESHOLD) return false;
  return true;
}

// ---------- AI 4인 — 묶음 호출·형식 검증·폴백 ----------
function fallbackVoice(reason) {
  return { stance: '관망', confidence: 1, rationale: reason, source: 'fallback' };
}
function validVoice(v) {
  return v && STANCES.includes(v.stance)
    && Number.isInteger(v.confidence) && v.confidence >= 1 && v.confidence <= 5
    && typeof v.rationale === 'string' && v.rationale.trim().length > 0;
}

async function aiVoices(agendas, opts) {
  const out = new Map(); // `${agenda_id}|${advisor}` → voice
  const fallbackAll = (reason) => {
    for (const a of agendas) {
      for (const adv of ADVISORS_AI) out.set(`${a.id}|${adv}`, fallbackVoice(reason));
    }
    return out;
  };
  if (opts.aiBudgetExhausted === true) return fallbackAll('군사 엔진 상한 소진(폴백)');
  if (typeof opts.aiCall !== 'function') return fallbackAll('군사 엔진 미연결(폴백)');
  let parsed;
  try {
    const raw = await opts.aiCall(agendas); // 동기·비동기 공급자 모두 허용(군의·척후 실호출은 비동기)
    parsed = JSON.parse(typeof raw === 'string' ? raw : JSON.stringify(raw));
  } catch (e) {
    return fallbackAll('군사 엔진 불가(폴백)');
  }
  if (!Array.isArray(parsed)) return fallbackAll('군사 엔진 응답 형식 오류(폴백)');
  for (const a of agendas) {
    for (const adv of ADVISORS_AI) {
      const v = parsed.find((x) => x && x.agenda_id === a.id && x.advisor === adv);
      out.set(`${a.id}|${adv}`, validVoice(v)
        ? { stance: v.stance, confidence: v.confidence, rationale: v.rationale, source: 'ai' }
        : fallbackVoice('군사 엔진 응답 형식 오류(폴백)'));
    }
  }
  return out;
}

const REL_MIN_SCORED = 20; // 신뢰도 표본 하한(지령 024 규칙 4)

// ---------- 실력 신뢰도(지령 017 단계 3 — 축소 적중률) ----------
// 장부의 score 이벤트에서 책사별 (적중+5)/(채점+10)을 타이밍(5d)·방향(20d) 따로 계산.
// 채점 0건이면 0.5(전원 50% 시작). excluded 미집계.
function computeReliability(opts) {
  const rows = readVerdicts(opts);
  const byId = new Map(rows.filter((r) => !r.type).map((r) => [r.id, r]));
  const acc = {}; // advisor → {timing:{scored,hits}, direction:{scored,hits}}
  for (const e of rows.filter((r) => r.type === 'score' && ['hit', 'miss'].includes(r.score_result))) {
    const v = byId.get(e.verdict_id);
    if (!v) continue;
    const bucket = (e.horizon || 5) === 5 ? 'timing' : 'direction';
    const a = (acc[v.advisor] = acc[v.advisor] || { timing: { scored: 0, hits: 0 }, direction: { scored: 0, hits: 0 } });
    a[bucket].scored++;
    if (e.score_result === 'hit') a[bucket].hits++;
  }
  const out = {};
  for (const adv of new Set(rows.filter((r) => !r.type).map((r) => r.advisor))) {
    const a = acc[adv] || { timing: { scored: 0, hits: 0 }, direction: { scored: 0, hits: 0 } };
    out[adv] = {};
    for (const k of ['timing', 'direction']) {
      const shrunk = Math.round(((a[k].hits + 5) / (a[k].scored + 10)) * 1000) / 1000;
      out[adv][k] = {
        scored: a[k].scored, hits: a[k].hits,
        // 표본 하한(지령 024 규칙 4 — 12/4 회고: 6건 성적이 판을 바꾼 국면 편향):
        // 채점 20건 미만이면 실력 신뢰도 0.5 고정. 축소 적중률은 rel_shrunk로 기록만.
        rel: a[k].scored >= REL_MIN_SCORED ? shrunk : 0.5,
        rel_shrunk: shrunk,
        provisional: a[k].scored < REL_MIN_SCORED, // 하한 미달 '참고 수준'
      };
    }
  }
  return out;
}

// ---------- 제갈량 종합(REQ-032 개정 — 지령 017 단계 3: 신뢰도 합산식·결정적·AI 0회) ----------
// 각 책사 점수 = 방향(출병 +1 / 관망 0 / 반대·회군 -1) × 확신(1~5) × 실력 신뢰도 × 입력 품질.
// 합계 +3 이상 → 출병 쪽, -3 이하 → 반대 쪽, 그 사이 → 관망. 폴백 제외·유효 4건 미만 생략 유지.
// reliability: computeReliability 결과(없으면 전원 0.5). agendaType: entry=타이밍 / hold=방향 신뢰도.
const SYNTH_THRESHOLD = 3;
function synthesize(verdicts, reliability, agendaType) {
  // 견습(apprentice)은 표결 제외 — 참고 합계만 따로(지령 017 단계 4)
  const valid = verdicts.filter((v) => v.source !== 'fallback' && v.source !== 'synthesis' && !v.apprentice);
  const apprentices = verdicts.filter((v) => v.apprentice && v.source !== 'fallback' && v.source !== 'synthesis');
  const bucket = agendaType === 'hold' ? 'direction' : 'timing';
  const dirOf = (s) => ((s === '출병' || s === '보유') ? 1 : (s === '반대' || s === '회군') ? -1 : 0);
  // 견습 참고 합계(같은 식 — 표결엔 미반영, 화면·보고용). 정식이 불충분해도 견습 참고치는 유실하지 않는다.
  let apprenticeSum = 0;
  for (const v of apprentices) {
    const rel = reliability && reliability[v.advisor] && reliability[v.advisor][bucket]
      ? reliability[v.advisor][bucket].rel : 0.5;
    const inputQ = typeof v.input_quality === 'number' ? v.input_quality : 1.0;
    apprenticeSum += dirOf(v.stance) * v.confidence * rel * inputQ;
  }
  apprenticeSum = Math.round(apprenticeSum * 100) / 100;
  if (valid.length < 4) return { insufficient: true, stance: null, sum: null, disagreement: null, apprenticeSum };
  let sum = 0;
  let confWeighted = 0;
  let confDen = 0;
  const counts = {};
  for (const v of valid) {
    const rel = reliability && reliability[v.advisor] && reliability[v.advisor][bucket]
      ? reliability[v.advisor][bucket].rel : 0.5;
    const inputQ = typeof v.input_quality === 'number' ? v.input_quality : 1.0;
    sum += dirOf(v.stance) * v.confidence * rel * inputQ;
    confWeighted += v.confidence;
    confDen++;
    counts[v.stance] = (counts[v.stance] || 0) + 1;
  }
  sum = Math.round(sum * 100) / 100;
  const stance = sum >= SYNTH_THRESHOLD ? '출병' : sum <= -SYNTH_THRESHOLD ? '반대' : '관망';
  // 불일치율 = 유효 의견 중 최다 입장이 아닌 비율(머릿수 기준, 폴백 제외 — REQ-031 유지)
  const maxCount = Math.max(...Object.values(counts));
  const disagreement = Math.round((1 - maxCount / valid.length) * 1000) / 10;
  return {
    insufficient: false, stance, sum, counts, bucket, apprenticeSum,
    confidence: confDen > 0 ? Math.round((confWeighted / confDen) * 10) / 10 : null,
    disagreement,
  };
}

// ---------- 오케스트레이터 ----------
// agendas: [{id, date, ticker, name, agenda_type:'entry'|'hold', inputs:{...}}]
// opts: {dataDir, aiCall(agendas)→JSON문자열, aiBudgetExhausted, now}
// 반환: {results:[{agenda_id, written, synthesis, gahu, insufficient}]}
async function runCouncil(agendas, opts) {
  opts = opts || {};
  const existing = readVerdicts(opts);
  const haveKey = new Set(existing.filter((r) => !r.type).map((r) => `${r.agenda_id}|${r.advisor}`));
  const nowIso = opts.now ? new Date(opts.now).toISOString() : new Date().toISOString();

  for (const a of agendas) {
    if (!a || !a.id || !/^\d{4}-\d{2}-\d{2}$/.test(a.date || '')) throw new Error('안건에 id·date(YYYY-MM-DD) 필수');
  }
  // 멱등: 이미 전부 기록된 안건은 AI 호출 대상에서도 제외.
  // 장송은 DART 수집 전(dartEnabled !== true) 어차피 폴백이므로 호출 필요 판정에서 뺀다.
  const fresh = agendas.filter((a) => !['곽가', '법정', '가후', ...ADVISORS_AI, '제갈량'].every((adv) => haveKey.has(`${a.id}|${adv}`)));
  const aiAdvs = opts.dartEnabled === true ? ADVISORS_AI : ADVISORS_AI.filter((x) => x !== '장송');
  const needAi = fresh.filter((a) => aiAdvs.some((adv) => !haveKey.has(`${a.id}|${adv}`)));
  const voices = needAi.length > 0 ? await aiVoices(needAi, opts) : new Map();

  const results = [];
  // 순번은 기존 줄 수 기반(score 이벤트 포함이라 건너뜀 있음 — 유일성만 보장하면 충분).
  // 단일 프로세스 전제(그림자 데몬 1개) — 동시 실행 잠금은 두지 않는다.
  let seq = existing.length;
  for (const a of agendas) {
    const rows = [];
    const mkRow = (advisor, voice) => ({
      id: `CV-${(a.date || '').replace(/-/g, '')}-${String(++seq).padStart(4, '0')}`,
      date: a.date, agenda_id: a.id, ticker: a.ticker, name: a.name || null,
      agenda_type: a.agenda_type, advisor,
      stance: normalizeStance(voice.stance, a.agenda_type),
      confidence: voice.confidence, rationale: voice.rationale,
      // 입력 품질(지령 017): 명시값 > 폴백 0.5 > 기본 1.0
      input_quality: voice.input_quality != null ? voice.input_quality : ((voice.source === 'fallback' || voice.raw_view === '정보 없음') ? 0.5 : 1.0), // 정보 없음도 0.5(군주 결정 2026-11-30)
      source: voice.source, rank_at_time: rankOf(advisor, opts),
      score_result: 'pending', rel_return: null, scored_at: null,
      disagreement: voice.disagreement !== undefined ? voice.disagreement : null,
      created_at: nowIso,
    });

    // 규칙 3인
    for (const adv of ADVISORS_RULE) {
      if (haveKey.has(`${a.id}|${adv}`)) continue;
      const v = RULE_FNS[adv](a);
      rows.push(mkRow(adv, v ? Object.assign({ source: 'rule' }, v) : fallbackVoice('입력 결측(폴백)')));
    }
    // AI 4인 — 장송은 DART 수집 전까지 '정보 없음' 고정(지령 012)
    for (const adv of ADVISORS_AI) {
      if (haveKey.has(`${a.id}|${adv}`)) continue;
      if (adv === '장송' && opts.dartEnabled !== true) {
        rows.push(mkRow(adv, fallbackVoice('공시 수집 전 — 정보 없음(DART, TSK-029 대기)')));
        continue;
      }
      rows.push(mkRow(adv, voices.get(`${a.id}|${adv}`) || fallbackVoice('군사 엔진 미연결(폴백)')));
    }
    // 로컬 숫자 책사: 승격 2인(사마의·서서 — 정식·표결 포함) + 견습(주유 — 가중 0·표결 제외).
    // 사마의는 hold 전용(entry는 '해당 없음' — 레코드 생략). 주유 승격은 채점 뒤 군주 심사.
    for (const adv of [...ADVISORS_PROMOTED, ...ADVISORS_APPRENTICE]) {
      if (haveKey.has(`${a.id}|${adv}`)) continue;
      // 이미 종합(제갈량)까지 끝난 구장부 안건에 소급 추가하지 않는다(과거 날짜 행 → 즉시 채점 방지)
      if (haveKey.has(`${a.id}|제갈량`)) continue;
      const fn = APPRENTICE_FNS[adv];
      if (!fn) continue; // 설정 명단에 있으나 판정 함수 없음(지령 045) — 좌석 표시만, 의견 생략
      const v = fn(a);
      if (v === undefined) continue; // 해당 없음
      const row = mkRow(adv, Object.assign({ source: 'rule' }, v));
      row.raw_view = v.raw_view || null;
      if (v.vanguard === true) { // 장료 선발대(지령 023) — 장부에 스펙까지 보존
        row.vanguard = true;
        row.vanguard_spec = v.vanguardSpec || null;
      }
      if (ADVISORS_APPRENTICE.includes(adv)) {
        row.apprentice = true;
        row.rank_at_time = { rank: 'apprentice', weight: 0 };
      } // 승격 2인은 mkRow 기본(rankOf — 관직 장부, 기본 종사 x1) 그대로 — 표결 포함
      rows.push(row);
    }

    // 제갈량 종합(이번에 새로 쓴 행 + 기존 행 합산 — 멱등 재실행 대비)
    const all = existing.filter((r) => !r.type && r.agenda_id === a.id).concat(rows);
    const opinions = all.filter((r) => r.advisor !== '제갈량');
    const reliability = computeReliability(opts);
    const syn = synthesize(opinions, reliability, a.agenda_type);
    let synRow = null;
    if (!syn.insufficient && !haveKey.has(`${a.id}|제갈량`)) {
      // AI 전원 폴백이면 종합에 명시(군주 명 2026-12-02): 숫자 책사만의 종합임을 장부·화면에서 바로 알게.
      // (승격으로 AI 0이어도 유효 4건이 돼 종합이 서는 날이 생겼다 — 그 날의 종합은 성격이 다름을 표시)
      const aiRows = opinions.filter((o) => ADVISORS_AI.includes(o.advisor));
      const aiAllFallback = aiRows.length > 0 && aiRows.every((o) => o.source === 'fallback');
      synRow = mkRow('제갈량', {
        stance: syn.stance, confidence: Math.max(1, Math.min(5, Math.round(syn.confidence || 1))),
        rationale: `${aiAllFallback ? 'AI 책사 응답 없음 — 숫자 책사만의 종합. ' : ''}신뢰도 합산 ${syn.sum >= 0 ? '+' : ''}${syn.sum}(${STANCES.map((s) => `${s} ${syn.counts[s] || 0}`).join(' · ')} — 임계 ±${SYNTH_THRESHOLD}, ${syn.bucket === 'direction' ? '방향' : '타이밍'} 신뢰도)`,
        source: 'synthesis', disagreement: syn.disagreement,
      });
      if (aiAllFallback) synRow.ai_all_fallback = true; // 장부 필드 — 화면·주간 보고가 조건 없이 걸러 쓰게
      synRow.apprentice_sum = syn.apprenticeSum != null ? syn.apprenticeSum : null; // 견습 참고 합계 — 장부 보존(화면·보고용)
      rows.push(synRow);
    }
    appendLines(rows, opts);
    for (const r of rows) haveKey.add(`${r.agenda_id}|${r.advisor}`);

    // 선발대 출사표 포함 판정(지령 023): 장료 선발대 + 종합 -3 이하 아님 → 계책에 필수 포함
    const jangryoRow = opinions.find((r) => r.advisor === '장료') || null;
    const vgRequired = vanguardRequired(jangryoRow, syn);

    results.push({
      agenda_id: a.id, written: rows.length,
      // 완전 멱등 재실행이면 이번에 쓴 행이 없어도 기존 제갈량 행을 실어준다(호출자 오해 방지)
      synthesis: synRow || all.find((r) => r.advisor === '제갈량') || null,
      gahu: opinions.find((r) => r.advisor === '가후') || null, // 항상 별도 표시(REQ-032)
      insufficient: syn.insufficient === true,
      apprenticeSum: syn.apprenticeSum != null ? syn.apprenticeSum : null, // 견습 참고 합계(표결 미반영)
      vanguard: jangryoRow && jangryoRow.vanguard === true
        ? { required: vgRequired, spec: jangryoRow.vanguard_spec || null, confidence: jangryoRow.confidence }
        : null, // 장료 선발대 아닐 땐 null
    });
  }
  return { results };
}

// 미보유(entry) 안건의 '회군'은 '반대'로 정규화(REQ-028)
function normalizeStance(stance, agendaType) {
  if (stance === '회군' && agendaType !== 'hold') return '반대';
  if (stance === '보유' && agendaType !== 'hold') return '출병'; // 보유는 hold 전용 — entry에선 방향(+1) 보존
  return stance;
}

module.exports = {
  runCouncil, synthesize, computeReliability, readVerdicts, appendLines, verdictsFile,
  readRanks, writeRanks, ranksFile, normalizeStance, vanguardRequired,
  ADVISORS_RULE, ADVISORS_AI, ADVISORS_APPRENTICE, ADVISORS_PROMOTED, STANCES, APPRENTICE_FNS,
};
