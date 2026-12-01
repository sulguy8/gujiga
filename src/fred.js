'use strict';

// FRED 시계열 수집 (지령 021 B1 — VIXCLS: CBOE 변동성 지수 종가)
//
// 한 줄 요약: 미 연준 세인트루이스의 공개 API(FRED)에서 VIX 과거치를 받아
// `<운영 데이터>\history\VIX.json`에 캐시한다 — 백테스트 신호 2(VIX < 30)용.
//
// 경계: 키는 군주가 발급·등록(fred_key.enc — DPAPI, 또는 opts.fredApiKey 주입).
// 키 없으면 skipped(신호 2 제외·재정규화). 조회 전용·무료 계정 한도 내(1회 수집).
// 약관: 비상업 이용 허용 — 수치는 내부 백테스트에만 쓰고 재배포하지 않는다.

const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');
const http = require('node:http');

const paths = require('./paths');
const secret = require('./secret');

function apiKey(opts) {
  if (opts && opts.fredApiKey) return opts.fredApiKey;
  try {
    const p = path.join(paths.resolveDataDir(opts), 'fred_key.enc');
    if (!fs.existsSync(p)) return null;
    return secret.decryptFile(p).trim();
  } catch (e) {
    return null;
  }
}

function getJson(url) {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('http:') ? http : https;
    const req = mod.get(url, { timeout: 20000 }, (res) => {
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`FRED HTTP ${res.statusCode}`)); }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (e) { reject(new Error('FRED 응답 파싱 실패')); }
      });
    });
    req.on('error', (e) => reject(new Error(`FRED 연결 실패: ${e.code || '오류'}`)));
    req.on('timeout', () => { req.destroy(); reject(new Error('FRED 조회 시간 초과')); });
  });
}

// 시계열 수집·캐시. opts: {dataDir, fredApiKey?, fredBase?, from, to, series(기본 VIXCLS)}
// 캐시 파일: history/<저장명>.json { series, points: [{date, value}], ... }
async function collectSeries(opts) {
  const series = (opts && opts.series) || 'VIXCLS';
  const saveAs = (opts && opts.saveAs) || (series === 'VIXCLS' ? 'VIX' : series);
  const key = apiKey(opts);
  if (!key) return { ok: false, skipped: 'no_key', points: [] };
  const base = (opts && opts.fredBase) || 'https://api.stlouisfed.org';
  const from = opts.from || '2021-01-01';
  const to = opts.to || new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
  try {
    const j = await getJson(`${base}/fred/series/observations?series_id=${encodeURIComponent(series)}&api_key=${encodeURIComponent(key)}&file_type=json&observation_start=${from}&observation_end=${to}`);
    const points = (j.observations || [])
      .filter((o) => o.value !== '.') // FRED 결측 표기
      .map((o) => ({ date: o.date, value: +o.value }))
      .filter((o) => Number.isFinite(o.value));
    const dir = path.join(paths.resolveDataDir(opts), 'history');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${saveAs}.json`), JSON.stringify({
      series, source: 'FRED', points, from, to, updated_at: new Date().toISOString(),
    }), 'utf8');
    return { ok: true, points };
  } catch (e) {
    return { ok: false, error: e.message, points: [] }; // 키·URL 미노출(e.message에 코드만)
  }
}

// 캐시 읽기(조회 0) — {date→value} 맵. 없으면 null(신호 제외·재정규화 경로)
function loadSeries(saveAs, opts) {
  const f = path.join(paths.resolveDataDir(opts), 'history', `${saveAs}.json`);
  if (!fs.existsSync(f)) return null;
  try {
    const j = JSON.parse(fs.readFileSync(f, 'utf8'));
    const map = new Map();
    for (const p of j.points || []) map.set(p.date, p.value);
    return map;
  } catch (e) {
    return null;
  }
}

module.exports = { collectSeries, loadSeries, apiKey };
