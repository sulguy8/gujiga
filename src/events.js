'use strict';

// 신호 5(이벤트 통과) 입력 파일화 — config/events.json (지령 035 D)
//
// 한 줄 요약: 사람이 관리하던 '큰 이벤트 일정'을 파일(config/events.json)로 받아
// 신호 5의 두 입력(event_within_2d: 2거래일 안 이벤트 잔존, post_event_drop_pct:
// 마지막 이벤트 통과 다음 거래일의 코스피 등락)을 기계가 계산한다.
//
// 새 규칙이 아니다 — 기존 신호 5 정의(judge.js) 그대로, 입력만 수동(state)에서 파일로.
// 파일 갱신은 군사(Aside)가 월 1회. 파일이 없으면 종전 수동 입력(signal_inputs)으로 폴백.

const fs = require('node:fs');
const path = require('node:path');
const calendar = require('./market_calendar');

const DEFAULT_PATH = path.join(__dirname, '..', 'config', 'events.json');

// 파일 읽기: { events: [{date:'YYYY-MM-DD', name}] } — 없거나 손상이면 null(폴백 신호).
function loadEvents(opts) {
  const p = (opts && opts.eventsPath) || DEFAULT_PATH;
  if (!fs.existsSync(p)) return null;
  try {
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (!Array.isArray(j.events)) return null;
    return j.events.filter((e) => e && /^\d{4}-\d{2}-\d{2}$/.test(e.date) && e.name);
  } catch (e) {
    return null;
  }
}

// 이벤트 잔존 창의 끝: 오늘과 '다음 2거래일'까지 포함(보수적으로 넓게 — 최대 달력 3일+연휴).
// 거래일을 달력일 +1씩 전진하며 찾는다(연휴 대비 최대 10일 탐색).
function windowEnd(date, opts) {
  let d = date;
  for (let i = 0; i < 2; i++) {
    let t = new Date(`${d}T00:00:00`);
    let found = null;
    for (let k = 0; k < 10; k++) {
      t = new Date(t.getTime() + 864e5);
      const ds = `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`;
      if (calendar.isTradingDay(ds, opts)) { found = ds; break; }
    }
    if (!found) return d;
    d = found;
  }
  return d;
}

// 신호 5 입력 계산(순수 — 캘린더만 참조).
// date: 오늘(KST). events: loadEvents 결과. kospiBars: [{date, close}] 과거→최신(판정용 kis_j).
// 반환: { event_within_2d, post_event_drop_pct, upcoming: ['12-23 미 PCE', ...] }
function judgeEventInputs(date, events, kospiBars, opts) {
  const end = windowEnd(date, opts);
  const upcomingAll = events.filter((e) => e.date >= date).sort((a, b) => a.date.localeCompare(b.date));
  const within = events.filter((e) => e.date >= date && e.date <= end);
  const upcoming = upcomingAll.slice(0, 5).map((e) => `${e.date} ${e.name}`);

  if (within.length > 0) {
    return { event_within_2d: true, post_event_drop_pct: null, upcoming };
  }

  // 통과 판정: 마지막 과거 이벤트의 '다음 거래일' 코스피 등락(%)
  const past = events.filter((e) => e.date < date).sort((a, b) => a.date.localeCompare(b.date));
  if (past.length === 0) {
    // 과거 이벤트 없음 → 결측(보수 꺼짐). 0(켜짐 허용)으로 두면 갱신 때 과거 행을 지우는
    // 실수만으로 신호 5가 사람 입력 없이 자동 켜진다(군사 권고 035 중간 7 — 결측=꺼짐 원칙 유지).
    return { event_within_2d: false, post_event_drop_pct: null, upcoming, no_past_event: true };
  }
  const lastEvent = past[past.length - 1].date;
  const bars = Array.isArray(kospiBars) ? kospiBars : [];
  // 이벤트 당일(휴장이면 직전 거래일) 종가 → 다음 거래일 종가 변화율
  let baseIdx = -1;
  for (let i = bars.length - 1; i >= 0; i--) {
    if (bars[i].date <= lastEvent) { baseIdx = i; break; }
  }
  if (baseIdx < 0 || baseIdx + 1 >= bars.length) {
    return { event_within_2d: false, post_event_drop_pct: null, upcoming }; // 봉 부족 — 결측(보수)
  }
  const drop = Math.round(((bars[baseIdx + 1].close / bars[baseIdx].close) - 1) * 1000) / 10;
  return { event_within_2d: false, post_event_drop_pct: drop, upcoming };
}

module.exports = { loadEvents, judgeEventInputs, windowEnd, DEFAULT_PATH };
