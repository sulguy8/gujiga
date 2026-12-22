'use strict';

// 이관 후 1회 점검(지령 040 B4) — 군주가 '새 PC 일반 PowerShell'에서 실행.
//
// 사용법:  node bin\check-migration.js
// (키 경로를 쓰는 환경이면: $env:GUJIGA_KIS_KEYS 설정 후 실행 — 관문 기동과 동일)
//
// 점검 5종(전부 조회 전용 · 주문 0):
//  1) 관문 /ping            2) 관문 경유 KIS '모의' 잔고(군령 10 — ping만으론 부족)
//  3) 현황판 /              4) 그림자 1틱 흔적(오늘 shadow_job_log/scout_log 기록)
//  5) 알림 1회(OS 토스트 — 눈으로 수신 확인)
// 결과: 항목별 OK/실패 표 + 종합. 실패 있으면 종료 코드 1.

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');

const paths = require('../src/paths');

function readPort(file, fallback) {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', file), 'utf8'));
    return cfg.port != null ? cfg.port : fallback;
  } catch (e) {
    return fallback;
  }
}
function get(port, p, timeoutMs) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: p, timeout: timeoutMs || 4000 }, (res) => {
      let b = '';
      res.on('data', (c) => (b += c));
      res.on('end', () => resolve({ status: res.statusCode, body: b }));
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
  });
}
function todayRows(name, date) {
  const d = paths.ledgerDir(paths.resolveDataDir({}), name);
  if (!fs.existsSync(d)) return [];
  const out = [];
  for (const f of fs.readdirSync(d)) {
    if (!f.endsWith('.jsonl')) continue;
    for (const line of fs.readFileSync(path.join(d, f), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      const r = JSON.parse(line);
      if ((r.date || '').startsWith(date) || String(r.created_at || '').slice(0, 10) === date) out.push(r);
    }
  }
  return out;
}

(async () => {
  const gatePort = readPort('gatekeeper.json', 48910);
  const webPort = readPort('web.json', 48900);
  const date = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10); // KST
  const results = [];
  const check = (name, ok, detail) => results.push({ name, ok: !!ok, detail: detail || '' });

  // 1) 관문 ping
  const ping = await get(gatePort, '/ping');
  check('관문 /ping', ping && ping.status === 200, ping ? `HTTP ${ping.status}` : `접속 불가(${gatePort})`);

  // 2) 관문 경유 모의 잔고(군령 10) — POST /call + 관문 토큰(config token_file)
  let balOk = false;
  let balDetail = '';
  try {
    const gkCfg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'gatekeeper.json'), 'utf8'));
    const tokenFile = gkCfg.token_file;
    if (!tokenFile || !fs.existsSync(tokenFile)) {
      balDetail = `관문 토큰 파일 없음(${tokenFile || 'token_file 미설정'}) — Aside secrets 경로 확인`;
    } else {
      const token = fs.readFileSync(tokenFile, 'utf8').trim();
      const body = JSON.stringify({ env: 'mock', fn: 'balance', args: [] });
      const res = await new Promise((resolve) => {
        const req = http.request({
          host: '127.0.0.1', port: gatePort, path: '/call', method: 'POST', timeout: 15000,
          headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), 'x-gate-token': token },
        }, (r) => {
          let b = '';
          r.on('data', (c) => (b += c));
          r.on('end', () => resolve({ status: r.statusCode, body: b }));
        });
        req.on('timeout', () => { req.destroy(); resolve(null); });
        req.on('error', () => resolve(null));
        req.write(body);
        req.end();
      });
      if (!res) balDetail = '관문 응답 없음';
      else {
        try {
          const j = JSON.parse(res.body);
          balOk = !!(j && j.ok && j.result && j.result.total != null);
          balDetail = balOk ? `모의 잔고 수신(총평가 필드 확인 — 키 복호화 정상)` : `HTTP ${res.status} — ${(j && j.error) || '잔고 필드 없음'}`;
        } catch (e) { balDetail = `HTTP ${res.status} — 파싱 실패`; }
      }
    }
  } catch (e) {
    balDetail = `오류: ${e.message}`;
  }
  check('KIS 모의 잔고(관문 경유)', balOk, balDetail);

  // 3) 현황판
  const home = await get(webPort, '/');
  check('현황판 /', home && home.status === 200, home ? `HTTP ${home.status}` : `접속 불가(${webPort})`);

  // 4) 그림자 1틱 흔적(오늘 기록 — 데몬 생존의 실증)
  const ticks = todayRows('shadow_job_log', date).length + todayRows('scout_log', date).length;
  check('그림자 오늘 기록', ticks > 0, ticks > 0 ? `${ticks}건(shadow_job_log+scout_log)` : '오늘 기록 0건 — npm start 확인');

  // 5) 알림 1회(OS)
  let notifyOk = false;
  let notifyDetail = '';
  try {
    const notify = require('../src/notify');
    const r = await notify.send(
      { kind: 'report', title: '이관 점검', body: '이관 점검 알림 1회(지령 040) — 이 토스트가 보이면 정상' },
      { config: { channels: { os: true, telegram: false } } }
    );
    notifyOk = r && r.os && r.os.ok;
    notifyDetail = notifyOk ? 'OS 토스트 발송 — 화면에서 수신 확인' : '발송 실패';
  } catch (e) {
    notifyDetail = `오류: ${e.message}`;
  }
  check('알림 1회(OS)', notifyOk, notifyDetail);

  console.log('\n[이관 점검 결과]');
  for (const r of results) console.log(` ${r.ok ? 'OK ' : '실패'}  ${r.name}  - ${r.detail}`);
  const fail = results.filter((r) => !r.ok).length;
  console.log(fail === 0 ? '\n종합: 전부 정상 — 이관 완료로 봐도 된다(1일 점검 체크리스트는 docs/이관_개인PC.md 4절).'
    : `\n종합: ${fail}건 실패 — 위 항목부터 해결(관문·그림자 기동은 npm start, 키는 재등록 절차).`);
  process.exit(fail === 0 ? 0 : 1);
})();
