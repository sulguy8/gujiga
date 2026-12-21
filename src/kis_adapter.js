'use strict';

// kis-adapter — 한국투자증권(KIS) 호출 어댑터 (TSK-003 / ARC-003 / ARC-005)
//
// refs/api/kis_client.js(2026-11-23 모의 검증 완료)의 호출 방식을 그대로 계승한다:
// TR ID·파라미터·토큰 캐시·호출 간격·'초당 건수 초과' 재시도·roundTick.
//
// 안전 원칙:
//  - 키·토큰은 secret.js(DPAPI) 경유로만 읽고 쓴다. 이 모듈 밖으로 토큰·키를 반환하지 않는다.
//  - 토큰 발급은 1분 1회 제한 + 발급마다 군주에게 알림톡이 간다 → 캐시가 유효하면(만료 30분 전까지)
//    '절대' 재발급하지 않는다. 만료 시 1회 발급, 실패하면 즉시 보고(무한 재시도 금지).
//    발급 기록은 token_log 원장에 남긴다(알림톡 대조용 — 토큰 값은 기록하지 않음).
//  - 모의/실전 도메인 분기는 어댑터 안에서만. **실전 주문·정정·취소는 비활성**(TSK-012에서 활성화) —
//    네트워크 이전 단계에서 거부한다.
//  - 오류·로그에 키 값·경로를 적지 않는다.

const crypto = require('node:crypto');
const ledger = require('./ledger');
const secret = require('./secret');

const BASE = {
  real: 'https://openapi.koreainvestment.com:9443',
  mock: 'https://openapivts.koreainvestment.com:29443',
};
const TR = {
  real: { buy: 'TTTC0012U', sell: 'TTTC0011U', rvse: 'TTTC0013U', bal: 'TTTC8434R', ccld: 'TTTC0081R', psbl: 'TTTC8908R' },
  mock: { buy: 'VTTC0012U', sell: 'VTTC0011U', rvse: 'VTTC0013U', bal: 'VTTC8434R', ccld: 'VTTC0081R', psbl: 'VTTC8908R' },
};
const GAP_MS = 1200;        // 호출 간격(kis_notes: 최소 1.2초 — '초당 거래건수 초과' 방지)
const RETRY_WAIT_MS = 1500; // 초과 응답 시 재시도 대기
const TOKEN_MARGIN_MS = 30 * 60 * 1000; // 만료 30분 전까지 재사용

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 호가 단위(kis_client.js 그대로)
function tickOf(p, etf) {
  if (etf) return 5;
  if (p < 2000) return 1;
  if (p < 5000) return 5;
  if (p < 20000) return 10;
  if (p < 50000) return 50;
  if (p < 200000) return 100;
  if (p < 500000) return 500;
  return 1000;
}
function roundTick(p, etf, dir) {
  const t = tickOf(p, etf);
  return dir === 'up' ? Math.ceil(p / t) * t : Math.floor(p / t) * t;
}

// env('mock'|'real') 어댑터 생성.
// opts: { dataDir, keysPath(암호화 키 파일 .enc), baseUrls?, gapMs?, retryWaitMs?, enableRealOrders? }
async function make(env, opts) {
  if (env !== 'mock' && env !== 'real') throw new Error(`env는 mock/real (받음: ${env})`);
  opts = opts || {};

  // 키 로드: DPAPI 암호화 파일로만. 복호화 값은 이 클로저 밖으로 나가지 않는다.
  const keysPath = opts.keysPath || process.env.GUJIGA_KIS_KEYS;
  if (!keysPath) throw new Error('키 파일 경로 미지정(GUJIGA_KIS_KEYS 또는 opts.keysPath)');
  let cfg;
  try {
    cfg = JSON.parse(secret.decryptFile(keysPath))[env];
  } catch (e) {
    throw new Error('키 파일 복호화 실패 — convert-secrets 전환·계정 확인'); // 경로·내용 미노출
  }
  if (!cfg || !cfg.appkey || !cfg.appsecret || !cfg.account) throw new Error('키 파일 형식 오류');

  const account = /^\d{8}$/.test(cfg.account) ? cfg.account + '-01' : cfg.account;
  const [CANO, PRDT] = account.split('-');
  const base = (opts.baseUrls && opts.baseUrls[env]) || BASE[env];
  const tr = TR[env];
  const gap = opts.gapMs != null ? opts.gapMs : GAP_MS;
  const retryWait = opts.retryWaitMs != null ? opts.retryWaitMs : RETRY_WAIT_MS;
  const tokenName = `kis_token_${env}`;

  // 호출 간격 보장(1.2초) — 토큰 발급 포함 전 호출 공용 '우선순위 큐'(지령 021 A2-e).
  // 기존 pace()는 명시적 큐가 없어 ① 동시 호출이 같은 last를 보고 함께 통과하는 레이스
  // ② 주문이 조회 뒤에 줄 서는 문제(12-01 사고의 70초 지연 기여)가 있었다.
  // 주문(isOrder)은 대기 중인 조회보다 항상 먼저 — 실전 주문이 조회 행렬에 밀리지 않는다.
  let last = 0;
  let laneBusy = false;
  const lane = { order: [], query: [] };
  async function lanePump() {
    if (laneBusy) return;
    const next = lane.order.shift() || lane.query.shift();
    if (!next) return;
    laneBusy = true;
    const w = last + gap - Date.now();
    if (w > 0) await sleep(w);
    next();
  }
  function acquire(isOrder) {
    return new Promise((resolve) => {
      lane[isOrder ? 'order' : 'query'].push(resolve);
      lanePump();
    });
  }
  function release() {
    last = Date.now();
    laneBusy = false;
    lanePump();
  }
  // 슬롯 = '호출 시작 시각 간격'(기존 pace 의미 유지 — fetch 자체는 병렬 가능, 시작만 1.2초 간격)
  async function paceLane(isOrder) {
    await acquire(isOrder);
    release();
  }
  const pace = () => paceLane(false); // 토큰 발급 등 — 조회 우선순위

  // 토큰: 메모리 캐시(ARC-005 — 복호화 값은 메모리에만) → 디스크 암호화 캐시 → 발급.
  // 디스크 캐시 복호화(DPAPI)는 호출마다가 아니라 1회만 수행한다.
  let memTok = null; // { token, expMs }
  async function token() {
    if (memTok && memTok.expMs > Date.now() + TOKEN_MARGIN_MS) return memTok.token;
    const cached = secret.loadToken(tokenName, opts);
    if (cached && cached.token && cached.expires) {
      const exp = new Date(cached.expires.replace(' ', 'T') + '+09:00');
      if (exp.getTime() > Date.now() + TOKEN_MARGIN_MS) {
        memTok = { token: cached.token, expMs: exp.getTime() };
        return cached.token;
      }
    }
    await pace();
    const tokenAc = new AbortController();
    const tokenTimer = setTimeout(() => tokenAc.abort(), 15000); // 토큰 발급도 상한(지령 020 — hang 방지)
    let j;
    try {
      const r = await fetch(base + '/oauth2/tokenP', {
        method: 'POST',
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ grant_type: 'client_credentials', appkey: cfg.appkey, appsecret: cfg.appsecret }),
        signal: tokenAc.signal,
      });
      j = await r.json(); // 본문 수신까지 같은 타이머 보호(헤더-만-수신 hang 방지)
    } catch (e) {
      throw new Error(`토큰 발급 실패(${e.name === 'AbortError' || tokenAc.signal.aborted ? '15초 초과' : '연결 오류'}) — 재시도하지 않음`);
    } finally {
      clearTimeout(tokenTimer);
    }
    if (!j.access_token) {
      // 무한 재시도 금지 — 즉시 실패 보고(키·상세 미노출)
      throw new Error(`토큰 발급 실패(${j.error_code || '응답 이상'}) — 재시도하지 않음`); // r은 블록 스코프 밖 — 상태코드 대신 고정 문구
    }
    secret.saveToken(tokenName, { token: j.access_token, expires: j.access_token_token_expired }, opts);
    memTok = { token: j.access_token, expMs: new Date(String(j.access_token_token_expired).replace(' ', 'T') + '+09:00').getTime() };
    // 발급 기록(알림톡 대조용) — 토큰 값은 기록하지 않는다
    ledger.append('token_log', {
      id: crypto.randomUUID(), env,
      issuedAt: new Date().toISOString(),
      issuedAtKST: new Date().toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' }),
      expires: j.access_token_token_expired,
    }, opts);
    return j.access_token;
  }

  // 공통 호출: 간격 보장 + '초당 건수 초과' 재시도(kis_client.js 관습, 최대 2회)
  // + 응답 시간 상한(지령 020): 타임아웃 없던 fetch가 느린 KIS 응답에 수십 분 매달려
  //   척후 106분 정지·주문 70초 지연을 만들었다. 조회 10초·주문 30초 상한.
  //   주문(TTTC/VTTC ...U) 타임아웃은 '결과 불명'으로 구분해 던진다 — 주문이 이미 증권사에
  //   도달했을 수 있으므로 호출자는 절대 재전송하지 말고 체결조회로 확인해야 한다.
  const isOrderTr = (trId) => /U$/.test(String(trId || '')); // 주문·정정·취소 TR은 U로 끝남
  async function call(method, pathName, trId, data, retry = 2) {
    const t = await token();
    await paceLane(isOrderTr(trId)); // 주문은 대기 중인 조회보다 우선(지령 021 A2-e)
    const headers = {
      'content-type': 'application/json; charset=utf-8',
      authorization: 'Bearer ' + t,
      appkey: cfg.appkey, appsecret: cfg.appsecret,
      tr_id: trId, custtype: 'P',
    };
    const url = base + pathName + (method === 'GET' ? '?' + new URLSearchParams(data).toString() : '');
    const timeoutMs = opts.callTimeoutMs != null ? opts.callTimeoutMs : (isOrderTr(trId) ? 30000 : 10000);
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    // 타이머는 '본문 수신 완료'까지 보호(군사 지적 — 헤더만 오고 본문이 멈추는 hang 재발 방지:
    // r.json()도 같은 abort 시그널 아래에서 읽고, clearTimeout은 그 뒤에 푼다)
    let j;
    try {
      const r = await fetch(url, Object.assign(
        method === 'GET' ? { headers } : { method: 'POST', headers, body: JSON.stringify(data) },
        { signal: ac.signal }
      ));
      j = await r.json(); // abort 시 여기서도 끊김
    } catch (e) {
      if (isOrderTr(trId)) {
        // 주문은 전송됐을 수 있다 — 재시도 금지, 결과 불명으로 구분(중복 주문 방지)
        throw new Error(`ORDER_UNKNOWN: 주문 응답 수신 실패(${e.name === 'AbortError' || ac.signal.aborted ? timeoutMs + 'ms 초과' : '연결 오류'}) — 재전송 금지, 주문체결조회로 확인`);
      }
      throw new Error(`KIS 조회 실패(${e.name === 'AbortError' || ac.signal.aborted ? timeoutMs + 'ms 초과' : '연결 오류'})`);
    } finally {
      clearTimeout(timer);
    }
    if (j.msg1 && /초당/.test(j.msg1) && retry > 0) {
      await sleep(retryWait);
      return call(method, pathName, trId, data, retry - 1);
    }
    return j;
  }

  // 실전 주문 경로 비활성(AC4) — TSK-012에서 게이트 경유로만 활성화한다.
  function assertOrderEnabled() {
    if (env === 'real' && !opts.enableRealOrders) {
      throw new Error('실전 주문 경로 비활성(TSK-012 전) — 네트워크 호출 없이 거부');
    }
  }

  const api = {
    env,
    account: CANO.slice(0, 2) + '******-' + PRDT, // 마스킹 — 전체 계좌번호 미노출
    roundTick,

    // 현재가(FHKST01010100·J)
    async quote(code) {
      const j = await call('GET', '/uapi/domestic-stock/v1/quotations/inquire-price', 'FHKST01010100', {
        FID_COND_MRKT_DIV_CODE: 'J', FID_INPUT_ISCD: code,
      });
      const o = j.output || {};
      return {
        rt: j.rt_cd, msg: (j.msg1 || '').trim(),
        symbol: code, price: +o.stck_prpr, chg: +o.prdy_ctrt,
        open: +o.stck_oprc, high: +o.stck_hgpr, low: +o.stck_lwpr,
        vol: +o.acml_vol, volVsPrev: +o.prdy_vrss_vol_rate,
      };
    },

    // 일봉(FHKST03010100·J = KRX 정규장 공식, NXT 미포함) → source='krx_official' 태그.
    // stop_judgment는 이 태그가 있는 종가만 판정에 수용한다(chart_check.js 교훈).
    async dailyCandle(code, days) {
      const ymd = (d) => d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
      const end = new Date();
      const start = new Date(Date.now() - (days || 160) * 864e5);
      const j = await call('GET', '/uapi/domestic-stock/v1/quotations/inquire-daily-itemchartprice', 'FHKST03010100', {
        FID_COND_MRKT_DIV_CODE: 'J', FID_INPUT_ISCD: code,
        FID_INPUT_DATE_1: ymd(start), FID_INPUT_DATE_2: ymd(end),
        FID_PERIOD_DIV_CODE: 'D', FID_ORG_ADJ_PRC: '0',
      });
      if (j.rt_cd !== '0') throw new Error('일봉 조회 실패 ' + (j.msg1 || '').trim());
      return (j.output2 || []).filter((x) => x.stck_bsop_date).map((x) => ({
        date: `${x.stck_bsop_date.slice(0, 4)}-${x.stck_bsop_date.slice(4, 6)}-${x.stck_bsop_date.slice(6, 8)}`,
        open: +x.stck_oprc, high: +x.stck_hgpr, low: +x.stck_lwpr, close: +x.stck_clpr, vol: +x.acml_vol,
        source: 'krx_official',
      })).reverse(); // 과거→최신 오름차순
    },

    // 기간 지정 일봉(지령 019 백테스트 — 과거 구간 수집용). KIS 응답은 최대 100건이라
    // 긴 구간은 호출자(history.js)가 구간을 쪼개 반복 조회한다. 조회 전용.
    async dailyCandleRange(code, startYmd, endYmd) {
      const j = await call('GET', '/uapi/domestic-stock/v1/quotations/inquire-daily-itemchartprice', 'FHKST03010100', {
        FID_COND_MRKT_DIV_CODE: 'J', FID_INPUT_ISCD: code,
        FID_INPUT_DATE_1: startYmd, FID_INPUT_DATE_2: endYmd,
        FID_PERIOD_DIV_CODE: 'D', FID_ORG_ADJ_PRC: '0',
      });
      if (j.rt_cd !== '0') throw new Error('기간 일봉 조회 실패 ' + (j.msg1 || '').trim());
      return (j.output2 || []).filter((x) => x.stck_bsop_date).map((x) => ({
        date: `${x.stck_bsop_date.slice(0, 4)}-${x.stck_bsop_date.slice(4, 6)}-${x.stck_bsop_date.slice(6, 8)}`,
        open: +x.stck_oprc, high: +x.stck_hgpr, low: +x.stck_lwpr, close: +x.stck_clpr, vol: +x.acml_vol,
        source: 'krx_official',
      })).reverse(); // 과거→최신 오름차순
    },

    // 지수 일봉(KRX 공식) — 코스피 '0001'·코스닥 '1001'. source='krx_official' 태그.
    // TR FHKUP03500100·FID_COND_MRKT_DIV_CODE='U' — **확정**(군주 확정 2026-11-25, 한투 공식 GitHub 예제 기준).
    async dailyIndexCandle(indexCode, days) {
      const ymd = (d) => d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
      const end = new Date();
      const start = new Date(Date.now() - (days || 120) * 864e5);
      const j = await call('GET', '/uapi/domestic-stock/v1/quotations/inquire-daily-indexchartprice', 'FHKUP03500100', {
        FID_COND_MRKT_DIV_CODE: 'U', FID_INPUT_ISCD: indexCode,
        FID_INPUT_DATE_1: ymd(start), FID_INPUT_DATE_2: ymd(end), FID_PERIOD_DIV_CODE: 'D',
      });
      if (j.rt_cd !== '0') throw new Error('지수 일봉 조회 실패 ' + (j.msg1 || '').trim());
      return (j.output2 || []).filter((x) => x.stck_bsop_date).map((x) => ({
        date: `${x.stck_bsop_date.slice(0, 4)}-${x.stck_bsop_date.slice(4, 6)}-${x.stck_bsop_date.slice(6, 8)}`,
        open: +(x.bstp_nmix_oprc != null ? x.bstp_nmix_oprc : x.stck_oprc),
        high: +(x.bstp_nmix_hgpr != null ? x.bstp_nmix_hgpr : x.stck_hgpr),
        low: +(x.bstp_nmix_lwpr != null ? x.bstp_nmix_lwpr : x.stck_lwpr),
        close: +(x.bstp_nmix_prpr != null ? x.bstp_nmix_prpr : x.stck_clpr),
        vol: +x.acml_vol,
        source: 'krx_official',
      })).reverse();
    },

    // 기간 지정 지수 일봉(지령 019 백테스트). 응답 최대 100건 — 구간 분할은 호출자 몫. 조회 전용.
    async dailyIndexCandleRange(indexCode, startYmd, endYmd) {
      const j = await call('GET', '/uapi/domestic-stock/v1/quotations/inquire-daily-indexchartprice', 'FHKUP03500100', {
        FID_COND_MRKT_DIV_CODE: 'U', FID_INPUT_ISCD: indexCode,
        FID_INPUT_DATE_1: startYmd, FID_INPUT_DATE_2: endYmd, FID_PERIOD_DIV_CODE: 'D',
      });
      if (j.rt_cd !== '0') throw new Error('기간 지수 일봉 조회 실패 ' + (j.msg1 || '').trim());
      return (j.output2 || []).filter((x) => x.stck_bsop_date).map((x) => ({
        date: `${x.stck_bsop_date.slice(0, 4)}-${x.stck_bsop_date.slice(4, 6)}-${x.stck_bsop_date.slice(6, 8)}`,
        open: +(x.bstp_nmix_oprc != null ? x.bstp_nmix_oprc : x.stck_oprc),
        high: +(x.bstp_nmix_hgpr != null ? x.bstp_nmix_hgpr : x.stck_hgpr),
        low: +(x.bstp_nmix_lwpr != null ? x.bstp_nmix_lwpr : x.stck_lwpr),
        close: +(x.bstp_nmix_prpr != null ? x.bstp_nmix_prpr : x.stck_clpr),
        vol: +x.acml_vol,
        source: 'krx_official',
      })).reverse();
    },

    // 시장별 투자자 매매동향(일별) — 코스피 외국인 순매수(REQ-022).
    // TR FHPTJ04040000 — **확정**(군주 확정 2026-11-25, 한투 공식 GitHub 예제 기준).
    // 필드명 frgn_ntby_tr_pbmn — **실관찰 확인됨**(2026-11-25 실응답, 지령 007 — 태그 해제).
    // 날짜 파라미터(기준일=오늘) 수정은 다음 실관찰에서 최신일 확인 전까지 '(미검증-날짜)'.
    async investorDaily(days) {
      const ymd = (d) => d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
      const end = new Date();
      // 실관찰(2026-11-25, 지령 007): FID_INPUT_DATE_1을 기간 시작일로 주면 그 날짜가
      // '조회 기준일'로 해석돼 그 이전 거래일까지만 내려왔다(최신 11-13 문제).
      // 이 TR은 기준일에서 과거로 내려주는 형태 — 두 날짜 모두 '오늘'로 준다.
      const j = await call('GET', '/uapi/domestic-stock/v1/quotations/inquire-investor-daily-by-market', 'FHPTJ04040000', {
        FID_COND_MRKT_DIV_CODE: 'U', FID_INPUT_ISCD: '0001',
        FID_INPUT_DATE_1: ymd(end), FID_INPUT_DATE_2: ymd(end),
        FID_INPUT_ISCD_1: 'KSP', FID_INPUT_ISCD_2: '0001',
      });
      if (j.rt_cd !== '0') throw new Error('투자자 동향 조회 실패 ' + (j.msg1 || '').trim());
      const rows = (j.output || j.output1 || []).filter((x) => x.stck_bsop_date).map((x) => ({
        date: `${x.stck_bsop_date.slice(0, 4)}-${x.stck_bsop_date.slice(4, 6)}-${x.stck_bsop_date.slice(6, 8)}`,
        foreignNet: +(x.frgn_ntby_tr_pbmn != null ? x.frgn_ntby_tr_pbmn : x.frgn_ntby_qty), // 필드명 실관찰 확인 항목
        // 실관찰(지령 006)용: 실제 응답에서 어느 필드가 쓰였는지 표식(값 아님)
        field: x.frgn_ntby_tr_pbmn != null ? 'frgn_ntby_tr_pbmn' : (x.frgn_ntby_qty != null ? 'frgn_ntby_qty' : 'none'),
      }));
      // 최신 먼저로 정렬 + 요청 일수만큼만(1차 실관찰에서 300행이 통째로 내려왔음)
      rows.sort((a, b) => b.date.localeCompare(a.date));
      return rows.slice(0, days || 10);
    },

    // 시장별 투자자 — 기준일 지정 변형(지령 021 B1: 과거치 가능 범위 시험 — 군주 승인, 조회 전용).
    // 이 TR은 기준일에서 과거로 내려주는 형태(실관찰) — 기준일을 과거로 주면 그 이전 구간이 나오는지 시험.
    async investorDailyAt(baseYmd, days) {
      const j = await call('GET', '/uapi/domestic-stock/v1/quotations/inquire-investor-daily-by-market', 'FHPTJ04040000', {
        FID_COND_MRKT_DIV_CODE: 'U', FID_INPUT_ISCD: '0001',
        FID_INPUT_DATE_1: baseYmd, FID_INPUT_DATE_2: baseYmd,
        FID_INPUT_ISCD_1: 'KSP', FID_INPUT_ISCD_2: '0001',
      });
      if (j.rt_cd !== '0') throw new Error('투자자 과거치 조회 실패 ' + (j.msg1 || '').trim());
      const rows = (j.output || j.output1 || []).filter((x) => x.stck_bsop_date).map((x) => ({
        date: `${x.stck_bsop_date.slice(0, 4)}-${x.stck_bsop_date.slice(4, 6)}-${x.stck_bsop_date.slice(6, 8)}`,
        foreignNet: +(x.frgn_ntby_tr_pbmn != null ? x.frgn_ntby_tr_pbmn : x.frgn_ntby_qty),
      }));
      rows.sort((a, b) => b.date.localeCompare(a.date));
      return rows.slice(0, days || 300);
    },

    // 해외지수 일봉(지령 038 A — 신호 3 SOX 대체 소스 후보. Stooq 봇 차단 대응).
    // TR FHKST03030100('해외주식 종목/지수/환율기간별시세') · FID_COND_MRKT_DIV_CODE 'N'(지수)
    // — **(미검증-실응답)**: TR id·필드명·지수 코드('SOX')가 실응답으로 확인되지 않았다.
    // 실관찰은 군주 PC(키 필요, verify-035 실행이 겸한다). 실패·형식 불일치는 호출자가 결측 처리.
    async overseasIndexDaily(indexCode, days) {
      const ymd = (d) => d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
      const end = new Date();
      const start = new Date(Date.now() - (days || 30) * 864e5);
      const j = await call('GET', '/uapi/overseas-price/v1/quotations/inquire-daily-chartprice', 'FHKST03030100', {
        FID_COND_MRKT_DIV_CODE: 'N', FID_INPUT_ISCD: indexCode,
        FID_INPUT_DATE_1: ymd(start), FID_INPUT_DATE_2: ymd(end), FID_PERIOD_DIV_CODE: 'D',
      });
      if (j.rt_cd !== '0') throw new Error('해외지수 일봉 조회 실패 ' + (j.msg1 || '').trim());
      const rows = (j.output2 || []).filter((x) => x.stck_bsop_date).map((x) => ({
        date: `${x.stck_bsop_date.slice(0, 4)}-${x.stck_bsop_date.slice(4, 6)}-${x.stck_bsop_date.slice(6, 8)}`,
        close: +(x.ovrs_nmix_prpr != null ? x.ovrs_nmix_prpr : x.stck_clpr),
        source: 'kis_overseas(미검증-실응답)',
      })).filter((x) => Number.isFinite(x.close));
      rows.sort((a, b) => a.date.localeCompare(b.date)); // 과거→최신
      return rows;
    },

    // 종목별 투자자 매매동향(일별) — 법정 종목 수급(지령 017 단계 2).
    // TR FHKST01010900('주식현재가 투자자') — **실관찰 확인됨**(2026-12-01 실응답: rt_cd 0,
    // frgn_ntby_qty·orgn_ntby_qty 수신 — 지령 021 A3, 태그 해제. field 표식은 관찰 기록용 유지).
    async investorByStock(code, days) {
      const j = await call('GET', '/uapi/domestic-stock/v1/quotations/inquire-investor', 'FHKST01010900', {
        FID_COND_MRKT_DIV_CODE: 'J', FID_INPUT_ISCD: code,
      });
      if (j.rt_cd !== '0') throw new Error('종목 투자자 조회 실패 ' + (j.msg1 || '').trim());
      const rows = (j.output || []).filter((x) => x.stck_bsop_date).map((x) => ({
        date: `${x.stck_bsop_date.slice(0, 4)}-${x.stck_bsop_date.slice(4, 6)}-${x.stck_bsop_date.slice(6, 8)}`,
        foreign: +x.frgn_ntby_qty, // 외국인 순매수량(주)
        organ: +x.orgn_ntby_qty, // 기관 순매수량(주)
        person: x.prsn_ntby_qty != null ? +x.prsn_ntby_qty : null,
        // 실관찰용 표식(investorDaily 관례): 실제 응답에 어느 필드가 있었는지 — 값 아님
        field: x.frgn_ntby_qty != null ? 'frgn_ntby_qty' : 'none',
      }));
      rows.sort((a, b) => b.date.localeCompare(a.date)); // 최신 먼저
      return rows.slice(0, days || 10);
    },

    // 잔고
    async balance() {
      const j = await call('GET', '/uapi/domestic-stock/v1/trading/inquire-balance', tr.bal, {
        CANO, ACNT_PRDT_CD: PRDT, AFHR_FLPR_YN: 'N', OFL_YN: '', INQR_DVSN: '02', UNPR_DVSN: '01',
        FUND_STTL_ICLD_YN: 'N', FNCG_AMT_AUTO_RDPT_YN: 'N', PRCS_DVSN: '00', CTX_AREA_FK100: '', CTX_AREA_NK100: '',
      });
      const o2 = (j.output2 || [])[0] || {};
      return {
        rt: j.rt_cd, msg: (j.msg1 || '').trim(),
        holdings: (j.output1 || []).filter((x) => +x.hldg_qty > 0).map((x) => ({
          name: x.prdt_name, code: x.pdno, qty: +x.hldg_qty, avg: +x.pchs_avg_pric,
          price: +x.prpr, pnl: +x.evlu_pfls_amt, pnlPct: +x.evlu_pfls_rt,
        })),
        cash: +o2.dnca_tot_amt, cashD2: +o2.prvs_rcdl_excc_amt, total: +o2.tot_evlu_amt,
      };
    },

    // 지정가 주문(ORD_DVSN 00). 검사(한도·화이트리스트 등)는 게이트(TSK-005) 소관 —
    // 어댑터는 전송만. 실전은 비활성(TSK-012 전).
    async order(side, code, qty, price) {
      assertOrderEnabled();
      const j = await call('POST', '/uapi/domestic-stock/v1/trading/order-cash', tr[side], {
        CANO, ACNT_PRDT_CD: PRDT, PDNO: code, ORD_DVSN: '00', ORD_QTY: String(qty), ORD_UNPR: String(price),
      });
      return { rt: j.rt_cd, msg: (j.msg1 || '').trim(), orgno: j.output && j.output.KRX_FWDG_ORD_ORGNO, odno: j.output && j.output.ODNO };
    },

    // 정정(01)
    async modify(orgno, odno, qty, newPrice) {
      assertOrderEnabled();
      const j = await call('POST', '/uapi/domestic-stock/v1/trading/order-rvsecncl', tr.rvse, {
        CANO, ACNT_PRDT_CD: PRDT, KRX_FWDG_ORD_ORGNO: orgno, ORGN_ODNO: odno, ORD_DVSN: '00',
        RVSE_CNCL_DVSN_CD: '01', ORD_QTY: String(qty), ORD_UNPR: String(newPrice), QTY_ALL_ORD_YN: 'Y',
      });
      return { rt: j.rt_cd, msg: (j.msg1 || '').trim(), orgno: j.output && j.output.KRX_FWDG_ORD_ORGNO, odno: j.output && j.output.ODNO };
    },

    // 취소(02)
    async cancel(orgno, odno, qty) {
      assertOrderEnabled();
      const j = await call('POST', '/uapi/domestic-stock/v1/trading/order-rvsecncl', tr.rvse, {
        CANO, ACNT_PRDT_CD: PRDT, KRX_FWDG_ORD_ORGNO: orgno, ORGN_ODNO: odno, ORD_DVSN: '00',
        RVSE_CNCL_DVSN_CD: '02', ORD_QTY: String(qty), ORD_UNPR: '0', QTY_ALL_ORD_YN: 'Y',
      });
      return { rt: j.rt_cd, msg: (j.msg1 || '').trim(), odno: j.output && j.output.ODNO };
    },

    // 일별 체결조회
    async fills(dateYYYYMMDD) {
      const d = dateYYYYMMDD;
      const j = await call('GET', '/uapi/domestic-stock/v1/trading/inquire-daily-ccld', tr.ccld, {
        CANO, ACNT_PRDT_CD: PRDT, INQR_STRT_DT: d, INQR_END_DT: d, SLL_BUY_DVSN_CD: '00', INQR_DVSN: '00',
        PDNO: '', CCLD_DVSN: '00', ORD_GNO_BRNO: '', ODNO: '', INQR_DVSN_3: '00', INQR_DVSN_1: '',
        CTX_AREA_FK100: '', CTX_AREA_NK100: '',
      });
      return {
        rt: j.rt_cd, msg: (j.msg1 || '').trim(),
        rows: (j.output1 || []).map((x) => ({
          orgno: x.ord_gno_brno, odno: x.odno, orgOdno: x.orgn_odno, side: x.sll_buy_dvsn_cd_name,
          name: x.prdt_name,
          symbol: x.pdno || null, // 종목코드(출사표 003 — 회군 감지 매칭용, 없으면 null)
          ordQty: +x.ord_qty, ordPrice: +x.ord_unpr, filled: +x.tot_ccld_qty,
          avgFill: +x.avg_prvs, remain: +x.rmn_qty, cancelled: x.cncl_yn, time: x.ord_tmd,
        })),
      };
    },
  };

  return api;
}

module.exports = { make, roundTick };
