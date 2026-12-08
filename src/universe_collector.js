'use strict';

// 코스닥·코스피 중소형 일봉 수집기 (지령 026 A1)
//
// 한 줄 요약: 네이버 공개 시세 API로 종목 목록(시가총액 포함)과 일봉(2021~현재)을 받아
// <운영 데이터>\history\univ\ 에 기존 캐시 형식({date,open,high,low,close,vol,source})으로 저장한다.
//
// 출처·한계(대리 표시 — 보고 명기):
//  - 출처 naver_sise(fchart siseJson): 통합 시세라 NXT(대체거래소) 거래 포함 가능 —
//    KRX 공식 종가와 수원 단위 차이 가능(백테스트용, 판정용 아님).
//  - 목록은 '현재 상장' 종목만 — 상장폐지 종목이 빠져 생존 편향이 잔존한다(완전 해소는
//    KRX 정보데이터시스템 필요). 신규 상장은 첫 봉 날짜로 표시(newly_listed).
//  - 스팩·우선주·ETN·리츠는 이름 규칙으로 제외(투자 유니버스 아님).
//
// 조회 전용(주문 0). 네트워크는 공급자 주입(fetchText) — 테스트는 가짜 공급자.

const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');
const paths = require('./paths');

const PACE_MS = 250; // 네이버 예의상 호출 간격

function defaultFetchText(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { timeout: 10000, headers: { 'User-Agent': 'Mozilla/5.0' } }, (res) => {
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`HTTP ${res.statusCode}`)); }
      let b = '';
      res.on('data', (c) => (b += c));
      res.on('end', () => resolve(b));
    });
    req.on('timeout', () => { req.destroy(new Error('timeout')); });
    req.on('error', reject);
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function excludedName(name) {
  if (/스팩/.test(name)) return true; // SPAC
  if (/(^|\s)ETN/.test(name)) return true;
  if (/리츠$/.test(name)) return true;
  if (/우$|우B$|우C$|\d우/.test(name)) return true; // 우선주
  return false;
}

// 시총 목록(시총 내림차순 페이지) — market: 'KOSDAQ' | 'KOSPI'
async function listStocks(market, opts) {
  const fetchText = (opts && opts.fetchText) || defaultFetchText;
  const out = [];
  for (let page = 1; page <= 40; page++) {
    const url = `https://m.stock.naver.com/api/stocks/marketValue/${market}?page=${page}&pageSize=100`;
    const j = JSON.parse(await fetchText(url));
    const rows = j.stocks || [];
    if (rows.length === 0) break;
    for (const s of rows) {
      if (s.stockEndType !== 'stock') continue; // ETF 등 제외
      if (excludedName(s.stockName || '')) continue;
      const cap = Number(String(s.marketValue || '').replace(/,/g, '')); // 억원
      if (!Number.isFinite(cap) || cap <= 0) continue;
      out.push({ code: s.itemCode, name: s.stockName, market, capEokwon: cap });
    }
    if (rows.length < 100) break;
    await sleep((opts && opts.paceMs != null) ? opts.paceMs : PACE_MS);
  }
  return out; // 시총 내림차순
}

// 장중 미완성 봉 차단(군사 검토 12/8): KST 15:30 전에 수집하면 '오늘' 봉은 장중 스냅샷이라
// 종가가 아니다 — 재현 불가한 백테스트 숫자의 원인. 15:30 전엔 오늘 날짜 봉을 버린다.
function completeBarCutoff(now) {
  const kst = new Date((now || new Date()).getTime() + 9 * 3600e3);
  const today = kst.toISOString().slice(0, 10);
  const minutes = kst.getUTCHours() * 60 + kst.getUTCMinutes();
  return minutes < 15 * 60 + 30 ? today : null; // 반환값 날짜의 봉은 제외
}

// 일봉(siseJson) — 반환 오름차순 [{date,open,high,low,close,vol,source}]
async function fetchDailyBars(code, from, to, opts) {
  const fetchText = (opts && opts.fetchText) || defaultFetchText;
  const s = from.replace(/-/g, ''), e = to.replace(/-/g, '');
  const url = `https://fchart.stock.naver.com/siseJson.naver?symbol=${code}&requestType=1&startTime=${s}&endTime=${e}&timeframe=day`;
  const text = await fetchText(url);
  const bars = [];
  const re = /\["(\d{8})",\s*([\d.]+),\s*([\d.]+),\s*([\d.]+),\s*([\d.]+),\s*(\d+)/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const d = m[1];
    bars.push({
      date: `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`,
      open: +m[2], high: +m[3], low: +m[4], close: +m[5], vol: +m[6],
      source: 'naver_sise',
    });
  }
  const cutoff = (opts && opts.dropIncompleteDate !== undefined) ? opts.dropIncompleteDate : completeBarCutoff(opts && opts.now);
  return cutoff ? bars.filter((b) => b.date !== cutoff) : bars;
}

// krx 캐시 뒤(>마지막 krx 날짜)만 naver 수집분으로 잇는다 — krx_official 캐시 불오염(지령 026 A2).
function mergeWithKrx(krxBars, navJ) {
  if (!krxBars) return null;
  if (!navJ) return { bars: krxBars, merged: 0 };
  const lastKrx = krxBars[krxBars.length - 1].date;
  const extra = navJ.bars.filter((b) => b.date > lastKrx);
  return { bars: krxBars.concat(extra), merged: extra.length };
}

// 유니버스 선정: 코스닥 시총 하위 절반에서 n개(시총 낮은 쪽부터 균등 표집),
// 코스피는 상위 100 제외한 중·소형에서 n개. 동전주(시총 300억 미만)는 제외(관리·유동성 위험).
function pickUniverse(kosdaqList, kospiList, cfg) {
  const c = Object.assign({ kosdaqN: 300, kospiN: 150, minCapEokwon: 300 }, cfg || {});
  const pickEven = (arr, n) => {
    if (arr.length <= n) return arr.slice();
    const out = [];
    for (let i = 0; i < n; i++) out.push(arr[Math.floor((i * arr.length) / n)]);
    return out;
  };
  const kosdaqAsc = kosdaqList.filter((x) => x.capEokwon >= c.minCapEokwon).sort((a, b) => a.capEokwon - b.capEokwon);
  const bottomHalf = kosdaqAsc.slice(0, Math.ceil(kosdaqAsc.length / 2));
  const kosdaq = pickEven(bottomHalf, c.kosdaqN);
  const kospiSorted = kospiList.filter((x) => x.capEokwon >= c.minCapEokwon).sort((a, b) => b.capEokwon - a.capEokwon);
  const midSmall = kospiSorted.slice(100); // 대형 100 제외
  const kospi = pickEven(midSmall.sort((a, b) => a.capEokwon - b.capEokwon), c.kospiN);
  return { kosdaq, kospi };
}

function univDir(opts) { return path.join(paths.resolveDataDir(opts), 'history', 'univ'); }

// 전체 수집. opts: {dataDir, from, to, fetchText, paceMs, kosdaqN, kospiN, extraSymbols:[{code,name,market}]}
async function collectUniverse(opts) {
  opts = opts || {};
  const from = opts.from || '2021-01-01';
  const to = opts.to || new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
  const dir = univDir(opts);
  fs.mkdirSync(dir, { recursive: true });

  const kosdaqList = await listStocks('KOSDAQ', opts);
  const kospiList = await listStocks('KOSPI', opts);
  const picked = pickUniverse(kosdaqList, kospiList, opts);
  const targets = [...picked.kosdaq, ...picked.kospi, ...(opts.extraSymbols || [])];

  const items = [];
  let fetched = 0, skipped = 0, failed = 0;
  for (const t of targets) {
    const f = path.join(dir, `${t.code}.json`);
    if (fs.existsSync(f) && !opts.refresh) { // 이어받기(재실행 시 기존 파일 건너뜀)
      try {
        const j = JSON.parse(fs.readFileSync(f, 'utf8'));
        items.push(indexRow(j));
        skipped++;
        continue;
      } catch (e) { /* 깨진 파일 — 다시 받는다 */ }
    }
    try {
      const bars = await fetchDailyBars(t.code, from, to, opts);
      if (bars.length < 30) { failed++; await sleep((opts.paceMs != null) ? opts.paceMs : PACE_MS); continue; } // 데이터 빈약 — 제외
      const row = {
        symbol: t.code, name: t.name, market: t.market, cap_eokwon: t.capEokwon != null ? t.capEokwon : null,
        bars, source: 'naver_sise', from, to,
        newly_listed: bars[0].date > from, // 첫 봉이 구간 시작보다 늦으면 신규 상장(생존 편향 방지 표시)
        updated_at: new Date().toISOString(),
      };
      fs.writeFileSync(f, JSON.stringify(row), 'utf8');
      items.push(indexRow(row));
      fetched++;
    } catch (e) {
      failed++;
    }
    await sleep((opts.paceMs != null) ? opts.paceMs : PACE_MS);
  }

  const index = {
    collected_at: new Date().toISOString(), from, to,
    source: 'naver_sise(통합 시세 — NXT 포함 가능, 백테스트용)',
    caveat: '현재 상장 종목만 — 상장폐지 미포함(생존 편향 잔존). 신규 상장은 newly_listed 표시',
    counts: { kosdaq: picked.kosdaq.length, kospi: picked.kospi.length, fetched, skipped, failed },
    items,
  };
  fs.writeFileSync(path.join(dir, '..', 'universe.json'), JSON.stringify(index, null, 1), 'utf8');
  return index;
}

function indexRow(j) {
  return {
    code: j.symbol, name: j.name, market: j.market, cap_eokwon: j.cap_eokwon,
    first_bar: j.bars[0].date, last_bar: j.bars[j.bars.length - 1].date, bars: j.bars.length,
    newly_listed: j.newly_listed === true,
  };
}

function loadUniverse(opts) {
  const idxFile = path.join(paths.resolveDataDir(opts), 'history', 'universe.json');
  if (!fs.existsSync(idxFile)) return null;
  return JSON.parse(fs.readFileSync(idxFile, 'utf8'));
}

function loadUnivBars(code, opts) {
  const f = path.join(univDir(opts), `${code}.json`);
  if (!fs.existsSync(f)) return null;
  return JSON.parse(fs.readFileSync(f, 'utf8'));
}

module.exports = { listStocks, fetchDailyBars, pickUniverse, collectUniverse, loadUniverse, loadUnivBars, excludedName, mergeWithKrx, completeBarCutoff };
