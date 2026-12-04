'use strict';

// 새 규칙 수습 기간 (지령 024 규칙 1 / 12/4 선발대 회고)
//
// 한 줄 요약: 새 판정 규칙(또는 규칙 변경)은 '수습(probation)' 상태로 태어나고,
// 수습 중인 규칙은 실전 출사표의 근거가 될 수 없다(관문에서 차단).
// 해제는 백테스트 결과 또는 모의 5거래일 기록 + 군주 승인 — 사람이 상태를
// released로 바꾸는 방식(state 'probation_rules')이라 코드 배포 없이 해제 가능.
//
// 기본 등록부: 상태 파일이 없어도 아래 DEFAULT가 적용된다(보호가 기본값 —
// 상태 파일 미생성·유실 시에도 수습 차단이 유지).

const state = require('./state');

const VANGUARD_RULE_ID = 'RULE-VANGUARD-JANGRYO';

const DEFAULT_RULES = [
  // 12/4 회고: 장료 선발대 — 채택 당일 실전 사용이 사고 원인. 백테스트 + 군주 승인 전 수습.
  { id: VANGUARD_RULE_ID, name: '장료 선발대', status: 'probation', since: '2026-12-04' },
];

function rules(opts) {
  // 기본 등록부와 id 기준 병합(군사 검토 12/4): 상태 파일이 다른 규칙만 담고
  // 장료 선발대 항목을 빠뜨려도 기본 보호가 사라지지 않는다 — 해제는 반드시
  // 같은 id를 status released로 덮어쓰는 방식으로만.
  const merged = new Map(DEFAULT_RULES.map((r) => [r.id, r]));
  const s = state.read('probation_rules', opts);
  if (Array.isArray(s)) for (const r of s) if (r && r.id) merged.set(r.id, r);
  return [...merged.values()];
}

function activeIds(opts) {
  return new Set(rules(opts).filter((r) => r.status === 'probation').map((r) => r.id));
}

function isProbation(id, opts) {
  return activeIds(opts).has(id);
}

// 출사표 초안의 수습 규칙 근거 검사.
// 근거 표시는 두 경로: ① draft.rule_basis(규칙 id 배열) ② draft.vanguard === true
// (선발대 표시 자체가 장료 선발대 규칙 근거 — 표기 누락으로 빠져나가지 못하게).
function draftBlock(draft, opts) {
  const ids = new Set(Array.isArray(draft.rule_basis) ? draft.rule_basis : []);
  if (draft.vanguard === true) ids.add(VANGUARD_RULE_ID);
  const active = activeIds(opts);
  const hit = [...ids].filter((id) => active.has(id));
  return { blocked: hit.length > 0, ids: hit };
}

module.exports = { rules, isProbation, draftBlock, VANGUARD_RULE_ID, DEFAULT_RULES };
