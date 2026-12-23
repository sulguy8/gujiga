'use strict';

// 교훈 상태 전이 — 군주 전용 (지령 041 B: '심사 대기 → 시험 중'은 군주 승인으로만)
//
// 사용법(일반 PowerShell):
//   node bin\approve-lesson.js                        # 교훈 장부 목록(상태별)
//   node bin\approve-lesson.js <교훈id> trial          # 심사 대기 → 시험 중(채점 10건 그림자 병기)
//   node bin\approve-lesson.js <교훈id> apply          # 시험 중 → 반영 '표시'(규칙 수정은 별도 지령)
//   node bin\approve-lesson.js <교훈id> discard        # 폐기
//
// 시험 중이어도 책사 판단 규칙·가중치·표결에는 아무 효과가 없다(기록 병기만 — 지령 041).

const growth = require('../src/advisor_growth');

const [id, action] = process.argv.slice(2);
const book = growth.readLessons({});

if (!id) {
  if (book.items.length === 0) {
    console.log('교훈 장부 비어 있음.');
    process.exit(0);
  }
  const KO = { candidate: '후보', review_wait: '심사 대기', trial: '시험 중', applied: '반영', discarded: '폐기' };
  for (const l of book.items) {
    console.log(`[${KO[l.status] || l.status}] ${l.id} (${l.advisor}, 반복 ${l.count}) ${l.text}`);
  }
  console.log('\n전이: node bin\\approve-lesson.js <id> trial|apply|discard');
  process.exit(0);
}

if (!action) {
  console.error('동작 필요: trial(시험 중) | apply(반영 표시) | discard(폐기)');
  process.exit(1);
}
const r = growth.approveLesson(id, action, {});
if (!r.ok) {
  console.error(`거부: ${r.error}`);
  process.exit(1);
}
console.log(`전이 완료: ${id} → ${r.status}${r.status === 'trial' ? ' (채점 10건 그림자 병기 — 판단 영향 0)' : ''}`);
