'use strict';

// 지령 035 F — 신호등 재판정 대조(12/1~12/21) 검증 스크립트 (군주 1회 실행)
//
// 사용법(일반 PowerShell — Claude Code 셸은 DPAPI 복호화가 막혀 FRED 키를 못 푼다):
//   node bin\verify-035.js
//   (기간 바꾸려면: node bin\verify-035.js 2026-12-01 2026-12-21)
//
// 하는 일(조회 전용, 주문 0):
//  1) FRED VIXCLS·Stooq ^sox 과거치 수집(키는 fred_key.enc — DPAPI)
//  2) 각 거래일 아침 기준(전일 미국 마감)으로 신호 2·3을 재판정
//  3) 신호 4·6은 당시 gujiga 스냅샷 값, 신호 1·5는 사유 표기
//  4) Aside reports/<date>.json의 signals_on과 날짜별 대조표 출력
// 결과는 화면 + _campaign/reports/035-검증표.md 저장.
//
// 주의: Stooq가 봇 검증 페이지를 반환하면(12/21 개발 PC에서 관찰) SOX 열이 '차단'으로
// 표시된다 — 그 경우 보고의 '남은 위험'대로 대체 소스(KIS 해외지수 TR) 지령이 필요하다.

const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');

const fred = require('../src/fred');
const usm = require('../src/us_market');
const market = require('../src/market');

const FROM = process.argv[2] || '2026-12-01';
const TO = process.argv[3] || '2026-12-21';
const ASIDE = path.join(process.env.USERPROFILE || '', '.aside', 'u', '1', 'trading', 'reports');
const BASE_LOW = 8408.59; // 장부 기준 저점(reentry_record — spec_morning)

function get(url) {
  return new Promise((resolve, reject) => {
    https.get(url, { timeout: 20000 }, (res) => {
      let b = '';
      res.on('data', (c) => (b += c));
      res.on('end', () => resolve(b));
    }).on('error', reject).on('timeout', function () { this.destroy(); reject(new Error('시간 초과')); });
  });
}

(async () => {
  // 1) VIX(FRED) — 키 없으면 결측 표기
  const fromPad = new Date(`${FROM}T00:00:00`); fromPad.setDate(fromPad.getDate() - 14);
  const fromStr = fromPad.toISOString().slice(0, 10);
  // saveAs 'VIX_RECENT': 백테스트 캐시(history/VIX.json) 덮어쓰기 금지(군사 지적 035 심각 1)
  const vixRes = await fred.collectSeries({ from: fromStr, to: TO, saveAs: 'VIX_RECENT' });
  const vixPts = vixRes.ok ? vixRes.points : [];
  if (!vixRes.ok) console.log(`[경고] FRED VIX 수집 실패(${vixRes.skipped || vixRes.error}) — 신호 2는 '결측'으로 표시`);

  // 2) SOX(Stooq) — 봇 검증 페이지면 차단 표기
  let soxBars = [];
  try {
    const csv = await get('https://stooq.com/q/d/l/?s=%5Esox&i=d');
    soxBars = usm.parseStooqCsv(csv);
    if (soxBars.length === 0) console.log('[경고] Stooq SOX 응답이 CSV가 아님(봇 검증 차단 추정) — 신호 3은 "차단"으로 표시');
  } catch (e) {
    console.log(`[경고] Stooq 접속 실패(${e.message}) — 신호 3은 '차단'으로 표시`);
  }

  const lastBefore = (pts, d) => { let v = null; for (const p of pts) { if (p.date < d) v = p; else break; } return v; };
  const dates = fs.readdirSync(ASIDE).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f))
    .map((f) => f.slice(0, 10)).filter((d) => d >= FROM && d <= TO).sort();

  const L = [];
  L.push(`# 지령 035 F — 신호등 재판정 대조 (${FROM}~${TO}, 생성 ${new Date().toISOString().slice(0, 10)})`);
  L.push('');
  L.push('| 날짜 | 신호2 재판정(VIX) | Aside 2 | 신호3 재판정(SOX) | Aside 3 | 신호4(스냅샷) | Aside 4 | 신호6(스냅샷) | Aside 6 | 비고 |');
  L.push('|---|---|---|---|---|---|---|---|---|---|');
  let m2 = 0, m3 = 0, m4 = 0, m6 = 0, n2 = 0, n3 = 0, n4 = 0, n6 = 0;
  for (const d of dates) {
    const aside = JSON.parse(fs.readFileSync(path.join(ASIDE, `${d}.json`), 'utf8'));
    const aOn = new Set(Array.isArray(aside.signals_on) ? aside.signals_on : []);
    const snap = market.loadSnapshot(d, {});
    const gSig = (no) => { const s = snap && (snap.signals || []).find((x) => x.no === no); return s ? s.on : null; };

    // 신호 2: 전일(미국) VIX 종가 < 30
    const v = lastBefore(vixPts, d);
    const s2 = v ? v.value < 30 : null;
    // 신호 3: 당일(아침 기준 최신=전일 미국 종가)을 제외한 직전 3 종가 창 — us_market과 동일 정의
    let s3 = null;
    if (soxBars.length > 0) {
      const past = soxBars.filter((b) => b.date < d);
      if (past.length >= 4) {
        const cur = past[past.length - 1].close;
        const low3 = Math.min(...past.slice(-4, -1).map((b) => b.close));
        s3 = low3 > BASE_LOW && cur > low3;
      }
    }
    const fmt = (x) => (x == null ? '결측/차단' : x ? '켜짐' : '꺼짐');
    const cmp = (mine, no) => {
      if (mine == null) return '';
      const a = aOn.has(no);
      return mine === a ? 'O' : 'X';
    };
    const c2 = cmp(s2, 2); if (c2) { n2++; if (c2 === 'O') m2++; }
    const c3 = cmp(s3, 3); if (c3) { n3++; if (c3 === 'O') m3++; }
    const g4 = gSig(4); const c4 = g4 == null ? '' : (g4 === aOn.has(4) ? 'O' : 'X'); if (c4) { n4++; if (c4 === 'O') m4++; }
    const g6 = gSig(6); const c6 = g6 == null ? '' : (g6 === aOn.has(6) ? 'O' : 'X'); if (c6) { n6++; if (c6 === 'O') m6++; }
    L.push(`| ${d} | ${fmt(s2)}${v ? `(${v.value})` : ''} ${c2} | ${aOn.has(2) ? '켜짐' : '꺼짐'} | ${fmt(s3)} ${c3} | ${aOn.has(3) ? '켜짐' : '꺼짐'} | ${fmt(g4)} ${c4} | ${aOn.has(4) ? '켜짐' : '꺼짐'} | ${fmt(g6)} ${c6} | ${aOn.has(6) ? '켜짐' : '꺼짐'} | 신호1 Aside ${aOn.has(1) ? '켜짐' : '꺼짐'}(LLM 과거 재판정 불가)·신호5 ${aOn.has(5) ? '켜짐' : '꺼짐'}(12월 초 이벤트 파일 미등록) |`);
  }
  L.push('');
  L.push(`일치율: 신호2 ${m2}/${n2} · 신호3 ${m3}/${n3} · 신호4 ${m4}/${n4} · 신호6 ${m6}/${n6}`);
  L.push('신호 1: LLM 자체 판정은 과거 백필 불가(AI 호출 0 원칙) — 12/22부터 운영 대조. 신호 5: config/events.json에 12월 초 이벤트가 없어 과거 재판정 생략(불일치 사유: 파일 초기값이 12/18부터).');

  const out = L.join('\n');
  console.log(out);
  const f = path.join(__dirname, '..', '_campaign', 'reports', '035-검증표.md');
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, out + '\n', 'utf8');
  console.log(`\n저장: ${f}`);
})().catch((e) => { console.error(`실패: ${e.message}`); process.exit(1); });
