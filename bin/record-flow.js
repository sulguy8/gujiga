'use strict';

// 입출금(군자금) 수기 기록 — 군주 전용 (지령 039 2항의 일반 도구)
//
// 사용법(일반 PowerShell):
//   node bin\record-flow.js 2026-12-21 200000 "입금(군자금 투입 — 12/15 결정 복원, 지령 039)"
//   (출금은 음수: node bin\record-flow.js 2026-12-15 -200000 "출금(개인 사용)")
//
// 원칙: 입출금 기록은 사람 확인 뒤에만(출사표 002 — 데몬은 감지(flow_pending)만 하고
// 자동 기록 금지). 이 스크립트는 '군주가 직접 실행'하는 확정 경로다.
// 멱등: 같은 (날짜, 계좌, 금액) 기록이 이미 있으면 거부(중복 방지).

const benchmark = require('../src/benchmark');
const state = require('../src/state');

const [date, amountStr, ...noteParts] = process.argv.slice(2);
const amount = Number(amountStr);
const note = noteParts.join(' ').trim();

if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '') || !Number.isFinite(amount) || amount === 0 || !note) {
  console.error('사용법: node bin\\record-flow.js <YYYY-MM-DD> <금액(입금 +, 출금 -)> "<사유>"');
  process.exit(1);
}

const existing = (state.read('benchmark_flows', {}) || { items: [] }).items;
if (existing.some((f) => f.date === date && f.account === 'real' && f.amount === amount)) {
  console.error(`이미 기록됨: ${date} real ${amount}원 — 중복 기록 거부(멱등)`);
  process.exit(1);
}

benchmark.recordFlow({ date, account: 'real', amount, note }, {});
const sum = existing.reduce((s, f) => s + (f.account === 'real' ? f.amount : 0), 0) + amount;
console.log(`기록 완료: ${date} real ${amount >= 0 ? '+' : ''}${amount.toLocaleString('ko-KR')}원 — ${note}`);
console.log(`누적 순입출금(real): ${sum >= 0 ? '+' : ''}${sum.toLocaleString('ko-KR')}원. 수익률은 다음 군의 summary부터 순투입 기준으로 반영.`);
