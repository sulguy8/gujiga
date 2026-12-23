'use strict';

// 책사 성장 체계 (지령 041 — 동결 예외 3건째, 군주 지시 "gujiga도 고도화")
//
// 한 줄 요약: 채점에서 틀린 의견(+소수로 맞힌 의견)마다 "왜"를 남기고(재료=기계,
// 해석/운=주 1회 LLM 편승), 같은 교훈이 쌓이면 심사 대기로 올린다 — 기록·표시까지만.
// **책사 판단 규칙·가중치·표결 로직은 아무 것도 바꾸지 않는다**(교훈의 실제 반영은
// 군주 승인 + 분기 회의 + 시험 기간 뒤 — 그 전이 경로는 만들되 효과 0).
//
// 정본 규칙: Aside `trading/playbook/책사_성장일지.md` 머리(원인 3분류·숫자 근거 필수·
// 반복 3회 → 심사 대기). gujiga는 자기 채점(council_score)으로 같은 일을 하고 주 1회 대조.
//
// 장부:
//  - growth_ledger(원장): type 'case' — 채점 1건당 1행(멱등 키 verdict_id). cause는
//    '재료'(기계 판정) 또는 null(미분류 — 주 1회 LLM이 '해석'/'운'으로 채움).
//  - state 'advisor_lessons': 교훈 장부 {items:[{id, advisor, text, count, cases, status}]}
//    status: candidate(후보) → review_wait(심사 대기, 반복 3+ 자동) → trial(시험 중 —
//    **군주 승인으로만**, bin/approve-lesson.js) → applied(반영)/discarded(폐기).

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ledger = require('./ledger');
const paths = require('./paths');
const state = require('./state');
// council·market은 수집 함수 안에서 지연 로드 — /game(web_game)이 이 모듈의 읽기 전용
// summary만 쓸 때 판단 모듈이 간접 로드되지 않게(군사 경미 041, 036 동결 조건 취지).

const WEEKLY_BATCH_MAX = 10; // 주 1회 LLM 편승당 분류 상한(프롬프트 비대 방지)
const REVIEW_THRESHOLD = 3; // 반복 3회 이상 → 심사 대기(정본 규칙)
const TRIAL_SCORES = 10; // 시험 기간: 채점 10건(그림자 병기 — 현재 비활성)

function readCases(opts) {
  const d = paths.ledgerDir(paths.resolveDataDir(opts), 'growth_ledger');
  if (!fs.existsSync(d)) return [];
  const out = [];
  for (const f of fs.readdirSync(d).sort()) {
    if (!f.endsWith('.jsonl')) continue;
    for (const line of fs.readFileSync(path.join(d, f), 'utf8').split('\n')) {
      if (line.trim()) out.push(JSON.parse(line));
    }
  }
  return out;
}
function appendCase(row, opts) {
  ledger.append('growth_ledger', Object.assign({ id: crypto.randomUUID(), created_at: new Date().toISOString() }, row), opts);
}
function readLessons(opts) {
  return state.read('advisor_lessons', opts) || { items: [] };
}
function writeLessons(book, opts) {
  state.write('advisor_lessons', book, Object.assign({ message: 'state: 책사 교훈 장부(지령 041)' }, opts));
}

// --- 재료(데이터 문제) 기계 판정: 의견일 스냅샷의 결측·이월·수집 단절 표시 ---
function materialCheck(date, opts) {
  const market = require('./market'); // 지연 로드(경미 041 — 표시 경로에서 미로드)
  const snap = market.loadSnapshot(date, opts);
  if (!snap) return { material: true, basis: ['스냅샷 없음(수집 실패일)'] };
  const basis = [];
  if (Array.isArray(snap.missing) && snap.missing.length > 0) basis.push(`결측: ${snap.missing.join(',')}`);
  if (snap.sources && Object.keys(snap.sources).length === 0) basis.push('전 소스 결측(관문·수집 단절일)');
  for (const [k, v] of Object.entries(snap.sources || {})) {
    if (String(v).startsWith('carried')) basis.push(`지연 이월: ${k}=${v}`);
  }
  if (Array.isArray(snap.unverified) && snap.unverified.length > 0) basis.push(`미검증 출처: ${snap.unverified.join(',')}`);
  return { material: basis.length > 0, basis };
}

// --- 채점 결과 → 성장 케이스 수집(멱등) ---
// 대상: 타이밍(5d) 채점 hit/miss 중 ① miss 전부 ② hit인데 '소수 의견'(같은 안건에서
// 자기 stance가 다수가 아니고, 다수 쪽이 틀린 경우 — 정본: "다수가 틀렸는데 혼자 맞힌").
function collectCases(opts) {
  const council = require('./council'); // 지연 로드(경미 041)
  const rows = council.readVerdicts(opts); // 제갈량(종합) 의견도 케이스 대상(정본 — 종합도 교훈 대상)
  const byId = new Map(rows.filter((r) => !r.type).map((r) => [r.id, r]));
  const scores = rows.filter((r) => r.type === 'score' && (r.horizon || 5) === 5 && ['hit', 'miss'].includes(r.score_result));
  const scoreByVerdict = new Map(scores.map((s) => [s.verdict_id, s]));
  const existing = new Set(readCases(opts).filter((c) => c.type === 'case').map((c) => c.verdict_id));

  // 안건별 의견 모음(소수 판정용 — 종합(synthesis)·'해당 없음'은 분포에서 제외)
  const byAgenda = {};
  for (const v of rows.filter((r) => !r.type)) {
    if (v.source === 'synthesis' || v.stance === '해당 없음' || v.stance === '정보 없음') continue;
    (byAgenda[v.agenda_id] = byAgenda[v.agenda_id] || []).push(v);
  }

  let added = 0;
  for (const [vid, sc] of scoreByVerdict) {
    if (existing.has(vid)) continue;
    const v = byId.get(vid);
    if (!v) continue;
    let minority = false;
    if (sc.score_result === 'hit') {
      const peers = (byAgenda[v.agenda_id] || []).filter((p) => p.id !== v.id);
      if (peers.length >= 2) {
        const counts = {};
        for (const p of peers) counts[p.stance] = (counts[p.stance] || 0) + 1;
        const topStance = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
        if (topStance && topStance[0] !== v.stance) {
          // 다수 쪽이 틀렸나(다수 stance 의견들의 채점이 과반 miss)
          const majScores = peers.filter((p) => p.stance === topStance[0])
            .map((p) => scoreByVerdict.get(p.id)).filter(Boolean);
          const majMiss = majScores.filter((s) => s.score_result === 'miss').length;
          minority = majScores.length > 0 && majMiss > majScores.length / 2;
        }
      }
      if (!minority) continue; // 다수와 같은 hit는 대상 아님
    }
    const mat = materialCheck(v.date, opts);
    appendCase({
      type: 'case', verdict_id: vid, advisor: v.advisor, date: v.date,
      agenda_id: v.agenda_id || null, ticker: v.ticker || null,
      stance: v.stance, rationale: (v.rationale || '').slice(0, 200),
      result: sc.score_result, rel_return: sc.rel_return, minority,
      cause: mat.material ? '재료' : null, // null = 미분류(주 1회 LLM)
      cause_basis: mat.material ? mat.basis : null,
      lesson_id: null,
    }, opts);
    added++;
  }
  return { added };
}

// --- 주 1회 LLM 분류 입력(월요일 counsel 편승용) ---
function pendingForWeekly(opts) {
  return readCases(opts)
    .filter((c) => c.type === 'case' && c.cause == null)
    .slice(0, WEEKLY_BATCH_MAX)
    .map((c) => ({
      id: c.id, advisor: c.advisor, date: c.date, ticker: c.ticker, stance: c.stance,
      rationale: c.rationale, result: c.result, rel_return: c.rel_return, minority: c.minority,
    }));
}

// 교훈 문장 검증: 숫자 근거 필수(정본 규칙) + 그 숫자는 케이스 입력에 있는 것만(환각 방지).
function lessonValid(text, caseData) {
  if (typeof text !== 'string' || !text.trim()) return false;
  if (!/\d/.test(text)) return false; // 숫자 근거 없는 교훈 거부
  const gunshi = require('./gunshi');
  return gunshi.verifyNumbers(text, caseData).ok;
}

// --- LLM 분류 결과 반영(해석/운) + 교훈 장부 갱신 ---
// results: [{id, cause:'해석'|'운', lesson, same_as}] — 불량 항목은 미분류 유지(다음 주 재시도).
function applyClassification(results, opts) {
  if (!Array.isArray(results)) return { applied: 0, rejected: 0 };
  const cases = readCases(opts).filter((c) => c.type === 'case');
  const byId = new Map(cases.map((c) => [c.id, c]));
  const classified = new Set(readCases(opts).filter((c) => c.type === 'classify').map((c) => c.case_id));
  const book = readLessons(opts);
  let applied = 0;
  let rejected = 0;
  const handled = new Set(); // 결과 배열 내 같은 id 이중 적용 방지(군사 경미 041)
  for (const r of results) {
    const c = r && byId.get(r.id);
    if (!c || c.cause != null || classified.has(r.id) || handled.has(r.id)) { rejected++; continue; }
    handled.add(r.id);
    if (!['해석', '운'].includes(r.cause)) { rejected++; continue; }
    let lessonId = null;
    if (r.cause === '해석') {
      // 기존 교훈 반복(same_as): 문장 재작성 불필요 — 반복 집계만(군사 중간 4: 재인용 거부로
      // 반복이 영구 누락되는 것 방지). 새 교훈이면 문장+숫자 근거 필수.
      const sameAs = r.same_as && book.items.find((l) => l.id === r.same_as && l.advisor === c.advisor);
      if (sameAs) {
        sameAs.count += 1;
        sameAs.cases.push({ date: c.date, agenda_id: c.agenda_id, rel_return: c.rel_return });
        sameAs.updated_at = new Date().toISOString();
        if (sameAs.count >= REVIEW_THRESHOLD && sameAs.status === 'candidate') sameAs.status = 'review_wait';
        lessonId = sameAs.id;
      } else if (r.lesson) {
        if (!lessonValid(r.lesson, c)) { rejected++; continue; } // 숫자 근거 없으면 통째 거부(미분류 유지)
        lessonId = `LES-${c.advisor}-${crypto.randomUUID().slice(0, 8)}`;
        book.items.push({
          id: lessonId, advisor: c.advisor, text: String(r.lesson).slice(0, 200), count: 1,
          cases: [{ date: c.date, agenda_id: c.agenda_id, rel_return: c.rel_return }],
          status: 'candidate', trial: null,
          created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
        });
      } else {
        // 해석인데 교훈도 same_as도 없음 — 확정하면 교훈이 영구 누락(군사 중간 4): 미분류 유지
        rejected++;
        continue;
      }
    }
    // 분류 확정은 별도 행(원장 불변 — case 행 수정 금지)
    appendCase({ type: 'classify', case_id: c.id, cause: r.cause, lesson_id: lessonId }, opts);
    applied++;
  }
  writeLessons(book, opts);
  return { applied, rejected };
}

// 케이스의 최종 원인(case 행 + classify 행 병합 뷰)
function casesView(opts) {
  const all = readCases(opts);
  const classify = new Map(all.filter((c) => c.type === 'classify').map((c) => [c.case_id, c]));
  return all.filter((c) => c.type === 'case').map((c) => {
    const cl = classify.get(c.id);
    return Object.assign({}, c, cl ? { cause: cl.cause, lesson_id: cl.lesson_id } : {});
  });
}

// --- 상태 전이(군주 전용 — bin/approve-lesson.js가 부른다) ---
// '심사 대기 → 시험 중'은 이 함수로만. 코드 어디에서도 자동 호출하지 않는다(테스트로 강제).
function approveLesson(lessonId, action, opts) {
  const book = readLessons(opts);
  const l = book.items.find((x) => x.id === lessonId);
  if (!l) return { ok: false, error: '교훈 없음' };
  if (action === 'trial') {
    if (l.status !== 'review_wait') return { ok: false, error: `심사 대기 상태가 아님(현재 ${l.status})` };
    l.status = 'trial';
    l.trial = { started_at: new Date().toISOString(), scored: 0, target: TRIAL_SCORES, pairs: [] };
  } else if (action === 'apply') {
    if (l.status !== 'trial') return { ok: false, error: `시험 중 상태가 아님(현재 ${l.status})` };
    l.status = 'applied'; // 반영 '표시'만 — 판단 규칙 수정은 별도 지령(동결 해제 후)
  } else if (action === 'discard') {
    l.status = 'discarded';
  } else {
    return { ok: false, error: '알 수 없는 동작' };
  }
  l.updated_at = new Date().toISOString();
  writeLessons(book, opts);
  ledger.append('growth_ledger', { id: crypto.randomUUID(), type: 'transition', lesson_id: lessonId, action, by: 'owner_cli', created_at: new Date().toISOString() }, opts);
  return { ok: true, status: l.status };
}

// --- 시험 중 그림자 병기(비활성 자리): trial 교훈 책사의 새 채점을 세기만 한다 ---
// 교훈을 '적용한 판단'의 산출은 승인·활성화 뒤 별도 지령 — 지금은 pairs에 자리만 기록.
function trackTrial(opts) {
  const book = readLessons(opts);
  const trials = book.items.filter((l) => l.status === 'trial');
  if (trials.length === 0) return { tracked: 0 };
  const cases = casesView(opts);
  let tracked = 0;
  for (const l of trials) {
    const seen = new Set((l.trial.pairs || []).map((p) => p.verdict_id));
    // 시험은 '승인 이후' 채점분만(군사 중간 3 — 과거 케이스로 10건이 즉시 소진되는 것 방지)
    for (const c of cases.filter((x) => x.advisor === l.advisor && !seen.has(x.verdict_id)
      && String(x.created_at || '') > l.trial.started_at)) {
      if (l.trial.scored >= l.trial.target) break;
      l.trial.pairs.push({ verdict_id: c.verdict_id, date: c.date, baseline: c.result, with_lesson: null }); // 병기 자리(비활성)
      l.trial.scored += 1;
      tracked++;
    }
  }
  if (tracked > 0) writeLessons(book, opts);
  return { tracked };
}

// --- 초기 시드 + 과거 소급(1회 멱등) ---
// Aside 일지 초기 사례 2건(법정·제갈량 — 정본 파일 그대로) + 과거 채점분 케이스 적재.
function ensureBackfill(opts) {
  const st = state.read('growth_state', opts) || {};
  if (st.backfilled) return { skipped: true };
  const book = readLessons(opts);
  if (!book.items.some((l) => l.id === 'LES-법정-aside-init')) {
    book.items.push({
      id: 'LES-법정-aside-init', advisor: '법정',
      text: '외국인 순매도만으로 지수 ETF 관망은 근거가 약하다',
      count: 1, cases: [{ date: '2026-12-21', agenda_id: 'aside-초기사례', rel_return: 2.92, note: 'KODEX 외국인 11일 매도에도 당일 +2.92%' }],
      status: 'candidate', trial: null, source: 'aside_일지_초기사례',
      created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
    });
  }
  if (!book.items.some((l) => l.id === 'LES-제갈량-aside-init')) {
    book.items.push({
      id: 'LES-제갈량-aside-init', advisor: '제갈량',
      text: '관망 다수표의 근거가 출병 조건 밖 항목(외국인, 이벤트)뿐이면 규칙 출병을 막지 않는다',
      count: 1, cases: [{ date: '2026-12-21', agenda_id: 'aside-초기사례', rel_return: 2.92, note: '관망 10표, KODEX 당일 +2.92%' }],
      status: 'candidate', trial: null, source: 'aside_일지_초기사례',
      created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
    });
  }
  writeLessons(book, opts);
  const r = collectCases(opts); // 과거 채점분 전체(멱등)
  state.write('growth_state', Object.assign({}, st, { backfilled: true, backfilled_at: new Date().toISOString() }), opts);
  return { skipped: false, cases_added: r.added };
}

// --- Aside 일지 주간 대조(읽기만) ---
// Aside '## 주간 기록' 표(| 날짜 | 책사 | 안건 | 의견 | 결과 | 원인 | 교훈 후보 |)와
// gujiga 분류를 (의견일, 책사) 키로 대조 — 원인 일치율 1줄 + 불일치 목록.
function parseAsideJournal(text, refDate) {
  const sec = String(text).split('## 주간 기록')[1];
  if (!sec) return [];
  const refYear = Number(String(refDate || '2026-01-01').slice(0, 4));
  const refMonth = Number(String(refDate || '2026-01-01').slice(5, 7));
  const out = [];
  for (const line of sec.split('\n')) {
    const m = line.match(/^\|\s*([0-9/\-.]+)\s*\|\s*([^|]+)\|\s*([^|]*)\|\s*([^|]*)\|\s*([^|]*)\|\s*([^|]*)\|/);
    if (!m) continue;
    const rawDate = m[1].trim();
    let date;
    if (/^\d{4}-/.test(rawDate)) {
      date = rawDate;
    } else {
      // '12/18' 같은 연도 없는 표기: 대조 기준일(refDate)의 연도로 보되,
      // 연초에 지난해 12월 기록을 대조하는 경계는 전년으로 보정(기록월 >> 기준월).
      const [mm, dd] = rawDate.replace(/\./g, '/').split('/').map((x) => x.padStart(2, '0'));
      const year = Number(mm) > refMonth + 6 ? refYear - 1 : refYear;
      date = `${year}-${mm}-${dd}`;
    }
    out.push({ date, advisor: m[2].trim(), cause: m[6].trim() });
  }
  return out.filter((r) => r.advisor && r.cause && !/^-+$/.test(r.cause) && !/원인/.test(r.cause));
}

function weeklyCompare(date, opts) {
  if (!opts.asideRoot) return { compared: false, reason: 'asideRoot 없음' };
  const f = path.join(opts.asideRoot, 'trading', 'playbook', '책사_성장일지.md');
  if (!fs.existsSync(f)) return { compared: false, reason: '일지 없음' };
  // 주 1회 멱등: 같은 날짜 대조가 이미 있으면 재기록하지 않는다
  if (readCases(opts).some((r) => r.type === 'aside_compare' && r.date === date)) {
    return { compared: false, reason: 'already_compared' };
  }
  // 최근 1주 행만(군사 중간 6 — 전체 이력 재대조로 일치율이 누적 중복 계상되는 것 방지)
  const weekAgo = new Date(new Date(`${date}T00:00:00`).getTime() - 8 * 864e5).toISOString().slice(0, 10);
  const asideRows = parseAsideJournal(fs.readFileSync(f, 'utf8'), date) // 읽기만
    .filter((r) => r.date >= weekAgo && r.date <= date);
  if (asideRows.length === 0) return { compared: false, reason: '주간 기록 없음' };
  const ours = casesView(opts);
  let match = 0;
  let total = 0;
  const mismatches = [];
  for (const a of asideRows) {
    const mine = ours.find((c) => c.date === a.date && c.advisor === a.advisor);
    if (!mine) { mismatches.push({ date: a.date, advisor: a.advisor, aside: a.cause, ours: '케이스 없음' }); continue; }
    total++;
    const mineCause = mine.cause || '미분류';
    if (mineCause === a.cause) match++;
    else mismatches.push({ date: a.date, advisor: a.advisor, aside: a.cause, ours: mineCause });
  }
  const row = {
    id: crypto.randomUUID(), type: 'aside_compare', date,
    aside_rows: asideRows.length, matched: match, compared: total, mismatches,
    created_at: new Date().toISOString(),
  };
  ledger.append('growth_ledger', row, opts);
  return { compared: true, matched: match, total, mismatches };
}

// 화면·보고용 집계(읽기 전용)
function summary(opts) {
  const cases = casesView(opts);
  const book = readLessons(opts);
  const byAdvisor = {};
  for (const c of cases) {
    const a = (byAdvisor[c.advisor] = byAdvisor[c.advisor] || { cases: 0, 재료: 0, 해석: 0, 운: 0, 미분류: 0, recentMiss: [] });
    a.cases++;
    a[c.cause || '미분류'] = (a[c.cause || '미분류'] || 0) + 1;
    if (c.result === 'miss') a.recentMiss.push({ date: c.date, ticker: c.ticker, stance: c.stance, rel_return: c.rel_return, cause: c.cause || '미분류' });
  }
  for (const a of Object.values(byAdvisor)) a.recentMiss = a.recentMiss.slice(-3).reverse();
  return { byAdvisor, lessons: book.items };
}

module.exports = {
  collectCases, pendingForWeekly, applyClassification, casesView, approveLesson,
  trackTrial, ensureBackfill, weeklyCompare, summary, materialCheck, lessonValid,
  readLessons, parseAsideJournal, WEEKLY_BATCH_MAX, REVIEW_THRESHOLD,
};
