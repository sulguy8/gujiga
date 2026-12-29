'use strict';

// 시장 데이터 수집 계층 — 수집기 4종 (TSK-015 / ARC-008 / REQ-022)
//
//  ① daily-kis     : KIS 지수·종목 일봉(J/U — KRX 공식) → 종가·20일선. **판정용 유일 출처(kis_j)**
//  ② intraday-naver: 네이버 m.stock '지수' API — 참고·정찰용만(판정 입력에 넣지 않는다)
//  ③ overnight-web : strategist(군사 엔진) 웹 검색 1회 — 미국 4지표·야간선물. 군의당 1회 캐시, 상한 집계 포함
//  ④ investor-kis  : 외국인 순매수 — TR id 미확정(docs/investor_tr_proposal.md, 군사 검토 대기) → '결측'
//
// 공통 규칙(ARC-008):
//  - 결측이면 대체 출처로 메우지 않는다 — missing에 표시(판정은 보수).
//  - 네이버 '일봉'(chart/domestic)·'종목 basic'은 NXT 포함이라 어떤 경로에도 쓰지 않는다(retro 교훈).
//  - KIS 호출은 gate.query 경유(어댑터 직접 접근 금지 — AC3 유지).
// 산출: market_snapshot 1일 1행(DAT-013) — 판정(TSK-016) 결과와 합쳐 saveSnapshot으로 기록.

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');

const gate = require('./gate');
const state = require('./state');
const strategist = require('./strategist');
const paths = require('./paths');
const usMarket = require('./us_market');
const events = require('./events');
const { kstParts } = require('./kst');

const KOSPI_INDEX_CODE = '0001';

// ① KIS 지수 일봉 → 종가·20일선(정확히 최근 20거래일 평균)
async function dailyKospi(opts) {
  const bars = await gate.query('real', 'dailyIndexCandle', [KOSPI_INDEX_CODE, 120], opts);
  if (!bars || bars.length === 0) throw new Error('지수 일봉 0건');
  const closes = bars.map((b) => b.close);
  const close = closes[closes.length - 1];
  const ma20 = closes.length >= 20
    ? closes.slice(-20).reduce((s, x) => s + x, 0) / 20
    : null;
  // 최근 5거래일 수익률(지령 024 규칙 2 — 선발대 과열 금지 조건용)
  const chg5dPct = closes.length >= 6
    ? Math.round(((close / closes[closes.length - 6]) - 1) * 1000) / 10
    : null;
  // 전일 등락(지령 035 B — 신호 1 LLM 입력). 봉 배열은 신호 5 통과 판정에도 쓴다.
  const chg1dPct = closes.length >= 2
    ? Math.round(((close / closes[closes.length - 2]) - 1) * 1000) / 10
    : null;
  return { close, ma20, chg5dPct, chg1dPct, bars: bars.length, barsArr: bars.map((b) => ({ date: b.date, close: b.close })), source: 'kis_j' };
}

// ② 네이버 m.stock '지수' API(장중) — 참고용 고정. 판정 입력 금지.
function intradayNaver(opts) {
  const base = (opts && opts.naverBase) || 'https://m.stock.naver.com';
  return new Promise((resolve) => {
    let u;
    try {
      u = new URL(`${base}/api/index/KOSPI/basic`);
    } catch (e) {
      return resolve(null);
    }
    const mod = u.protocol === 'http:' ? http : https;
    const req = mod.get(u, { timeout: 8000 }, (res) => {
      let b = '';
      res.on('data', (c) => (b += c));
      res.on('end', () => {
        try {
          const j = JSON.parse(b);
          resolve({
            chgPct: parseFloat(j.fluctuationsRatio),
            value: parseFloat(String(j.closePrice || '').replace(/,/g, '')),
            source: 'naver_intraday',
            reference_only: true, // 참고·정찰용만 — 판정에 쓰지 않는다
          });
        } catch (e) {
          resolve(null);
        }
      });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
  });
}

// ③ 밤사이 미국·야간선물 — strategist 웹 검색 1회(군의당 1회 캐시·상한 집계 포함)
function overnightCachePath(dataDir, date) {
  return path.join(dataDir, 'market_cache', `overnight_${date}.json`);
}
async function overnightWeb(date, opts) {
  const dataDir = paths.resolveDataDir(opts);
  const cacheFile = overnightCachePath(dataDir, date);
  if (fs.existsSync(cacheFile)) {
    return Object.assign(JSON.parse(fs.readFileSync(cacheFile, 'utf8')), { cached: true });
  }
  const res = strategist.call('overnight', {
    data: {
      request: '밤사이 미국 마감(S&P500·나스닥·SOX·VIX)과 코스피200 야간선물 등락률을 웹 검색 1회로 찾아 JSON으로.',
      date,
    },
  }, opts.strategistOpts || opts);
  if (!res.ok || !res.data) return null; // degrade → 결측(대체 출처 금지)
  const d = res.data;
  const out = {
    us_summary: { sp500: d.sp500, nasdaq: d.nasdaq, sox: d.sox, vix: d.vix },
    night_future_pct: typeof d.night_future_pct === 'number' ? d.night_future_pct : null,
    source: 'websearch',
  };
  fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
  fs.writeFileSync(cacheFile, JSON.stringify(out), 'utf8');
  return out;
}

// ④ 외국인 순매수 — TR FHPTJ04040000 확정(군주 2026-11-25).
// 필드명(frgn_ntby_tr_pbmn): 2026-11-25 실관찰 확인(지령 007).
// 날짜 파라미터(기준일=오늘): 2026-11-25 재실관찰에서 최신 행 2026-11-25·값 -1,890,258 확인
// (지령 008 — '(미검증-날짜)' 해제, 신호 4번 정상 판정 복귀). 변경은 지령으로만.
const FOREIGN_DATE_VERIFIED = true;
// 연속 일수: '전일까지'의 순매수 부호 연속(순매도면 음수).
// 당일 행 제외(지령 038 B2 — 버그 수정): 아침 조회는 맨 앞에 당일 미집계(0) 행이 내려와
// 연속 계산이 0에서 끊겼다(12/1~12/4 실사례: 공식 수급은 11/27·11/30 연속 순매수인데 0 기록).
// 아침 판정의 기준은 Aside와 같게 '전일까지'다 — 장중 조회여도 당일 행은 쓰지 않는다.
async function investorKis(opts) {
  const rows = await gate.query('real', 'investorDaily', [11], opts); // 최신 먼저
  if (!rows || rows.length === 0) throw new Error('투자자 동향 0건');
  const today = kstParts(opts.now || new Date()).date;
  const past = rows.filter((r) => r.date < today);
  if (past.length === 0) throw new Error('전일 이전 수급 행 없음');
  const sign = Math.sign(past[0].foreignNet);
  if (sign === 0) return { net_days: 0 };
  let n = 0;
  for (const r of past) {
    if (Math.sign(r.foreignNet) !== sign) break;
    n++;
  }
  return { net_days: sign * n };
}

// --- 수집 오케스트레이션: 한 번에 모아 judgeInputs(판정 입력)와 참고값을 분리해 반환 ---
async function collect(opts) {
  const date = kstParts(opts.now || new Date()).date;
  const sources = {};
  const missing = [];
  // 판정 기준일(지령 052): 신호 판정이 데이터 asof의 '낡음'(4일 초과)을 알 수 있게 싣는다
  // — 12/28 사건(FRED 12/23 VIX·12/24 SOX로 신호 2·3 켜짐)의 수술점.
  const judgeInputs = {
    night_future_pct: null, kospi_close: null, kospi_ma20: null, kospi_5d_pct: null,
    foreign_net_days: null, us_summary: null,
    sox_base_low: null, sox_base_low_date: null, event_calendar: null,
  };
  judgeInputs.asof_date = date;

  const unverified = []; // 미검증 표식(실관찰 확인 전 TR 등 — 스냅샷에 기록)

  // ① KIS 지수 일봉 — 실패해도 선진행(군의 비블로킹, 결측 보수 판정)
  let kospiBars = null; // 신호 5 통과 판정·신호 1 입력(전일 등락)용 — [{date, close}]
  try {
    const k = await dailyKospi(opts);
    judgeInputs.kospi_close = k.close;
    judgeInputs.kospi_ma20 = k.ma20;
    judgeInputs.kospi_5d_pct = k.chg5dPct; // 선발대 과열 금지 조건(지령 024) — 신호 판정엔 미사용
    judgeInputs.kospi_chg1d_pct = k.chg1dPct; // 전일 등락(신호 1 LLM 입력 — 지령 035 B)
    kospiBars = k.barsArr;
    sources.kospi_close = 'kis_j';
    sources.kospi_ma20 = 'kis_j';
    if (k.ma20 == null) missing.push('kospi_ma20');
  } catch (e) {
    missing.push('kospi_close', 'kospi_ma20');
  }

  // 코스닥 전일 등락(신호 1 LLM 입력 — 지령 035 B). 실패해도 null(신호 판정엔 미사용).
  try {
    const kq = await gate.query('real', 'dailyIndexCandle', ['1001', 10], opts);
    if (kq && kq.length >= 2) {
      judgeInputs.kosdaq_chg1d_pct = Math.round(((kq[kq.length - 1].close / kq[kq.length - 2].close) - 1) * 1000) / 10;
    }
  } catch (e) { /* 결측 — 신호 1 입력에서 제외 */ }

  // ③ 밤사이 웹 검색(1회 캐시)
  const on = await overnightWeb(date, opts);
  if (on) {
    judgeInputs.night_future_pct = on.night_future_pct;
    judgeInputs.us_summary = on.us_summary;
    sources.us_summary = 'websearch';
    sources.night_future_pct = 'websearch';
    if (on.night_future_pct == null) missing.push('night_future_pct');
  } else {
    missing.push('night_future_pct', 'us_summary');
  }

  // ⑤ 미국장 자체 수집(지령 035 A — Aside 졸업): 웹 검색이 못 채운 VIX·SOX만 보충.
  //    VIX=FRED(키 필요), SOX=Stooq. 실패 시 결측 유지(보수), 날짜별 재시도 상한.
  //    opt-in: 운영(bin/run-shadow)이 usSources:true로 켠다 — 기본 꺼짐(테스트·오프라인 무해).
  const usOn = opts.usSources === true;
  const vixMissing = !judgeInputs.us_summary || judgeInputs.us_summary.vix == null;
  const soxMissing = !judgeInputs.us_summary || judgeInputs.us_summary.sox == null;
  if (usOn && (vixMissing || soxMissing)) {
    try {
      const us = await usMarket.collectUs(date, opts);
      if (us) {
        if (vixMissing && us.vix && us.vix.value != null) {
          judgeInputs.us_summary = Object.assign({}, judgeInputs.us_summary || {}, { vix: us.vix.value });
          judgeInputs.vix_asof = us.vix.asof; // FRED는 게시 지연으로 2일 전 종가일 수 있음 — 근거에 날짜 표기
          sources.vix = `fred_vixcls(${us.vix.asof})`;
        }
        if (soxMissing && us.sox && us.sox.close != null) {
          judgeInputs.us_summary = Object.assign({}, judgeInputs.us_summary || {}, { sox: us.sox.close });
          judgeInputs.sox_recent3_low = us.sox.recent3_low;
          judgeInputs.sox_asof = us.sox.asof; // 낡음 판정용(지령 052)
          sources.sox = `stooq_sox(${us.sox.asof})`;
          sources.sox_recent3_low = 'stooq_sox';
        }
        // 웹 검색 전체 결측이었어도 일부를 채웠으면 'us_summary' 통째 결측 표시는 거둔다
        if (judgeInputs.us_summary != null) {
          const i = missing.indexOf('us_summary');
          if (i >= 0) missing.splice(i, 1);
        }
      }
    } catch (e) { /* 수집 실패 — 결측 유지(보수) */ }

    // SOX 2차 폴백(지령 038 A): Stooq 차단(군주 PC 실관찰 12/21) 대응 — KIS 해외지수 일봉.
    // (미검증-실응답) TR이라 값 체계 가드를 건다: 같은 필라델피아 반도체지수라면 기준 저점
    // 8,408.59와 같은 자릿수여야 한다 — 기준 저점의 0.5~2배 밖이면 '다른 지수'로 보고
    // 채택하지 않는다(지령 038 A — 다른 지수면 기준 저점이 무의미하므로 채택 금지, 기록만).
    if (!judgeInputs.us_summary || judgeInputs.us_summary.sox == null) {
      try {
        const bars = await gate.query('real', 'overseasIndexDaily', ['SOX', 30], opts);
        if (Array.isArray(bars) && bars.length >= 4) {
          const base = (state.read('reentry_record', opts) || {}).sox_base_low;
          const close = bars[bars.length - 1].close;
          if (base == null) {
            // 가드의 전제(기준 저점)가 없으면 채택하지 않는다(군사 권고 038 경미 3) —
            // 신호 3은 어차피 base 결측으로 꺼지지만, 오값이 화면·신호 1 입력에 흐르는 것 방지.
            unverified.push(`kis_overseas_sox(기준 저점 없음 — 값 체계 확인 불가, 채택 보류)`);
          } else if (close < base * 0.5 || close > base * 2) {
            unverified.push(`kis_overseas_sox(값 체계 불일치 — ${close} vs 기준 저점 ${base}, 채택 금지)`);
          } else {
            judgeInputs.us_summary = Object.assign({}, judgeInputs.us_summary || {}, { sox: close });
            judgeInputs.sox_recent3_low = Math.min(...bars.slice(-4, -1).map((b) => b.close));
            judgeInputs.sox_asof = bars[bars.length - 1].date; // 낡음 판정용(지령 052)
            sources.sox = `kis_overseas(미검증-실응답, ${bars[bars.length - 1].date})`;
            sources.sox_recent3_low = 'kis_overseas';
            const i = missing.indexOf('us_summary');
            if (i >= 0) missing.splice(i, 1);
          }
        }
      } catch (e) { /* KIS 폴백 실패 — 결측 유지(보수) */ }
    }
  }

  // VIX 휴장 유지(군주 상책 2026-11-27): 수집은 됐는데(us_summary 존재) VIX만 비면
  // 직전 거래일 overnight 캐시 값(최대 3거래일). 우선순위: 웹 > FRED > 휴장 유지.
  // 수집 전체 실패(us_summary 없음)엔 적용하지 않는다 — '휴장 유지'가 '실패 유지'로
  // 넓어지지 않게(군사 권고 035 중간 4, 종전 동작 유지).
  if (judgeInputs.us_summary != null && judgeInputs.us_summary.vix == null) {
    const carried = carryVix({ us_summary: judgeInputs.us_summary }, date, opts);
    if (carried) {
      judgeInputs.us_summary = Object.assign({}, judgeInputs.us_summary, { vix: carried.vix });
      judgeInputs.vix_carried_from = carried.from;
      sources.vix = `carried(${carried.from})`;
    }
  }

  // ④ 외국인 — 필드명·날짜 모두 실관찰 확인(2026-11-25) → 정상 판정. 실패 시 결측(대체 금지).
  try {
    const inv = await investorKis(opts);
    if (FOREIGN_DATE_VERIFIED) {
      judgeInputs.foreign_net_days = inv.net_days;
      sources.foreign_net_days = 'kis_investor';
    } else {
      // 재봉인용(지령으로만): 값은 받았어도 판정에 넣지 않는다 — 결측과 같은 보수 동작
      judgeInputs.foreign_date_unverified = true;
      missing.push('foreign_net_days');
      unverified.push('foreign_net_days(미검증-날짜)');
    }
  } catch (e) {
    missing.push('foreign_net_days');
  }

  // 장부 값: 기준 저점(사람 관리) — 3일 최저는 Stooq 계산값 우선, 없으면 장부(sox_window 루틴)
  const reentry = state.read('reentry_record', opts);
  if (reentry && reentry.sox_base_low != null) {
    judgeInputs.sox_base_low = reentry.sox_base_low;
    judgeInputs.sox_base_low_date = reentry.sox_base_low_date || null;
    if (judgeInputs.sox_recent3_low == null) {
      judgeInputs.sox_recent3_low = reentry.sox_recent3_low != null ? reentry.sox_recent3_low : null;
      if (judgeInputs.sox_recent3_low == null) missing.push('sox_recent3_low');
    }
  } else {
    missing.push('sox_base_low');
  }

  // 이벤트 캘린더: config/events.json 우선(지령 035 D — 신호 5 입력 파일화).
  // opt-in: 운영(bin/run-shadow)이 eventsPath로 켠다 — 미지정이면 종전 수동 입력
  // (state event_calendar + signal_inputs) 폴백이라 기존 테스트·경로에 무해.
  const evList = opts.eventsPath ? events.loadEvents(opts) : null;
  if (evList) {
    const ev = events.judgeEventInputs(date, evList, kospiBars, opts);
    judgeInputs.event_within_2d = ev.event_within_2d;
    judgeInputs.post_event_drop_pct = ev.post_event_drop_pct;
    judgeInputs.event_calendar = ev.upcoming;
    sources.event_calendar = 'config_events';
    if (ev.post_event_drop_pct == null && ev.event_within_2d === false) missing.push('post_event_drop_pct');
  } else {
    const cal = state.read('event_calendar', opts);
    if (cal && Array.isArray(cal.events)) judgeInputs.event_calendar = cal.events;
    else missing.push('event_calendar');
  }

  // ② 장중 지수(참고용) — judgeInputs 밖에 둔다
  const intraday = await intradayNaver(opts);
  if (intraday) sources.intraday = 'naver_intraday';
  else missing.push('intraday');

  return { date, judgeInputs, intraday, sources, missing, unverified };
}

// --- market_snapshot 기록(DAT-013): 1일 1행, 수정 금지 — 재판정은 새 버전 파일 ---
const WEATHERS = new Set(['defense', 'attack', 'neutral']);
const STAGES = new Set(['wait', 's1', 's2', 's3', 'halt']);

function saveSnapshot(collected, judgment, opts) {
  // 출처 제약(DAT-013): 종가·20일선 태그는 kis_j만 — 다른 값이면 기록 거부
  for (const f of ['kospi_close', 'kospi_ma20']) {
    if (collected.sources[f] != null && collected.sources[f] !== 'kis_j') {
      throw new Error(`기록 거부: ${f} 출처는 kis_j만 허용(받음: ${collected.sources[f]})`);
    }
  }
  if (!WEATHERS.has(judgment.weather)) throw new Error('기록 거부: weather는 판정 함수 출력만');
  if (!STAGES.has(judgment.stage)) throw new Error('기록 거부: stage는 판정 함수 출력만');

  const row = {
    snapshot_date: collected.date,
    night_future_pct: collected.judgeInputs.night_future_pct,
    kospi_close: collected.judgeInputs.kospi_close,
    kospi_ma20: collected.judgeInputs.kospi_ma20,
    kospi_5d_pct: collected.judgeInputs.kospi_5d_pct,
    foreign_net_days: collected.judgeInputs.foreign_net_days,
    us_summary: collected.judgeInputs.us_summary,
    sox_base_low: collected.judgeInputs.sox_base_low,
    sox_base_low_date: collected.judgeInputs.sox_base_low_date,
    event_calendar: collected.judgeInputs.event_calendar,
    intraday_ref: collected.intraday, // 참고 표기(판정 미사용)
    weather: judgment.weather,
    signals: judgment.signals || [],
    stage: judgment.stage,
    // 신호 1 출처·Aside 비교값(지령 035 B — 자체 판정 전환 뒤 정답지 대조용)
    signal1_source: collected.judgeInputs.signal1_source || undefined,
    signal1_aside: collected.judgeInputs.signal1_aside != null ? collected.judgeInputs.signal1_aside : undefined,
    sources: collected.sources,
    unverified: collected.unverified || [],
    missing: [...new Set([...(collected.missing || []), ...((judgment.missing) || [])])],
    created_at: new Date().toISOString(),
  };

  const dir = path.join(paths.resolveDataDir(opts), 'market_snapshot');
  fs.mkdirSync(dir, { recursive: true });
  // 수정 금지: 이미 있으면 .r2, .r3 … 새 버전 파일(이력 보존)
  let file = path.join(dir, `${collected.date}.json`);
  let rev = 2;
  while (fs.existsSync(file)) {
    file = path.join(dir, `${collected.date}.r${rev}.json`);
    rev++;
  }
  fs.writeFileSync(file, JSON.stringify(row, null, 2) + '\n', 'utf8');
  return file;
}

// 최신 스냅샷 읽기(군의·현황판·촉군 검사용)
function loadSnapshot(date, opts) {
  const dir = path.join(paths.resolveDataDir(opts), 'market_snapshot');
  if (!fs.existsSync(dir)) return null;
  const files = fs.readdirSync(dir).filter((f) => f.startsWith(date)).sort();
  if (files.length === 0) return null;
  return JSON.parse(fs.readFileSync(path.join(dir, files[files.length - 1]), 'utf8'));
}

// VIX 휴장 유지(군주 상책 2026-11-27): 당일 overnight의 vix가 null(미 휴장 등)이면
// 직전 거래일(최대 3거래일)의 overnight 캐시에서 vix만 가져온다. 초과·부재면 null(보수 꺼짐 유지).
// 다른 지표(sox 등)는 유지하지 않는다 — 결정 범위는 VIX뿐.
function carryVix(on, date, opts) {
  if (!on || !on.us_summary || on.us_summary.vix != null) return null; // 당일 값 있으면 불개입
  const calendar = require('./market_calendar');
  const dataDir = paths.resolveDataDir(opts);
  let d = date;
  for (let i = 0; i < 3; i++) {
    d = calendar.prevTradingDay(d, opts);
    if (!d) return null;
    const f = overnightCachePath(dataDir, d);
    if (!fs.existsSync(f)) continue;
    try {
      const c = JSON.parse(fs.readFileSync(f, 'utf8'));
      if (c.us_summary && typeof c.us_summary.vix === 'number') return { vix: c.us_summary.vix, from: d };
    } catch (e) { /* 손상 캐시 — 계속 과거로 */ }
  }
  return null;
}

module.exports = { collect, saveSnapshot, loadSnapshot, dailyKospi, intradayNaver, overnightWeb, investorKis, carryVix };
