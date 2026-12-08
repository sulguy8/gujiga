'use strict';

// 유니버스 일봉 수집 실행(지령 026 A1) — 네이버 공개 시세, 조회 전용(주문 0).
// 사용: node bin\collect-universe.js [kosdaqN=300] [kospiN=150]
// 재실행 시 이미 받은 종목은 건너뜀(이어받기). KODEX·KOSPI 지수도 함께 받아
// 12월분 갱신(A2 — krx 캐시와 별도 파일, 병합은 백테스트 러너가 출처 표시와 함께).

const collector = require('../src/universe_collector');

const kosdaqN = Number(process.argv[2] || 300);
const kospiN = Number(process.argv[3] || 150);

(async () => {
  const t0 = Date.now();
  console.log(`유니버스 수집 시작 — 코스닥 ${kosdaqN} + 코스피 중소형 ${kospiN} (출처 naver_sise)`);
  const idx = await collector.collectUniverse({
    kosdaqN, kospiN,
    extraSymbols: [
      { code: '069500', name: 'KODEX 200', market: 'ETF' }, // A2 — 12월분 갱신용(별도 파일)
      { code: 'KOSPI', name: 'KOSPI', market: 'INDEX' },
    ],
  });
  console.log(`완료 — ${Math.round((Date.now() - t0) / 1000)}초`);
  console.log(`수집 ${idx.counts.fetched} · 건너뜀 ${idx.counts.skipped} · 실패 ${idx.counts.failed} (코스닥 ${idx.counts.kosdaq} · 코스피 ${idx.counts.kospi})`);
  console.log(`caveat: ${idx.caveat}`);
})().catch((e) => { console.error('수집 실패:', e.message); process.exit(1); });
