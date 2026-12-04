'use strict';

// KODEX 200 가격대 일일 재계산 (지령 023 / spec_morning "KODEX 200 출사표 근접 조건", 12/2 군주 상책)
//
// 매일 그날 KODEX 200 20일선 ±1%로 가격대를 다시 계산해 watchlist(069500)의
// entry_low/high를 갱신하고 kodex_band 상태에 기록한다. 성벽·깃발은 건드리지 않는다.
// 종가 원천은 기준선 원장(benchmark — krx_official만 적립됨). 비결측 종가 20개 미만이면 확인만(skip).

const state = require('./state');
const benchmark = require('./benchmark');

const KODEX = '069500';

function recalc(opts) {
  const rows = benchmark.readRows(opts).filter((r) => !r.missing && r.kodex_close != null);
  if (rows.length < 20) {
    return { skipped: true, reason: `종가 ${rows.length}개 — 20거래일 미만(확인만)` };
  }
  const closes = rows.slice(-20).map((r) => r.kodex_close);
  const ma20 = Math.round((closes.reduce((s, x) => s + x, 0) / 20) * 100) / 100;
  const low = Math.round(ma20 * 0.99);
  const high = Math.round(ma20 * 1.01);
  const date = rows[rows.length - 1].date;

  // watchlist의 KODEX 항목 가격대 갱신(있을 때만 — 성벽·깃발·기타 필드 보존)
  const wl = state.read('watchlist', opts) || [];
  const item = wl.find((w) => w.symbol === KODEX);
  if (item) {
    item.entry_low = low;
    item.entry_high = high;
    state.write('watchlist', wl, opts);
  }
  state.write('kodex_band', { date, ma20, low, high }, opts);
  return { date, ma20, low, high, watchlistUpdated: !!item };
}

module.exports = { recalc, KODEX };
