'use strict';

// 지령 021 A2: (e) 주문 우선 큐 · (f) 조회 예산
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeBudget } = require('../src/call_budget');

test('예산: 분당 상한 초과 호출은 즉시 거절, 창이 지나면 복구', async () => {
  const b = makeBudget({ perMinute: 3 });
  const fn = b.wrap(async (x) => x * 2, 'q');
  assert.equal(await fn(1), 2);
  assert.equal(await fn(2), 4);
  assert.equal(await fn(3), 6);
  await assert.rejects(() => fn(4), /예산 초과.*생략/, '4번째 거절');
  assert.equal(b.stats().rejected, 1);
  // 창 수동 전진(take에 now 주입)
  const b2 = makeBudget({ perMinute: 1 });
  assert.equal(b2.take(1000), true);
  assert.equal(b2.take(2000), false, '같은 분 — 거절');
  assert.equal(b2.take(62000), true, '다음 분 — 복구');
});
