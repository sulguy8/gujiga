// 적벽 군영 장면 로직 (지령 043) — 서버 테스트와 브라우저가 공용하는 '순수 함수'만.
// 원칙: 장부에 기록된 사건·상태만 입력으로 받는다(새 지표·새 판단 0). DOM·three 접근 금지.
// 브라우저는 /game/scenes.js 로, node 테스트는 import 로 쓴다(ESM).

// 큰 사건(처음 볼 때 한 번만 재생 — 본 id는 브라우저 localStorage, 서버 쓰기 없음)
export const BIG_TYPES = ['enter', 'victory', 'retreat', 'levelup'];

// 본 적 없는 큰 사건만(재생 순서는 날짜순). seenIds: localStorage에서 읽은 배열.
export function filterUnseen(events, seenIds) {
  const seen = new Set(seenIds || []);
  return (events || [])
    .filter((e) => e && BIG_TYPES.includes(e.type) && e.id && !seen.has(e.id))
    .sort((a, b) => String(a.date).localeCompare(String(b.date)));
}

// 상시 장면(상태 기반 — 매 로드 재생, once 아님). state는 서버가 장부에서 계산해 내려준 값.
export function ambientScenes(state, nowKstMinutes) {
  const s = state || {};
  const out = [];
  if (s.windy) out.push({ type: 'southeast_wind' }); // 6 동남풍(신호 4/6 — 서버 계산)
  out.push({ type: 'weather', weather: s.weather || null }); // 11 날씨
  for (const p of s.open || []) {
    if (p.wallNearPct != null && p.wallNearPct <= 2) out.push({ type: 'wall_alert', symbol: p.symbol }); // 4
    if (p.flagNearPct != null && p.flagNearPct <= 2) out.push({ type: 'flag_near', symbol: p.symbol }); // 5
  }
  for (const w of s.watch || []) {
    if (w.fogNearPct != null && Math.abs(w.fogNearPct) <= 2) out.push({ type: 'fog_lift', symbol: w.symbol }); // 10
  }
  if (s.scoutNew) out.push({ type: 'scout_arrive' }); // 7 척후(당일 새 보고 존재 — 서버 계산)
  if (s.councilToday) out.push({ type: 'council' }); // 8 책사 회의(당일 표결 존재)
  // 12 개장: 평일 09:00~09:05 KST — 시각은 클라이언트가 넘긴다(순수 유지)
  if (typeof nowKstMinutes === 'number' && s.tradingDay === true
    && nowKstMinutes >= 9 * 60 && nowKstMinutes <= 9 * 60 + 5) out.push({ type: 'market_open' });
  return out;
}

// 3D/2D 선택(지령 F): WebGL 불가·저사양(첫 2초 평균 20fps 미만)·사용자 강제면 2D.
export function shouldUse3D({ webglOk, avgFps, forced }) {
  if (forced === '2d') return false;
  if (forced === '3d') return true;
  if (!webglOk) return false;
  if (typeof avgFps === 'number' && avgFps < 20) return false;
  return true;
}

// reduced-motion이면 큰 사건은 배너만(파티클·행군 생략), 상시 장면은 정지 화면.
export function motionLevel(prefersReduced) {
  return prefersReduced ? 'minimal' : 'full';
}

// 책사 원탁 좌석 배치(지령 044 A3) — 13인 각도 균등 + 겹침 없는 반지름 자동 산출.
// ※ 쌍둥이 구현: src/web_game.js(SEAT_W/SEAT_H·seatPos·overlap 인라인, CJS라 import 불가)와
//   같은 수식이다 — 상수·스캔 로직을 바꾸면 두 파일을 함께 고칠 것(테스트가 양쪽 219를 단언).
// 좌석은 세로로 긴 '사각형'(이름표+배지)이라 중심 거리 공식만으론 부족 — 실제 사각형
// 교차(dx<W && dy<H)가 전 쌍에서 0이 될 때까지 반지름을 1px씩 올려 찾는다(결정적).
export function seatPositions(count, radius) {
  const out = [];
  for (let i = 0; i < count; i++) {
    const a = (2 * Math.PI / count) * i - Math.PI / 2;
    out.push({ angleDeg: Math.round(((360 / count) * i - 90) * 10) / 10, x: Math.cos(a) * radius, y: Math.sin(a) * radius });
  }
  return out;
}
export function seatsOverlap(positions, seatW, seatH) {
  for (let i = 0; i < positions.length; i++) {
    for (let j = i + 1; j < positions.length; j++) {
      const dx = Math.abs(positions[i].x - positions[j].x);
      const dy = Math.abs(positions[i].y - positions[j].y);
      if (dx < seatW && dy < seatH) return true;
    }
  }
  return false;
}
export function seatRadius(count, seatW, seatH, minR) {
  if (!count || count < 2) return minR || 0;
  for (let r = Math.max(minR || 0, 100); r <= 400; r++) {
    if (!seatsOverlap(seatPositions(count, r), seatW, seatH)) return r;
  }
  return 400; // 상한(비정상 입력 방어)
}

// fps 측정기(지령 044 A1): '보이는 동안'만 센다 — 백그라운드로 열린 탭이 저fps로
// 오판돼 2D로 떨어지는 버그의 수술점. 숨김 구간이 끼면 측정을 리셋하고,
// 보이기 시작한 뒤 windowMs(기본 2000ms) 연속 관측이 차야 결과를 낸다.
export function createFpsMeter(windowMs) {
  const win = windowMs || 2000;
  let start = null;
  let frames = 0;
  return {
    tick(now, hidden) {
      if (hidden) { start = null; frames = 0; return null; } // 숨김 — 측정 보류·리셋
      if (start == null) { start = now; frames = 0; }
      frames++;
      if (now - start >= win) return frames / ((now - start) / 1000);
      return null; // 아직 측정 중
    },
  };
}

// 성 데이터 → 3D 배치(결정적 — 심볼 해시로 좌표 고정, 재방문에도 같은 자리).
// kind: held(보유 — 깃발 꽂힌 성) / watch(관심 — 안개 성). fog: 0~1(안개 농도).
export function mapCastles(open, watch) {
  const placed = [];
  const hash = (s) => {
    let h = 0;
    for (const ch of String(s)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    return h;
  };
  const pos = (sym, ring) => {
    const h = hash(sym);
    const angle = (h % 360) * Math.PI / 180;
    const r = ring + ((h >> 9) % 10) / 10; // 고리 반경 + 소수 지터(결정적)
    return { x: Math.cos(angle) * r, z: Math.sin(angle) * r };
  };
  for (const p of open || []) {
    const { x, z } = pos(p.symbol, 3);
    placed.push({ symbol: p.symbol, name: p.name || p.symbol, kind: 'held', x, z, flag: true, fog: 0 });
  }
  for (const w of watch || []) {
    if ((open || []).some((p) => p.symbol === w.symbol)) continue; // 보유 성 중복 금지(지령 038 C2와 동일 원칙)
    const { x, z } = pos(w.symbol, 6);
    const fog = w.fogNearPct == null ? 0.8 : Math.max(0.15, Math.min(0.85, Math.abs(w.fogNearPct) / 12));
    placed.push({ symbol: w.symbol, name: w.name || w.symbol, kind: 'watch', x, z, flag: false, fog });
  }
  return placed;
}
