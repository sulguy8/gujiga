'use strict';

// 지령 037 정정 스크립트 — 유령 성 닫기(A2) + 관심 성 장부 동기화(B1·B3 데이터)
//
// 사용법(일반 PowerShell, 군주 실행):
//   node bin\fix-037.js            # 드라이런(기본) — 바꿀 내용만 보여주고 아무것도 안 바꿈
//   node bin\fix-037.js --apply    # 실제 반영(정정 사유·원 체결 odno를 장부에 남김)
//
// 하는 일(멱등 — 두 번 실행해도 두 번 바뀌지 않음):
//  A. 유령 성 닫기: open 실전 포지션 중 '개장 후 전량 매도 체결(order_log filled)'이 있는 행을
//     소급 close — closed_reason 'fix_037_backfill', 원 체결 odno 기록, trade_result 소급
//     (close_key 'real:<odno>', retreat.closeTrade 멱등·shadow라 captive 미반영),
//     position_fix_log 원장에 before/after 기록.
//  B. 관심 성(watchlist) 동기화 — Aside portfolio.md(사람 승인 기록) 기준, 새 규칙 아님:
//     - 승인된 가격대 주입(와이씨 B7·디케이티 B7·원익IPS C4 — 12/3 군주 상책 승인)
//     - 미승인 후보 3종(HPSP·제주반도체·동진쎄미켐)은 draft(초안) 표시로 추가
//     - 청산·탈락 성(코리아써키트·티엘비·엘티씨·씨어스·알지노믹스·옛 행)은 status 'archived'
//       (장부 삭제 아님 — /game 기본 숨김용 표시)
//
// 실서버 주문 0 · 키 접근 0 — 장부 파일만 읽고 쓴다.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const paths = require('../src/paths');
const state = require('../src/state');
const ledger = require('../src/ledger');
const retreat = require('../src/retreat');
const { kstParts } = require('../src/kst');

const APPLY = process.argv.includes('--apply');

function readOrderLog(dataDir) {
  const d = paths.ledgerDir(dataDir, 'order_log');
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

// B. 동기화 표 — 출처: Aside trading/portfolio.md (승인·초안 구분 그대로, 2026-12-21 기준)
const WATCH_SYNC = {
  // 승인 근거가 portfolio.md에 명시된 성만(와이씨 11/27 상책 B7 조건, 원익IPS 12/3 상책 '진입 대기')
  '232140': { name: '와이씨', entry_low: 13500, entry_high: 14300, stop_price: 12700, target_price: 17000, deadline: '2027-02-13', hypothesis_ids: ['HYP-B7'] },
  '240810': { name: '원익IPS', entry_low: 70000, entry_high: 72500, stop_price: 63500, target_price: 85000, deadline: '2027-01-29', hypothesis_ids: ['HYP-C4'], approved_note: '진입 대기(12/3 군주 상책 승인)' },
};
const WATCH_DRAFTS = [
  // 디케이티: portfolio.md 상태 '관찰'이라 승인 기록 불충분(군사 지적 037 중간 4) — 보수적으로
  // 초안 분류. 군주가 승인하면 draft 해제는 다음 동기화(또는 수기)로.
  { symbol: '290550', name: '디케이티', entry_low: 27000, entry_high: 29000, stop_price: 25900, target_price: 35000, deadline: '2027-01-29', hypothesis_ids: ['HYP-B7'], draft: true },
  { symbol: '403870', name: 'HPSP', entry_low: 38500, entry_high: 40000, stop_price: 35900, target_price: 49000, deadline: '2027-01-29', hypothesis_ids: ['HYP-C4'], draft: true },
  { symbol: '080220', name: '제주반도체', entry_low: 53500, entry_high: 55000, stop_price: 49900, target_price: 66700, deadline: '2027-01-29', hypothesis_ids: ['HYP-C4'], draft: true },
  { symbol: '005290', name: '동진쎄미켐', entry_low: 34000, entry_high: 35000, stop_price: 31900, target_price: 40200, deadline: '2027-01-29', hypothesis_ids: ['HYP-C4'], draft: true },
];
// 탈락·청산·옛 행(지령 037 B3): 코리아써키트·티엘비·엘티씨(추격 금지 탈락), 씨어스(청산),
// 알지노믹스(관찰 강등·화공 금지), 043260(출처 불명 옛 행)
const WATCH_ARCHIVE = ['007810', '356860', '170920', '458870', '476830', '043260'];

async function main() {
  const opts = {};
  const dataDir = paths.resolveDataDir(opts);
  console.log(`[fix-037] 데이터: ${dataDir} · 모드: ${APPLY ? '반영(--apply)' : '드라이런(변경 없음)'}`);
  let changes = 0;

  // ---- A. 유령 성 ----
  const positions = state.read('positions', opts) || [];
  const orders = readOrderLog(dataDir);
  // '닫힌 포지션 몫'인 체결은 재사용 금지. 기준은 닫힌 포지션의 close_odno(이 스크립트 기록)다.
  // trade_result close_key를 기준으로 삼지 않는 이유(군사 지적 037 중간 2): --apply가
  // trade_result 기록 뒤·positions 저장 전에 중단되면, 재실행 때 그 체결이 걸려 유령 성이
  // 영영 안 닫힌다 — 기록 쪽 멱등은 closeTrade(close_key)가 이미 보장하므로 닫기는 계속 진행.
  const usedCloseKeys = new Set(positions
    .filter((p) => p.status === 'closed' && p.close_odno)
    .map((p) => `real:${p.close_odno}`));
  const plans = [];
  const usedFills = new Set(); // 같은 성 open이 2건일 때 체결 1건이 두 포지션을 닫는 오탐 방지
  for (const p of positions) {
    if (p.status !== 'open' || p.account_type !== 'real') continue;
    // 개장 이후의 전량 매도 체결(같은 성·filled·수량 충족). 같은 날 재매수한 현 보유와
    // 섞이지 않게 '그 체결보다 뒤에 열린 포지션'은 제외한다(opened_at < 체결 시각).
    // 이미 trade_result에 기록된 체결(close_key 존재)은 다른(이미 닫힌) 포지션 몫 — 제외.
    const fill = orders.find((r) => r.account_type === 'real' && r.side === 'sell' && r.status === 'filled'
      && r.symbol === p.symbol && r.created_at > (p.opened_at || '')
      && !usedFills.has(r.broker_order_no)
      && !usedCloseKeys.has(`real:${r.broker_order_no}`)
      && (r.detail && r.detail.filled != null ? r.detail.filled : r.qty) >= p.qty);
    if (!fill) continue;
    usedFills.add(fill.broker_order_no);
    const avgFill = fill.detail && fill.detail.avgFill != null ? fill.detail.avgFill : fill.price;
    const pnl = Math.round((avgFill - p.avg_price) * p.qty);
    plans.push({ p, fill, avgFill, pnl });
  }
  if (plans.length === 0) console.log('[A] 유령 성 없음 — 닫을 행 0');
  for (const { p, fill, avgFill, pnl } of plans) {
    const closeDate = kstParts(fill.created_at).date;
    console.log(`[A] 유령 성: ${p.symbol} ${p.qty}주 평단 ${p.avg_price} (개장 ${(p.opened_at || '').slice(0, 10)})`);
    console.log(`    → 닫기: ${closeDate} 매도 체결 odno ${fill.broker_order_no} @ ${avgFill} · 손익 ${pnl >= 0 ? '+' : ''}${pnl}원`);
    if (!APPLY) continue;
    const before = JSON.parse(JSON.stringify(p));
    p.status = 'closed';
    p.closed_at = fill.created_at;
    p.closed_reason = 'fix_037_backfill';
    p.close_odno = fill.broker_order_no;
    p.fix_note = `정정(지령 037): ${closeDate} 회군 체결(odno ${fill.broker_order_no})이 당시 자동 반영 기능 부재(지령 031 이전)로 미닫힘 — 소급 닫기`;
    const tr = await retreat.closeTrade({
      account_type: 'real', symbol: p.symbol, trade_date: closeDate,
      pnl, hypothesis_ids: p.hypothesis_ids || [],
      wall_deadline_respected: closeDate <= (p.deadline || '9999-12-31'),
      violation_count: 0,
      close_key: `real:${fill.broker_order_no}`,
      shadow: true, // 기록만 — captive(실손익 원장)는 군주 확인 흐름 유지
      note: `정정(지령 037) 소급 회군 기록 — ${avgFill}원 × ${p.qty}`,
    }, opts);
    ledger.append('position_fix_log', {
      id: crypto.randomUUID(), fix: '037_ghost_close', symbol: p.symbol,
      before, close_odno: fill.broker_order_no, avg_fill: avgFill, pnl,
      trade_result: tr.skipped ? 'skipped(이미 기록됨)' : tr.tradeResultId,
      created_at: new Date().toISOString(),
    }, opts);
    changes++;
    console.log(`    반영 완료(trade_result ${tr.skipped ? '기존 유지' : '소급 기록'})`);
  }

  // ---- B. 관심 성 동기화 ----
  const wl = state.read('watchlist', opts) || [];
  const bySym = new Map(wl.map((w) => [w.symbol, w]));
  const wlChanges = [];
  for (const [sym, vals] of Object.entries(WATCH_SYNC)) {
    const w = bySym.get(sym);
    if (!w) { wlChanges.push(`추가 ${sym}(${vals.name}) 가격대 ${vals.entry_low}~${vals.entry_high}`); if (APPLY) { wl.push(Object.assign({ symbol: sym, status: 'ready' }, vals)); } continue; }
    const need = Object.entries(vals).filter(([k, v]) => JSON.stringify(w[k]) !== JSON.stringify(v));
    if (need.length) {
      wlChanges.push(`보강 ${sym}(${vals.name}): ${need.map(([k]) => k).join(',')}`);
      if (APPLY) Object.assign(w, vals);
    }
  }
  for (const d of WATCH_DRAFTS) {
    const w = bySym.get(d.symbol);
    if (!w) {
      wlChanges.push(`초안 추가 ${d.symbol}(${d.name}) — 미승인 후보 표시`);
      if (APPLY) wl.push(Object.assign({ status: 'ready' }, d));
    } else {
      const need = Object.entries(d).filter(([k, v]) => JSON.stringify(w[k]) !== JSON.stringify(v));
      if (need.length) {
        // 드라이런에도 표시(군사 지적 037 경미 7 — 드라이런/apply 결과 일치)
        wlChanges.push(`초안 보강 ${d.symbol}(${d.name}): ${need.map(([k]) => k).join(',')}`);
        if (APPLY) Object.assign(w, d);
      }
    }
  }
  for (const sym of WATCH_ARCHIVE) {
    const w = bySym.get(sym);
    if (w && w.status !== 'archived') {
      wlChanges.push(`접기 ${sym} → archived(삭제 아님)`);
      if (APPLY) { w.status = 'archived'; w.archived_note = '지령 037 — 청산·탈락 성(기본 숨김)'; }
    }
  }
  if (wlChanges.length === 0) console.log('[B] 관심 성 변경 없음(이미 동기화됨)');
  else for (const c of wlChanges) console.log(`[B] ${c}`);

  if (APPLY) {
    state.write('positions', positions, Object.assign({ message: 'state: 지령 037 정정(유령 성 닫기)' }, opts));
    state.write('watchlist', wl, Object.assign({ message: 'state: 지령 037 관심 성 동기화(Aside portfolio 기준)' }, opts));
    console.log(`[fix-037] 반영 완료 — 유령 성 ${changes}건, 관심 성 변경 ${wlChanges.length}건`);
  } else {
    console.log(`[fix-037] 드라이런 끝 — 반영하려면: node bin\\fix-037.js --apply`);
  }
}

main().catch((e) => { console.error(`실패: ${e.message}`); process.exit(1); });
