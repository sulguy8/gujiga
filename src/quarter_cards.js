'use strict';

// 3월 분기 자동 채점 → 승인 카드 (지령 048 E·F — 안건 1·4·5·6·9, 현금 하한, 장기 비교, 증액)
//
// 한 줄 요약: 2027-03-02 아침에 장부를 자동 채점해 '분기카드' 목록(숫자 근거 + 군사 추천)을
// 만들고 텔레그램 요약 + '전부 추천대로' 버튼을 보낸다. 카드만 만들며 **설정·매매 규칙은
// 아무것도 자동으로 바꾸지 않는다**(승인 기록만 — 적용은 quarter-apply를 군주가 실행).
//
// 카드 kind: 'info'(정보 — 일괄 승인 가능) / 'rule'(매매 규칙 변경 — 2단계 확인·개별 적용 안내).

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const paths = require('./paths');
const state = require('./state');
const ledger = require('./ledger');
const council = require('./council');
const benchmark = require('./benchmark');
const corePlan = require('./core_plan');

const won = (n) => (typeof n === 'number' && Number.isFinite(n) ? Math.round(n).toLocaleString('en-US') : '기록 없음');
const pct1 = (x) => Math.round(x * 1000) / 10;

function ledgerRows(name, opts) {
  const dir = paths.ledgerDir(paths.resolveDataDir(opts), name);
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

// 책사별 적중률(타이밍 5d) — { advisor: {n, hit, rate} }
function advisorStats(opts) {
  const rows = council.readVerdicts(opts);
  const byId = new Map(rows.filter((r) => !r.type).map((r) => [r.id, r]));
  const per = {};
  for (const e of rows.filter((r) => r.type === 'score' && ['hit', 'miss'].includes(r.score_result) && (r.horizon || 5) === 5)) {
    const v = byId.get(e.verdict_id);
    if (!v) continue;
    const a = (per[v.advisor] = per[v.advisor] || { n: 0, hit: 0 });
    a.n++;
    if (e.score_result === 'hit') a.hit++;
  }
  for (const k of Object.keys(per)) per[k].rate = pct1(per[k].hit / per[k].n);
  return per;
}

// ---- 카드 생성(전부 숫자 판정 — 데이터 없으면 '판정 보류') ----
function buildCards(date, opts) {
  const cards = [];
  const stats = advisorStats(opts);

  // 안건 1: 곽가(눌림) vs 여몽(추세) — 둘 다 10건+ & 차 5%p+
  {
    const g = stats['곽가'];
    const y = stats['여몽'];
    if (g && y && g.n >= 10 && y.n >= 10 && Math.abs(g.rate - y.rate) >= 5) {
      const winner = g.rate > y.rate ? '곽가(눌림)' : '여몽(추세)';
      cards.push({ id: 'Q1', kind: 'rule', title: `원칙 우선: ${winner}`, basis: `곽가 ${g.rate}%(${g.n}건) vs 여몽 ${y.rate}%(${y.n}건) — 차 ${pct1(Math.abs(g.rate - y.rate) / 100)}%p`, recommend: '승인' });
    } else {
      cards.push({ id: 'Q1', kind: 'info', title: '눌림 vs 추세 — 판정 보류(다음 분기)', basis: `곽가 ${g ? `${g.rate}%(${g.n}건)` : '기록 없음'} / 여몽 ${y ? `${y.rate}%(${y.n}건)` : '기록 없음'} — 기준(각 10건+·차 5%p+) 미달`, recommend: '승인' });
    }
  }

  // 안건 4: 3개월 성적 — 정보 카드
  {
    let bs = null;
    try { bs = benchmark.summary(opts); } catch (e) { /* 없음 */ }
    const ours = bs && bs.ours && bs.ours.returnPct != null ? `${bs.ours.returnPct}%` : '기록 없음';
    const bench = bs && bs.benchmark && bs.benchmark.returnPct != null ? `${bs.benchmark.returnPct}%` : '기록 없음';
    let nations = '기록 없음';
    try {
      const nation = require('./nation');
      const Lg = nation.computeLedger(opts).ledgers;
      nations = ['chok', 'wi', 'o'].map((n) => `${n === 'chok' ? '촉' : n === 'wi' ? '위' : '오'} ${won(Lg[n].realized_pnl)}원`).join(' · ');
    } catch (e) { /* 없음 */ }
    cards.push({ id: 'Q4', kind: 'info', title: '3개월 성적표', basis: `실전 ${ours} vs 기준선 ${bench} · 세력전 ${nations}`, recommend: '승인' });
  }

  // 안건 2(E): 증액 조건 — 실전 수익률 > 기준선이면 증액 카드, 아니면 장기 비중 +10%p 카드
  {
    let bs = null;
    try { bs = benchmark.summary(opts); } catch (e) { /* 없음 */ }
    const o = bs && bs.ours ? bs.ours.returnPct : null;
    const b = bs && bs.benchmark ? bs.benchmark.returnPct : null;
    if (o != null && b != null) {
      if (o > b) cards.push({ id: 'Q2', kind: 'rule', title: '증액 카드: 원금 50만 → 100만', basis: `실전 ${o}% > 기준선 ${b}% — 입금은 군주 직접(자동 변경 없음)`, recommend: '승인' });
      else cards.push({ id: 'Q2', kind: 'rule', title: '장기 칸 비중 +10%p 카드(증액 보류)', basis: `실전 ${o}% ≤ 기준선 ${b}% — 기준선 미달 시 증액 대신 장기 확대(12/24 확정 조건)`, recommend: '승인' });
    } else {
      cards.push({ id: 'Q2', kind: 'info', title: '증액 판정 보류', basis: `실전 ${o != null ? o + '%' : '기록 없음'} / 기준선 ${b != null ? b + '%' : '기록 없음'} — 수익률 기록 부족`, recommend: '보류' });
    }
  }

  // 안건 5: 책사 — 교훈 반복 3회+/참군 기준/가중 조정/견습 승격
  {
    const items = [];
    try {
      const growth = require('./advisor_growth');
      const lessons = (growth.summary(opts).lessons || []).filter((l) => l.status !== 'discarded');
      const rep = lessons.filter((l) => (l.repeat_count || 0) >= 3);
      for (const l of rep) items.push({ kind: 'info', title: `교훈 심사: ${l.advisor} "${String(l.lesson || l.text || '').slice(0, 30)}"`, basis: `반복 ${l.repeat_count}회`, recommend: '승인' });
    } catch (e) { /* 성장 기록 없음 */ }
    for (const [adv, s] of Object.entries(stats)) {
      const isApprentice = council.ADVISORS_APPRENTICE.includes(adv);
      // 주의: rate는 '원시 적중률'(신뢰도 아님 — 20건 미만 신뢰도 50% 고정 규칙과 별개 지표).
      // 이미 참군 이상인 책사의 중복 승격 카드는 현 관직으로 거른다.
      let curRank = 'jongsa';
      try {
        const cs = require('./council_score');
        const r0 = cs.computeRanks(opts);
        if (r0 && r0[adv] && r0[adv].rank) curRank = r0[adv].rank;
      } catch (e) { /* 관직 캐시 없음 — 종사 가정 */ }
      if (!isApprentice && curRank === 'jongsa' && s.n >= 10 && s.rate >= 60) items.push({ kind: 'rule', title: `승격 카드: ${adv} 참군(x2)`, basis: `${s.n}건 원시 적중률 ${s.rate}% (기준 10건+·60%+ — 신뢰도와 별개)`, recommend: '승인' });
      if (!isApprentice && s.n >= 20 && s.rate < 45) items.push({ kind: 'rule', title: `가중 조정 카드: ${adv}`, basis: `${s.n}건 원시 적중률 ${s.rate}% (기준 20건+·45% 미만 — 자르지 않고 가중만)`, recommend: '보류' });
      if (isApprentice && s.n >= 10) items.push({ kind: 'rule', title: `종사 승격 카드: ${adv}(견습)`, basis: `채점 ${s.n}건 원시 적중률 ${s.rate}% (견습 승격 기준 10건+)`, recommend: '승인' });
    }
    if (!items.length) items.push({ kind: 'info', title: '책사 심사 해당 없음', basis: '기준 충족 책사·교훈 없음', recommend: '승인' });
    items.forEach((it, i) => cards.push(Object.assign({ id: `Q5-${i + 1}` }, it)));
  }

  // 안건 6: 패턴 — C1 날씨 판정(가설 증거 기준), 데이터 없으면 보류
  {
    try {
      const book = state.read('hypothesis_book', opts) || { items: [] };
      const c1 = book.items.find((x) => x.id === 'HYP-C1' || x.code === 'C1');
      const ev = ledgerRows('evidence_ledger', opts).filter((r) => c1 && r.hypothesis_id === c1.id);
      const judged = ev.filter((r) => ['success', 'fail'].includes(r.result));
      if (judged.length >= 10) {
        const hitRate = pct1(judged.filter((r) => r.result === 'success').length / judged.length);
        cards.push({ id: 'Q6', kind: hitRate < 50 ? 'rule' : 'info', title: hitRate < 50 ? 'C1 날씨 판정 개선 카드' : 'C1 날씨 판정 유지', basis: `판정 ${judged.length}건 적중 ${hitRate}%${hitRate < 50 ? ' (50% 미만 — 개선안 심사)' : ''}`, recommend: '승인' });
      } else {
        cards.push({ id: 'Q6', kind: 'info', title: '패턴(C1 등) 판정 보류', basis: `C1 판정 ${judged.length}건 (기준 10건+) — 화공 필터 기회비용·반등장 소외는 군영.md 메모 참조(표본 부족)`, recommend: '승인' });
      }
    } catch (e) {
      cards.push({ id: 'Q6', kind: 'info', title: '패턴 판정 보류', basis: '증거 장부 없음', recommend: '승인' });
    }
  }

  // 현금 하한 10%(046 보류분): 3개월 하루 손실 한도 발동 0 → 전환 카드
  {
    const dl = ledgerRows('order_log', opts).filter((r) => r.status === 'blocked' && r.block_reason === 'daily_loss' && (r.created_at || '') >= '2026-12-24');
    if (dl.length === 0) cards.push({ id: 'QC', kind: 'rule', title: '현금 하한 30% → 10%(50,000원) 전환 카드', basis: '12/24~판정일 하루 손실 한도 발동 0회 (guard cash_floor_won_proposed 50,000 대기 중)', recommend: '승인' });
    else cards.push({ id: 'QC', kind: 'rule', title: '현금 하한 전환 보류', basis: `하루 손실 한도 발동 ${dl.length}회 — 수습 연장`, recommend: '보류' });
  }

  // 장기 몫 비교(long_shadow vs 실제) — 정보 카드
  {
    const shadowBook = state.read('long_shadow', opts) || { entries: [] };
    const fills = ledgerRows('order_log', opts).filter((r) => r.account_type === 'real' && r.slot === 'long' && r.side === 'buy' && ['filled', 'partial'].includes(r.status));
    const v = shadowBook.entries.map((e) => `가상 ${e.date} ${e.symbol} ${e.virtual_qty}주@${won(e.price)}`).join(' / ') || '가상 기록 없음';
    const f = fills.map((r) => `실제 ${(r.filled_at || '').slice(0, 10)} ${r.symbol} ${r.qty}주@${won(r.detail && r.detail.avgFill != null ? r.detail.avgFill : r.price)}`).join(' / ') || '실제 매수 없음';
    cards.push({ id: 'QL', kind: 'info', title: '장기 몫 비교(가상 적립 vs 실제)', basis: `${v} | ${f}`, recommend: '승인' });
  }

  // 안건 9: 동결 회고 — '동결 종료' 기본 카드
  cards.push({
    id: 'Q9', kind: 'rule', title: '동결 종료 카드',
    basis: '예외 5건(게임 1단계 12/21 · 성장 일지 12/23 · 성장 체계 041 · 4칸 구조 045~047 · 3월 앞당김 048) — 전 예외 기간 실서버 사고 0 전제(판정일 재확인)',
    recommend: '승인',
  });

  return cards;
}

// 카드 목록 md + 텔레그램 요약('전부 추천대로' 버튼). 멱등(파일 존재).
async function runMarch(date, opts) {
  const repDir = (opts && opts.reportDir) || process.env.GUJIGA_REPORT_DIR || path.join(__dirname, '..', '_campaign', 'reports');
  fs.mkdirSync(repDir, { recursive: true });
  const file = path.join(repDir, `분기카드-${date.replace(/-/g, '')}.md`);
  if (fs.existsSync(file)) return { file, created: false };
  // 분기 멱등(군사 지적 048 중4 후속): 날짜가 밀려도(3/3 가동 등) 같은 분기엔 1회만 —
  // state의 기존 카드가 같은 분기(같은 연-분기)면 재생성하지 않는다.
  const prev = state.read('quarter_cards', opts);
  if (prev && prev.date && prev.date.slice(0, 7) === date.slice(0, 7)) {
    return { file: path.join(repDir, `분기카드-${prev.date.replace(/-/g, '')}.md`), created: false };
  }
  const cards = buildCards(date, opts);
  const L = [`# 분기 승인 카드 (자동 채점 — 지령 048 F, ${date})`, '',
    '카드만 — 설정·매매 규칙은 자동으로 바뀌지 않는다. 적용은 군주가 quarter-apply 또는 수동.', '',
    '| 카드 | 구분 | 제목 | 숫자 근거 | 군사 추천 |', '|---|---|---|---|---|'];
  for (const c of cards) L.push(`| ${c.id} | ${c.kind === 'rule' ? '규칙' : '정보'} | ${c.title} | ${c.basis} | ${c.recommend} |`);
  fs.writeFileSync(file, L.join('\n') + '\n', 'utf8');
  state.write('quarter_cards', { date, cards, approved: null }, Object.assign({ message: `state: 분기 카드 ${cards.length}장(자동 채점)` }, opts));
  // 텔레그램 요약 + '전부 추천대로' 버튼(콜백 qall — 2단계 확인은 listener 콜백에서)
  try {
    const notify = require('./notify');
    const summary = cards.map((c) => `${c.id} ${c.kind === 'rule' ? '[규칙]' : '[정보]'} ${c.title} - ${c.recommend}`).join('\n');
    await notify.send({
      kind: 'quarter_cards', title: `분기 카드 ${cards.length}장`,
      body: `${summary}\n숫자 근거 전문: ${file}`,
      buttons: [[{ text: '전부 추천대로', callback_data: 'qall:1' }]],
    }, opts);
  } catch (e) { /* 발송 실패 — 파일은 남음 */ }
  return { file, created: true, count: cards.length };
}

// '전부 추천대로' 콜백 — 1단계 qall:1 → 확인 qall:2. 승인 '기록'만(설정 자동 변경 0).
// 매매 규칙(rule) 카드는 일괄 기록에서도 '별도 2단계' 안내(개별 적용은 quarter-apply 군주 실행).
function handleQuarterCallback(data, opts) {
  const st = state.read('quarter_cards', opts);
  if (!st || !Array.isArray(st.cards)) return { reply: '분기 카드 없음(3/2 자동 생성 전)' };
  if (data === 'qall:1') {
    const ruleN = st.cards.filter((c) => c.kind === 'rule').length;
    return {
      reply: `정말 전부 추천대로? 카드 ${st.cards.length}장(규칙 ${ruleN}·정보 ${st.cards.length - ruleN}) - 승인 '기록'만 남고 설정은 자동으로 바뀌지 않는다. 규칙 카드 적용은 quarter-apply를 군주가 직접.`,
      buttons: [[{ text: '확인 - 전부 추천대로', callback_data: 'qall:2' }]],
    };
  }
  if (data === 'qall:2') {
    if (st.approved) return { reply: `이미 승인 기록됨(${st.approved})` };
    st.approved = new Date().toISOString();
    state.write('quarter_cards', st, Object.assign({ message: 'state: 분기 카드 일괄 승인 기록(군주 - 전부 추천대로)' }, opts));
    ledger.append('quarter_decision_log', { id: crypto.randomUUID(), date: st.date, decision: 'all_recommended', cards: st.cards.length, created_at: st.approved }, opts);
    const rules = st.cards.filter((c) => c.kind === 'rule' && c.recommend === '승인');
    return { reply: `[승인 기록] 카드 ${st.cards.length}장 - 추천대로. 규칙 카드 ${rules.length}장 적용은 PC에서: node bin/quarter-apply.js (각 카드 값은 분기카드 md 참조)` };
  }
  return { reply: null };
}

module.exports = { buildCards, runMarch, handleQuarterCallback };
