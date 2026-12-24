#!/usr/bin/env node
'use strict';

// 그림자 운용 데몬 실행 (TSK-018) — 주문 0건, 산출·판정·대조만.
//
// 사용: node bin/run-shadow.js
//  - 1분 간격으로 shadow.runOnce를 수행(정시 회차는 캘린더·시각표가 결정).
//  - 시세·계좌 조회는 gate.query(조회 전용 — 주문 아님) 경유. 키는 GUJIGA_KIS_KEYS(.enc).
//  - 알림은 config/notify.json(그림자 기본: PC OS만, 텔레그램 off).
//  - Aside trading 폴더는 대조용 읽기만(config/shadow.json의 aside_root).
//  - 상주 등록: bin/shadow-task-register.ps1 — 실행은 군주가 직접.

const fs = require('node:fs');
const path = require('node:path');
const shadow = require('../src/shadow');
const gate = require('../src/gate');
const { makeBudget } = require('../src/call_budget'); // 그림자 조회 예산(지령 021 A2-f)
const queryBudget = makeBudget({ perMinute: 30 }); // 조회 전용(price/balance) — 주문은 그림자에서 호출하지 않는다
const state = require('../src/state');
const telegramListener = require('../src/telegram_listener'); // 수신(지령 034 B2) — 조회·비상 정지만

const cfgPath = path.join(__dirname, '..', 'config', 'shadow.json');
const cfg = fs.existsSync(cfgPath) ? JSON.parse(fs.readFileSync(cfgPath, 'utf8')) : {};

const gateOpts = { keysPath: process.env.GUJIGA_KIS_KEYS };

// 시세는 틱마다 선조회해 동기 공급자 맵으로 만든다(조회 전용).
async function buildProviders() {
  const positions = (state.read('positions', {}) || []).filter((p) => p.status === 'open');
  const quotes = {};
  for (const p of positions) {
    try {
      const q = await gate.query('real', 'price', [p.symbol], gateOpts);
      quotes[p.symbol] = q.price;
    } catch (e) { /* 결측 — scout이 실패 처리 */ }
  }
  // 관심 성 시세(지령 037 B2): 가격대 있는 활성 관심 성만(접힌 archived 제외, 상한 6) —
  // /game·근접 판정용 캐시가 보유 성만 담겨 '시세 없음'이 뜨던 문제의 수술점. 조회 전용.
  // 장기 칸 종목(지령 046 — 군사 지적 046-1): long_units 종목은 길목(entry_high) 없어도
  // 수집하고, 상한 6에 밀리지 않게 앞에 배치 — 가상 적립일(01-05 등) 시세 결측 방지.
  let longSyms = [];
  try { longSyms = Object.keys(require('../src/core_plan').config({}).long_units || {}); } catch (e) { /* 설정 없음 */ }
  const watchAllSyms = (state.read('watchlist', {}) || [])
    .filter((w) => w.symbol && w.status !== 'archived' && (w.entry_high != null || w.symbol === '069500' || longSyms.includes(w.symbol)))
    .map((w) => w.symbol).filter((s) => !(s in quotes))
    .sort((a, b) => (longSyms.includes(b) ? 1 : 0) - (longSyms.includes(a) ? 1 : 0));
  const watchSyms = watchAllSyms.slice(0, 6);
  if (watchAllSyms.length > watchSyms.length) {
    console.log(`[shadow] 관심 성 시세 상한(6) 초과 — ${watchAllSyms.length - watchSyms.length}개 수집 생략: ${watchAllSyms.slice(6).join(',')}`);
  }
  for (const sym of watchSyms) {
    try {
      const q = await gate.query('real', 'price', [sym], gateOpts);
      quotes[sym] = q.price;
    } catch (e) { /* 결측 — 화면은 '시세 없음' 유지 */ }
  }
  // 최근 시세 캐시(지령 015): 현황판이 '읽기 전용'으로 평가·성벽 거리를 계산할 수 있게
  // 그림자가 방금 조회한 시세를 기준 시각과 함께 남긴다(쓰는 쪽은 그림자뿐).
  if (Object.keys(quotes).length > 0) {
    try {
      const paths = require('../src/paths');
      const dir = path.join(paths.resolveDataDir({}), 'market_cache');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'quotes_latest.json'),
        JSON.stringify({ updated_at: new Date().toISOString(), quotes }, null, 2) + '\n', 'utf8');
    } catch (e) { /* 캐시 실패는 치명 아님 */ }
  }
  // KODEX 200 전일 종가(기준선 적립 — 출사표 002). 실패 시 provider가 던지고 데몬은 결측 기록.
  let kodexBar = null;
  try {
    const bars = await gate.query('real', 'dailyCandle', ['069500', 10], gateOpts);
    kodexBar = bars[bars.length - 1]; // {date, close, source:'krx_official'}
  } catch (e) { /* 결측 */ }

  // 체결조회(모의) — 회군 감지용. pdno(종목코드)로 직접 매칭(출사표 003 — 역변환 제거).
  // pdno가 비면 shadow가 그 행을 회군 감지에서 건너뛰고 기록한다.
  async function fetchFills(ymd, env) {
    const f = await gate.query(env || 'mock', 'fills', [ymd], gateOpts);
    return (f.rows || []).map((r) => ({
      odno: r.odno,
      symbol: r.symbol || null, // 어댑터가 pdno를 실어 준다
      side: /매도/.test(r.side) ? 'sell' : 'buy',
      filled: r.filled, avgFill: r.avgFill, remain: r.remain,
    }));
  }
  let todayFills = null;
  let todayFillsReal = null;

  return {
    quote: (sym) => {
      if (!(sym in quotes)) throw new Error('시세 없음');
      return { symbol: sym, price: quotes[sym] };
    },
    // 08:30 계좌 스냅샷 실연결(군주 승인 2026-11-26) — 관문 경유 잔고 '조회'(주문 아님).
    // real·paper 각 1회/일(runSnapshot 멱등), 실패 시 09:30까지 다음 틱 재시도.
    accountSnapshot: async (acct) => {
      const b = await gate.query(acct === 'real' ? 'real' : 'mock', 'balance', [], gateOpts);
      return { start_total_eval: b.total, start_cash: b.cash };
    },
    // 실전 보유 내역(지령 037 A3 — 장부-실잔고 대조용, 조회 전용).
    // rt!=='0'(KIS 거절)이면 null — 빈 배열로 돌려주면 전 보유가 '불일치' 오탐(군사 지적 6).
    holdingsReal: async () => {
      const b = await gate.query('real', 'balance', [], gateOpts);
      if (!b || b.rt !== '0') return null;
      return b.holdings || [];
    },
    kodexClose: () => {
      if (!kodexBar) throw new Error('KODEX 종가 결측');
      return kodexBar;
    },
    fills: (ymd) => {
      // 동기 인터페이스 유지: 틱 시작 때 선조회한 결과 반환(아래 tick에서 채움)
      if (todayFills == null) throw new Error('체결조회 미선행');
      return todayFills;
    },
    // 법정 종목별 수급(지령 017 단계 2 — 조회 전용, TR 실응답 확인 전 '(미검증-실응답)')
    stockInvestor: queryBudget.wrap(async (symbol) => gate.query('real', 'investorByStock', [symbol, 10], gateOpts), 'stockInvestor'),
    // 책사단 안건 입력용 일봉(곽가 이동평균·법정 추세 — 조회 전용).
    // 180은 달력일(주말·휴장 포함) — 거래일 봉 약 120개 확보해 MA60 기울기(70봉+)까지 계산 가능.
    dailyBars: queryBudget.wrap(async (symbol) => gate.query('real', 'dailyCandle', [symbol, 180], gateOpts), 'dailyBars'),
    // 약식 책사 회의(지령 017 단계 5)용 지수 당일 등락 — 코스피 지수 일봉 2개(조회 전용).
    // investorNet(시장 전체 외국인 한 단어)은 별도 범위 — 종목별 수급(단계 2)과 무관하게 아직 null.
    indexTrend: async () => {
      const bars = await gate.query('real', 'dailyIndexCandle', ['0001', 5], gateOpts);
      if (!bars || bars.length < 2) return null;
      const [p, t] = bars.slice(-2);
      return { chgPct: Math.round(((t.close / p.close) - 1) * 1000) / 10, investorNet: null };
    },
    // 책사단 채점용 종가 조회(일봉 J — krx_official 태그 포함, 조회 전용). 심볼당 1회 캐시.
    closes: (() => {
      const cache = new Map();
      return async (symbol, dateStr) => {
        if (!cache.has(symbol)) {
          try {
            cache.set(symbol, await gate.query('real', 'dailyCandle', [symbol, 160], gateOpts));
          } catch (e) {
            cache.set(symbol, []);
          }
        }
        const bar = (cache.get(symbol) || []).find((b) => b.date === dateStr);
        return bar ? { close: bar.close, source: bar.source } : null;
      };
    })(),
    fillsReal: (ymd) => {
      // 실전 체결조회(조회 전용 — 주문 아님). 매수 자동 반영(watchSorties)용.
      if (todayFillsReal == null) throw new Error('실전 체결조회 미선행');
      return todayFillsReal;
    },
    _prefetchFills: async (ymd) => {
      todayFills = await fetchFills(ymd, 'mock');
      try {
        todayFillsReal = await fetchFills(ymd, 'real');
      } catch (e) { /* 실전 체결조회 실패 — 실전 감지만 생략(다음 틱 재시도) */ }
    },
  };
}

let tickBusy = false; // 겹침 가드(지령 020): 이전 틱이 느릴 때 새 틱이 KIS 호출을 더 쌓는 것 방지
let tickSkipped = 0;
async function tick() {
  if (tickBusy) {
    tickSkipped++;
    if (tickSkipped % 5 === 1) console.log(`[shadow] 이전 틱 진행 중 — 건너뜀(연속 ${tickSkipped}회). 길어지면 KIS 응답 지연 의심`);
    return;
  }
  tickBusy = true;
  try {
    return await tickBody();
  } finally {
    tickBusy = false;
    tickSkipped = 0;
  }
}
async function tickBody() {
  try {
    const providers = await buildProviders();
    try {
      const ymd = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Seoul' }).replace(/-/g, '');
      await providers._prefetchFills(ymd); // 회군 감지용 체결 선조회(실패 시 fills가 던짐 → 감지 생략)
    } catch (e) { /* 체결조회 실패 — 회군 감지만 생략 */ }
    const r = await shadow.runOnce({
      now: new Date(),
      providers,
      asideRoot: cfg.aside_root,
      keysPath: process.env.GUJIGA_KIS_KEYS,
      strategistOpts: { },
      // 지령 035: 미국장 자체 수집(FRED VIX·Stooq SOX)·이벤트 파일(신호 5) 켬 — 운영 전용 opt-in
      usSources: true,
      eventsPath: path.join(__dirname, '..', 'config', 'events.json'),
    });
    if (r.ran.length) console.log(`[shadow] ${new Date().toLocaleTimeString('ko-KR')} 실행: ${r.ran.join(', ')}`);
    if (r.missed.length) console.log(`[shadow] 미실행 감지(기록만): ${r.missed.map((m) => m.date + ' ' + m.job).join(', ')}`);
  } catch (e) {
    console.error(`[shadow] 틱 오류: ${e.message}`);
  }
  // 텔레그램 수신(지령 034 B2 — '현황' 조회·'STOP' 비상 정지만, 주문 경로 없음).
  // 토큰(telegram_bot secret) 미등록이면 조용히 건너뜀. 실패해도 틱은 계속.
  try {
    const tr = await telegramListener.pollOnce({});
    if (tr.polled && tr.handled > 0) console.log(`[shadow] 텔레그램 명령 처리 ${tr.handled}건`);
  } catch (e) { /* 수신 실패는 치명 아님 — 다음 틱 재시도 */ }
}

console.log('[shadow] 그림자 운용 시작 — 주문 0건 모드. Ctrl+C로 종료');
tick();
setInterval(tick, 60 * 1000);
