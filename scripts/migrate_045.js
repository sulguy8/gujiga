'use strict';

// 지령 045 운영 데이터 반영(1회 실행·멱등) — node scripts/migrate_045.js [--data-dir=...]
//
// 한 줄 요약: 4칸 구조(군주 결정 12/24)를 운영 장부에 반영한다.
//  ① hypothesis_book에 HYP-CORE(검증됨·citable) 등록 — 장기 몫 출사표의 근거 가설
//  ② guard_config에 cash_floor_won 50,000 추가 — 현금 하한(순투입 50만의 10%)
//  ③ positions: 실전 KODEX 1주(odno 0000203700) slot='long'·성벽/깃발/기한 해제·
//     재난선 56,500 표시, 나머지 open 포지션은 slot='flow' 명시
// 재실행해도 같은 결과(멱등). 코드는 state API만 사용(직접 파일 쓰기 없음).

const path = require('node:path');
const state = require(path.join(__dirname, '..', 'src', 'state'));

const argDir = process.argv.find((a) => a.startsWith('--data-dir='));
const opts = argDir ? { dataDir: argDir.split('=')[1] } : {};

// ① HYP-CORE
const book = state.read('hypothesis_book', opts) || { items: [] };
let h = book.items.find((x) => x.id === 'HYP-CORE');
if (!h) {
  h = {
    id: 'HYP-CORE', code: 'CORE', category: '코어',
    statement: '지수 장기 보유 — 기준선과 같은 방식의 정액 적립(4칸 구조 장기 칸, 월 1주·3개월 분할 상시 승인)',
    judge_expr: null,
    original_status: '검증됨', status: 'verified', citable: true,
    evidence_count: 0, trade_count: 0,
    approved_by: '군주', approved_at: '2026-12-24',
    note: '지령 045 — 군주 결정 2026-12-24(동결 예외 4번째). 기준선(월초 1주 적립) 백테스트와 같은 방식이라 검증됨 등급',
    created_at: new Date().toISOString(), status_changed_at: null,
  };
  book.items.push(h);
  state.write('hypothesis_book', book, Object.assign({ message: 'state: HYP-CORE 등록(지령 045)' }, opts));
  console.log('① HYP-CORE 등록 완료');
} else {
  console.log('① HYP-CORE 이미 있음 — 생략');
}

// ② guard cash_floor_won
const g = state.read('guard_config', opts);
if (!g) {
  console.log('② guard_config 없음 — 중단(수동 확인 필요)');
  process.exit(1);
}
if (g.cash_floor_won !== 50000) {
  g.cash_floor_won = 50000;
  g.updated_at = new Date().toISOString();
  state.write('guard_config', g, Object.assign({ message: 'state: 현금 하한 50,000원(지령 045 A3 — ration30 대체)' }, opts));
  console.log('② guard cash_floor_won=50000 설정 완료');
} else {
  console.log('② guard cash_floor_won 이미 50000 — 생략');
}

// ③ positions slot
const positions = state.read('positions', opts) || [];
let changed = 0;
for (const p of positions) {
  if (p.status !== 'open') continue;
  if (p.account_type === 'real' && p.symbol === '069500' && p.broker_order_no === '0000203700') {
    if (p.slot !== 'long' || p.stop_price !== null || p.target_price !== null || p.deadline !== null) {
      p.slot = 'long';
      p.stop_price = null;      // 성벽 77,500 해제(장기 칸 — 지령 045 B1)
      p.target_price = null;    // 깃발 87,000 해제
      p.deadline = null;        // 기한 2027-01-29 해제
      p.disaster_price = 56500; // 재난선(표시용 — 판정은 군주 몫)
      p.slot_note = '지령 045(12/24): 2026-12-21 매수 1주를 장기 칸으로 — 성벽·깃발·기한 해제, 재난선 56,500';
      changed++;
    }
  } else if (!p.slot) {
    p.slot = 'flow'; // 기본 칸 명시(지령 045 B1 — slot 필드 도입)
    changed++;
  }
}
if (changed > 0) {
  state.write('positions', positions, Object.assign({ message: `state: positions slot 반영 ${changed}건(지령 045 B1)` }, opts));
  console.log(`③ positions slot 반영 ${changed}건 완료`);
} else {
  console.log('③ positions 변경 없음 — 생략');
}
console.log('지령 045 마이그레이션 끝(멱등 — 재실행 안전)');
