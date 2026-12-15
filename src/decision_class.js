'use strict';

// 결정/정보 분류 (지령 031 B1 — 분기 회의 12/15 승인: 029 C 초안 채택)
//
// 한 줄 요약: 군주를 부르는 사건 중 '돈이 움직이거나 규칙을 바꾸는' 3종만 [결정],
// 나머지는 [정보]로 분류해 알림·보고 제목에 접두를 붙인다.
//
// 결정 3종: ① 군의 출병 [액션 필요](매수 실행) ② 성벽 접근(회군 임박) ③ 전략 변경 건의.
// (+ 입금·출금의 '귀속 확정'은 별도 흐름 — flow_pending 확정 화면이 담당.)
// 정보 강등 4종: 깃발 도달(매도 규칙 사전 등록 전제 — 미등록이면 결정 유지),
// KODEX 근접, 약식회의 '군주 판단 필요'(①②와 중복 — 통합), 충족·선발대·후보 표시류.

const DECISION_KINDS = new Set([
  'council_action', // 군의 [액션 필요](출병 가능·halt)
  'stop_approach', // 성벽 접근(손절선 ≤3%)
  'strategy_change', // 전략 변경 건의 4기준
]);

const INFO_KINDS = new Set([
  'target_hit', // 깃발 도달(규칙 등록 시) — flagRuleRegistered=false면 결정으로 승격
  'kodex_proximity',
  'mini_council', // 약식회의 — ①②가 따로 부르므로 정보
  'condition_met', 'vanguard_note', 'candidate', 'flow_detected', 'scout_report',
]);

// kind와 보조 정보로 분류. 반환 '결정' | '정보'.
function classify(kind, extra) {
  if (DECISION_KINDS.has(kind)) return '결정';
  if (kind === 'target_hit' && !(extra && extra.flagRuleRegistered === true)) return '결정'; // 매도 규칙 미등록이면 결정 유지(029 C 각주)
  if (INFO_KINDS.has(kind)) return '정보';
  return '정보'; // 미분류는 정보(군주 호출 남발 방지 — 결정 승격은 명시적으로)
}

function prefix(kind, extra) {
  return `[${classify(kind, extra)}]`;
}

module.exports = { classify, prefix, DECISION_KINDS, INFO_KINDS };
