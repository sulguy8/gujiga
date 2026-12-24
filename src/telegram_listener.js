'use strict';

// 텔레그램 수신(지령 034 B2 — Aside 졸업 준비, 동결 허용 범위)
//
// 한 줄 요약: 봇에게 온 메시지를 폴링(getUpdates)해 '현황'(조회 전용)과 'STOP'(비상 정지 —
// STOP 파일 생성, 전 주문 차단)만 처리한다. 그 밖 텍스트엔 명령 안내만 답한다.
//
// 보안(지령 034 B2):
//  - 허용 chat_id 1개: secret 'telegram_bot'의 chat_id와 일치하는 메시지만 처리(그 외 무응답·기록만).
//  - 토큰은 DPAPI secret로만 — 인자·로그에 평문 0(notify.js와 같은 규율).
//  - 주문 경로는 '단 하나': [실행]/[보류] 버튼 콜백 → telegram_exec(1회용 토큰·2단계 확인·
//    수습 10거래일 모의) → gate 정상 경로(지령 048 B — 군주 상책 12/24, 안건 7 앞당김).
//    이 파일 자체는 gate·kis_adapter를 직접 require하지 않으며, 텍스트 명령(STOP·현황·소집·
//    자유 질문)은 전부 조회 전용이다.
//  - STOP 해제는 군주가 파일 삭제로만(원격 해제 명령 없음 — 비상 정지는 한 방향).

const fs = require('node:fs');
const https = require('node:https');
const http = require('node:http');
const crypto = require('node:crypto');

const MAX_HANDLED_PER_POLL = 20; // 폭주 가드(군사 지적 034): 폴링당 응답 처리 상한 — 틱 장기 점유 방지

const secret = require('./secret');
const state = require('./state');
const guard = require('./guard');
const ledger = require('./ledger');
const benchmark = require('./benchmark');

function httpJson(base, path2, payload) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(base + path2); } catch (e) { return resolve(null); }
    const mod = u.protocol === 'http:' ? http : https;
    const body = payload ? JSON.stringify(payload) : null;
    const req = mod.request(u, {
      method: body ? 'POST' : 'GET', timeout: 8000,
      headers: body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {},
    }, (res) => {
      let b = '';
      res.on('data', (c) => (b += c));
      res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { resolve(null); } });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
    if (body) req.write(body);
    req.end();
  });
}

// '현황' 응답문(조회 전용 — 숫자는 장부 그대로, 토큰·키 0)
function statusText(opts) {
  const L = ['[현황]'];
  try {
    const pos = (state.read('positions', opts) || []).filter((p) => p.status === 'open');
    L.push(pos.length === 0 ? '보유: 없음' : '보유: ' + pos.map((p) => `${p.symbol} ${p.qty}주(평단 ${p.avg_price})`).join(' · '));
  } catch (e) { L.push('보유: 조회 실패'); }
  try {
    const s = benchmark.summary(opts);
    if (s && s.ours && s.ours.returnPct != null) L.push(`실전 수익률(순투입 기준): ${s.ours.returnPct}% · 순투입 ${Number(s.ours.netInvested).toLocaleString('ko-KR')}원`);
  } catch (e) { /* 기준선 없음 — 생략 */ }
  try {
    const g = guard.loadGuard(opts);
    if (g) L.push(fs.existsSync(g.stop_file_path) ? 'STOP: 발동 중(전 주문 차단)' : 'STOP: 정상(미발동)');
  } catch (e) { /* guard 없음 — 생략 */ }
  return L.join('\n');
}

function logRx(row, opts) {
  ledger.append('telegram_rx_log', Object.assign({ id: crypto.randomUUID(), created_at: new Date().toISOString() }, row), opts);
}

// 1회 폴링·처리. opts: { dataDir, telegramUrl(테스트 주입), tokenName }
// 반환: { polled, handled, ignored } — 토큰 없으면 {polled:false}(조용히 생략 — 발신과 동일).
async function pollOnce(opts) {
  opts = opts || {};
  const cred = (() => { try { return secret.loadToken(opts.tokenName || 'telegram_bot', opts); } catch (e) { return null; } })();
  if (!cred || !cred.token || !cred.chat_id) return { polled: false, reason: 'token_missing' };
  const base = opts.telegramUrl || 'https://api.telegram.org';
  const st = state.read('telegram_rx', opts) || { offset: 0 };
  const j = await httpJson(base, `/bot${cred.token}/getUpdates?offset=${st.offset}&timeout=0`, null);
  if (!j || !j.ok || !Array.isArray(j.result)) return { polled: true, handled: 0, ignored: 0 };

  let handled = 0;
  let ignored = 0;
  const ignoredHashes = new Set();
  for (const u of j.result) {
    // 폭주 가드(군사 지적 034): 응답이 필요한 명령은 폴링당 MAX_HANDLED_PER_POLL건까지만 —
    // 남은 건 offset을 전진시키지 않아 다음 틱이 이어받는다(틱 장기 점유 방지).
    if (handled >= MAX_HANDLED_PER_POLL) break;
    st.offset = Math.max(st.offset, (u.update_id || 0) + 1);
    // [실행]/[보류] 버튼 콜백(지령 048 B) — telegram_exec(관문 정상 경로)에 위임
    if (u.callback_query) {
      const cb = u.callback_query;
      const cbFrom = String(cb.from && cb.from.id);
      if (cbFrom !== String(cred.chat_id)) { ignored++; continue; } // 허용 chat_id만
      try {
        // 분기 카드 '전부 추천대로'(지령 048 F) — 승인 기록만(설정 자동 변경 0)
        const r = /^qall:/.test(String(cb.data || ''))
          ? require('./quarter_cards').handleQuarterCallback(cb.data, opts)
          : await require('./telegram_exec').handleCallback(cb.data, opts); // 지연 require — 조회 전용 경로(chat)와 분리 유지
        await httpJson(base, `/bot${cred.token}/answerCallbackQuery`, { callback_query_id: cb.id });
        if (r && r.reply) {
          await httpJson(base, `/bot${cred.token}/sendMessage`, Object.assign(
            { chat_id: cred.chat_id, text: r.reply },
            r.buttons ? { reply_markup: { inline_keyboard: r.buttons } } : {}));
        }
        logRx({ type: 'callback', ok: true }, opts);
      } catch (e) {
        logRx({ type: 'callback', ok: false, error: String(e.message || '').slice(0, 120) }, opts);
      }
      handled++;
      continue;
    }
    const msg = u.message;
    if (!msg || !msg.text) continue;
    const from = String(msg.chat && msg.chat.id);
    // 허용 chat_id 1개 — 불일치는 무응답(존재 노출 방지). 장부엔 폴링당 집계 1행만(스팸으로
    // telegram_rx_log가 무한 증식하는 공격면 차단 — 군사 지적 034).
    if (from !== String(cred.chat_id)) {
      ignored++;
      if (ignoredHashes.size < 3) ignoredHashes.add(crypto.createHash('sha256').update(from).digest('hex').slice(0, 12));
      continue;
    }
    const text = msg.text.trim();
    if (text === 'STOP' || text === 'stop' || text === '정지') {
      const g = guard.loadGuard(opts);
      if (g && g.stop_file_path) {
        fs.writeFileSync(g.stop_file_path, `telegram STOP ${new Date().toISOString()}\n`, 'utf8');
        await httpJson(base, `/bot${cred.token}/sendMessage`, { chat_id: cred.chat_id, text: '[STOP] 비상 정지 발동 - 전 주문 차단. 해제는 PC에서 STOP 파일 삭제(원격 해제 없음).' });
        logRx({ type: 'stop', ok: true }, opts);
      } else {
        // 정지 파일을 못 만든 채 소비되는 경로(군사 지적 034) — 콘솔에도 남겨 PC에서 눈에 띄게.
        console.error('[telegram] STOP 수신했으나 guard 설정 없음 — 정지 파일 미생성(관문은 guard_missing으로 전면 차단 상태)');
        await httpJson(base, `/bot${cred.token}/sendMessage`, { chat_id: cred.chat_id, text: '[STOP] 실패 - guard 설정 없음(PC 확인 필요). 단 guard 없음 자체가 전 주문 차단 상태.' });
        logRx({ type: 'stop', ok: false, reason: 'guard_missing' }, opts);
      }
      handled++;
    } else if (text === '현황' || text === 'status') {
      await httpJson(base, `/bot${cred.token}/sendMessage`, { chat_id: cred.chat_id, text: statusText(opts) });
      logRx({ type: 'status' }, opts);
      handled++;
    } else if (/^소집\s+/.test(text)) {
      // 책사 소집(지령 048 A — 조회 전용): council 경로로 의견 표 회신
      try {
        const chat = require('./telegram_chat');
        const r = await chat.handleCouncilCall(text.replace(/^소집\s+/, ''), opts);
        await httpJson(base, `/bot${cred.token}/sendMessage`, { chat_id: cred.chat_id, text: r.reply });
        logRx({ type: 'council_call' }, opts);
      } catch (e) {
        logRx({ type: 'council_call', ok: false, error: String(e.message || '').slice(0, 120) }, opts);
      }
      handled++;
    } else {
      // 자유 질문(지령 048 A — 조회 전용): 군사 엔진 chat(무도구)·일일 상한 30회
      try {
        const chat = require('./telegram_chat');
        const r = await chat.handleQuestion(text, opts);
        await httpJson(base, `/bot${cred.token}/sendMessage`, { chat_id: cred.chat_id, text: r.reply });
        logRx({ type: 'chat', text_len: text.length }, opts);
      } catch (e) {
        await httpJson(base, `/bot${cred.token}/sendMessage`, { chat_id: cred.chat_id, text: '명령: 현황 · STOP · 소집 [안건] · 그 밖 텍스트는 자유 질문(일일 30회).' });
        logRx({ type: 'chat', ok: false, error: String(e.message || '').slice(0, 120) }, opts);
      }
      handled++;
    }
  }
  if (ignored > 0) logRx({ type: 'ignored', count: ignored, chat_id_hashes: [...ignoredHashes] }, opts);
  state.write('telegram_rx', st, opts);
  return { polled: true, handled, ignored };
}

module.exports = { pollOnce, statusText };
