'use strict';

// 연말 결산 (지령 048 D — 새 연간 일)
//
// 한 줄 요약: 매년 마지막 거래일 '다음 날' 자동으로 1년 성적을 집계해
// _campaign/reports/연말결산-YYYY.md 로 저장하고 텔레그램 요약을 보낸다.
// 전부 장부 그대로(추정·보간 0), 데이터 없으면 '기록 없음'.

const fs = require('node:fs');
const path = require('node:path');

const paths = require('./paths');
const state = require('./state');
const calendar = require('./market_calendar');
const benchmark = require('./benchmark');

const won = (n) => (typeof n === 'number' && Number.isFinite(n) ? Math.round(n).toLocaleString('en-US') : '기록 없음');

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

// '직전 거래일이 작년'인가 — 연말 결산 실행 창(새해 첫 거래일 전후, 멱등은 파일 존재로:
// 창 안의 여러 날에 걸려도 보고서는 1회만 생성된다).
function isYearEndNext(date, opts) {
  let prev;
  try { prev = calendar.prevTradingDay(date, opts); } catch (e) { return false; }
  return !!prev && prev.slice(0, 4) !== date.slice(0, 4);
}

// 집계·생성. year: 'YYYY'. 반환 { file, created, summary }
function generate(year, opts) {
  const repDir = (opts && opts.reportDir) || process.env.GUJIGA_REPORT_DIR || path.join(__dirname, '..', '_campaign', 'reports');
  fs.mkdirSync(repDir, { recursive: true });
  const file = path.join(repDir, `연말결산-${year}.md`);
  if (fs.existsSync(file)) return { file, created: false };

  const from = `${year}-01-01`;
  const to = `${year}-12-31`;
  const L = [`# 연말 결산 ${year} (자동 생성 — 지령 048 D)`, '', '숫자는 전부 장부 그대로(추정·보간 0).', ''];

  // 1) 실전 성적 vs 기준선
  let bs = null;
  try { bs = benchmark.summary(opts); } catch (e) { /* 없음 */ }
  L.push('## 1. 실전 성적 vs 기준선(매달 KODEX 정액)');
  if (bs && bs.ours) {
    L.push(`- 실전: 순투입 ${won(bs.ours.netInvested)}원 · 총평가 ${won(bs.ours.totalEval)}원 · 수익률 ${bs.ours.returnPct != null ? bs.ours.returnPct + '%' : '기록 없음'}`);
    if (bs.benchmark) L.push(`- 기준선: 수익률 ${bs.benchmark.returnPct != null ? bs.benchmark.returnPct + '%' : '기록 없음'}`);
  } else L.push('- 기록 없음');
  L.push('');

  // 2) 4칸별 손익 + 장기 칸 종목별
  L.push('## 2. 4칸별 보유·장기 칸 종목별');
  try {
    const open = (state.read('positions', opts) || []).filter((p) => p.status === 'open' && p.account_type === 'real');
    let quotes = {};
    try { quotes = JSON.parse(fs.readFileSync(path.join(paths.resolveDataDir(opts), 'market_cache', 'quotes_latest.json'), 'utf8')).quotes || {}; } catch (e) { /* 없음 */ }
    const evalOf = (p) => p.qty * (quotes[p.symbol] != null ? quotes[p.symbol] : p.avg_price);
    const cost = (p) => p.qty * p.avg_price;
    for (const [slot, label] of [['long', '장기'], ['flow', '흐름'], ['scout', '정찰']]) {
      const rows = open.filter((p) => (p.slot || 'flow') === slot);
      const ev = rows.reduce((s, p) => s + evalOf(p), 0);
      const co = rows.reduce((s, p) => s + cost(p), 0);
      L.push(`- ${label}: 평가 ${won(ev)}원 · 원가 ${won(co)}원 · 평가손익 ${won(ev - co)}원`);
    }
    const longRows = open.filter((p) => p.slot === 'long');
    for (const p of longRows) {
      L.push(`  - ${p.symbol}: ${p.qty}주 평단 ${won(p.avg_price)} 평가 ${won(evalOf(p))} (${quotes[p.symbol] != null ? '시세 반영' : '평단 기준'})`);
    }
  } catch (e) { L.push('- 기록 없음'); }
  L.push('');

  // 3) 실현손익·해외 ETF 과세분 추정
  L.push('## 3. 실현손익 (trade_result) · 해외 ETF 과세분');
  const trades = ledgerRows('trade_result', opts).filter((r) => r.trade_date >= from && r.trade_date <= to);
  const realTr = trades.filter((r) => r.account_type === 'real');
  const sum = realTr.reduce((s, r) => s + (r.pnl || 0), 0);
  L.push(`- 실전 확정 손익 합계: ${won(sum)}원 (${realTr.length}건)`);
  const usEtf = realTr.filter((r) => r.symbol === '360750');
  const usGain = usEtf.filter((r) => (r.pnl || 0) > 0).reduce((s, r) => s + r.pnl, 0);
  L.push(`- 해외 ETF(360750) 실현 이익: ${won(usGain)}원 → 과세분 추정(15.4%): ${won(Math.round(usGain * 0.154))}원 (분배금 제외·참고치 — 실제 과세는 증권사 원천징수 기준)`);
  L.push('');

  // 4) 책사 연간 적중률
  L.push('## 4. 책사 연간 적중률 (타이밍 5d 채점)');
  try {
    const council = require('./council');
    const rows = council.readVerdicts(opts);
    const byId = new Map(rows.filter((r) => !r.type).map((r) => [r.id, r]));
    const per = {};
    for (const e of rows.filter((r) => r.type === 'score' && ['hit', 'miss'].includes(r.score_result) && (r.horizon || 5) === 5)) {
      const v = byId.get(e.verdict_id);
      if (!v || !(v.date >= from && v.date <= to)) continue;
      const a = (per[v.advisor] = per[v.advisor] || { hit: 0, n: 0 });
      a.n++;
      if (e.score_result === 'hit') a.hit++;
    }
    const ks = Object.keys(per).sort((a, b) => per[b].n - per[a].n);
    if (!ks.length) L.push('- 기록 없음');
    L.push('| 책사 | 판정 | 적중률 |', '|---|---|---|');
    for (const k of ks) L.push(`| ${k} | ${per[k].n} | ${Math.round((per[k].hit / per[k].n) * 1000) / 10}% |`);
  } catch (e) { L.push('- 기록 없음'); }
  L.push('');

  // 5) 모의 세력전
  L.push('## 5. 모의 세력전 (촉·위·오)');
  try {
    const nation = require('./nation');
    const Lg = nation.computeLedger(opts).ledgers;
    for (const n of ['chok', 'wi', 'o']) {
      L.push(`- ${n === 'chok' ? '촉' : n === 'wi' ? '위' : '오'}: 실현 ${won(Lg[n].realized_pnl)}원 · 현금 ${won(Lg[n].cash)}원 · 평가 ${won(Lg[n].position_value)}원`);
    }
  } catch (e) { L.push('- 기록 없음'); }
  L.push('', '참고용, 최종 판단은 군주.');

  fs.writeFileSync(file, L.join('\n') + '\n', 'utf8');
  const summary = `[연말 결산 ${year}] 실전 ${bs && bs.ours && bs.ours.returnPct != null ? bs.ours.returnPct + '%' : '기록 없음'} vs 기준선 ${bs && bs.benchmark && bs.benchmark.returnPct != null ? bs.benchmark.returnPct + '%' : '기록 없음'} · 실현 ${won(sum)}원(${realTr.length}건) - 전문: ${file}`;
  return { file, created: true, summary };
}

// 매일 호출(그림자 틱) — 연말 다음 날이면 생성 + 텔레그램 요약. 멱등(파일 존재).
async function runIfYearEnd(date, opts) {
  if (!isYearEndNext(date, opts)) return { ran: false };
  const year = calendar.prevTradingDay(date, opts).slice(0, 4);
  const g = generate(year, opts);
  if (g.created) {
    try {
      const notify = require('./notify');
      await notify.send({ kind: 'year_report', title: `연말 결산 ${year}`, body: g.summary }, opts);
    } catch (e) { /* 발송 실패 — 파일은 남음 */ }
  }
  return { ran: true, created: g.created, file: g.file };
}

module.exports = { generate, runIfYearEnd, isYearEndNext };
