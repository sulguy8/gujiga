'use strict';

// 히스토리 일봉 수집(지령 019 — 관문 경유 조회 전용, 재실행 시 이어받기)
// 사용: node bin\collect-history.js [from=2021-01-01] [to=오늘]
// 대상: KODEX 200(069500 — 종목), KOSPI(0001 — 지수). 캐시: <운영 데이터>\history\

const gate = require('../src/gate');
const history = require('../src/history');

const from = process.argv[2] || '2021-01-01';
const to = process.argv[3] || new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
const gateOpts = {}; // 운영 기본(키·포트 — 관문이 처리)

async function main() {
  console.log(`수집 구간 ${from} ~ ${to} (관문 경유 조회 전용 — 주문 0)`);
  const t0 = Date.now();
  const kodex = await history.collect('069500', {
    from, to,
    fetchRange: (s, e) => gate.query('real', 'dailyCandleRange', ['069500', s, e], gateOpts),
  });
  console.log(`KODEX 200: ${kodex.bars.length}봉(신규 ${kodex.fetched})`);
  const kospi = await history.collect('KOSPI', {
    from, to,
    fetchRange: (s, e) => gate.query('real', 'dailyIndexCandleRange', ['0001', s, e], gateOpts),
  });
  console.log(`KOSPI: ${kospi.bars.length}봉(신규 ${kospi.fetched})`);
  console.log(`완료 — ${Math.round((Date.now() - t0) / 1000)}초`);
}

main().catch((e) => { console.error('수집 실패:', e.message); process.exit(1); });
