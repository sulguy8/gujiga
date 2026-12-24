'use strict';

// 그림자 운용 데몬 조립 (TSK-018 / ARC-004 이행기)
//
// 지금까지의 부품(시장 수집·판정·군의·척후·점검·알림)을 하나로 조립해 실거래일에
// '그림자'로 돌린다 — **주문은 0건**. 산출물·판정만 만들어 Aside 루틴과 매일 대조한다.
//
// 그림자 불변식:
//  - 이 모듈은 주문 경로(gate·kis_adapter·gatekeeper·order_draft·stop_judgment)를
//    require하지 않는다(모듈 경계 — TST-017 정규식으로 강제). 조회는 간접(군의 내부)뿐.
//  - 산출물은 전부 dataDir(gujiga-data) 아래 자체 폴더에만. Aside trading 폴더는
//    대조용 '읽기'만 허용(쓰기 0).
//  - 놓친 회차는 '미실행' 기록만(따라잡기 실행 금지 — 군의·스냅샷만 당일 지각 허용).
//  - 알림은 notifyOpts 설정대로(그림자 기본: PC OS만, 텔레그램 off).
//
// 시각표(캘린더 — 수능일 등 반영): 08:30 계좌 스냅샷 → 08:31 군의(gunshi.morningCouncil)
// → 장중 5분 척후(scout → [액션 필요] 시 insight, 성벽 '이탈'은 advise) → 15:05 전황 점검
// → 15:40 Aside 대조 기록.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const calendar = require('./market_calendar');
const { kstParts, toMin } = require('./kst');
const ledger = require('./ledger');
const state = require('./state');
const paths = require('./paths');
const scout = require('./scout');
const scoutCouncil = require('./scout_council');
const candidates = require('./candidates');
const dart = require('./dart');
const preclose = require('./preclose');
const gunshi = require('./gunshi');
const market = require('./market');
const corePlan = require('./core_plan'); // 장기 몫 가상 적립 기록(지령 046 B — 설정·장부 모듈)
const notify = require('./notify');
const benchmark = require('./benchmark');
const kodexBand = require('./kodex_band');
const proximity = require('./proximity');
const chartScore = require('./chart_score');
const scoutCorps = require('./scout_corps');
const decisionClass = require('./decision_class');
const retreat = require('./retreat');
const backup = require('./backup');
const nation = require('./nation');
const councilMod = require('./council');
const councilScore = require('./council_score');
const advisorGrowth = require('./advisor_growth'); // 책사 성장(지령 041 — 기록·표시만)

const JOBS = [
  { name: 'snapshot_0830', time: '08:30', catchup: true },
  { name: 'council_0831', time: '08:31', catchup: true },
  { name: 'preclose_1505', time: '15:05', catchup: false, windowMin: 10 },
  { name: 'compare_1540', time: '15:40', catchup: true },
  { name: 'backup_1550', time: '15:50', catchup: true },
];
const SCOUT_INTERVAL_MIN = 5;
const MISSED_SCAN_DAYS = 7;

function readLog(dataDir, name) {
  const d = paths.ledgerDir(dataDir, name);
  if (!fs.existsSync(d)) return [];
  const out = [];
  for (const f of fs.readdirSync(d)) {
    if (!f.endsWith('.jsonl')) continue;
    for (const line of fs.readFileSync(path.join(d, f), 'utf8').split('\n')) {
      if (line.trim()) out.push(JSON.parse(line));
    }
  }
  return out;
}
function hasRec(log, job, date) {
  return log.some((r) => r.job === job && r.date === date);
}
function logJob(status, job, date, opts, extra) {
  ledger.append('shadow_job_log', Object.assign({
    id: crypto.randomUUID(), job, date, status,
    created_at: (opts.now ? new Date(opts.now) : new Date()).toISOString(),
  }, extra || {}), opts);
}

// --- sox_recent3_low: 최근 3거래일 창 유지(4일 전 값 탈락) → reentry_record 갱신 ---
function updateSoxWindow(soxValue, date, opts) {
  if (soxValue == null || !Number.isFinite(soxValue)) return { updated: false };
  const win = state.read('sox_window', opts) || { items: [] };
  const items = win.items.filter((x) => x.date !== date);
  items.push({ date, value: soxValue });
  items.sort((a, b) => a.date.localeCompare(b.date));
  const last3 = items.slice(-3);
  state.write('sox_window', { items: last3 }, opts);
  const low = Math.min(...last3.map((x) => x.value));
  const rec = state.read('reentry_record', opts) || {};
  state.write('reentry_record', Object.assign({}, rec, { sox_recent3_low: low }), opts);
  return { updated: true, recent3_low: low };
}

// --- Aside 대조(읽기 전용): 우리 스냅샷 vs Aside 군의 보고 ---
function loadAsideReport(date, opts) {
  if (!opts.asideRoot) return null;
  const p = path.join(opts.asideRoot, 'trading', 'reports', `${date}.json`);
  if (!fs.existsSync(p)) return null;
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (e) {
    return null;
  }
}

function compareWithAside(date, opts) {
  const snap = market.loadSnapshot(date, opts);
  const ours = snap ? {
    weather: snap.weather,
    signals_on: (snap.signals || []).filter((s) => s.on).length,
    stage: snap.stage,
  } : null;
  const aside = loadAsideReport(date, opts);

  const row = {
    id: crypto.randomUUID(), date,
    ours, aside,
    ours_missing: !ours,
    aside_missing: !aside,
    match: null, mismatches: [],
    created_at: (opts.now ? new Date(opts.now) : new Date()).toISOString(),
  };
  if (ours && aside) {
    for (const f of ['weather', 'signals_on', 'stage']) {
      if (ours[f] !== aside[f]) {
        row.mismatches.push({ field: f, ours: ours[f], aside: aside[f], reason: `우리 ${ours[f]} vs Aside ${aside[f]}` });
      }
    }
    row.match = row.mismatches.length === 0;
  }
  ledger.append('shadow_compare', row, opts);
  writeCompareReport(opts);
  return row;
}

// 누적 대조 리포트(이관 조건 판정용 — 10거래일) — 자체 폴더(dataDir/shadow)에만 기록
function writeCompareReport(opts) {
  const rowsAll = readLog(paths.resolveDataDir(opts), 'shadow_compare');
  const days = rowsAll.length;
  const matched = rowsAll.filter((r) => r.match === true).length;
  const mismatched = rowsAll.filter((r) => r.match === false);
  const L = [];
  L.push('# 그림자 운용 대조 리포트 (ARC-004 이관 조건: 10거래일 불일치 0 또는 전 건 사유 설명)');
  L.push('');
  L.push(`- 누적 ${days}거래일 · 일치 ${matched} · 불일치 ${mismatched.length} · Aside 보고 부재 ${rowsAll.filter((r) => r.aside_missing).length}`);
  L.push('');
  L.push('| 날짜 | 일치 | 불일치 사유 |');
  L.push('|---|---|---|');
  for (const r of rowsAll) {
    const status = r.aside_missing ? 'Aside 부재' : r.match ? '일치' : '불일치';
    const why = (r.mismatches || []).map((m) => m.reason).join(' · ') || '-';
    L.push(`| ${r.date} | ${status} | ${why} |`);
  }
  const dir = path.join(paths.resolveDataDir(opts), 'shadow');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'compare_report.md'), L.join('\n') + '\n', 'utf8');
}

// --- 미실행 감지(기록만 — 절대 따라잡지 않는다) ---
function detectMissed(dataDir, today, nowMin, opts) {
  const log = readLog(dataDir, 'shadow_job_log');
  const found = [];
  let d = new Date(`${today}T00:00:00`);
  for (let i = 0; i < MISSED_SCAN_DAYS; i++) {
    d = new Date(d.getTime() - 24 * 3600 * 1000);
    const ds = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    if (!calendar.isTradingDay(ds, opts)) continue; // 휴장일은 미실행 기록도 아님
    for (const job of JOBS) {
      if (!hasRec(log, job.name, ds)) {
        logJob('missed', job.name, ds, opts, { detected_on: today });
        found.push({ job: job.name, date: ds });
      }
    }
  }
  // 당일: 판정성(preclose)은 창을 지나면 missed
  if (calendar.isTradingDay(today, opts)) {
    for (const job of JOBS) {
      if (job.catchup) continue;
      if (nowMin > toMin(job.time) + (job.windowMin || 10) && !hasRec(log, job.name, today)) {
        logJob('missed', job.name, today, opts, { detected_on: today });
        found.push({ job: job.name, date: today });
      }
    }
  }
  return found;
}

function send(opts, event) {
  try {
    return notify.send(event, opts.notifyOpts || { config: { channels: { os: false, telegram: false } }, dataDir: opts.dataDir });
  } catch (e) {
    return null;
  }
}

// --- 계좌 스냅샷(공급자 주입 — 그림자에선 가짜/실조회, 주문 아님) ---
// 공급자는 동기·비동기 모두 허용(실연결은 관문 경유 잔고 '조회' — 군주 승인 2026-11-26).
async function runSnapshot(date, opts) {
  const dataDir = paths.resolveDataDir(opts);
  const existing = readLog(dataDir, 'daily_account_snapshot');
  const errors = [];
  for (const acct of ['real', 'paper']) {
    if (existing.some((r) => r.snapshot_date === date && r.account_type === acct)) continue;
    try {
      const s = await opts.providers.accountSnapshot(acct);
      ledger.append('daily_account_snapshot', {
        id: crypto.randomUUID(), snapshot_date: date, account_type: acct,
        start_total_eval: s.start_total_eval, start_cash: s.start_cash,
        created_at: (opts.now ? new Date(opts.now) : new Date()).toISOString(),
      }, opts);
    } catch (e) {
      errors.push(acct);
    }
  }
  return { errors };
}

// --- 입금 감지(출사표 003 개정 — '현금(예수금)' 기준) ---
// 군사 검토: 총평가에는 미실현 평가손익이 섞여 매일 오탐 — 예수금 변동에서 체결 현금 흐름
// (매수 대금 −, 매도 대금 +)을 뺀 '미설명 현금 흐름'만 감지한다. 자동 확정 금지(확인 대기).
//
// 정산일 모델(지령 040 A — 12월 오탐 7건 수술점): KIS 예수금(dnca_tot_amt)은 체결
// 'D+2 영업일' 정산 때 움직인다. 종전처럼 체결 '당일'에 현금이 빠졌다고 가정하면
// 체결~정산 사이의 정상 시차가 전부 입출금으로 오인된다(12/7 +89,253 등 7건 전부).
// 설명 체결 = '정산일이 (직전 스냅샷일, 오늘] 구간'인 체결(체결가 우선, 주문가 폴백).
// 억제 1: benchmark_flows(record-flow 정식 기록)와 같은 금액·±1영업일이면 추정 생략.
// 억제 2: 잔차가 '아직 정산 전인 체결 1건'과 오차 내로 맞으면 생략(정산일 편차 흡수).
// 생략은 shadow_job_log(flow_suppressed)에 남긴다 — 감사 추적.

// 체결일 → 정산일(D+2 영업일). 캘린더 기준, 연휴 대비 최대 15일 탐색.
function settleDate(fillDate, opts) {
  let d = fillDate;
  for (let i = 0; i < 2; i++) {
    let t = new Date(`${d}T00:00:00`);
    let found = null;
    for (let k = 0; k < 15; k++) {
      t = new Date(t.getTime() + 864e5);
      const ds = `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`;
      if (calendar.isTradingDay(ds, opts)) { found = ds; break; }
    }
    if (!found) return d;
    d = found;
  }
  return d;
}

function detectUnexplainedFlow(date, opts) {
  const dataDir = paths.resolveDataDir(opts);
  if (readLog(dataDir, 'flow_pending').some((r) => r.date === date)) return; // 멱등(일 1회)
  const snaps = readLog(dataDir, 'daily_account_snapshot')
    .filter((r) => r.account_type === 'real')
    .sort((a, b) => a.snapshot_date.localeCompare(b.snapshot_date));
  if (snaps.length < 2) return;
  const today = snaps[snaps.length - 1];
  const prev = snaps[snaps.length - 2];
  if (today.snapshot_date !== date) return;
  const diffCash = today.start_cash - prev.start_cash;

  // 실전 체결(중복 행 방어: 같은 주문번호·방향·상태는 1건만 — 2행 패턴의 filled는 1개뿐)
  const orderRows = readLog(dataDir, 'order_log');
  const seen = new Set();
  const fills = orderRows.filter((r) => {
    if (r.account_type !== 'real' || !['filled', 'partial'].includes(r.status)) return false;
    const key = `${r.broker_order_no}|${r.side}|${r.status}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).map((r) => {
    const qty = r.detail && r.detail.filled != null ? r.detail.filled : r.qty;
    const unit = r.detail && r.detail.avgFill != null ? r.detail.avgFill : r.price;
    return {
      fillDate: kstParts(r.created_at).date, // KST 통일(군사 경미 — 장 전 접수 UTC 경계)
      signed: (r.side === 'sell' ? 1 : -1) * (unit * qty),
    };
  });
  // 외부 체결 보강(12/21 잔존 오탐의 원인): Aside가 접수한 상시 깃발 매도는 order_log에
  // submitted만 있고 filled 행이 없다(체결은 watchRealRetreats가 trade_result close_key로 인지).
  // trade_result에 close_key 'real:<odno>'가 있는 submitted 매도는 '체결 확인된 외부 매도'로
  // 설명에 넣는다(지정가 체결이라 price×qty — 수수료·세 잔차는 허용 오차가 흡수).
  const externalKeys = new Set(readLog(dataDir, 'trade_result')
    .filter((t) => typeof t.close_key === 'string' && t.close_key.startsWith('real:'))
    .map((t) => t.close_key.slice(5)));
  const fillOdnos = new Set(orderRows.filter((r) => r.account_type === 'real' && ['filled', 'partial'].includes(r.status)).map((r) => r.broker_order_no));
  for (const r of orderRows) {
    if (r.account_type !== 'real' || r.side !== 'sell' || r.status !== 'submitted') continue;
    if (!externalKeys.has(r.broker_order_no) || fillOdnos.has(r.broker_order_no)) continue;
    if (seen.has(`${r.broker_order_no}|ext`)) continue;
    seen.add(`${r.broker_order_no}|ext`);
    fills.push({ fillDate: kstParts(r.created_at).date, signed: r.price * r.qty });
  }

  // 설명: '정산일'이 (직전 스냅샷일, 오늘] 인 체결 — 아침 예수금엔 그 구간 정산분이 반영돼 있다
  const explained = fills
    .filter((f) => { const s = settleDate(f.fillDate, opts); return s > prev.snapshot_date && s <= date; })
    .reduce((s, f) => s + f.signed, 0);
  const unexplained = diffCash - explained;
  const tol = (a) => Math.max(1000, Math.abs(a) * 0.005); // 수수료·세금 잔차 허용
  if (Math.abs(unexplained) < 1000) return; // 잡음 무시

  const suppress = (reason, matched) => {
    logJob('note', 'flow_suppressed', date, opts, { amount: unexplained, reason, matched });
  };
  // 억제 1: 정식 기록(benchmark_flows)과 같은 금액·±1영업일 — 이미 군주가 record-flow로 확정한 입출금.
  // 1기록 1소진(군사 지적 040 중간 2): 과거 flow_suppressed가 이미 쓴 기록은 재사용 금지 —
  // 같은 금액의 '기록 안 된' 신규 입금이 옛 기록에 또 매칭돼 삼켜지는 것 방지.
  const usedRecords = new Set(readLog(dataDir, 'shadow_job_log')
    .filter((r) => r.job === 'flow_suppressed' && r.reason === 'recorded_flow' && r.matched)
    .map((r) => `${r.matched.date}|${r.matched.amount}`));
  // ±1영업일: 두 날짜 사이의 '거래일 수'가 1 이하(주말·휴장 건너뜀 — 달력 3일 근사보다 좁고 정확)
  const tradingDayGap = (a, b) => {
    const [lo, hi] = a <= b ? [a, b] : [b, a];
    let d = new Date(`${lo}T00:00:00`);
    const end = new Date(`${hi}T00:00:00`);
    let n = 0;
    let guard = 0;
    while (guard++ < 20 && d < end) {
      d = new Date(d.getTime() + 864e5);
      const ds = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      if (calendar.isTradingDay(ds, opts)) n++;
    }
    return n;
  };
  const flowsReal = ((state.read('benchmark_flows', opts) || { items: [] }).items).filter((f) => f.account === 'real');
  const known = flowsReal.find((f) => Math.abs(unexplained - f.amount) <= tol(f.amount)
    && tradingDayGap(f.date, date) <= 1 && !usedRecords.has(`${f.date}|${f.amount}`));
  if (known) return suppress('recorded_flow', { date: known.date, amount: known.amount });
  // 억제 2: 아직 정산 전(정산일 > 오늘) 체결 1건과 금액·'부호'가 맞으면 — 브로커 정산일 편차 흡수.
  // 부호 일치(군사 지적 040 중간 1): 조기 매수 정산은 둘 다 음수, 조기 매도 정산은 둘 다 양수 —
  // 미정산 '매수'가 진짜 '입금'(+)을 삼키지 못하게 한다.
  const unsettled = fills.filter((f) => settleDate(f.fillDate, opts) > date);
  const lag = unsettled.find((f) => Math.sign(unexplained) === Math.sign(f.signed)
    && Math.abs(unexplained - f.signed) <= tol(f.signed));
  if (lag) return suppress('settlement_lag', { fillDate: lag.fillDate, amount: lag.signed });

  ledger.append('flow_pending', {
    id: crypto.randomUUID(), date, amount: unexplained,
    prev_cash: prev.start_cash, today_cash: today.start_cash, explained_cash: explained,
    status: 'awaiting_confirm',
    note: '입출금 추정(정산일 기준) — 군주 확인 후 확정(자동 확정 금지)',
    created_at: new Date().toISOString(),
  }, opts);
}

// --- 주 첫 거래일 판정(출사표 002 지시 2): 월요일, 월요일 휴장이면 그 주 첫 거래일 ---
function isFirstTradingDayOfWeek(dateStr, opts) {
  const d = new Date(`${dateStr}T00:00:00`);
  const dow = d.getDay(); // 1=월
  if (dow === 0 || dow === 6) return false;
  for (let i = 1; i < dow; i++) {
    const e = new Date(d.getTime() - i * 24 * 3600 * 1000);
    const s = `${e.getFullYear()}-${String(e.getMonth() + 1).padStart(2, '0')}-${String(e.getDate()).padStart(2, '0')}`;
    if (calendar.isTradingDay(s, opts)) return false; // 이번 주 앞선 거래일 존재
  }
  return true;
}

// 직전 주(월~일) 구간의 수익률 — 기준선(benchmark 원장)·우리(실전 스냅샷)
function weekRangeBefore(dateStr) {
  const d = new Date(`${dateStr}T00:00:00`);
  const dow = d.getDay() === 0 ? 7 : d.getDay();
  const thisMonday = new Date(d.getTime() - (dow - 1) * 24 * 3600 * 1000);
  const prevMonday = new Date(thisMonday.getTime() - 7 * 24 * 3600 * 1000);
  const prevSunday = new Date(thisMonday.getTime() - 1 * 24 * 3600 * 1000);
  const fmt = (x) => `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
  return { from: fmt(prevMonday), to: fmt(prevSunday) };
}

function runWeeklyExcess(date, opts) {
  const dataDir = paths.resolveDataDir(opts);
  const { from, to } = weekRangeBefore(date);
  const bench = readLog(dataDir, 'benchmark').filter((r) => r.date >= from && r.date <= to && r.real_value != null)
    .sort((a, b) => a.date.localeCompare(b.date));
  const snaps = readLog(dataDir, 'daily_account_snapshot')
    .filter((r) => r.account_type === 'real' && r.snapshot_date >= from && r.snapshot_date <= to)
    .sort((a, b) => a.snapshot_date.localeCompare(b.snapshot_date));
  if (bench.length < 2 || snaps.length < 2) {
    ledger.append('weekly_excess_log', {
      id: crypto.randomUUID(), week_from: from, week_to: to, skipped: 'no_data', created_at: new Date().toISOString(),
    }, opts);
    return { skipped: true };
  }
  const pct = (a, b) => ((b - a) / a) * 100;
  const benchPct = pct(bench[0].real_value, bench[bench.length - 1].real_value);
  const oursPct = pct(snaps[0].start_total_eval, snaps[snaps.length - 1].start_total_eval);
  const excess = Math.round((oursPct - benchPct) * 10) / 10;

  const st = state.read('weekly_excess', opts) || { values: [] };
  st.values.push(excess);
  state.write('weekly_excess', st, opts);
  ledger.append('weekly_excess_log', {
    id: crypto.randomUUID(), week_from: from, week_to: to,
    bench_pct: Math.round(benchPct * 10) / 10, ours_pct: Math.round(oursPct * 10) / 10, excess_pp: excess,
    created_at: new Date().toISOString(),
  }, opts);
  return { excess, warn: benchmark.warn4Weeks(st.values) };
}

// --- 회군 감지(출사표 002 지시 3) ---
// 매도 체결로 포지션 수량이 0 → close + retreat.closeTrade(그림자: shadow=true 기록만). 멱등 키 = 주문번호.
async function watchRetreats(date, opts) {
  if (!opts.providers.fills) return;
  let fillsRows;
  try {
    fillsRows = opts.providers.fills(date.replace(/-/g, ''));
  } catch (e) {
    return;
  }
  if (!Array.isArray(fillsRows) || fillsRows.length === 0) return;
  // pdno(종목코드) 없는 체결 행은 매칭 불가 — 회군 감지에서 건너뛰고 기록(출사표 003, 멱등)
  const noted = new Set(readLog(paths.resolveDataDir(opts), 'shadow_job_log')
    .filter((r) => r.job === 'retreat_watch' && r.status === 'note')
    .map((r) => r.skipped_odno));
  for (const f of fillsRows) {
    if (!f.symbol && f.odno && !noted.has(f.odno)) {
      logJob('note', 'retreat_watch', date, opts, { skipped_odno: f.odno, reason: 'no_pdno — 종목코드 없는 체결 행, 회군 감지 제외' });
    }
  }

  const positions = state.read('positions', opts) || [];
  let changed = false;
  for (const p of positions) {
    // fills는 모의 체결조회 — 실전 보유를 모의 매도로 닫는 오매칭 방지(군사 지적 2026-11-26).
    // 실전 매도는 아래 별도 블록(watchRealRetreats — 지령 031 C)이 fillsReal로 처리한다.
    if (p.status !== 'open' || p.account_type !== 'paper') continue;
    const fill = fillsRows.find((f) => f.symbol && f.symbol === p.symbol && f.side === 'sell' && f.remain === 0 && f.filled >= p.qty);
    if (!fill) continue;
    p.status = 'closed';
    p.closed_at = new Date().toISOString();
    p.closed_reason = 'sell_filled';
    changed = true;
    // 부대 청산 기록(지령 031 B3 — 군사 심각 4): 손익·수익률 = 채점(performance)의 원천. 멱등.
    if (p.corps) {
      try {
        advisorCorps.recordClose({ advisor: p.corps, unit_trade_id: p.corps_unit || p.broker_order_no, date, symbol: p.symbol, realized_pnl: Math.round((fill.avgFill - p.avg_price) * p.qty), ret_pct: Math.round(((fill.avgFill / p.avg_price) - 1) * 1000) / 10, stop_followed: null }, opts);
      } catch (e) { /* 부대 기록 실패는 회군을 막지 않는다 */ }
    }
    await retreat.closeTrade({
      account_type: p.account_type, symbol: p.symbol, trade_date: date,
      pnl: Math.round((fill.avgFill - p.avg_price) * p.qty),
      hypothesis_ids: p.hypothesis_ids || [],
      wall_deadline_respected: p.deadline == null ? true : date <= p.deadline, // 기한 없음(장기 칸 등) = 미이행 아님(지령 045)
      violation_count: 0,
      close_key: fill.odno, // 멱등 키 = 주문번호
      shadow: true, // 그림자: 기록만(captive 미반영)
      note: `매도 체결 회군(${fill.avgFill}원 × ${p.qty})`,
    }, opts);
  }
  if (changed) state.write('positions', positions, opts);
}

// --- 실전 깃발 매도 인지(지령 031 C) ---
// Aside 군의가 매일 걸어 두는 깃발 지정가 매도(군주 상시 승인)가 체결되면 '우리가 모르는 주문'이
// 아니라 '인지된 외부 회군'으로 처리한다: 포지션 close + trade_result 기록(기록만 — captive는
// 군주 확인 흐름 유지) + [정보] 알림. gujiga는 이 매도를 직접 내지 않는다(중복 주문 방지 —
// 깃발 도달은 보고뿐, 자동 매도 경로 없음).
async function watchRealRetreats(date, opts) {
  // 중복 접수 경고(지령 032 B): 같은 날 같은 성의 실전 '매도' 접수(submitted)가 2건 이상이면
  // [결정] 경고 — 상시 깃발 매도는 하루 1건이 정상(이중 접수 = 이중 매도 위험).
  // 미체결 소멸은 경고하지 않는다(당일 지정가의 정상 수명 — submitted가 그날의 최종 기록).
  try {
    const dataDir0 = paths.resolveDataDir(opts);
    const sells = readLog(dataDir0, 'order_log').filter((r) => r.account_type === 'real' && r.side === 'sell'
      // KST 날짜 비교(군사 심각 1): created_at은 UTC(Z) — slice면 09:00 KST 이전 접수(장 전
      // 상시 매도가 바로 그 시간대)가 전날로 빠져 2건이 안 모인다.
      && r.status === 'submitted' && r.created_at && kstParts(r.created_at).date === date);
    const bySym = {};
    for (const r of sells) (bySym[r.symbol] = bySym[r.symbol] || []).push(r);
    const already = new Set(readLog(dataDir0, 'shadow_job_log')
      .filter((r) => r.job === 'dup_sell_warn' && r.date === date).map((r) => r.symbol));
    for (const [sym, list] of Object.entries(bySym)) {
      if (list.length >= 2 && !already.has(sym)) {
        logJob('note', 'dup_sell_warn', date, opts, { symbol: sym, count: list.length, odnos: list.map((r) => r.broker_order_no) });
        await send(opts, {
          kind: 'dup_sell_warn',
          title: `${decisionClass.prefix('stop_approach')} 같은 날 실전 매도 ${list.length}건 접수`,
          body: `${sym} — 상시 깃발 매도는 하루 1건이 정상. 이중 매도 위험, 주문 확인 필요`,
        });
      }
    }
  } catch (e) { /* 경고 실패는 체결 감시를 막지 않는다 */ }
  if (!opts.providers || !opts.providers.fillsReal) return;
  let fillsRows;
  try {
    fillsRows = opts.providers.fillsReal(date.replace(/-/g, ''));
  } catch (e) {
    return; // 체결조회 실패 — 다음 틱 재시도
  }
  if (!Array.isArray(fillsRows) || fillsRows.length === 0) return;
  const positions = state.read('positions', opts) || [];
  let changed = false;
  for (const p of positions) {
    if (p.status !== 'open' || p.account_type !== 'real') continue;
    // 장기 칸(지령 045 — 군사 지적 4): 매도 체결 매칭은 symbol 기준이라, 같은 종목의
    // 흐름 칸 매도가 장기 칸 1주까지 닫아버릴 수 있다 — 장기 칸은 외부 매도 인지 제외
    // (장기 칸 매도는 군주 결정 — 수동 정리).
    if (p.slot === 'long') continue;
    const fill = fillsRows.find((f) => f.symbol && f.symbol === p.symbol && f.side === 'sell' && f.remain === 0 && f.filled >= p.qty);
    if (!fill) continue;
    const isFlag = p.target_price != null && fill.avgFill >= p.target_price * 0.995; // 깃발가(±0.5%) 매도 = Aside 상시 주문
    p.status = 'closed';
    p.closed_at = new Date().toISOString();
    p.closed_reason = isFlag ? 'flag_filled_external' : 'sell_filled_external';
    changed = true;
    await retreat.closeTrade({
      account_type: 'real', symbol: p.symbol, trade_date: date,
      pnl: Math.round((fill.avgFill - p.avg_price) * p.qty),
      hypothesis_ids: p.hypothesis_ids || [],
      wall_deadline_respected: p.deadline == null ? true : date <= p.deadline, // 기한 없음(장기 칸 등) = 미이행 아님(지령 045)
      violation_count: 0,
      close_key: `real:${fill.odno}`, // 모의와 주문번호 공간 겹침 방지(군사 권고 6)
      shadow: true, // 기록만 — 실전 captive 반영은 군주 확인 흐름(기존 원칙 유지)
      note: isFlag ? `깃발 매도 체결(Aside 상시 주문 — 인지 처리, ${fill.avgFill}원 × ${p.qty})` : `외부 매도 체결(${fill.avgFill}원 × ${p.qty}) — 출처 확인 권장`,
    }, opts);
    await send(opts, {
      kind: 'retreat_external',
      title: `${decisionClass.prefix('scout_report')} 실전 매도 체결 인지`,
      body: `${p.symbol} ${fill.avgFill}원 × ${p.qty} — ${isFlag ? '깃발 매도(Aside 상시 주문)' : '외부 매도(출처 확인)'}`,
    });
  }
  if (changed) state.write('positions', positions, opts);
}

// --- 보유 장부 vs KIS 실잔고 대조(지령 037 A3 — 유령 성 재발 방지) ---
// 아침 1회: open 실전 포지션마다 실잔고(holdings)에 같은 성·수량이 있는지 보고,
// 불일치면 balance_mismatch 플래그만 켠다(화면 경고용 — 자동 정정 금지, 정정은 군주가
// bin/fix 스크립트로). 일치로 돌아오면 플래그를 거둔다. 하루 1회 기록(멱등).
async function checkPositionBalanceMismatch(date, opts) {
  if (!opts.providers || !opts.providers.holdingsReal) return { checked: false };
  let holdings;
  try {
    holdings = await opts.providers.holdingsReal();
  } catch (e) {
    return { checked: false, reason: 'balance_failed' }; // 조회 실패 — 플래그 유지(다음 날 재시도)
  }
  if (!Array.isArray(holdings)) return { checked: false, reason: 'bad_shape' };
  const positions = state.read('positions', opts) || [];
  let changed = false;
  const mismatches = [];
  for (const p of positions) {
    if (p.status !== 'open' || p.account_type !== 'real') continue;
    const h = holdings.find((x) => x.code === p.symbol);
    const ok = !!h && h.qty >= p.qty;
    const flag = !ok;
    if (p.balance_mismatch !== flag) {
      p.balance_mismatch = flag;
      changed = true;
    }
    if (flag) mismatches.push({ symbol: p.symbol, qty: p.qty, held: h ? h.qty : 0 });
  }
  if (changed) state.write('positions', positions, Object.assign({ message: 'state: 잔고 대조 플래그 갱신(지령 037)' }, opts));
  const log = readLog(paths.resolveDataDir(opts), 'shadow_job_log');
  if (mismatches.length > 0 && !log.some((r) => r.job === 'position_mismatch' && r.date === date)) {
    logJob('note', 'position_mismatch', date, opts, { mismatches });
    await send(opts, {
      kind: 'position_mismatch',
      title: `${decisionClass.prefix('stop_approach')} 장부-실잔고 불일치 ${mismatches.length}건`,
      body: mismatches.map((m) => `${m.symbol} 장부 ${m.qty}주 vs 실보유 ${m.held}주`).join(' · ') + ' - 자동 정정 없음, 정정 스크립트는 군주 실행',
    });
  }
  return { checked: true, mismatches };
}

// --- 신호1(악재 둔화) Aside 연동(군주 상책 2026-11-27 — 그림자 기간 한시) ---
// Aside reports/<date>.json의 군의 판정(signals_on)에 1이 있으면 signal_inputs.bad_news_resilient를
// 갱신한다. Aside 파일은 읽기만(쓰기 0), 기록은 우리 장부(state)에만. 당일 파일 없으면 기존 값 유지.
function syncSignal1FromAside(date, opts) {
  if (!opts.asideRoot) return { applied: false, reason: 'asideRoot 없음' };
  const f = path.join(opts.asideRoot, 'trading', 'reports', `${date}.json`);
  if (!fs.existsSync(f)) return { applied: false, reason: 'no_file', note: '당일 Aside report 없음(기존 값 유지)' };
  let j;
  try {
    j = JSON.parse(fs.readFileSync(f, 'utf8')); // 읽기만 — 원본 수정 금지
  } catch (e) {
    return { applied: false, reason: `파싱 실패: ${e.message}` };
  }
  if (!Array.isArray(j.signals_on)) return { applied: false, reason: 'signals_on 없음' };
  const on = j.signals_on.includes(1);
  const cur = state.read('signal_inputs', opts) || {};
  state.write('signal_inputs', Object.assign({}, cur, {
    bad_news_resilient: on, signal1_source: 'aside_report', signal1_date: date,
  }), Object.assign({ message: `state: 신호1 Aside 연동(${date} — ${on ? '켜짐' : '꺼짐'})` }, opts));
  return { applied: true, on };
}

// --- 책사단 안건 수집(지령 013): "그날 결정할 것"만 — 없으면 책사단 생략 ---
// 보유 점검(hold): 성벽(손절선) 3% 이내 접근 종목. 진입 검토(entry): watchlist에
// entry_low/high가 있고 현재가가 범위 ±3% 안인 관심 성 최대 2개.
// inputs의 bars는 providers.dailyBars(비동기·조회 전용)로 공급 — 없으면 곽가·법정은 폴백.
async function buildCouncilAgendas(date, opts) {
  const dataDir = paths.resolveDataDir(opts);
  const agendas = [];
  const captiveToday = readLog(dataDir, 'captive_ledger')
    .some((r) => r.trade_date === date && r.realized_pnl < 0);
  const getBars = async (symbol) => {
    if (!opts.providers || !opts.providers.dailyBars) return undefined;
    try {
      return await opts.providers.dailyBars(symbol);
    } catch (e) {
      return undefined;
    }
  };
  const quoteOf = (symbol) => {
    try {
      return opts.providers.quote(symbol).price;
    } catch (e) {
      return null;
    }
  };

  for (const p of (state.read('positions', opts) || []).filter((x) => x.status === 'open')) {
    if (p.slot === 'long') continue; // 장기 칸(지령 045 B1): 성벽·깃발·기한 판정 없음(재난선만 — 군주 몫)
    if (p.stop_price == null) continue;
    const price = quoteOf(p.symbol);
    if (price == null) continue;
    const dist = Math.round(((price - p.stop_price) / p.stop_price) * 1000) / 10;
    if (dist > 3) continue; // 판정 필요 없음 — 안건 아님
    agendas.push({
      id: `AG-${date}-${p.symbol}-hold`, date, ticker: p.symbol, name: p.name || null,
      agenda_type: 'hold',
      inputs: { stopDistPct: dist, captiveToday, bars: await getBars(p.symbol) },
    });
  }
  let entries = 0;
  for (const w of (state.read('watchlist', opts) || [])) {
    if (entries >= 2) break; // 관심 성 최대 2개(지령 013)
    if (w.status === 'excluded' || w.entry_low == null || w.entry_high == null) continue;
    // 초안(미승인 후보)·접힌 성은 안건 제외(지령 037 B1·B3): 초안은 '표시 전용' —
    // 승인 전에 책사 안건·부대 모의 초안 대상이 되면 안 된다(동결: 새 판단 대상 추가 금지).
    if (w.draft === true || w.status === 'archived') continue;
    const price = quoteOf(w.symbol);
    if (price == null) continue;
    if (price < w.entry_low * 0.97 || price > w.entry_high * 1.03) continue;
    // 등애 군량 입력(지령 047 B): 매수 뒤 현금 비중(1주 매수 가정 — 상단가 기준·근사).
    // 최신 실전 스냅샷(현금·총평가) 기반, 공급 실패면 ration 생략(등애는 '해당 없음').
    let ration;
    try {
      const snaps = readLog(dataDir, 'daily_account_snapshot').filter((r) => r.account_type === 'real');
      const sn = snaps.length ? snaps[snaps.length - 1] : null;
      if (sn && typeof sn.start_cash === 'number' && typeof sn.start_total_eval === 'number' && sn.start_total_eval > 0) {
        ration = { cashAfterPct: Math.round(((sn.start_cash - w.entry_high) / sn.start_total_eval) * 1000) / 10, note: '1주 가정(상단가)·아침 스냅샷 근사' };
      }
    } catch (e) { /* 생략 */ }
    agendas.push({
      id: `AG-${date}-${w.symbol}-entry`, date, ticker: w.symbol, name: w.name || null,
      agenda_type: 'entry',
      inputs: Object.assign({ captiveToday, bars: await getBars(w.symbol) }, ration ? { ration } : {}),
    });
    entries++;
  }

  // --- 충족 추적·선발대 안건(지령 023 — 장료·허유 입력 / 지령 024 규칙 6 개정) ---
  // '출병 조건 충족'은 동남풍 신호등 기준(±3% 밴드 근사 폐지 — 12/4 회고):
  //  · KODEX(069500): 최근 스냅샷 신호등 4/6 이상인 날(실전 재진입 기준).
  //  · 개별 성: watchlist.condition_met === true — HYP-B7·HYP-C4 성은 군의가 자동 판정(지령 025 A2), 그 외 수기.
  // 추적 중인 성이 ① 충족 후 3거래일 넘게 미진입(상단 위)이거나 ② 상단 +5% 이상
  // 달아나면, 밴드 밖이어도 선발대 검토용 entry 안건을 1건까지 추가한다(장료·허유가 waiting으로 판정).
  {
    const tracker = state.read('entry_met_tracker', opts) || {};
    const benchState = state.read('benchmark_state', opts) || {};
    const kodexNow = benchState.lastClose != null ? benchState.lastClose : null;
    let trackerDirty = false;
    // 보유(매수 완료) 성 제외(군사 검토 2026-12-04): 이미 보유한 성에 '선발대 추가 매수'가
    // 매일 실리는 오발 방지 — 추적도 삭제한다(재충족 시 새로 시작).
    const openSymbols = new Set(((state.read('positions', opts) || []).filter((p) => p.status === 'open')).map((p) => p.symbol));
    for (const sym of Object.keys(tracker)) {
      if (openSymbols.has(sym)) { delete tracker[sym]; trackerDirty = true; }
    }
    const fmtD = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const tradingDaysSince = (from) => {
      // 충족일(from)과 오늘(장 전 아침 군의)은 제외 — 그 사이의 거래일만 센다(군사 검토 2026-12-04).
      let d = new Date(`${from}T00:00:00`);
      const end = new Date(`${date}T00:00:00`);
      let n = 0;
      let guard = 0;
      while (guard++ < 60) {
        d = new Date(d.getTime() + 864e5);
        if (d >= end) break;
        if (calendar.isTradingDay(fmtD(d), opts)) n++;
      }
      return n;
    };
    const wlFull = state.read('watchlist', opts) || [];
    const watchAll = wlFull.filter((w) => w.status !== 'excluded' && w.status !== 'archived' && w.draft !== true
      && w.entry_low != null && w.entry_high != null && !openSymbols.has(w.symbol)); // 초안·접힌 성은 추적도 제외(지령 037)

    // 조건 충족 자동 표시(지령 025 A2): 군사는 gujiga-data에 쓸 권한이 없으므로 군의가 직접
    // B7(차트 점수 4점 이상 + 매수 금지 필터 없음)·C4(20일선 회복 + 하락 둔화)를 계산해
    // watchlist.condition_met를 세운다. 어느 규칙을 쓸지는 항목의 hypothesis_ids로 판단 —
    // HYP-B7·HYP-C4 둘 다 없으면 수기 플래그 유지(자동 판정 안 함).
    // 대리 표시: B7 채점은 상대강도(mkt) 미공급이라 그 항목 제외(+1 가능성 누락 — 보수 방향).
    let wlDirty = false;
    for (const w of watchAll) {
      if (w.symbol === kodexBand.KODEX) continue; // KODEX는 신호등 기준(지령 024 규칙 6)
      const hyp = Array.isArray(w.hypothesis_ids) ? w.hypothesis_ids : [];
      const useB7 = hyp.includes('HYP-B7');
      const useC4 = hyp.includes('HYP-C4');
      if (!useB7 && !useC4) continue;
      const bars = await getBars(w.symbol);
      if (!bars || bars.length < 25) continue; // 봉 부족 — 기존 값 유지(보수)
      const basis = [];
      if (useC4) {
        const c4 = proximity.c4Entry(bars.map((x) => x.close));
        if (c4.met) basis.push('C4');
      }
      // B7은 60봉 이상만(군사 검토 12/7): 25~59봉이면 채점기가 '신규상장 모드'(5일선 기준)로
      // 돌아 일반 종목 판정이 Aside(160봉 공급)와 다른 규칙이 된다 — 미만이면 생략(기존 값 유지).
      if (useB7 && bars.length >= 60) {
        try {
          // 지수 등락 공급(지령 026 C1 — 상대강도 ±1점 오차 해소): 기준선 원장의 KODEX 전일 등락을
          // 시장 대리로 쓴다(코스피·코스닥 구분 없는 근사 — 표기로 명시).
          let mkt = null;
          try {
            const bRows = benchmark.readRows(opts).filter((r) => !r.missing && r.kodex_close != null);
            // 날짜 정합(군사 검토 12/8): 기준선 마지막 날짜가 종목 봉 마지막 날짜와 같을 때만 공급 —
            // 지각 실행·결측일 뒤엔 서로 다른 날의 등락 비교가 되므로 공급하지 않는다(±1 오차 감수).
            const lastBarDate = bars[bars.length - 1].date;
            if (bRows.length >= 2 && bRows[bRows.length - 1].date === lastBarDate) {
              const a = bRows[bRows.length - 2].kodex_close;
              const b = bRows[bRows.length - 1].kodex_close;
              mkt = { idx: 'KODEX200(대리)', chg: Math.round(((b / a) - 1) * 1000) / 10 };
            }
          } catch (e2) { /* 기준선 결손 — 상대강도 없이 채점(±1 오차 감수) */ }
          const cs = chartScore.analyze(bars, mkt);
          if (cs.score >= 4 && cs.filters.length === 0) basis.push(`B7 차트 ${cs.score}점${mkt ? '' : '(상대강도 제외)'}`);
        } catch (e) { /* 채점 실패 — 그 규칙만 생략 */ }
      }
      if (useB7 && bars.length < 60 && !useC4) continue; // B7 전용 성이 봉 부족 — 판정 보류(기존 값 유지)
      const met = basis.length > 0;
      if (w.condition_met !== met) {
        w.condition_met = met;
        w.condition_met_date = date;
        w.condition_met_basis = met ? basis.join(' · ') : null;
        wlDirty = true;
      }
    }
    if (wlDirty) state.write('watchlist', wlFull, opts);
    const waitingFor = (w, price) => {
      const t = tracker[w.symbol];
      if (!t) return undefined;
      return {
        metDays: tradingDaysSince(t.first_date),
        overUpperPct: Math.round(((price / w.entry_high) - 1) * 1000) / 10,
        targetReturnPct: t.base_price ? Math.round(((price / t.base_price) - 1) * 1000) / 10 : 0,
        kodexReturnPct: (t.kodex_base && kodexNow) ? Math.round(((kodexNow / t.kodex_base) - 1) * 1000) / 10 : 0,
        price,
      };
    };

    // 충족 판정(지령 024 규칙 6 / 025 A2): KODEX는 최근 스냅샷 신호등 4/6 이상, 개별 성은 condition_met(자동 또는 수기).
    // 스냅샷은 당일 군의 전이라 아직 없을 수 있다 — 당일 포함 최근 6일 안의 최신 스냅샷을 쓴다
    // (주말 경계: 월요일 아침엔 금요일 스냅샷 — 어느 날 신호인지 met_basis_date로 기록해 사후 검증).
    const latestSignals = () => {
      let d = new Date(`${date}T00:00:00`);
      for (let i = 0; i < 6; i++) {
        const ds = fmtD(d);
        const snap = market.loadSnapshot(ds, opts);
        if (snap && Array.isArray(snap.signals)) return { on: snap.signals.filter((s) => s.on).length, basisDate: ds };
        d = new Date(d.getTime() - 864e5);
      }
      return { on: null, basisDate: null }; // 스냅샷 없음 — 보수(미충족)
    };
    const sig = latestSignals();
    const signalsOn = sig.on;

    // 1) 추적 시작·기존 entry 안건에 waiting 주입
    for (const w of watchAll) {
      const price = quoteOf(w.symbol);
      if (price == null) continue;
      const met = w.symbol === kodexBand.KODEX
        ? (signalsOn != null && signalsOn >= 4)
        : w.condition_met === true;
      if (met && !tracker[w.symbol]) {
        tracker[w.symbol] = { first_date: date, base_price: price, kodex_base: kodexNow, met_basis_date: w.symbol === kodexBand.KODEX ? sig.basisDate : date };
        trackerDirty = true;
      }
      const ag = agendas.find((a) => a.agenda_type === 'entry' && a.ticker === w.symbol);
      if (ag) {
        const wait = waitingFor(w, price);
        if (wait) ag.inputs.waiting = wait;
      }
    }

    // 2) 선발대 검토 안건(밴드 밖 — 최대 1건): 장료 사유(3거래일 초과 미진입 또는 상단 +5%)
    let vanguardAdded = 0;
    for (const w of watchAll) {
      if (vanguardAdded >= 1) break;
      if (agendas.some((a) => a.agenda_type === 'entry' && a.ticker === w.symbol)) continue;
      const price = quoteOf(w.symbol);
      if (price == null) continue;
      const wait = waitingFor(w, price);
      if (!wait) continue;
      if ((wait.metDays > 3 && wait.overUpperPct > 0) || wait.overUpperPct >= 5) {
        agendas.push({
          id: `AG-${date}-${w.symbol}-entry`, date, ticker: w.symbol, name: w.name || null,
          agenda_type: 'entry',
          inputs: { captiveToday, bars: await getBars(w.symbol), waiting: wait },
        });
        vanguardAdded++;
      }
    }
    if (trackerDirty) state.write('entry_met_tracker', tracker, opts);
  }

  // 종목별 수급 주입(지령 017 단계 2): 법정 완전 판정용 — 외국인·기관 연속 순매수(+)/순매도(-) 일수.
  // 공급자 없거나 조회 실패면 필드 미주입(법정은 기존 '제한 판정' iq 0.75 유지).
  if (opts.providers && typeof opts.providers.stockInvestor === 'function') {
    // 연속 일수: 최신부터 같은 부호가 이어지는 길이(0이면 중단). 순매수 +n / 순매도 -n.
    // NaN 가드(군사 지적 2026-11-30): 미검증 TR의 필드 부재가 NaN이 되면 '동반 이탈' 오판정 —
    // 유한수가 아니면 그 자리에서 중단한다.
    const streakOf = (rows, key) => {
      let n = 0;
      let sign = 0;
      for (const r of rows) { // rows는 최신 먼저
        const v = r[key];
        if (!Number.isFinite(v) || v === 0) break;
        const s = v > 0 ? 1 : -1;
        if (sign === 0) sign = s;
        if (s !== sign) break;
        n++;
      }
      return sign * n;
    };
    for (const a of agendas) {
      if (!Array.isArray(a.inputs.bars)) continue; // 일봉 결측이면 법정은 어차피 폴백 — TR 호출 낭비 방지
      try {
        const all = await opts.providers.stockInvestor(a.ticker);
        // 당일(장중 잠정치) 행 제외 — 늦은 회차에서 잠정 0이 streak를 끊는 왜곡 방지(군사 지적)
        const rows = (Array.isArray(all) ? all : []).filter((r) => r.date < date);
        if (rows.length > 0) {
          a.inputs.stockInvestor = {
            foreignStreak: streakOf(rows, 'foreign'), organStreak: streakOf(rows, 'organ'),
          };
        }
      } catch (e) { /* 조회 실패 — 제한 판정 유지 */ }
    }
  }

  // DART 공시 주입(지령 017 단계 1): 장송(disclosures)·서서(supply — CB·보호예수) 입력.
  // 수집이 없거나 '당일분이 아니면' 필드 자체를 두지 않는다(장송 '정보 없음'·서서 '확인 필요' 유지
  // — 구 데이터로 dartEnabled가 켜지는 것 방지, 군사 지적 2026-11-30).
  const haveDart = state.read('dart_disclosures', opts);
  if (haveDart && haveDart.date === date && Array.isArray(haveDart.items)) {
    for (const a of agendas) {
      a.inputs.disclosures = dart.disclosuresFor(a.ticker, opts).map((i) => ({ kind: i.kind, title: i.title, date: i.date }));
      // 서서 입력: '최근 14일 공시 있음'(true)만 반영 — false는 "공시 없음"이지 "오버행 없음"이 아니다
      // (3개월 전 CB는 여전히 오버행일 수 있음 — 미확인을 무혐의로 격상하지 않는다. 다른 출처 true도 덮지 않음).
      const sf = dart.supplyFlags(a.ticker, opts);
      if (sf && (sf.cbOverhang || sf.lockupRelease)) {
        a.inputs.supply = Object.assign({}, a.inputs.supply);
        if (sf.cbOverhang) a.inputs.supply.cbOverhang = true;
        if (sf.lockupRelease) a.inputs.supply.lockupRelease = true;
      }
    }
  }
  return agendas;
}

// --- 매수 체결 자동 반영(출병 감지 — 군사 지적 2026-11-26) ---
// 예약(매복) 매수가 나중에 체결되면 order_log·positions 어디에도 기록되지 않는 사각을 메운다.
// 멱등 키 = (계좌, 주문번호) — KIS 주문번호는 계좌별 일련번호라 모의·실전이 겹칠 수 있다.
// 전량 체결만 반영, 부분 체결은 note로 보류. submitted 행이 없는 체결(관문 밖 — 비정상)은 note만.
// 한계: pollFill이 partial로 기록한 주문의 전량 전환은 금액 보정 없이 생략(지정가라 과대 차감 쪽 — 보수적).
async function watchSorties(date, opts) {
  const dataDir = paths.resolveDataDir(opts);
  const sources = [];
  if (opts.providers && opts.providers.fills) sources.push(['paper', opts.providers.fills]);
  if (opts.providers && opts.providers.fillsReal) sources.push(['real', opts.providers.fillsReal]);
  let mockChanged = false;

  for (const [acct, provider] of sources) {
    let fillsRows;
    try {
      fillsRows = provider(date.replace(/-/g, ''));
    } catch (e) {
      continue; // 체결조회 실패 — 이 회차 감지 생략(다음 틱 재시도)
    }
    if (!Array.isArray(fillsRows) || fillsRows.length === 0) continue;

    const orders = readLog(dataDir, 'order_log');
    const positions = state.read('positions', opts) || [];
    const noted = new Set(readLog(dataDir, 'shadow_job_log')
      .filter((r) => r.job === 'sortie_watch' && r.status === 'note')
      .map((r) => r.skipped_odno));
    let posChanged = false;
    const acctType = acct === 'real' ? 'real' : 'paper';
    const seen = new Set(); // 같은 틱 fills에 동일 주문번호 중복 행 방어(원장 이중 기재 방지)

    for (const f of fillsRows) {
      if (f.side !== 'buy' || !f.odno || !(f.filled > 0)) continue;
      if (seen.has(f.odno)) continue;
      seen.add(f.odno);
      if (f.remain > 0) {
        if (!noted.has(f.odno)) {
          logJob('note', 'sortie_watch', date, opts, { skipped_odno: f.odno, reason: 'partial — 부분 체결 보류(전량 체결 시 반영)' });
          noted.add(f.odno);
        }
        continue;
      }
      const already = orders.find((r) => r.account_type === acctType && r.broker_order_no === f.odno && r.side === 'buy' && ['filled', 'partial'].includes(r.status));
      const sub = orders.find((r) => r.account_type === acctType && r.broker_order_no === f.odno && r.side === 'buy' && r.status === 'submitted');
      const base = already || sub;
      if (!base) {
        if (!noted.has(f.odno)) {
          logJob('note', 'sortie_watch', date, opts, { skipped_odno: f.odno, reason: 'no_submitted — 관문 기록 없는 매수 체결, 반영 생략(수동 확인 필요)' });
          noted.add(f.odno);
        }
        continue;
      }
      if (!already) {
        ledger.append('order_log', {
          id: crypto.randomUUID(), account_type: base.account_type, nation: base.nation || null,
          symbol: base.symbol, side: 'buy', order_type: base.order_type || 'limit',
          price: f.avgFill != null ? f.avgFill : base.price, qty: f.filled,
          amount: (f.avgFill != null ? f.avgFill : base.price) * f.filled,
          stop_price: base.stop_price != null ? base.stop_price : null,
          target_price: base.target_price != null ? base.target_price : null,
          deadline: base.deadline || null,
          hypothesis_ids: base.hypothesis_ids || null,
          slot: base.slot || undefined, // 칸 표시 이어받기(지령 045)
          status: 'filled', block_reason: null, broker_order_no: f.odno,
          filled_at: new Date().toISOString(), created_at: new Date().toISOString(),
          source: 'sortie_watch',
        }, opts);
        if (acct === 'paper') mockChanged = true;
      }
      // 정찰 측정(지령 026 D — 군사 검토 12/8): 관문 1분 감시 창을 넘긴 매복 체결도
      // 그림자가 scout_ledger에 기록(멱등 — 관문 선기록과 겹쳐도 이중 계수 없음).
      // scout_corps는 주문 경로 아님(장부 모듈) — 모듈 경계(TST-017) 위반 아님.
      // 부대 체결 기록(지령 031 B3 — 군사 심각 4): 멱등(advisor_corps가 unit 중복 생략)
      if (base.corps) {
        try {
          advisorCorps.recordFill({ advisor: base.corps, unit_trade_id: base.draft_id || f.odno, date, symbol: f.symbol || base.symbol, qty: f.filled, fill_price: f.avgFill != null ? f.avgFill : base.price, broker_order_no: f.odno }, opts);
        } catch (e) { /* 부대 기록 실패는 출병 반영을 막지 않는다 */ }
      }
      if (base.order_type === 'scout') {
        try {
          scoutCorps.recordFill({
            unit_id: base.draft_id || f.odno, date, symbol: f.symbol || base.symbol, side: 'buy',
            limit_price: base.price, fill_price: f.avgFill != null ? f.avgFill : null,
            filled_qty: f.filled, broker_order_no: f.odno,
          }, opts);
        } catch (e) { /* 측정 기록 실패는 출병 반영을 막지 않는다 */ }
      }
      if (!positions.some((p) => p.account_type === acctType && p.broker_order_no === f.odno)) {
        positions.push({
          id: crypto.randomUUID(), account_type: acctType,
          nation: base.nation || null, symbol: f.symbol || base.symbol,
          qty: f.filled, avg_price: f.avgFill != null ? f.avgFill : base.price,
          // 장기 칸(지령 045 — 군사 지적 2): 성벽·깃발·기한을 포지션에 부여하지 않는다 —
          // stop_judgment(이탈 자동 매도 초안)·척후 성벽 경보·마감 전 경고가 장기 칸을
          // 건드리지 못하게 원천 차단. 대신 재난선(체결가 -30%)을 표시용으로 기록.
          stop_price: base.slot === 'long' ? null : (base.stop_price != null ? base.stop_price : null),
          target_price: base.slot === 'long' ? null : (base.target_price != null ? base.target_price : null),
          deadline: base.slot === 'long' ? null : (base.deadline || null),
          disaster_price: base.slot === 'long' ? Math.round((f.avgFill != null ? f.avgFill : base.price) * 0.7) : undefined,
          hypothesis_ids: base.hypothesis_ids || [],
          corps: base.corps || undefined, corps_unit: base.corps ? (base.draft_id || f.odno) : undefined, // 부대 귀속(지령 031)
          slot: base.slot || undefined, // 칸 귀속(지령 045 — 장기 칸 체결은 성벽·기한 판정 제외 대상)
          status: 'open', opened_at: new Date().toISOString(), broker_order_no: f.odno,
        });
        posChanged = true;
        if (acct === 'paper') mockChanged = true;
      }
    }
    if (posChanged) state.write('positions', positions, opts);
  }
  // 모의 반영이 있었으면 세력 장부 스냅샷 재계산(실전은 세력전 밖)
  if (mockChanged) {
    try { nation.saveLedger(opts); } catch (e) { /* 스냅샷 실패는 치명 아님 — 재계산이 정본 */ }
  }
}

// 기한 만료(미매도) — 15:05 점검 회차에서 같은 경로. 기한 이행 실패로 기록.
async function closeExpiredPositions(date, opts) {
  const positions = state.read('positions', opts) || [];
  let changed = false;
  for (const p of positions) {
    if (p.slot === 'long') continue; // 장기 칸(지령 045 B1): 기한 없음 — 만료 판정 대상 아님
    if (p.status !== 'open' || !p.deadline || p.deadline >= date) continue;
    let price = p.avg_price;
    try {
      price = opts.providers.quote(p.symbol).price;
    } catch (e) { /* 시세 없으면 평단 기준 0 손익 */ }
    p.status = 'closed';
    p.closed_at = new Date().toISOString();
    p.closed_reason = 'deadline_expired';
    changed = true;
    await retreat.closeTrade({
      account_type: p.account_type, symbol: p.symbol, trade_date: date,
      pnl: Math.round((price - p.avg_price) * p.qty),
      hypothesis_ids: p.hypothesis_ids || [],
      wall_deadline_respected: false, // 기한 내 매도 미이행
      violation_count: 0,
      close_key: `deadline:${p.id}:${p.deadline}`,
      shadow: true,
      note: `기한 만료(${p.deadline}) 미매도 — 평가 ${price}원 기준`,
    }, opts);
  }
  if (changed) state.write('positions', positions, opts);
}

// --- 척후 간격(5분) 판단 ---
function scoutDue(dataDir, date, nowMin, opts) {
  const ticks = readLog(dataDir, 'scout_log').filter((r) => r.type === 'tick' && r.date === date);
  if (ticks.length === 0) return true;
  const last = ticks[ticks.length - 1];
  const lastMin = kstParts(last.created_at).minutes;
  return nowMin - lastMin >= SCOUT_INTERVAL_MIN;
}

// --- 1회 실행(분 단위 틱에서 호출) ---
async function runOnce(opts) {
  const dataDir = paths.resolveDataDir(opts);
  const { date, minutes } = kstParts(opts.now || new Date());
  const ran = [];

  const missed = detectMissed(dataDir, date, minutes, opts);
  if (!calendar.isTradingDay(date, opts)) return { trading: false, date, ran, missed };

  const log = readLog(dataDir, 'shadow_job_log');
  const openMin = toMin(calendar.openTime(date, opts));
  const closeMin = toMin(calendar.closeTime(date, opts));

  // 장기 몫 가상 적립(지령 046 B — 군사 지적 046-2 반영): 스냅샷 완료 기록과 '독립'으로
  // 매 틱 멱등 시도 — 지정일(long_shadow_dates)이 아니면 즉시 반환(시세 호출 0), 지정일엔
  // 미기록 종목만 시세를 시도하므로 부분 실패(한 종목 시세 없음)도 당일 내 재시도된다.
  if (opts.providers && opts.providers.quote) {
    try { corePlan.recordLongShadow(date, (s) => opts.providers.quote(s), opts); } catch (e) { /* 실패는 다음 틱 */ }
  }

  // 08:30 계좌 스냅샷 + 기준선 적립 + 입금 감지(출사표 002)
  // 실연결(군주 승인 2026-11-26) 후 조회 실패 대비: 09:30까지는 완료 기록을 미루고
  // 다음 틱에 실패 계좌만 재시도한다(성공 계좌는 runSnapshot의 멱등이 건너뜀).
  if (minutes >= toMin('08:30') && !hasRec(log, 'snapshot_0830', date)) {
    const r = await runSnapshot(date, opts);
    if (r.errors.length > 0 && minutes <= toMin('09:30')) {
      // 완료 기록 없이 넘어감 — hasRec에 안 걸려 다음 틱 재시도(스팸 방지 위해 로그도 생략).
      // 기준선·입금 감지도 완료 턴에 함께 실행한다(모두 멱등이지만 반복 호출 낭비 방지).
    } else {
      logJob(minutes > toMin('08:35') ? 'late' : 'run', 'snapshot_0830', date, opts, r.errors.length ? { errors: r.errors } : {});
      ran.push('snapshot_0830');

      // 장부-실잔고 대조(지령 037 A3 — 유령 성 재발 방지): 아침 1회, 플래그만(자동 정정 없음)
      try { await checkPositionBalanceMismatch(date, opts); } catch (e) { /* 대조 실패는 아침 흐름을 막지 않는다 */ }

      // 기준선: KODEX 200 전일 KRX 종가(공급자 주입) → recordDay(멱등·결측 표시)
      if (opts.providers.kodexClose) {
        try {
          const bar = opts.providers.kodexClose();
          benchmark.recordDay({ date: bar.date, close: bar.close, source: bar.source, missing: bar.missing }, opts);
        } catch (e) {
          logJob('note', 'benchmark_0830', date, opts, { note: `기준선 적립 생략: ${e.message}` });
        }
      }
      // KODEX 가격대 일일 재계산(지령 023 / 12-2 군주 상책): 20일선 ±1% — watchlist(069500) 갱신.
      // 종가 20개 미만이면 확인만(skip 사유 기록).
      try {
        const kb = kodexBand.recalc(opts);
        logJob('note', 'kodex_band', date, opts, kb);
      } catch (e) {
        logJob('note', 'kodex_band', date, opts, { note: `재계산 생략: ${e.message}` });
      }
      // 입금 감지: 직전 스냅샷 대비 총평가 변동 중 손익(captive)으로 설명되지 않는 부분 —
      // 감지만 하고 군주 확인 대기로 기록(자동 recordFlow 금지 — 출사표 002 지시 1)
      detectUnexplainedFlow(date, opts);
    }
  }

  // 08:31 군의(수집→판정→스냅샷→보고) + sox 3일 창 갱신 + PC 알림
  // 책사단(지령 013): 안건이 있으면 군의 counsel 호출 '한 번'에 4목소리 편승(별도 회차 0)
  if (minutes >= toMin('08:31') && !hasRec(log, 'council_0831', date)) {
    // 레이스 방지(군사 지적 2026-11-27): Aside 군의도 08:31에 보고를 쓰므로, 당일 Aside report가
    // 아직 없으면 08:36까지 군의를 다음 틱으로 미룬다. 지령 035 뒤 신호 1 판정은 LLM 자체
    // 판정으로 바뀌어, 이 동기화는 '비교용 정답지'(스냅샷 signal1_aside)를 당일 값으로
    // 맞추기 위한 것이다. 08:36을 넘기면 그대로 진행(전일 값 비교 — 허용), asideRoot 미설정 환경은 대기 없음.
    const sync = syncSignal1FromAside(date, opts); // Aside 값 동기화(판정 입력 아님 — 대조용)
    if (!sync.applied && sync.reason === 'no_file' && minutes < toMin('08:36')) {
      return { trading: true, date, ran, missed }; // 다음 틱 재시도(이미 수집한 missed 재사용)
    }
    // DART 공시 수집(TSK-029 / 지령 017 단계 1): 보유·관심·후보 종목, 하루 1회 멱등.
    // 키 미등록이면 조용히 생략(장송·서서는 '정보 없음' 유지). 실패도 군의를 막지 않는다.
    try {
      const dartSyms = new Set();
      for (const p of (state.read('positions', opts) || [])) if (p.status === 'open') dartSyms.add(p.symbol);
      for (const w of (state.read('watchlist', opts) || [])) if (w.symbol) dartSyms.add(w.symbol);
      const cands = state.read('candidates', opts);
      for (const c of (cands && cands.items) || []) dartSyms.add(c.symbol);
      if (dartSyms.size > 0) await dart.collectDaily([...dartSyms], opts);
    } catch (e) { /* 수집 실패 — 기존 수집분 보존, 군의 진행 */ }
    const councilAgendas = await buildCouncilAgendas(date, opts);
    // 책사 성장(지령 041): 과거분 1회 소급(멱등) + 주 첫 거래일엔 counsel 편승 분류 요청
    try { advisorGrowth.ensureBackfill(opts); } catch (e) { /* 성장 기록 실패는 군의를 막지 않는다 */ }
    const c = await gunshi.morningCouncil(Object.assign({}, opts, { councilAgendas, growthWeekly: isFirstTradingDayOfWeek(date, opts) }));
    const sox = c.collected.judgeInputs.us_summary && c.collected.judgeInputs.us_summary.sox;
    updateSoxWindow(sox, date, opts);
    // 지각 실행 표시(지령 026 C2): PC 늦게 켬 등으로 08:31 회차를 따라잡아 실행한 경우
    // 잡 로그('late')만이 아니라 보고 파일·알림에도 드러낸다(따라잡기 자체는 종전 동작).
    const lateRun = minutes > toMin('08:36');
    if (lateRun) {
      const hh = String(Math.floor(minutes / 60)).padStart(2, '0');
      const mm = String(minutes % 60).padStart(2, '0');
      try { fs.appendFileSync(c.reportFile, `\n> 지각 실행 ${hh}:${mm} — 08:31 회차 지연 실행(원인 중립 표기 — 기동 지연·Aside 대기 등). 시세·판정은 실행 시점 기준.\n`, 'utf8'); } catch (e) { /* 표시 실패 — 잡 로그 late로 충분 */ }
    }
    await send(opts, {
      // 결정/정보 접두(지령 031 B1): [액션 필요] 군의만 결정 — 그 외 군의는 정보
      kind: 'council', title: decisionClass.prefix(c.report.includes('[액션 필요]') ? 'council_action' : 'council_info') + (lateRun ? ' 아침 군의(그림자 — 지각 실행)' : ' 아침 군의(그림자)'),
      body: c.report.split('\n').slice(0, 2).join(' / '),
      fields: { stage: c.judgment.stage, weather: c.judgment.weather },
    });
    logJob(lateRun ? 'late' : 'run', 'council_0831', date, opts, { file: c.reportFile });
    ran.push('council_0831');
  }

  // 후보 탐색(지령 017 단계 6 / spec_weekly): 월요일 군의 뒤, 또는 신호등이 전일보다 늘어난 날.
  // 결과는 '관찰(후보·미승인)'만 — watchlist(진입 대기)는 군주 승인 후에만. 유니버스 없으면 '해당 없음'.
  if (minutes >= toMin('08:35') && hasRec(log, 'council_0831', date) && !hasRec(log, 'candidate_search', date)
      && opts.providers && opts.providers.dailyBars) {
    try {
      const snapToday = market.loadSnapshot(date, opts);
      const prevDate = calendar.prevTradingDay(date, opts);
      const snapPrev = prevDate ? market.loadSnapshot(prevDate, opts) : null;
      const sigOf = (s) => (s && Array.isArray(s.signals)) ? s.signals.filter((x) => x.on).length : null;
      const due = candidates.candidateSearchDue(date, Object.assign({}, opts, {
        isFirstTradingDay: isFirstTradingDayOfWeek(date, opts), // 월요일 휴장이면 주 첫 거래일(주간 초과수익과 동일 기준)
        signalsToday: sigOf(snapToday), signalsPrev: sigOf(snapPrev),
      }));
      // due=false여도 당일 결과가 이미 있는데 완료 기록이 없으면(탐색 후 알림 단계 실패) 알림·기록만 재시도
      const prevOut = state.read('candidates', opts);
      const r = due ? await candidates.searchCandidates(Object.assign({}, opts))
        : (prevOut && prevOut.date === date ? prevOut : null);
      if (r) {
        try {
          await send(opts, {
            kind: 'candidates', title: '후보 탐색(관찰·미승인)',
            body: r.none ? `해당 없음 — ${r.reason}` : r.items.map((i) => `${i.name || i.symbol}(${i.basis})`).join(' · '),
          });
        } catch (e) {
          // 알림 실패는 기록을 막지 않는다(결과는 state에 이미 보존)
        }
        logJob('run', 'candidate_search', date, opts, { found: r.items.length });
        ran.push('candidate_search');
      }
    } catch (e) {
      // 후보 탐색 실패는 본대를 막지 않는다(다음 틱 재시도 — 완료 기록 없음)
    }
  }

  // 월요일(휴장이면 주 첫 거래일) 주간 초과수익 적립 + 4주 연속 경고(출사표 002)
  if (minutes >= toMin('08:35') && isFirstTradingDayOfWeek(date, opts) && !hasRec(log, 'weekly_monday', date)) {
    const w = runWeeklyExcess(date, opts);
    if (w.warn) {
      await send(opts, { kind: 'benchmark_warn', title: '기준선 경고', body: '4주 연속 초과수익 마이너스 — 지수 보유보다 못함' });
    }
    // 책사 성장 주간 대조(지령 041 C): Aside 일지 '주간 기록'과 원인 분류 일치율(읽기만)
    try {
      const gc = advisorGrowth.weeklyCompare(date, opts);
      if (gc.compared) {
        await send(opts, {
          kind: 'growth_compare', title: '[정보] 책사 성장 주간 대조',
          body: `원인 분류 일치 ${gc.matched}/${gc.total}${gc.mismatches.length ? ` · 불일치 ${gc.mismatches.length}건(장부 목록)` : ''}`,
        });
      }
    } catch (e) { /* 대조 실패는 주간 흐름을 막지 않는다 */ }
    logJob('run', 'weekly_monday', date, opts, w.skipped ? { skipped: 'no_data' } : { excess_pp: w.excess });
    ran.push('weekly_monday');
  }

  // 출병·회군 감지(체결조회): 매수 체결 → positions 반영이 먼저, 그다음 매도 회군
  if (minutes >= openMin && minutes <= closeMin + 30) {
    await watchSorties(date, opts);
    await watchRetreats(date, opts);
    await watchRealRetreats(date, opts); // 실전 깃발 매도 인지(지령 031 C)
  }

  // 15:45 책사단 채점(TSK-026 / 지령 012): 5거래일 경과 의견 채점 → 관직 재계산 → 한목소리 경고
  // JOBS 미등록(detectMissed 감사 밖) 의도: 놓친 날은 다음 거래일 배치가 자동 만회한다(채점 멱등).
  // 실패 note도 hasRec에 걸려 당일 재시도 없음 — 같은 이유(다음 거래일 만회)로 스팸 방지를 택함.
  if (minutes >= toMin('15:45') && opts.providers.closes && !hasRec(log, 'council_score_1545', date)) {
    try {
      const s = await councilScore.scoreVerdicts(date, Object.assign({}, opts, { closes: opts.providers.closes }));
      councilScore.recomputeRanks(opts);
      const dw = councilScore.disagreementWarning(opts);
      if (dw.warn) {
        await send(opts, {
          kind: 'council_warn', title: '책사단 한목소리 경고',
          body: `최근 ${dw.count}안건 불일치율 평균 ${dw.avg}% — 20% 미만(가짜 다양성 의심)`,
        });
      }
      // 실관찰 메모(지령 013 5항): 15:45 일봉 응답에 '당일 봉'이 포함되는지 기록 — 채점 보수화 완화 판단용
      let todayBar = null;
      try {
        todayBar = await opts.providers.closes('069500', date);
      } catch (e) { /* 결측 기록 */ }
      // 책사 성장(지령 041): 채점 직후 케이스 수집(틀린 의견+소수 적중, 재료는 기계 분류)
      // + 시험 중 교훈의 병기 자리 추적(승인 0건이면 아무 일 없음)
      let growthAdded = 0;
      try {
        growthAdded = advisorGrowth.collectCases(opts).added;
        advisorGrowth.trackTrial(opts);
      } catch (e) { /* 성장 기록 실패는 채점을 막지 않는다 */ }
      logJob('run', 'council_score_1545', date, opts, {
        scored: s.scored, warn: dw.warn === true, growth_cases: growthAdded,
        today_bar_present: !!todayBar, today_bar_source: todayBar ? todayBar.source : null,
      });
      ran.push('council_score_1545');
    } catch (e) {
      logJob('note', 'council_score_1545', date, opts, { error: e.message });
    }
  }

  // 장중 5분 척후 → [액션 필요] 보고 시 insight(판정 필요), 성벽 '이탈'은 advise(기준2)
  if (minutes >= openMin && minutes <= closeMin && scoutDue(dataDir, date, minutes, opts)) {
    const pending = [];
    const councilSent = new Set(); // 같은 회차에 같은 심볼 보고 2건 — 안건 중복 방어(군사 지적)
    const hook = (e) => {
      if (e.kind === 'report') {
        // 깃발 도달: 상시 매도 등록(positions.standing_sell — Aside가 매일 걺) 시에만 [정보](지령 031 B1)
        const posHit = (state.read('positions', opts) || []).find((p2) => p2.symbol === e.symbol && p2.status === 'open');
        pending.push(send(opts, {
          kind: 'scout', title: decisionClass.prefix(e.condition, { flagRuleRegistered: !!(posHit && posHit.standing_sell === true) }) + ' 척후 보고',
          body: `${e.symbol} ${e.condition} 현재가 ${e.price}`,
          fields: { symbol: e.symbol, condition: e.condition, price: e.price },
        }));
        // 장중 책사단(지령 013 2항): 척후 [액션 필요] 회차의 insight 호출에 편승(척후 몫 6회 안 — 별도 회차 0).
        // 하루 1심: 아침 군의에서 이미 기록된 안건이면 싣지 않는다(출력 낭비 방지 — 군사 지적 2026-11-26).
        pending.push((async () => {
          const agendaId = `AG-${date}-${e.symbol}-hold`;
          const already = councilSent.has(agendaId) ||
            councilMod.readVerdicts(opts).some((r) => !r.type && r.agenda_id === agendaId);
          councilSent.add(agendaId);
          let agendas = [];
          if (!already) {
            const dist = e.line != null ? Math.round(((e.price - e.line) / e.line) * 1000) / 10 : undefined;
            let bars;
            try {
              bars = opts.providers.dailyBars ? await opts.providers.dailyBars(e.symbol) : undefined;
            } catch (err) { bars = undefined; }
            agendas = [{ id: agendaId, date, ticker: e.symbol, agenda_type: 'hold', inputs: { stopDistPct: dist, bars } }];
          }
          return gunshi.insight(
            { type: 'judgment_needed', data: { symbol: e.symbol, price: e.price, line: e.line } },
            opts.strategistOpts,
            { dataDir: opts.dataDir, councilAgendas: agendas }
          );
        })());
        if (e.condition === 'stop_approach' && e.line != null && e.price <= e.line) {
          // 전략 변경 건의 = [결정] 알림(지령 031 B1 — 결정 3종 중 하나, 군사 권고 11)
          pending.push(send(opts, {
            kind: 'strategy_change',
            title: decisionClass.prefix('strategy_change') + ' 전략 변경 건의(성벽 이탈)',
            body: `${e.symbol} 현재가 ${e.price} — 성벽 ${e.line} 이탈, 건의는 군의 보고 참조`,
          }));
          pending.push(gunshi.advise({ wall_breached: { symbol: e.symbol, close: e.price, stop: e.line } }, opts.strategistOpts));
        }
      } else if (e.kind === 'alert_lost') {
        pending.push(send(opts, { kind: 'alert_lost', title: '정찰 두절 경고', body: `시세 연속 ${e.streak}회 실패` }));
      }
    };
    const sr = scout.runScout({ dataDir: opts.dataDir, now: opts.now, providers: { quote: opts.providers.quote }, notify: hook });
    // 약식 책사 회의(지령 017 단계 5): [액션 필요] 회차의 보고 성(최대 2개)만 숫자 판정 —
    // AI 0회·주문 0·공식 채점 제외, 기록은 scout_last.json. 일봉 공급자 없으면 생략.
    if (sr && Array.isArray(sr.miniTargets) && sr.miniTargets.length > 0 && opts.providers.dailyBars) {
      try {
        const idx = opts.providers.indexTrend ? await opts.providers.indexTrend() : null;
        const mini = await scoutCouncil.runMiniCouncil(sr.miniTargets, {
          dataDir: opts.dataDir, now: opts.now,
          fetchData: async (t) => {
            const bars = await opts.providers.dailyBars(t.symbol); // 실패 시 예외 → 그 성 건너뜀
            return {
              // 가격은 척후가 방금 조회한 현재가(명세) — 일봉 당일 봉 포함 여부와 무관하게 실시간 기준
              bars, price: t.price != null ? t.price : bars[bars.length - 1].close,
              indexChgPct: idx ? idx.chgPct : null, investorNet: idx ? idx.investorNet : null,
            };
          },
        });
        for (const j of mini.judged) {
          const line = Object.entries(j.votes).map(([k, v]) => `${k} ${v}`).join(' · ');
          pending.push(send(opts, { kind: 'mini_council', title: decisionClass.prefix('mini_council') + ` 약식 회의: ${j.code}`, body: `${line} → ${j.result}` }));
        }
      } catch (e) {
        // 약식 회의 실패는 척후 본대를 막지 않는다(조용히 생략 — 공식 판정 아님)
      }
    }
    await Promise.all(pending);
    ran.push('scout');
  }

  // 15:05 전황 점검(판정성 — 창 밖 실행 금지)
  const pre = JOBS.find((j) => j.name === 'preclose_1505');
  if (minutes >= toMin(pre.time) && minutes <= toMin(pre.time) + pre.windowMin && !hasRec(log, 'preclose_1505', date)) {
    const r = preclose.check({ dataDir: opts.dataDir, now: opts.now, providers: { quote: opts.providers.quote } });
    const needs = r.items.filter((i) => i.needJudgment);
    if (needs.length) {
      await send(opts, {
        kind: 'preclose', title: '15:05 전황 점검',
        body: needs.map((i) => `${i.name || i.symbol} ${i.lineName} ${i.distPct}%${i.auctionWarning ? ' 동시호가 경고' : ''}`).join(' / '),
        fields: { count: needs.length },
      });
    }
    logJob('run', 'preclose_1505', date, opts, { items: r.items.length });
    ran.push('preclose_1505');

    // 기한 만료(미매도) 포지션 → 같은 회군 경로(기한 이행 실패 기록 — 출사표 002)
    await closeExpiredPositions(date, opts);
  }

  // 15:40 Aside 대조 기록(읽기 전용) + 누적 리포트
  if (minutes >= toMin('15:40') && !hasRec(log, 'compare_1540', date)) {
    const row = compareWithAside(date, opts);
    logJob('run', 'compare_1540', date, opts, { match: row.match, aside_missing: row.aside_missing });
    ran.push('compare_1540');
  }

  // 15:40 일일 전황 영상(지령 048 C — 안건 8): GIF 생성·텔레그램 발송. 실패해도 다른 기능 영향 0.
  if (minutes >= toMin('15:40') && !hasRec(log, 'video_1540', date)) {
    try {
      const dv = require('./daily_video');
      const v = await dv.runDaily(date, opts);
      logJob('run', 'video_1540', date, opts, { created: v.created, sent: v.sent && v.sent.ok });
    } catch (e) {
      logJob('note', 'video_1540', date, opts, { note: `전황 영상 실패(기능 영향 0): ${String(e.message || '').slice(0, 80)}` });
    }
    ran.push('video_1540');
  }

  // 연말 결산(지령 048 D): 직전 거래일이 작년이면 1회 생성·발송(멱등 — 파일 존재)
  try {
    const yr = require('./year_report');
    const y = await yr.runIfYearEnd(date, opts);
    if (y.ran && y.created) logJob('run', 'year_report', date, opts, { file: y.file });
  } catch (e) { /* 결산 실패 — 기록만(다음 틱 재시도) */ }

  // 3월 분기 자동 채점 카드(지령 048 E·F): 2027-03-01 이후 '첫 가동 거래일' 아침(멱등 —
  // 파일 존재. 군사 지적 048 중4: 3/2 당일 PC가 꺼져 있어도 다음 가동일에 생성된다).
  if (date >= '2027-03-01' && date <= '2027-03-31' && minutes >= toMin('08:35')) {
    try {
      const qc = require('./quarter_cards');
      const q = await qc.runMarch(date, opts);
      if (q.created) logJob('run', 'quarter_cards', date, opts, { count: q.count });
    } catch (e) {
      logJob('note', 'quarter_cards', date, opts, { note: `분기 카드 실패: ${String(e.message || '').slice(0, 80)}` });
    }
  }

  // 15:50 gujiga-data 백업(지령 005) — 하루 1회. 주문 경로와 무관, 실패해도 기록만.
  if (minutes >= toMin('15:50') && !hasRec(log, 'backup_1550', date)) {
    const b = backup.runBackup({ dataDir: opts.dataDir });
    logJob('run', 'backup_1550', date, opts, { committed: b.committed, pushed: b.pushed, skipped: b.skipped, reason: b.reason });
    ran.push('backup_1550');
  }

  return { trading: true, date, ran, missed };
}

module.exports = { runOnce, updateSoxWindow, compareWithAside, watchSorties, watchRealRetreats, runSnapshot, syncSignal1FromAside, buildCouncilAgendas, closeExpiredPositions, checkPositionBalanceMismatch, detectUnexplainedFlow, settleDate, JOBS };
