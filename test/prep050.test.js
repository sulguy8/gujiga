'use strict';

// 지령 050 — 신호 1 '미확인(보수)' 원인 수정 테스트
//
// 원인(운영 로그 12/24·12/28): claude 호출은 성공했으나 숫자 검증기(verifyNumbers)가
// LLM rationale 속 'S&P500' 같은 지수 '명칭'의 숫자(500)를 미지 수치로 오판 →
// number_mismatch → signal1 폐기 → 보수(false). 명칭 숫자는 수치 인용이 아니다.
// 수정: 날짜·시각처럼 지수·상품 명칭을 검증 전에 제거. 미지 '수치'(예 5207.72)는
// 계속 차단한다(숫자 변조 방지 설계 불변).

const test = require('node:test');
const assert = require('node:assert/strict');

const gunshi = require('../src/gunshi');

const INPUTS = {
  kospi_close: 5006.03, kospi_chg1d_pct: -0.2,
  us_summary: 'S&P -0.3% 나스닥 -0.5% SOX -1.1%',
  night_future_pct: 0.4,
};

test('명칭 숫자 허용: S&P500·코스피200·KODEX 200·나스닥100 — 수치 인용이 아니다(12/24·12/28 사고 재현)', () => {
  // 12/24 실사례 모양: rationale에 'S&P500'만으로 bad ["500"] → signal1 폐기되던 입력
  const r1 = gunshi.verifyNumbers(JSON.stringify({ on: true, rationale: '전일 악재성 재료에도 S&P500 반등·코스피 보합 마감(악재 둔화)' }), INPUTS);
  assert.deepEqual(r1.bad, [], `명칭 S&P500 오판 없음: ${JSON.stringify(r1.bad)}`);
  assert.equal(r1.ok, true);
  const r2 = gunshi.verifyNumbers('코스피200 선물 상승, KODEX 200 강세, 나스닥100·러셀2000 혼조, S&P 500 보합', INPUTS);
  assert.equal(r2.ok, true, `명칭 변형(띄어쓰기 포함): ${JSON.stringify(r2.bad)}`);
});

test('변조 방지 불변: 입력에 없는 지수 절대값(5207.72)·임의 수치는 계속 차단', () => {
  const r = gunshi.verifyNumbers('S&P500이 5207.72로 마감', INPUTS);
  assert.equal(r.ok, false, '미지 수치는 여전히 차단');
  assert.deepEqual(r.bad, ['5207.72'], '명칭 500은 허용, 수치 5207.72만 적발');
  // 단독 수치 500(명칭 아님 — 포인트 값)은 명칭 패턴에 안 걸려 계속 차단
  const r2 = gunshi.verifyNumbers('지수가 500포인트 급락', INPUTS);
  assert.equal(r2.ok, false, '명칭 아닌 500은 차단 유지');
  // 뒤 경계(군사 지적 050 상): 명칭 바로 뒤에 숫자가 이어지면 명칭이 아니라 '수치' —
  // 부분 삼킴으로 잔여 조각("6"·"000")이 통과하던 구멍 차단 고정.
  assert.equal(gunshi.verifyNumbers('S&P 5006으로 마감', INPUTS).ok, false, 'S&P 5006 — 미지 수치 차단');
  assert.equal(gunshi.verifyNumbers('다우 30000 돌파', INPUTS).ok, false, '다우 30000 — 미지 수치 차단');
  assert.equal(gunshi.verifyNumbers('코스피 2000선 붕괴', INPUTS).ok, false, '코스피 2000 — 미지 수치 차단');
  // 겹침 순서: 명칭 + 뒤따르는 별도 수치 — 명칭만 지워지고 수치는 차단
  assert.equal(gunshi.verifyNumbers('S&P 500에서 500포인트 하락', INPUTS).ok, false, '명칭 뒤 단독 500 차단');
  // 소수 연쇄 차단·문장 끝 마침표 허용(군사 재확인 050)
  assert.equal(gunshi.verifyNumbers('S&P 500.5포인트', INPUTS).ok, false, '500.5 — 수치 차단');
  assert.equal(gunshi.verifyNumbers('반등 주도는 코스피200.', INPUTS).ok, true, '문장 끝 마침표는 명칭');
});

test('기존 허용 불변: 입력 수치·작은 정수·관용 상수·날짜·시각', () => {
  assert.equal(gunshi.verifyNumbers('코스피 5,006.03 (-0.2%) 야간선물 +0.4% 신호 4/6 08:31 2026-12-24', INPUTS).ok, true);
});
