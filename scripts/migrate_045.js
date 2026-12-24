'use strict';

// 지령 045+046 운영 데이터 반영(1회 실행·멱등) — node scripts/migrate_045.js [--data-dir=...]
//
// 한 줄 요약: 4칸 구조(군주 결정 12/24)를 운영 장부에 반영한다. 지령 046 반영판 —
// 군주는 이 스크립트 '한 번'만 실행하면 045·046이 모두 반영된다.
//  ① hypothesis_book에 HYP-CORE(검증됨·citable) 등록 — 장기 몫 출사표의 근거 가설
//  ② 현금 하한(지령 046 A — 수습 원칙): cash_floor_won을 '설정하지 않는다'(기존 ration30
//     유지, 10% 값은 cash_floor_won_proposed로만 보관 — 2027년 3월 분기 심사 대상).
//     045 원판을 먼저 실행해 50,000이 들어가 있으면 제거한다.
//  ③ positions: 실전 KODEX 1주(odno 0000203700) slot='long'·성벽/깃발/기한 해제·
//     재난선 56,500 표시, 나머지 open 포지션은 slot='flow' 명시
//  ④ watchlist에 360750(TIGER 미국S&P500) 추가 — 장기 칸 2종목(지령 046 D)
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

// ② 현금 하한(지령 046 A — 되돌림): cash_floor_won은 설정하지 않는다. 3월 심사용 제안값만 보관.
const g = state.read('guard_config', opts);
if (!g) {
  console.log('② guard_config 없음 — 중단(수동 확인 필요)');
  process.exit(1);
}
if (g.cash_floor_won != null || g.cash_floor_won_proposed !== 50000) {
  delete g.cash_floor_won; // 045 원판이 먼저 실행된 경우 제거 — ration30 복귀
  g.cash_floor_won_proposed = 50000; // 비활성 보관 — 2027-03 분기 회의 심사 대상(지령 046 A)
  g.updated_at = new Date().toISOString();
  state.write('guard_config', g, Object.assign({ message: 'state: 현금 하한은 ration30 유지 — 10%(50,000원)는 3월 심사 제안값으로만 보관(지령 046 A)' }, opts));
  console.log('② 현금 하한: ration30 유지·제안값(50,000)만 보관 완료');
} else {
  console.log('② 현금 하한 이미 046 상태 — 생략');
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

// ④ watchlist 360750(지령 046 D — 장기 칸 미국 ETF, 실전 매수 화이트리스트)
const wl = state.read('watchlist', opts) || [];
if (!wl.some((w) => w.symbol === '360750')) {
  wl.push({
    symbol: '360750', name: 'TIGER 미국S&P500', status: 'ready',
    note: '장기 칸 2종목째(지령 046 D — 12/24 군주 "한국·미국 2개를 섞자"). 길목(가격대) 없음 — 장기 몫은 조건일 출사표(지령 047)',
  });
  state.write('watchlist', wl, Object.assign({ message: 'state: 360750 화이트리스트 추가(지령 046 D)' }, opts));
  console.log('④ watchlist 360750 추가 완료');
} else {
  console.log('④ watchlist 360750 이미 있음 — 생략');
}
console.log('지령 045+046 마이그레이션 끝(멱등 — 재실행 안전)');
