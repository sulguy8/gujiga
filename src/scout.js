'use strict';

// 5분 척후 (REQ-006 / TSK-008)
//
// 장중(개장~폐장, 캘린더 closeTime — 수능일 16:30)에만 실행한다. 조용한 정찰이 기본:
// 조건 충족 시에만 보고(report)를 남기고, 같은 조건이 연속 충족되는 동안은 중복 보고하지
// 않으며, 해제 후 재충족 시 재보고한다. 시세 실패 회차는 기록만 하고 건너뛰되,
// 연속 3회 실패면 '정찰 두절 경고'를 1회 남긴다.
//
// 장중 손절선 이탈은 '기록만' — 판정은 종가 확정 후 stop_judgment가 한다(지시3).
// 알림은 훅(opts.notify) 자리만 — 실제 발송은 TSK-011.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ledger = require('./ledger');
const paths = require('./paths');
const state = require('./state');
const calendar = require('./market_calendar');
const market = require('./market');
const { kstParts, toMin } = require('./kst');

const STOP_APPROACH_PCT = 3; // 성벽 접근 조건: 손절선까지 거리 ≤3%
const FAIL_ALERT_STREAK = 3; // 연속 실패 3회 → 두절 경고 1회

function readLog(dataDir) {
  const d = paths.ledgerDir(dataDir, 'scout_log');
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

function append(dataDir, row, opts) {
  ledger.append('scout_log', Object.assign({ id: crypto.randomUUID() }, row), opts);
}

// 최근 스냅샷 신호등 켜진 수(지령 034 C): 당일(군의분) 우선, 없으면 6일 내 최신. 없으면 0(보수).
function latestSignalsOn(date, opts) {
  let d = new Date(`${date}T00:00:00`);
  for (let i = 0; i < 6; i++) {
    const ds = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const snap = market.loadSnapshot(ds, opts);
    if (snap && Array.isArray(snap.signals)) return snap.signals.filter((s) => s.on).length;
    d = new Date(d.getTime() - 864e5);
  }
  return 0;
}

// 1회 정찰. opts: { dataDir, now, providers:{quote}, notify }
function runScout(opts) {
  const dataDir = paths.resolveDataDir(opts);
  const notify = opts.notify || (() => {});
  const { date, minutes } = kstParts(opts.now || new Date());
  const nowIso = (opts.now instanceof Date ? opts.now : new Date(opts.now || Date.now())).toISOString();

  // 장중에만: 휴장일·개장 전·폐장 후 미실행(수능일은 캘린더 closeTime 16:30까지)
  if (!calendar.isTradingDay(date, opts)) return { ran: false, reason: 'holiday' };
  const openMin = toMin(calendar.openTime(date, opts));
  const closeMin = toMin(calendar.closeTime(date, opts));
  if (minutes < openMin || minutes > closeMin) return { ran: false, reason: 'off_hours' };

  const positions = (state.read('positions', opts) || []).filter((p) => p.status === 'open');
  const todayTicks = readLog(dataDir).filter((r) => r.type === 'tick' && r.date === date);
  const last = todayTicks[todayTicks.length - 1] || null;
  const prevMet = last ? last.met || [] : [];
  const prevStreak = last ? last.fail_streak || 0 : 0;

  // 시세 수집·조건 평가
  const met = [];
  const reports = [];
  let failed = 0;
  for (const p of positions) {
    let price;
    try {
      price = opts.providers.quote(p.symbol).price;
    } catch (e) {
      failed++;
      continue;
    }
    if (p.stop_price != null) {
      const dist = Math.abs(price - p.stop_price) / p.stop_price * 100;
      if (dist <= STOP_APPROACH_PCT) {
        const key = `${p.symbol}:stop_approach`;
        met.push(key);
        if (!prevMet.includes(key)) reports.push({ symbol: p.symbol, condition: 'stop_approach', price, line: p.stop_price, dist });
      }
    }
    if (p.target_price != null && price >= p.target_price) {
      const key = `${p.symbol}:target_hit`;
      met.push(key);
      if (!prevMet.includes(key)) reports.push({ symbol: p.symbol, condition: 'target_hit', price, line: p.target_price });
    }
  }

  // 회차 실패(전 종목 시세 실패): 기록만, 연속 3회째 두절 경고 1회
  if (positions.length > 0 && failed === positions.length) {
    const streak = prevStreak + 1;
    append(dataDir, { type: 'tick', date, fail: true, fail_streak: streak, met: prevMet, created_at: nowIso }, opts);
    if (streak === FAIL_ALERT_STREAK) {
      append(dataDir, { type: 'alert_lost', date, streak, created_at: nowIso }, opts);
      notify({ kind: 'alert_lost', date, streak });
    }
    return { ran: true, fail: true, streak };
  }

  // KODEX 200 근접 알림(지령 023 / spec_scout 7절, 12/2 군주 상책):
  // 현재가가 그날 가격대 상단(20일선 +1%)의 +2% 이내로 '처음' 들어오면 [액션 필요] 1회 — 하루 1회.
  // 신호등 확인(지령 034 C — 12/17 Aside 오판과 같은 구멍): 재진입 조건은 신호등 4/6 이상이
  // 전제인데 근접만 보고 '출사표 가능'을 외치면 미달일에 오판 — 최근 스냅샷(당일 군의분,
  // 없으면 6일 내 최신) 신호등 4개 미만이면 근접 알림을 내지 않는다(보수).
  const band = state.read('kodex_band', opts);
  if (band && band.high != null) {
    const already = readLog(dataDir).some((r) => r.type === 'report' && r.condition === 'kodex_proximity' && r.date === date);
    if (!already) {
      try {
        const kPrice = opts.providers.quote('069500').price;
        if (kPrice != null && kPrice <= band.high * 1.02 && latestSignalsOn(date, opts) >= 4) {
          const r = { symbol: '069500', condition: 'kodex_proximity', price: kPrice, line: band.high };
          reports.push(r);
          met.push('069500:kodex_proximity');
        }
      } catch (e) { /* KODEX 시세 실패 — 이 조건만 건너뜀 */ }
    }
  }

  // 새로 충족된 조건만 보고(연속 충족 중복 억제)
  for (const r of reports) {
    append(dataDir, Object.assign({ type: 'report', date, created_at: nowIso }, r), opts);
    notify(Object.assign({ kind: 'report' }, r));
  }

  // 약식 책사 회의 대상(지령 017 단계 5 / spec_scout 6절): [액션 필요] 회차의 보고 성.
  // 일봉 조회가 비동기(네이버 JSON)라 실행은 호출자(그림자)가 scout_council.runMiniCouncil로 한다
  // — runScout 자체는 동기 유지(기존 호출부 보존). 같은 성이 두 조건(성벽+깃발)으로 보고돼도 1회만.
  const seen = new Set();
  const miniTargets = [];
  const wlAll = state.read('watchlist', opts) || [];
  const tracker = state.read('entry_met_tracker', opts) || {};
  // 충족 경과 거래일(그림자 군의와 같은 규칙 — 충족일·오늘 제외, 군사 검토 2026-12-04)
  const tradingDaysSince = (from) => {
    let d = new Date(`${from}T00:00:00`);
    const end = new Date(`${date}T00:00:00`);
    let n = 0;
    let guard = 0;
    while (guard++ < 60) {
      d = new Date(d.getTime() + 864e5);
      if (d >= end) break;
      const ds = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      if (calendar.isTradingDay(ds, opts)) n++;
    }
    return n;
  };
  for (const r of reports) {
    if (seen.has(r.symbol)) continue;
    seen.add(r.symbol);
    const p = positions.find((x) => x.symbol === r.symbol);
    if (p) {
      // 기한 D-일수는 여기서 산출(positions엔 deadline 날짜 문자열만 있음).
      // 최고 평가익 50% 반납(maxDrawbackPct)은 최고가 추적 데이터가 아직 없어 미연결 — 값이 주어지면만 판정.
      const pos = Object.assign({}, p);
      if (p.deadline && /^\d{4}-\d{2}-\d{2}$/.test(p.deadline)) {
        pos.deadlineDdays = Math.round((new Date(`${p.deadline}T00:00:00`) - new Date(`${date}T00:00:00`)) / 864e5);
      }
      miniTargets.push({ symbol: r.symbol, kind: 'position', position: pos, hypothesis_ids: p.hypothesis_ids || [], price: r.price });
    } else {
      // 미보유 보고 성(KODEX 근접 등 — 지령 023 / spec_scout 6절 장료): entry 대상으로.
      // 충족 추적(entry_met_tracker)이 있으면 waiting을 공급해 장료가 판정한다.
      const w = wlAll.find((x) => x.symbol === r.symbol) || {};
      const t = tracker[r.symbol];
      const waiting = (t && w.entry_high != null) ? {
        metDays: tradingDaysSince(t.first_date),
        overUpperPct: Math.round(((r.price / w.entry_high) - 1) * 1000) / 10,
        price: r.price,
      } : undefined;
      miniTargets.push({
        symbol: r.symbol, kind: 'watch', hypothesis_ids: w.hypothesis_ids || [],
        entry_low: w.entry_low != null ? w.entry_low : null, entry_high: w.entry_high != null ? w.entry_high : null,
        waiting, price: r.price,
      });
    }
  }

  append(dataDir, { type: 'tick', date, fail: false, fail_streak: 0, met, created_at: nowIso }, opts);
  return { ran: true, fail: false, reports: reports.length, met, miniTargets };
}

module.exports = { runScout };
