'use strict';

// 069500·360750 상관 실측(지령 046 D) — 조회 전용, 주문 0.
// 사용법(일반 PowerShell — DPAPI 복호화가 되는 곳): node bin\corr-check.js
// KIS '모의' 환경 일봉 조회(gate.query — 주문이 아닌 조회 통로)로 최근 60거래일
// 일간 수익률 피어슨 상관을 출력한다. 0.7 이상이어도 장기 칸끼리는 관문이 검사를
// 건너뛴다(분산 목적 — 지령 046 D). 이 수치는 보고·기록용.

const gate = require('../src/gate');

(async () => {
  try {
    const [a, b] = await Promise.all([
      gate.query('mock', 'dailyCandle', ['069500', 120], {}),
      gate.query('mock', 'dailyCandle', ['360750', 120], {}),
    ]);
    const ra = gate.returnsOf(a.map((x) => x.close));
    const rb = gate.returnsOf(b.map((x) => x.close));
    const n = Math.min(ra.length, rb.length);
    const r = gate.pearson(ra, rb);
    console.log(`069500 x 360750 — 60일 일간 수익률 피어슨 상관: ${r.toFixed(3)} (표본 ${n})`);
    if (n < 60) console.log('표본 60 미만 — 참고치');
  } catch (e) {
    console.log(`조회 실패: ${e.message} — 일반 PowerShell(DPAPI 가능)에서 실행했는지 확인`);
    process.exit(1);
  }
})();
