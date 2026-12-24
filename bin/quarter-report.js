'use strict';

// 3월 분기 회의 자료 자동 생성 (지령 042 A) — 집계·표시만, 판단·설정 변경 0, 추정·보간 금지.
//
// 사용법(아무 PowerShell): node bin\quarter-report.js [시작일] [끝일]
//   기본: 2026-11-24(실전 시작) ~ 오늘(KST). 전부 읽기 전용 — 산출물 2개만 저장:
//   _campaign/reports/분기자료-YYYYMMDD.md · _campaign/reports/승인카드-목록.md
//
// 안건 정본: Aside 군영.md '3월 분기 회의 안건함'(9건, 12/23 정리 — 읽기만).
// 데이터 없으면 '기록 없음'으로 적는다(없는 숫자를 만들지 않는다).

const fs = require('node:fs');
const path = require('node:path');

const paths = require('../src/paths');
const state = require('../src/state');
const council = require('../src/council');
const benchmark = require('../src/benchmark');
const nation = require('../src/nation');
const growth = require('../src/advisor_growth');

const D = paths.resolveDataDir({});
const FROM = process.argv[2] || '2026-11-24';
const TO = process.argv[3] || new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
const won = (n) => (typeof n === 'number' && Number.isFinite(n) ? Math.round(n).toLocaleString('en-US') : '기록 없음');
const pct = (n, d) => (typeof n === 'number' && Number.isFinite(n) ? n.toFixed(d == null ? 1 : d) : '기록 없음');

function ledgerRows(name) {
  const dir = paths.ledgerDir(D, name);
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const f of fs.readdirSync(dir).sort()) {
    if (!f.endsWith('.jsonl')) continue;
    for (const line of fs.readFileSync(path.join(dir, f), 'utf8').split('\n')) {
      if (line.trim()) out.push(JSON.parse(line));
    }
  }
  return out;
}
const inRange = (d) => d && d >= FROM && d <= TO;

// ---------- 안건 1: 눌림(곽가) vs 추세(여몽) ----------
function agenda1() {
  const rows = council.readVerdicts({});
  const verdicts = rows.filter((r) => !r.type);
  const scores = new Map(rows.filter((r) => r.type === 'score' && (r.horizon || 5) === 5 && ['hit', 'miss'].includes(r.score_result)).map((s) => [s.verdict_id, s]));
  const stat = (adv) => {
    const mine = verdicts.filter((v) => v.advisor === adv && inRange(v.date) && scores.has(v.id));
    const hits = mine.filter((v) => scores.get(v.id).score_result === 'hit').length;
    return { n: mine.length, hits, rate: mine.length ? Math.round((hits / mine.length) * 1000) / 10 : null };
  };
  const g = stat('곽가');
  const y = stat('여몽');
  // 같은 안건에서 둘이 갈린 날
  const split = [];
  const byAgenda = {};
  for (const v of verdicts.filter((v2) => ['곽가', '여몽'].includes(v2.advisor) && inRange(v2.date))) {
    (byAgenda[v.agenda_id] = byAgenda[v.agenda_id] || {})[v.advisor] = v;
  }
  for (const [aid, pair] of Object.entries(byAgenda)) {
    if (!pair['곽가'] || !pair['여몽'] || pair['곽가'].stance === pair['여몽'].stance) continue;
    const gs = scores.get(pair['곽가'].id);
    const ys = scores.get(pair['여몽'].id);
    split.push(`| ${pair['곽가'].date} | ${pair['곽가'].ticker || '시장'} | 곽가 ${pair['곽가'].stance}(${gs ? gs.score_result : '채점 전'}) | 여몽 ${pair['여몽'].stance}(${ys ? ys.score_result : '채점 전'}) | ${gs && gs.rel_return != null ? gs.rel_return + '%p' : '-'} |`);
  }
  const L = ['## 안건 1. 눌림(곽가) vs 추세(여몽)', ''];
  L.push('| 책사 | 표본(채점) | 적중 | 적중률 |');
  L.push('|---|---|---|---|');
  const rateStr = (r) => (r == null ? '기록 없음' : `${pct(r)}%`);
  L.push(`| 곽가(눌림) | ${g.n}${g.n < 20 ? ' (참고 수준 — 20건 미만)' : ''} | ${g.hits} | ${rateStr(g.rate)} |`);
  L.push(`| 여몽(추세) | ${y.n}${y.n < 20 ? ' (참고 수준 — 20건 미만)' : ''} | ${y.hits} | ${rateStr(y.rate)} |`);
  L.push('');
  L.push('참고: 여몽은 12/17 정식 승격이라 채점 확정 표본이 아직 없다(채점은 의견 5거래일 뒤) — 3월까지 쌓인다.');
  L.push('');
  if (split.length) {
    L.push('둘이 갈린 날:', '', '| 날짜 | 안건 | 곽가 | 여몽 | 상대수익 |', '|---|---|---|---|---|', ...split);
  } else {
    L.push('둘이 갈린 안건: 기록 없음(구간 내 동일 안건 상반 의견 0건)');
  }
  return L;
}

// ---------- 안건 2·4: 규모·성적(실전·세력전 vs 기준선, 월별) ----------
function monthOf(d) { return d.slice(0, 7); }
function agenda24() {
  const L = ['## 안건 2·4. 규모·성적 (기준선 = 매달 KODEX 200 정액 매수 규칙의 기존 benchmark 원장)', ''];
  const flowsReal = benchmark.flows({}, 'real');
  L.push(`순투입 기준(record-flow 장부): 시작 500,000 ${flowsReal.map((f) => `${f.date} ${f.amount >= 0 ? '+' : ''}${won(f.amount)}`).join(' · ') || '(입출금 기록 없음)'}`);
  const s = benchmark.summary({});
  if (!s) {
    L.push('', '기준선 원장 없음 — 기록 없음');
    return L;
  }
  L.push('', '누적(오늘까지):', '');
  L.push('| 구분 | 수익률 | 최대 낙폭 | 비고 |');
  L.push('|---|---|---|---|');
  L.push(`| 실전(순투입 ${won(s.ours && s.ours.netInvested)}원) | ${pct(s.ours && s.ours.returnPct)}% | ${pct(s.ours && s.ours.mddPct)}% | daily_account_snapshot 기준 |`);
  L.push(`| 기준선(KODEX 보유) | ${pct(s.bench && s.bench.returnPct)}% | ${pct(s.bench && s.bench.mddPct)}% (해석 주의*) | benchmark 원장 |`);
  L.push(`| 초과수익 | ${pct(s.excessPp)}%p | - | 실전 - 기준선 |`);
  L.push('');
  L.push('*기준선 MDD는 입출금 미복원 시계열(real_value) 기준 — 12/15 출금 -200,000이 가치 하락처럼 섞여 과대(기존 summary 산식, 수치 조작 없이 그대로 표기). 실전 MDD는 입출금 복원 곡선 기준. 산식 통일은 다음 지령 후보.');
  // 월별: 성과 곡선(입출금 복원) 월 구간 수익률
  const snaps = ledgerRows('daily_account_snapshot').filter((r) => r.account_type === 'real' && inRange(r.snapshot_date))
    .sort((a, b) => a.snapshot_date.localeCompare(b.snapshot_date));
  const before = (d) => flowsReal.filter((x) => x.date < d).reduce((su, x) => su + x.amount, 0);
  const perf = snaps.map((r) => ({ date: r.snapshot_date, v: r.start_total_eval - before(r.snapshot_date) }));
  const bench = ledgerRows('benchmark').filter((r) => inRange(r.date) && r.real_value != null);
  const months = [...new Set(perf.map((p) => monthOf(p.date)))];
  L.push('', '월별(각 월 첫 스냅샷 → 마지막 스냅샷, 입출금 복원 성과 기준):', '');
  L.push('| 월 | 실전 | 기준선 | 초과 %p |');
  L.push('|---|---|---|---|');
  for (const m of months) {
    const mp = perf.filter((p) => monthOf(p.date) === m);
    const mb = bench.filter((b) => monthOf(b.date) === m);
    const r1 = mp.length >= 2 && mp[0].v > 0 ? Math.round(((mp[mp.length - 1].v / mp[0].v) - 1) * 1000) / 10 : null;
    // 기준선 월별은 지수 가격비(kodex_close) — real_value는 월중 입출금 때 유닛이 바뀌어 왜곡(군사 지적 042)
    const r2 = mb.length >= 2 ? Math.round(((mb[mb.length - 1].kodex_close / mb[0].kodex_close) - 1) * 1000) / 10 : null;
    L.push(`| ${m} | ${pct(r1)}% | ${pct(r2)}% | ${r1 != null && r2 != null ? pct(Math.round((r1 - r2) * 10) / 10) : '기록 없음'} |`);
  }
  L.push('', '월별 산식: 실전 = 입출금 복원 성과 곡선(월 첫→마지막 스냅샷), 기준선 = KODEX 종가 가격비(입출금 무관).');
  // 세력전(모의): 누적 실현손익 + 월별 실현손익 합(trade_result nation별)
  let ledgers = null;
  try { ledgers = nation.computeLedger({}).ledgers; } catch (e) { /* 집계 실패 — 기록 없음 */ }
  L.push('', '모의 세력전(촉·위·오):', '');
  L.push('| 나라 | 배정 | 누적 실현손익 | 수익률(배정 대비) |');
  L.push('|---|---|---|---|');
  const NK = { chok: '촉', wi: '위', o: '오' };
  for (const n of ['chok', 'wi', 'o']) {
    const l = ledgers && ledgers[n];
    L.push(`| ${NK[n]} | ${l ? won(l.allocated) : '기록 없음'} | ${l ? won(l.realized_pnl) : '기록 없음'} | ${l && l.allocated ? pct(Math.round((l.realized_pnl / l.allocated) * 1000) / 10) + '%' : '기록 없음'} |`);
  }
  const tr = ledgerRows('trade_result').filter((r) => r.account_type === 'paper' && inRange(r.trade_date || r.date));
  const byMonthNation = {};
  for (const t of tr) {
    const k = `${monthOf(t.trade_date || t.date)}|${t.nation || '무소속'}`;
    byMonthNation[k] = (byMonthNation[k] || 0) + (t.pnl || 0);
  }
  if (Object.keys(byMonthNation).length) {
    L.push('', '월별 실현손익(모의 회군 기준):', '', '| 월 | 나라 | 실현손익 |', '|---|---|---|');
    for (const [k, v] of Object.entries(byMonthNation).sort()) {
      const [m, n] = k.split('|');
      L.push(`| ${m} | ${NK[n] || n} | ${v >= 0 ? '+' : ''}${won(v)} |`);
    }
    if (byMonthNation['2026-12|무소속']) {
      L.push('');
      L.push('참고: "무소속" +48,600은 씨어스(458870) 모의 매도(12/14) — trade_result에 nation 미기재라 세력전 수익률 표(위 0%)에 안 잡힌다. 위군 몫으로의 귀속 보정은 군주·군사 판단(여기선 기록 그대로).');
    }
  }
  return L;
}

// ---------- 안건 3: 신호등 단계별 발동 → 이후 5·20d KODEX ----------
function agenda3() {
  const L = ['## 안건 3. 추가 매수 원칙 — 신호등 단계 발동과 이후 지수(기록 집계만)', '',
    '**[종료 2026-12-24 — 지령 048 G]** 추가 매수 원칙은 4칸 구조로 정리됨: 장기 = 조건일 출사표 + 군주 판단, 흐름 = 신호등 단계 증액, 개별 = 물타기 금지·성벽 손절. 코어 2차 트랜치 안건(고정 vs 잔여 반분)은 4칸 대체로 종료. 아래는 기록용 집계.', ''];
  const dir = path.join(D, 'market_snapshot');
  if (!fs.existsSync(dir)) return [...L, '스냅샷 없음 — 기록 없음'];
  const days = [...new Set(fs.readdirSync(dir).filter((f) => /^\d{4}-\d{2}-\d{2}/.test(f) && f.endsWith('.json')).map((f) => f.slice(0, 10)))].filter(inRange).sort();
  // 단계는 '그날의 정본'(최신 재판정 rN — 시스템이 읽는 값과 동일, 군사 지적 042: 첫 기록 기준이면
  // 11/30 s1처럼 1분 뒤 번복된 값이 발동으로 집계된다)
  const market = require('../src/market');
  const stageOf = {};
  for (const d of days) {
    try { const s = market.loadSnapshot(d, {}); if (s) stageOf[d] = s.stage; } catch (e) { /* skip */ }
  }
  const closes = new Map(ledgerRows('benchmark').map((r) => [r.date, r.kodex_close]));
  const closeDates = [...closes.keys()].sort();
  const after = (d, n) => {
    const i = closeDates.indexOf(d) >= 0 ? closeDates.indexOf(d) : closeDates.findIndex((x) => x > d) ;
    if (i < 0 || i + n >= closeDates.length) return null;
    const a = closes.get(closeDates[i]);
    const b = closes.get(closeDates[i + n]);
    return a && b ? Math.round(((b / a) - 1) * 1000) / 10 : null;
  };
  const RANK = { wait: 0, s1: 1, s2: 2, s3: 3, halt: 0 };
  const KO = { s1: '1차', s2: '2차', s3: '3차' };
  const events = [];
  let prev = null;
  for (const d of days) {
    const st = stageOf[d];
    if (st && prev != null && RANK[st] > RANK[prev]) events.push({ date: d, stage: st });
    if (st) prev = st;
  }
  const agg = {};
  for (const e of events) {
    const a = (agg[e.stage] = agg[e.stage] || { n: 0, r5: [], r20: [] });
    a.n++;
    const r5 = after(e.date, 5);
    const r20 = after(e.date, 20);
    if (r5 != null) a.r5.push(r5);
    if (r20 != null) a.r20.push(r20);
  }
  L.push('| 단계 진입 | 발동 횟수 | 이후 5거래일 평균 | 이후 20거래일 평균 |');
  L.push('|---|---|---|---|');
  for (const st of ['s1', 's2', 's3']) {
    const a = agg[st];
    const avg = (arr) => (arr && arr.length ? pct(Math.round((arr.reduce((x, y) => x + y, 0) / arr.length) * 10) / 10) + `% (${arr.length}건)` : '기록 없음');
    L.push(`| ${KO[st]} | ${a ? a.n : 0} | ${a ? avg(a.r5) : '기록 없음'} | ${a ? avg(a.r20) : '기록 없음'} |`);
  }
  L.push('', `발동일 목록: ${events.map((e) => `${e.date}(${KO[e.stage] || e.stage})`).join(' · ') || '없음'}`);
  L.push('기준: 각 날짜의 정본 스냅샷(최신 재판정 rN — 첫 기록이 번복된 날은 번복 후 값). 발동일이 기준선 원장에 없으면 다음 거래일 종가를 기점으로 계산.');
  L.push('주의: gujiga 스냅샷 기준 — 11~12월은 미국장 결측으로 단계가 보수적(Aside보다 낮게) 기록된 구간 있음(검증표 035·038 참조).');
  return L;
}

// ---------- 안건 5: 책사 ----------
function agenda5() {
  const L = ['## 안건 5. 책사 — 적중률·승격 기준·성장 일지', ''];
  let ranks = {};
  try { ranks = JSON.parse(fs.readFileSync(path.join(D, 'council', 'ranks.json'), 'utf8')); } catch (e) { /* 없음 */ }
  const g = growth.summary({});
  // 신뢰도 '추이'(지령 A-5): scored_at 주 단위 적중/판정 — 책사별 시계열
  const rows = council.readVerdicts({});
  const byId = new Map(rows.filter((r) => !r.type).map((r) => [r.id, r]));
  const weekKey = (d) => {
    const t = new Date(`${d}T00:00:00`);
    t.setDate(t.getDate() - ((t.getDay() + 6) % 7)); // 그 주 월요일
    return t.toISOString().slice(0, 10);
  };
  const trend = {};
  for (const s of rows.filter((r) => r.type === 'score' && (r.horizon || 5) === 5 && ['hit', 'miss'].includes(r.score_result) && inRange(r.scored_at))) {
    const v = byId.get(s.verdict_id);
    if (!v) continue;
    const k = `${v.advisor}|${weekKey(s.scored_at)}`;
    const a = (trend[k] = trend[k] || { hit: 0, n: 0 });
    a.n++;
    if (s.score_result === 'hit') a.hit++;
  }
  const trendOf = (adv) => Object.entries(trend).filter(([k]) => k.startsWith(adv + '|'))
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([k, a]) => `${k.split('|')[1].slice(5)}주 ${a.hit}/${a.n}`).join(' · ') || '-';
  L.push('| 책사 | 관직 | 판정 | 적중률 | 최근10 | 주별 추이(적중/판정) | 참군 기준(10건·60%) | 성장 사례(재료/해석/운/미분류) | 교훈(상태) |');
  L.push('|---|---|---|---|---|---|---|---|---|');
  const KO_ST = { candidate: '후보', review_wait: '심사 대기', trial: '시험 중', applied: '반영', discarded: '폐기' };
  const advisors = [...new Set([...Object.keys(ranks), ...Object.keys(g.byAdvisor)])].sort();
  for (const a of advisors) {
    const r = ranks[a] || {};
    const ga = g.byAdvisor[a] || { cases: 0, 재료: 0, 해석: 0, 운: 0, 미분류: 0 };
    const les = g.lessons.filter((l) => l.advisor === a && l.status !== 'discarded');
    const meets = (r.total_judged >= 10 && r.hit_rate >= 60) ? '충족' : `미충족(${r.total_judged || 0}건·${r.hit_rate != null ? r.hit_rate : '-'}%)`;
    L.push(`| ${a} | ${r.label || '-'} | ${r.total_judged != null ? r.total_judged : 0} | ${r.hit_rate != null ? r.hit_rate + '%' : '기록 없음'} | ${r.recent10_hit_rate != null ? r.recent10_hit_rate + '%' : '-'} | ${trendOf(a)} | ${meets} | ${ga.cases}(${ga['재료']}/${ga['해석']}/${ga['운']}/${ga['미분류']}) | ${les.length ? les.map((l) => `${KO_ST[l.status]}x${l.count}`).join(', ') : '-'} |`);
  }
  L.push('', '교훈 장부(폐기 제외):');
  for (const l of g.lessons.filter((x) => x.status !== 'discarded')) {
    L.push(`- [${KO_ST[l.status]}] ${l.advisor}: ${l.text} (반복 ${l.count}${l.source ? ', 출처 ' + l.source : ''})`);
  }
  if (!g.lessons.length) L.push('- 기록 없음');
  L.push('');
  L.push('참고 2건: ① 성장 사례·교훈이 비어 있으면 아직 백필(지령 041 — 재기동 후 113건) 전 — 3월 재생성 시 채워진다. ② 참군 기준 수치는 gujiga 자기 채점 기준 — Aside 채점(12/18 법정·노숙 20/31)과 표본이 달라 승격 심사 때 양쪽 대조가 정본 절차.');
  return L;
}

// ---------- 안건 6: 패턴(가설 증거) ----------
function agenda6() {
  const L = ['## 안건 6. 패턴 — 가설 증거 집계(gujiga 장부 기준)', ''];
  const eb = (state.read('evidence_book', {}) || { items: [] }).items.filter((e) => inRange(e.evidence_date));
  const pend = (state.read('pending_judgments', {}) || { items: [] }).items;
  const ids = ['HYP-C1', 'HYP-B7', 'HYP-C4', 'HYP-C2', 'HYP-B2'];
  L.push('| 가설 | 확정 증거 | success | fail | 군주 판정 대기 | 비고 |');
  L.push('|---|---|---|---|---|---|');
  for (const id of ids) {
    const mine = eb.filter((e) => e.hypothesis_id === id);
    const s = mine.filter((e) => e.outcome === 'success').length;
    const f = mine.filter((e) => e.outcome === 'fail').length;
    const p = pend.filter((e) => e.hypothesis_id === id).length;
    L.push(`| ${id} | ${mine.length} | ${s} | ${f} | ${p} | ${mine.length === 0 && p === 0 ? '기록 없음' : ''} |`);
  }
  if (pend.length) L.push('', `판정 대기 합계 ${pend.length}건 — 회군의 trade 증거는 판정식이 없으면 군주 확정(관문 /judgments) 전까지 여기 머문다.`);
  const ebAll = (state.read('evidence_book', {}) || { items: [] }).items;
  const outOfRange = ebAll.length - eb.length;
  if (outOfRange > 0) L.push(`구간(${FROM}~) 이전의 관찰 증거 ${outOfRange}건은 표에서 제외(기간 집계 원칙 — 증거 부재가 아님).`);
  L.push('');
  L.push('- C1 날씨 판정 세부(주간 0/4·누적 3/8)·화공 금지 기회비용(알지노믹스·RFHIC, 표본 2)은 **Aside 군영.md 메모가 정본** — gujiga 장부엔 해당 집계 없음(기록 없음으로 처리, 추정 금지).');
  return L;
}

// ---------- 장기 몫 비교(지령 046 B): 자동 적립 가상가 vs 실제 장기 매수 ----------
function agendaLongShadow() {
  const L = ['## 장기 몫 비교 — 자동 적립 가상가 vs 실제 매수(지령 046 B, 4칸 장기 칸)', ''];
  const shadowBook = state.read('long_shadow', {}) || { entries: [] };
  const fills = ledgerRows('order_log').filter((r) =>
    r.slot === 'long' && r.side === 'buy' && ['filled', 'partial'].includes(r.status));
  if (!shadowBook.entries.length && !fills.length) {
    L.push('기록 없음(가상 적립일 2027-01-05·2027-02-02 이전이거나 장기 매수 체결 0)');
    return L;
  }
  L.push('| 구분 | 날짜 | 종목 | 수량 | 가격 | 금액 |', '|---|---|---|---|---|---|');
  for (const e of shadowBook.entries) {
    L.push(`| 가상(자동 적립) | ${e.date} | ${e.symbol} | ${e.virtual_qty} | ${won(e.price)} | ${won(e.price * e.virtual_qty)} |`);
  }
  for (const f of fills) {
    const q = f.detail && f.detail.filled != null ? f.detail.filled : f.qty;
    const p = f.detail && f.detail.avgFill != null ? f.detail.avgFill : f.price;
    L.push(`| 실제(군주 실행) | ${(f.filled_at || f.created_at || '').slice(0, 10)} | ${f.symbol} | ${q} | ${won(p)} | ${won(p * q)} |`);
  }
  L.push('', '(평가 차이는 3월 회의 시점 시세로 — 여기서는 매수가·날짜 원기록만. 가상가는 해당일 아침 시세 = 전 거래일 종가 근사. 12월 기보유 KODEX 1주는 비교 창(01·02월) 밖 — 표에 없음)');
  return L;
}

// ---------- 안건 7·9: 시스템 ----------
function agenda79() {
  const L = ['## 안건 7·9. 시스템 — 관문 꺼짐·루틴 지각·동결 예외', ''];
  // 관문 꺼짐: 군의 보고 첫 줄 [정지] 집계(briefings)
  const bdir = path.join(D, 'briefings');
  const stops = [];
  if (fs.existsSync(bdir)) {
    for (const f of fs.readdirSync(bdir).filter((x) => x.endsWith('-gunui.md'))) {
      const d = f.slice(0, 10);
      if (!inRange(d)) continue;
      const first = fs.readFileSync(path.join(bdir, f), 'utf8').split('\n')[0] || '';
      if (first.startsWith('[정지]')) stops.push(`${d}(${first.includes('관문') ? '관문' : ''}${first.includes('현황판') ? '·현황판' : ''})`);
    }
  }
  L.push(`관문만 죽고 그림자는 살았던 날([정지] 머리줄 기준): ${stops.length}회 — ${stops.join(', ') || '없음'}`);
  L.push('(전체 꺼짐 — 그림자 데몬까지 죽은 날 — 은 군의가 못 돌아 [정지] 기록 자체가 없다. 그 흔적은 아래 지각률(council_0831 late)에 나타난다. 알려진 사건: 12/5 포트 차단, 12/9 강제 재부팅, 12/21·12/22 아침 꺼짐 — 지령 040 배경·이관 사유)');
  // 루틴 지각률: shadow_job_log late
  const jl = ledgerRows('shadow_job_log').filter((r) => inRange(r.date) && ['run', 'late'].includes(r.status));
  const byJob = {};
  for (const r of jl) {
    const a = (byJob[r.job] = byJob[r.job] || { run: 0, late: 0 });
    a[r.status]++;
  }
  L.push('', '| 루틴(gujiga 그림자) | 정시 | 지각 | 지각률 |', '|---|---|---|---|');
  for (const [job, a] of Object.entries(byJob).sort()) {
    const total = a.run + a.late;
    L.push(`| ${job} | ${a.run} | ${a.late} | ${total ? pct(Math.round((a.late / total) * 1000) / 10) : '0'}% |`);
  }
  if (!Object.keys(byJob).length) L.push('| 기록 없음 | - | - | - |');
  L.push('관문 꺼짐 시각·지속 시간: 기록 없음(꺼짐 시각을 적는 장부가 없음 — gatekeeper 로그는 기동 중 기록만).');
  L.push('(Aside 루틴 실행 시각: 보고 note에 산문으로 존재하나 파싱 미시도 — 추정 금지 우선. 수치가 필요하면 군사가 구조화 기록 후 재집계)');
  L.push('', '동결 예외 목록(동결 원칙 2026-12-17 이후):');
  L.push('1. 게임 화면 1단계(지령 036, 군주 12/21 중책 — 보기 전용·매매 영향 0)');
  L.push('2. 책사 성장 일지(Aside 기록, 군주 12/23 상책 — 기록만)');
  L.push('3. gujiga 성장 체계 이식(지령 041, 군주 12/23 "고도화 지금부터" — 기록·표시만, 판단 무변경)');
  return L;
}

// ---------- B. 승인 카드 목록 ----------
// 실제 대기 카드 기준(12/23 스캔 — 군사 지적 042: 지령 B의 예시 목록(REQ-021 등)은 이미
// approved된 구버전이었다). 스캔이 정본이므로 여기 없는 카드는 기본 문구로 나간다.
const CARD_META = {
  'ARC-010': { what: '책사단 호출 구조(규칙 3 + AI 1회 4목소리 — 구현·운영 중, 034~041 보강 반영)', ifNot: '문서-코드 불일치 지속(동작 영향 없음)', rec: '승인' },
  'DAT-014': { what: '책사 판정 장부 CouncilVerdict 정의(운영 중인 장부)', ifNot: '문서-코드 불일치 지속', rec: '승인' },
  'DAT-016': { what: '일봉 히스토리 캐시 정의(백테스트 수집 — 운영 중)', ifNot: '문서-코드 불일치 지속', rec: '승인' },
  'DAT-018': { what: '정찰 실험 장부 ScoutLedger 정의(측정 기록 — 운영 중)', ifNot: '문서-코드 불일치 지속', rec: '승인' },
  'DAT-019': { what: '책사 부대 장부 CorpsLedger 정의(모의 전용 — 운영 중)', ifNot: '문서-코드 불일치 지속', rec: '승인' },
  'REQ-028': { what: '책사 의견 생성 요구(13인 체계 — 구현·운영 중)', ifNot: '문서-코드 불일치 지속', rec: '승인' },
  'REQ-041': { what: '정찰대 제도(1주 실전 측정 — 현재 발효 상태, active:true)', ifNot: '발효 중 제도의 정본 미승인 상태 지속', rec: '검토 후 승인(제도 조항 확인)' },
  'REQ-042': { what: '코어 운용 설정·보유 반영(예산 30만 복원 — 구현됨)', ifNot: '문서-코드 불일치 지속', rec: '승인' },
  'REQ-043': { what: '책사 부대 모의 실험(병권 5인 — 운영 중, 실전 미연결)', ifNot: '문서-코드 불일치 지속', rec: '승인' },
  'REQ-044': { what: '알림 [결정]/[정보] 분류 규칙(구현·운영 중)', ifNot: '문서-코드 불일치 지속', rec: '승인' },
  'RET-002': { what: '지령 026 백테스트 묶음 회고(결론 기록 — 사실 문서)', ifNot: '회고 기록 미정본 상태 지속', rec: '승인' },
  'TSK-025': { what: '책사단 엔진 구현 작업 기록(완료)', ifNot: '작업 완료 기록 미정본', rec: '승인' },
  'TSK-028': { what: 'Aside council 시범 기록 이관 작업(완료)', ifNot: '작업 완료 기록 미정본', rec: '승인' },
  'TSK-029': { what: '장송용 DART 공시 수집 작업(완료·운영 중)', ifNot: '작업 완료 기록 미정본', rec: '승인' },
  'REQ-045': { what: '텔레그램 수신(현황·STOP) 요구사항 — 신규 draft(기능은 이미 동작)', ifNot: '수신 기능의 정본 문서 부재', rec: '승인' },
  'REQ-046': { what: '책사 성장 체계 요구사항 — 신규 draft(기능은 이미 동작)', ifNot: '성장 체계의 정본 문서 부재', rec: '승인' },
  'SCR-011': { what: '적벽 군영 게임 화면 정의 — 신규 draft(화면은 이미 동작)', ifNot: '화면 정본 문서 부재', rec: '승인' },
};
function approvalCards() {
  const docsDir = path.join(__dirname, '..', '.octet', 'worktrees', 'docs');
  const L = ['# 승인 대기 카드 목록 (지령 042 B — 생성 ' + TO + ')', ''];
  if (!fs.existsSync(docsDir)) {
    L.push('OCTET 문서 폴더 없음(.octet/worktrees/docs) — 이 PC에서 카드 상태를 읽을 수 없음.');
    return L;
  }
  const cards = [];
  for (const sub of fs.readdirSync(docsDir)) {
    const subDir = path.join(docsDir, sub);
    if (!fs.statSync(subDir).isDirectory()) continue;
    for (const f of fs.readdirSync(subDir).filter((x) => x.endsWith('.md'))) {
      const text = fs.readFileSync(path.join(subDir, f), 'utf8');
      const id = (text.match(/^id:\s*(\S+)/m) || [])[1];
      const status = (text.match(/^status:\s*(\S+)/m) || [])[1];
      const title = (text.match(/^title:\s*"?([^"\n]+)"?/m) || [])[1];
      if (!id || !status) continue;
      if (['draft', 'needs_review'].includes(status)) cards.push({ id, status, title: (title || '').trim() });
    }
  }
  cards.sort((a, b) => a.id.localeCompare(b.id));
  L.push('모든 카드는 "문서"다 — 승인해도 코드·설정·매매 동작은 바뀌지 않는다(이미 구현·병합된 내용의 정본화). 승인 실행은 군주만.');
  L.push('');
  L.push('| 카드 | 상태 | 한 줄 내용 | 무엇이 바뀌나 | 승인 안 하면 | 군사 추천 | 승인 명령(복사용) |');
  L.push('|---|---|---|---|---|---|---|');
  for (const c of cards) {
    const m = CARD_META[c.id] || { what: c.title || '(제목 참조)', ifNot: '문서 상태 미정 지속', rec: '검토 후 승인' };
    L.push(`| ${c.id} | ${c.status === 'draft' ? '초안' : '재검토'} | ${m.what} | 없음(문서만) | ${m.ifNot} | ${m.rec} | \`octet approve ${c.id}\` |`);
  }
  if (!cards.length) L.push('| 대기 카드 없음 | - | - | - | - | - | - |');
  L.push('', `합계: ${cards.length}건 (초안 ${cards.filter((c) => c.status === 'draft').length} · 재검토 ${cards.filter((c) => c.status === 'needs_review').length})`);
  return L;
}

// ---------- 조립 ----------
const out = [
  `# 3월 분기 회의 자료 (자동 생성 — 지령 042, 구간 ${FROM}~${TO})`,
  '',
  '숫자는 전부 gujiga 장부 그대로(추정·보간 0). 안건 번호는 Aside 군영.md 안건함(9건) 기준.',
  '안건 8(게임 화면 2·3단계)은 결정 안건이라 자료 없음 — 군영.md 참조.',
  '',
  ...agenda1(), '',
  ...agenda24(), '',
  ...agenda3(), '',
  ...agenda5(), '',
  ...agenda6(), '',
  ...agendaLongShadow(), '',
  ...agenda79(),
].join('\n');

const repDir = process.env.GUJIGA_REPORT_DIR || path.join(__dirname, '..', '_campaign', 'reports'); // env는 테스트 격리용
fs.mkdirSync(repDir, { recursive: true });
const f1 = path.join(repDir, `분기자료-${TO.replace(/-/g, '')}.md`);
fs.writeFileSync(f1, out + '\n', 'utf8');
const f2 = path.join(repDir, '승인카드-목록.md');
fs.writeFileSync(f2, approvalCards().join('\n') + '\n', 'utf8');
console.log(`저장: ${f1}`);
console.log(`저장: ${f2}`);
