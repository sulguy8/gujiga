'use strict';

// 미국장 수집 — 신호 2(VIX)·3(SOX) 입력 자체 수집 (지령 035 A, Aside 졸업 준비)
//
// 한 줄 요약: Aside 웹 검색이 주던 VIX·SOX를 gujiga가 직접 받아온다 —
// VIX는 FRED(미 연준 공개 API, 키 등록됨), SOX는 Stooq(무료 일봉 CSV).
//
// 경계(ARC-008 유지):
//  - 웹 검색(overnight) 값이 이미 있으면 개입하지 않는다(기존 출처 우선 — 빈 곳만 채움).
//  - 실패하면 결측 그대로(보수 꺼짐) — 다른 출처로 메우지 않는다.
//  - 재시도 상한: 같은 날짜에 MAX_ATTEMPTS(기본 2)번 실패하면 그날은 더 시도하지 않는다
//    (외부 서버를 틱마다 두드리지 않기 위함). 성공값은 날짜별 캐시(1회 수집).
//  - 키·URL은 오류 메시지에 싣지 않는다.

const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');
const http = require('node:http');

const paths = require('./paths');
const fred = require('./fred');

const MAX_ATTEMPTS = 2;

function cachePath(dataDir, date) {
  return path.join(dataDir, 'market_cache', `us_${date}.json`);
}
function attemptsPath(dataDir, date) {
  return path.join(dataDir, 'market_cache', `us_${date}.attempts.json`);
}

function getText(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch (e) { return reject(new Error('주소 형식 오류')); }
    const mod = u.protocol === 'http:' ? http : https;
    const req = mod.get(u, { timeout: timeoutMs || 10000 }, (res) => {
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`HTTP ${res.statusCode}`)); }
      let b = '';
      res.on('data', (c) => (b += c));
      res.on('end', () => resolve(b));
    });
    req.on('error', (e) => reject(new Error(`연결 실패: ${e.code || '오류'}`)));
    req.on('timeout', () => { req.destroy(); reject(new Error('시간 초과')); });
  });
}

// Stooq 일봉 CSV 파싱: "Date,Open,High,Low,Close,Volume" 헤더 + 행들(과거→최신).
function parseStooqCsv(text) {
  const lines = String(text).trim().split('\n');
  if (lines.length < 2 || !/^date,open,high,low,close/i.test(lines[0])) return [];
  const out = [];
  for (const line of lines.slice(1)) {
    const c = line.split(',');
    if (c.length < 5) continue;
    const close = parseFloat(c[4]);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(c[0]) || !Number.isFinite(close)) continue;
    out.push({ date: c[0], close });
  }
  return out;
}

// SOX 일봉(Stooq ^sox) → { close, recent3_low, asof }.
// recent3_low = '당일(최신) 종가를 제외한' 직전 3개 종가의 최솟값 — 기존 창과 동일 정의
// (reentry_record.sox_recent3_low는 어제 아침까지의 3일 종가 창: 판정 시점의 당일 값은
// 창에 없고, judge가 종가 > 창 최저로 '반등'을 본다. 군사 지적 035 심각 3 — 당일 포함으로
// 섞으면 웹이 주는 날과 Stooq가 주는 날의 신호 3 정의가 달라진다). 저가 아님(종가 창).
async function fetchSox(opts) {
  const base = (opts && opts.stooqBase) || 'https://stooq.com';
  const text = await getText(`${base}/q/d/l/?s=%5Esox&i=d`, opts && opts.usTimeoutMs);
  const bars = parseStooqCsv(text);
  if (bars.length < 4) throw new Error(`SOX CSV ${bars.length}건(4건 미만)`);
  const last = bars[bars.length - 1];
  const prev3 = bars.slice(-4, -1);
  return {
    close: last.close,
    recent3_low: Math.min(...prev3.map((b) => b.close)),
    asof: last.date,
  };
}

// VIX 최신 종가 — FRED VIXCLS(키 없으면 null). 최근 3주 구간만 요청(한도 아낌).
// saveAs는 반드시 'VIX_RECENT' — 백테스트 캐시(history/VIX.json, 2021~)는 collectSeries가
// '통째 덮어쓰기'라 같은 파일명을 쓰면 3주 구간으로 축소 파괴된다(군사 지적 035 심각 1).
async function fetchVix(date, opts) {
  const from = new Date(`${date}T00:00:00`);
  from.setDate(from.getDate() - 21);
  const fromStr = `${from.getFullYear()}-${String(from.getMonth() + 1).padStart(2, '0')}-${String(from.getDate()).padStart(2, '0')}`;
  const r = await fred.collectSeries(Object.assign({}, opts, { series: 'VIXCLS', saveAs: 'VIX_RECENT', from: fromStr, to: date }));
  if (!r.ok || r.points.length === 0) return null; // 키 없음·실패 — 결측 유지
  const last = r.points[r.points.length - 1];
  return { value: last.value, asof: last.date };
}

// 날짜별 수집(성공분 캐시·빈 부분만 재시도) + 실패 재시도 상한.
// 반환: { vix, sox, cached?, skipped?, attempts? } (vix·sox는 각각 null 가능).
async function collectUs(date, opts) {
  opts = opts || {};
  const dataDir = paths.resolveDataDir(opts);
  const cp = cachePath(dataDir, date);
  let cached = null;
  if (fs.existsSync(cp)) {
    try { cached = JSON.parse(fs.readFileSync(cp, 'utf8')); } catch (e) { /* 손상 — 재수집 */ }
  }
  if (cached && cached.vix != null && cached.sox != null) return Object.assign({}, cached, { cached: true });

  const ap = attemptsPath(dataDir, date);
  let attempts = 0;
  if (fs.existsSync(ap)) {
    try { attempts = JSON.parse(fs.readFileSync(ap, 'utf8')).attempts || 0; } catch (e) { /* 0으로 */ }
  }
  const maxA = opts.usMaxAttempts || MAX_ATTEMPTS;
  if (attempts >= maxA) {
    return Object.assign({ vix: null, sox: null }, cached || {}, { skipped: 'attempt_cap' });
  }

  // 빈 부분만 수집(부분 성공 캐시는 유지)
  const [vix, sox] = await Promise.all([
    cached && cached.vix != null ? Promise.resolve(cached.vix) : fetchVix(date, opts).catch(() => null),
    cached && cached.sox != null ? Promise.resolve(cached.sox) : fetchSox(opts).catch(() => null),
  ]);

  fs.mkdirSync(path.dirname(cp), { recursive: true });
  if (vix != null || sox != null) {
    fs.writeFileSync(cp, JSON.stringify({ vix, sox, collected_at: new Date().toISOString() }), 'utf8');
  }
  if (vix == null || sox == null) {
    // 일부·전부 실패 — 시도 횟수를 올리고 결측 유지(보수). 상한 전까지 빈 부분만 재시도.
    fs.writeFileSync(ap, JSON.stringify({ attempts: attempts + 1, last_at: new Date().toISOString() }), 'utf8');
  }
  return { vix, sox, attempts: vix == null || sox == null ? attempts + 1 : attempts };
}

module.exports = { collectUs, fetchSox, fetchVix, parseStooqCsv };
