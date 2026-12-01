'use strict';

// 그림자 조회 호출 예산 (지령 021 A2-f / 지령 020 후속)
//
// 한 줄 요약: 그림자의 KIS 조회가 분당 예산을 넘으면 그 호출을 즉시 거절한다 —
// 소비처(척후·약식 회의·후보 탐색 등)는 전부 '실패 시 그 회차 생략' 구조라,
// 예산 초과는 회차 건너뜀으로 자연 강하하고 주문·필수 루틴의 길을 비워 준다.

function makeBudget(opts) {
  opts = opts || {};
  const perMinute = opts.perMinute != null ? opts.perMinute : 30; // 분당 기본 30회(gap 1.2s의 60%)
  let windowStart = 0;
  let used = 0;
  let rejected = 0;
  function take(now) {
    const t = now != null ? now : Date.now();
    if (t - windowStart >= 60000) {
      windowStart = t;
      used = 0;
    }
    if (used >= perMinute) {
      rejected++;
      return false;
    }
    used++;
    return true;
  }
  // 조회 함수 래핑 — 예산 초과면 즉시 예외(호출 자체를 만들지 않음)
  function wrap(fn, label) {
    return async (...args) => {
      if (!take()) throw new Error(`조회 예산 초과(분당 ${perMinute}회) — ${label || 'query'} 이번 회차 생략`);
      return fn(...args);
    };
  }
  return { take, wrap, stats: () => ({ used, rejected, perMinute }) };
}

module.exports = { makeBudget };
