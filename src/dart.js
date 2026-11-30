'use strict';

// 장송용 DART 전자공시 수집 (TSK-029 본설계 — 지령 017 단계 1)
//
// 한 줄 요약: 관심·보유·후보 종목의 최근 공시(공급계약·증자/사채·보호예수·실적)를
// DART OpenAPI에서 하루 1회 수집해, 장송(공시·뉴스 책사)의 '정보 없음'을 줄이고
// 서서(숨은 매도 물량 견습)의 CB·보호예수 입력을 자동으로 채운다.
//
// 경계:
//  - API 키는 군주가 발급·등록(dataDir/dart_key.enc — DPAPI, 또는 opts.dartApiKey 주입).
//    키가 없으면 수집을 조용히 생략한다(skipped — 장송·서서는 기존 '정보 없음' 유지).
//  - 조회 전용(공시 열람) — 주문·계좌와 무관. 외부 의존성 0(zip 해제도 내장 zlib).
//  - 수집 실패 시 기존 수집분을 덮어쓰지 않는다(보존).

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const zlib = require('node:zlib');

const state = require('./state');
const paths = require('./paths');
const secret = require('./secret');
const { kstParts } = require('./kst');

const DART_BASE = 'https://opendart.fss.or.kr';
const DEFAULT_DAYS = 14; // 최근 2주 공시

function httpGet(url) {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('http:') ? http : https;
    const req = mod.get(url, { timeout: 15000 }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`DART HTTP ${res.statusCode}`)); // URL(키 포함) 미포함 — 상태만
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('error', (e) => reject(new Error(`DART 응답 오류: ${e.code || e.message}`)));
      res.on('end', () => resolve(Buffer.concat(chunks)));
    });
    req.on('error', (e) => reject(new Error(`DART 연결 실패: ${e.code || '오류'}`))); // 키 포함 URL이 실리지 않게 코드만
    req.on('timeout', () => { req.destroy(); reject(new Error('DART 조회 시간 초과')); });
  });
}

// API 키: 주입 > DPAPI 파일(dataDir/dart_key.enc — 군주가 등록). 없으면 null.
function apiKey(opts) {
  if (opts && opts.dartApiKey) return opts.dartApiKey;
  try {
    const p = path.join(paths.resolveDataDir(opts), 'dart_key.enc');
    if (!fs.existsSync(p)) return null;
    return secret.decryptFile(p).trim();
  } catch (e) {
    return null;
  }
}

// 최소 zip 해제(단일 파일, 사이즈 명시형) — DART corpCode.xml 응답 전용.
// 로컬 파일 헤더(0x04034b50)에서 압축 방식·크기·이름 길이를 읽어 deflate 해제.
function parseZipSingle(buf) {
  if (buf.length < 30 || buf.readUInt32LE(0) !== 0x04034b50) throw new Error('zip 형식 아님');
  const flags = buf.readUInt16LE(6);
  if (flags & 0x8) throw new Error('zip data descriptor 형식(크기 미명시) — 미지원'); // 엉뚱한 zlib 오류 방지
  const method = buf.readUInt16LE(8);
  const compSize = buf.readUInt32LE(18);
  const nameLen = buf.readUInt16LE(26);
  const extraLen = buf.readUInt16LE(28);
  const start = 30 + nameLen + extraLen;
  const data = buf.slice(start, start + compSize);
  if (method === 0) return data.toString('utf8'); // stored
  if (method === 8) return zlib.inflateRawSync(data, { maxOutputLength: 64 << 20 }).toString('utf8'); // 압축 폭탄 상한 64MB
  throw new Error(`지원하지 않는 zip 압축 방식: ${method}`);
}

// CORPCODE.xml → {종목코드(6자리): corp_code(8자리)} — 상장사만(stock_code 공백 제외)
function corpCodeMap(xml) {
  const map = {};
  const re = /<list>[\s\S]*?<corp_code>(\d{8})<\/corp_code>[\s\S]*?<stock_code>\s*(\d{6})?\s*<\/stock_code>[\s\S]*?<\/list>/g;
  let m;
  while ((m = re.exec(xml)) !== null) {
    if (m[2]) map[m[2]] = m[1];
  }
  return map;
}

// 종목코드→corp_code 매핑 로드(파일 캐시 — 상장사 목록은 거의 안 변해 재다운로드 불필요)
async function loadCorpCodes(opts) {
  const dir = path.join(paths.resolveDataDir(opts), 'dart');
  const cacheFile = path.join(dir, 'corp_codes.json');
  if (!(opts && opts.forceRefresh) && fs.existsSync(cacheFile)) {
    try { return JSON.parse(fs.readFileSync(cacheFile, 'utf8')); } catch (e) { /* 깨진 캐시 — 재다운로드 */ }
  }
  const key = apiKey(opts);
  if (!key) throw new Error('DART 키 없음');
  const base = opts.dartBase || DART_BASE;
  const buf = await httpGet(`${base}/api/corpCode.xml?crtfc_key=${encodeURIComponent(key)}`);
  const map = corpCodeMap(parseZipSingle(buf));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(cacheFile, JSON.stringify(map), 'utf8');
  return map;
}

// 공시 제목 → 분류(장송·서서가 쓰는 4종 + 기타)
function classify(reportNm) {
  const s = String(reportNm || '');
  if (/공급계약/.test(s)) return 'supply_contract';
  if (/유상증자|무상증자|전환사채|신주인수권|교환사채/.test(s)) return 'capital_change';
  if (/의무보유|보호예수/.test(s)) return 'lockup';
  if (/영업\(잠정\)실적|잠정실적|분기보고서|반기보고서|사업보고서/.test(s)) return 'earnings';
  return 'other';
}

// 일일 수집: 종목 목록의 최근 공시 → state 'dart_disclosures' {date, items, fetched_at}.
// 당일 1회 멱등(cached). 키 없으면 skipped. 실패 시 기존 수집분 보존(ok:false).
async function collectDaily(stockCodes, opts) {
  const { date } = kstParts(opts.now || new Date()); // KST 날짜(UTC 변환으로 하루 밀림 방지)
  const prev = state.read('dart_disclosures', opts);
  if (prev && prev.date === date) return { ok: true, cached: true, items: prev.items };
  const key = apiKey(opts);
  if (!key) return { ok: false, skipped: 'no_key', items: [] };
  const base = opts.dartBase || DART_BASE;
  const days = opts.dartDays || DEFAULT_DAYS;
  try {
    let map = await loadCorpCodes(opts);
    const codes = [...new Set(stockCodes || [])];
    // 미매핑 종목(신규 상장 등)이 있으면 corp_code를 1회 재다운로드 — 캐시가 낡아 영구 누락되는 것 방지
    if (codes.some((c) => !map[c])) {
      try { map = await loadCorpCodes(Object.assign({}, opts, { forceRefresh: true })); } catch (e) { /* 기존 맵 유지 */ }
    }
    const endDe = date.replace(/-/g, '');
    const bgnDe = kstParts(new Date(new Date(opts.now || Date.now()).getTime() - days * 864e5)).date.replace(/-/g, '');
    const items = [];
    const unmapped = [];
    for (const code of codes) {
      const corp = map[code];
      if (!corp) { unmapped.push(code); continue; } // 재다운로드 후에도 없음(비상장·오타) — 결과에 기록
      const buf = await httpGet(`${base}/api/list.json?crtfc_key=${encodeURIComponent(key)}&corp_code=${corp}&bgn_de=${bgnDe}&end_de=${endDe}&page_count=100`);
      let j;
      try { j = JSON.parse(buf.toString('utf8')); } catch (e) {
        throw new Error('DART 응답 JSON 파싱 실패'); // 성공 도장 금지 — 전체 중단·기존 보존
      }
      // '000' 정상·'013' 공시 없음(정상). 그 외(미등록 키 '010'·한도 초과 '020' 등)는 실패 —
      // 조용히 넘기면 "빈 수집"이 매일 성공으로 찍혀 재시도·경고가 영영 안 된다(군사 지적).
      if (j.status === '013') continue;
      if (j.status !== '000' || !Array.isArray(j.list)) throw new Error(`DART status ${j.status || '?'} — 수집 중단(키·한도 확인)`);
      for (const r of j.list) {
        items.push({ stock: code, kind: classify(r.report_nm), title: r.report_nm, date: r.rcept_dt, rcept_no: r.rcept_no });
      }
    }
    state.write('dart_disclosures', { date, items, unmapped, fetched_at: new Date(opts.now || Date.now()).toISOString() }, opts);
    return { ok: true, cached: false, items, unmapped };
  } catch (e) {
    return { ok: false, error: e.message, items: [] }; // 기존 수집분 보존 — 덮어쓰지 않음(e.message에 키·URL 없음)
  }
}

// 종목의 당일 수집 공시(없으면 빈 배열 — 수집 자체가 없으면 역시 빈 배열)
function disclosuresFor(stock, opts) {
  const d = state.read('dart_disclosures', opts);
  if (!d || !Array.isArray(d.items)) return [];
  return d.items.filter((i) => i.stock === stock);
}

// 서서(숨은 매도 물량) 입력 플래그 — 수집이 없으면 null('확인 필요' 유지), 있으면 공시 기반 판정
function supplyFlags(stock, opts) {
  const d = state.read('dart_disclosures', opts);
  if (!d || !Array.isArray(d.items)) return null;
  const mine = d.items.filter((i) => i.stock === stock);
  return {
    cbOverhang: mine.some((i) => i.kind === 'capital_change'),
    lockupRelease: mine.some((i) => i.kind === 'lockup'),
  };
}

module.exports = { collectDaily, loadCorpCodes, disclosuresFor, supplyFlags, classify, parseZipSingle, corpCodeMap, apiKey };
