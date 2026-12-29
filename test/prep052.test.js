'use strict';

// 지령 052 — 낡은 미국장 데이터로 신호등이 켜지던 문제
//
// 사건(12/28 군의): FRED VIX가 12/23 종가(5일 묵음), SOX가 12/24 값인 채로 신호 2·3이
// 켜져 4/6(s3)이 났다(Aside 2/6). 수집 자체는 돌았으나 '낡음' 판정이 없어 오래된 값이
// 그대로 쓰였다. 수정: 판정일(asof_date) 기준 캘린더 4일 초과 묵은 VIX·SOX는 그 신호를
// '데이터 오래됨 — 보수 꺼짐'으로. FRED 정상 지연(2~3일)·주말 포함 4일까지는 기존 동작.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const judge = require('../src/judge');

const BASE = {
  us_summary: { sp500: null, nasdaq: null, sox: 9743.25, vix: 15.68 },
  sox_base_low: 8408.59, sox_recent3_low: 9662.64,
  kospi_close: 5246.43, kospi_ma20: 5225.41,
};

function sig(inp, no) {
  return judge.judgeAll(Object.assign({}, BASE, inp), []).signals.find((s) => s.no === no);
}

test('신호 2: VIX asof가 판정일보다 4일 초과 묵으면 꺼짐 + "데이터 오래됨"(12/28 사건 재현)', () => {
  // 12/28 사건: asof 12/23, 판정일 12/28 — 5일 → 꺼짐
  const s = sig({ vix_asof: '2026-12-23', asof_date: '2026-12-28' }, 2);
  assert.equal(s.on, false, '낡은 VIX로 켜지지 않는다');
  assert.match(s.basis, /데이터 오래됨/);
  assert.match(s.basis, /2026-12-23/);
  assert.equal(s.missing, true, '결측류로 집계(보수)');
  // 12/29에 12/24 값도 5일 — 같은 보수
  assert.equal(sig({ vix_asof: '2026-12-24', asof_date: '2026-12-29' }, 2).on, false);
});

test('신호 2: VIX 높음(≥30) + 낡음 동시 — 가드가 선행해도 결과는 꺼짐·값과 날짜가 근거에 남는다', () => {
  const s = sig({ us_summary: { sox: 9743.25, vix: 32.5 }, vix_asof: '2026-12-23', asof_date: '2026-12-28' }, 2);
  assert.equal(s.on, false);
  assert.match(s.basis, /32\.5/, '값 보존');
  assert.match(s.basis, /데이터 오래됨/);
});

test('신호 2: 4일 이내(FRED 정상 지연·주말 포함)는 기존 동작 — 켜짐 가능·asof 표기 유지', () => {
  const s = sig({ vix_asof: '2026-12-24', asof_date: '2026-12-28' }, 2); // 4일 — 경계 통과
  assert.equal(s.on, true);
  assert.match(s.basis, /FRED 2026-12-24 종가/);
  // asof_date가 없으면(과거 스냅샷 재판정 등) 기존 동작 유지(하위 호환)
  assert.equal(sig({ vix_asof: '2026-12-23' }, 2).on, true);
  // asof가 없으면(웹 검색 당일 수집) 기존 동작
  assert.equal(sig({ asof_date: '2026-12-28' }, 2).on, true);
});

test('신호 3: SOX asof가 4일 초과 묵으면 꺼짐 + "데이터 오래됨"', () => {
  const s = sig({ sox_asof: '2026-12-23', asof_date: '2026-12-28' }, 3);
  assert.equal(s.on, false);
  assert.match(s.basis, /데이터 오래됨/);
  assert.equal(s.missing, true);
  // 4일 이내는 기존 판정(반등 → 켜짐)
  assert.equal(sig({ sox_asof: '2026-12-24', asof_date: '2026-12-28' }, 3).on, true);
  assert.equal(sig({ asof_date: '2026-12-28' }, 3).on, true, 'asof 없으면 기존 동작');
});

test('VIX 휴장 유지(carried) 경로는 기존 3거래일 상한 그대로 — stale 검사와 중복 차단 없음', () => {
  // carried는 market 쪽 3거래일 상한이 이미 보수 — judge는 carried 표기 유지
  const s = sig({ vix_carried_from: '2026-12-24', asof_date: '2026-12-28' }, 2);
  assert.equal(s.on, true);
  assert.match(s.basis, /미 휴장 — 2026-12-24 값 유지/);
});

test('배선: market.collect가 asof_date·sox_asof를 판정 입력에 싣는다(정적)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'market.js'), 'utf8');
  assert.ok(/judgeInputs\.asof_date = date/.test(src), 'asof_date 주입');
  assert.ok((src.match(/judgeInputs\.sox_asof/g) || []).length >= 2, 'sox_asof 주입(stooq·kis_overseas 두 경로)');
});
