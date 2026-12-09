'use strict';

// 매도 출사표 dry-run(지령 027 B) — 관문 7단계 검사만 통과 확인, 전송 0.
// 사용(관문이 뜬 PowerShell에서): node bin\dryrun-sell.js <종목코드> <수량> <지정가> [real|paper]
// 예: node bin\dryrun-sell.js 458870 18 17000 paper   ← 씨어스 모의 전량 매도 점검
// 키가 없어도 동작(잔고 의존 검사는 '조회 실패' 경로 — 매도는 통과 설계).

const gate = require('../src/gate');

const [, , symbol, qtyS, priceS, env] = process.argv;
if (!symbol || !qtyS || !priceS) {
  console.log('사용: node bin\\dryrun-sell.js <종목코드> <수량> <지정가> [real|paper]');
  process.exit(1);
}
const draft = {
  account_type: env === 'real' ? 'real' : 'paper',
  symbol, side: 'sell', qty: Number(qtyS), price: Number(priceS),
  entry_low: Number(priceS), entry_high: Number(priceS),
  troops: Math.max(1, Math.floor((Number(qtyS) * Number(priceS)) / 10000)),
  // created_by 전용 표식(군사 지적 12/9): 장부에서 실제 대화 경로(aside_chat) 주문과 구분.
  // user_confirmed는 실전 검사 ③ 통과용(전송은 dry-run이라 0건).
  user_confirmed: true, created_by: 'dryrun_cli', reason: 'dry-run 점검(지령 027 B)',
};

(async () => {
  const r = await gate.submit(draft, { dryRun: true, keysPath: process.env.GUJIGA_KIS_KEYS });
  if (r.ok) console.log(`통과 - ${r.note} (${draft.account_type} ${symbol} ${draft.qty}주 @${draft.price})`);
  else console.log(`차단 - ${r.reason || r.error}${r.detail ? ' ' + JSON.stringify(r.detail) : ''}`);
  process.exit(r.ok ? 0 : 2);
})();
