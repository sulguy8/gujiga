'use strict';

// 지령 034 B2 — 텔레그램 수신('현황' 조회 전용 · 'STOP' 비상 정지) 테스트
// 가짜 서버만 사용(실제 전송 0). 토큰은 secret.js(DPAPI) 경유 가짜 토큰.
// [실행]/[보류] 주문 버튼은 설계만(3월 승인 뒤) — 이 모듈에 주문 경로가 없음을 표면 검사로 확인.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const listener = require('../src/telegram_listener');
const secret = require('../src/secret');
const state = require('../src/state');
const guard = require('../src/guard');
const paths = require('../src/paths');

const FAKE_TOKEN = 'FAKE-BOT-7777:AAAA-dummy-token';
const MY_CHAT = '12345';

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'gujiga-tg034-'));
}
function rm(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}
function rxRows(dir) {
  const d = paths.ledgerDir(dir, 'telegram_rx_log');
  if (!fs.existsSync(d)) return [];
  const out = [];
  for (const f of fs.readdirSync(d)) {
    for (const line of fs.readFileSync(path.join(d, f), 'utf8').split('\n')) {
      if (line.trim()) out.push(JSON.parse(line));
    }
  }
  return out;
}

// 가짜 텔레그램 서버: getUpdates엔 주입된 업데이트, sendMessage는 기록.
function fakeTg(updates) {
  const sent = [];
  const getUpdatesUrls = [];
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url.includes('/getUpdates')) {
        getUpdatesUrls.push(req.url);
        // offset 이후 업데이트만 반환(실서버와 같은 동작)
        const m = req.url.match(/offset=(\d+)/);
        const off = m ? Number(m[1]) : 0;
        res.end(JSON.stringify({ ok: true, result: updates.filter((u) => u.update_id >= off) }));
      } else if (req.url.includes('/sendMessage')) {
        sent.push(JSON.parse(body));
        res.end(JSON.stringify({ ok: true }));
      } else {
        res.end(JSON.stringify({ ok: false }));
      }
    });
  });
  return new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => {
      resolve({
        url: `http://127.0.0.1:${srv.address().port}`,
        sent, getUpdatesUrls,
        close: () => new Promise((r) => srv.close(r)),
      });
    });
  });
}

function upd(id, chatId, text) {
  return { update_id: id, message: { chat: { id: chatId }, text } };
}

function setupDir() {
  const dir = makeTmpDir();
  secret.saveToken('telegram_bot', { token: FAKE_TOKEN, chat_id: MY_CHAT }, { dataDir: dir });
  state.write('guard_config', {
    id: 'default', per_order_limit_real: 500000, per_order_limit_paper: 500000,
    daily_loss_limit: -50000, stop_file_path: path.join(dir, 'STOP'),
    cash_ratio_min: 0.3, correlation_max: 0.7, sample_min: 5,
  }, { dataDir: dir });
  return dir;
}

test('현황: 허용 chat_id의 현황 명령에 보유·STOP 상태로 답한다(조회 전용)', async () => {
  const dir = setupDir();
  state.write('positions', [
    { id: 'p1', account_type: 'real', symbol: '232140', name: '와이씨', qty: 6, avg_price: 10000, status: 'open' },
    { id: 'p2', account_type: 'paper', symbol: '005930', qty: 1, avg_price: 70000, status: 'closed' },
  ], { dataDir: dir });
  const tg = await fakeTg([upd(100, Number(MY_CHAT), '현황')]);
  try {
    const r = await listener.pollOnce({ dataDir: dir, telegramUrl: tg.url });
    assert.equal(r.polled, true);
    assert.equal(r.handled, 1);
    assert.equal(tg.sent.length, 1, '응답 1건');
    assert.equal(String(tg.sent[0].chat_id), MY_CHAT, '허용 chat_id로만 응답');
    assert.match(tg.sent[0].text, /\[현황\]/);
    assert.match(tg.sent[0].text, /232140.*6주/, '보유 표시');
    assert.ok(!tg.sent[0].text.includes('005930'), 'closed 포지션 제외');
    assert.match(tg.sent[0].text, /STOP: 정상/, 'STOP 미발동 표시');
    assert.ok(!fs.existsSync(path.join(dir, 'STOP')), '현황은 아무것도 바꾸지 않는다');
  } finally {
    await tg.close();
    rm(dir);
  }
});

test('STOP: 비상 정지 — stop 파일 생성, 이후 주문 검사 전면 차단', async () => {
  const dir = setupDir();
  const tg = await fakeTg([upd(200, Number(MY_CHAT), 'STOP')]);
  try {
    const r = await listener.pollOnce({ dataDir: dir, telegramUrl: tg.url });
    assert.equal(r.handled, 1);
    assert.ok(fs.existsSync(path.join(dir, 'STOP')), 'STOP 파일 생성');
    const chk = guard.checkStopFile({}, { dataDir: dir });
    assert.equal(chk.allowed, false, '주문 차단');
    assert.equal(chk.reason, 'stop_file');
    assert.match(tg.sent[0].text, /\[STOP\]/, '발동 확인 응답');
    assert.match(tg.sent[0].text, /해제는 PC에서/, '원격 해제 없음 안내');
  } finally {
    await tg.close();
    rm(dir);
  }
});

test('보안: 허용되지 않은 chat_id는 무응답 — STOP·현황 모두 무시, 기록만', async () => {
  const dir = setupDir();
  const tg = await fakeTg([upd(300, 99999, 'STOP'), upd(301, 99999, '현황')]);
  try {
    const r = await listener.pollOnce({ dataDir: dir, telegramUrl: tg.url });
    assert.equal(r.handled, 0);
    assert.equal(r.ignored, 2);
    assert.equal(tg.sent.length, 0, '무응답(봇 존재 노출 방지)');
    assert.ok(!fs.existsSync(path.join(dir, 'STOP')), '남의 STOP은 무효');
    const rows = rxRows(dir);
    const ig = rows.filter((x) => x.type === 'ignored');
    assert.equal(ig.length, 1, '스팸 무한 증식 방지 — 폴링당 집계 1행');
    assert.equal(ig[0].count, 2, '시도 횟수는 기록');
    const all = JSON.stringify(rows);
    assert.ok(!all.includes('99999'), '낯선 chat_id 평문 미기록(해시만)');
    assert.ok(!all.includes(FAKE_TOKEN), '장부에 토큰 없음');
  } finally {
    await tg.close();
    rm(dir);
  }
});

test('offset: 처리한 업데이트는 다음 폴링에서 다시 처리하지 않는다(멱등)', async () => {
  const dir = setupDir();
  const tg = await fakeTg([upd(400, Number(MY_CHAT), '현황')]);
  try {
    await listener.pollOnce({ dataDir: dir, telegramUrl: tg.url });
    await listener.pollOnce({ dataDir: dir, telegramUrl: tg.url });
    assert.equal(tg.sent.length, 1, '같은 메시지에 두 번 응답하지 않음');
    assert.match(tg.getUpdatesUrls[1], /offset=401/, '두 번째 폴링은 401부터');
    const st = state.read('telegram_rx', { dataDir: dir });
    assert.equal(st.offset, 401, 'offset 저장');
  } finally {
    await tg.close();
    rm(dir);
  }
});

test('안내→자유 질문(지령 048 A): 일반 텍스트는 군사 엔진 chat — 엔진 부재면 안내(주문 경로 없음)', async () => {
  const dir = setupDir();
  const tg = await fakeTg([upd(500, Number(MY_CHAT), '삼성전자 10주 매수')]);
  try {
    // claudeBin 부재 — chat degrade 안내로 답한다('현황' 명령 소개 포함). 주문은 어떤 경우에도 없다.
    await listener.pollOnce({ dataDir: dir, telegramUrl: tg.url, claudeBin: 'no-such-cli-048' });
    assert.equal(tg.sent.length, 1);
    assert.match(tg.sent[0].text, /군사 엔진 응답 없음|현황/, '자유 질문 degrade 안내');
  } finally {
    await tg.close();
    rm(dir);
  }
});

test('토큰 없음·서버 불가: 조용히 건너뛴다(예외 0)', async () => {
  const dir = makeTmpDir(); // 토큰 미저장
  try {
    const r = await listener.pollOnce({ dataDir: dir, telegramUrl: 'http://127.0.0.1:1' });
    assert.equal(r.polled, false);
    assert.equal(r.reason, 'token_missing');
    // 토큰은 있는데 서버가 죽어 있어도 예외 없이 폴링 실패 처리
    secret.saveToken('telegram_bot', { token: FAKE_TOKEN, chat_id: MY_CHAT }, { dataDir: dir });
    const r2 = await listener.pollOnce({ dataDir: dir, telegramUrl: 'http://127.0.0.1:1' });
    assert.equal(r2.polled, true);
    assert.equal(r2.handled, 0);
  } finally {
    rm(dir);
  }
});

test('폭주 가드: 폴링당 응답 처리 상한 20건 — 남은 건 다음 폴링이 이어받는다', async () => {
  const dir = setupDir();
  const many = [];
  for (let i = 0; i < 25; i++) many.push(upd(600 + i, Number(MY_CHAT), '현황'));
  const tg = await fakeTg(many);
  try {
    const r1 = await listener.pollOnce({ dataDir: dir, telegramUrl: tg.url });
    assert.equal(r1.handled, 20, '1차 폴링 20건까지만');
    const r2 = await listener.pollOnce({ dataDir: dir, telegramUrl: tg.url });
    assert.equal(r2.handled, 5, '남은 5건은 2차 폴링이 처리(유실 없음)');
    assert.equal(tg.sent.length, 25, '전체 응답 25건(중복 없음)');
  } finally {
    await tg.close();
    rm(dir);
  }
});

test('표면(지령 048 갱신): 주문 경로는 버튼 콜백→telegram_exec 하나뿐 — 그 외 직접 참조 0', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'telegram_listener.js'), 'utf8');
  // listener 자신은 gate·kis_adapter를 직접 require하지 않는다(주문은 telegram_exec 위임 1경로)
  assert.ok(!/require\(['"]\.\/(gate|kis_adapter)['"]\)/.test(src), '주문 모듈 직접 미참조');
  const execRefs = src.match(/require\(['"]\.\/telegram_exec['"]\)/g) || [];
  assert.equal(execRefs.length, 1, '주문 위임(telegram_exec)은 콜백 분기 한 곳뿐');
  assert.ok(src.indexOf("require('./telegram_exec')") > src.indexOf('u.callback_query'), '위임은 callback_query 분기 안');
  // 텍스트 명령 경로(STOP·현황·소집·자유 질문)는 조회 전용 모듈(telegram_chat)만
  for (const k of Object.keys(listener)) {
    assert.ok(!/token/i.test(k), `토큰 수수 API 금지: ${k}`);
  }
  assert.equal(typeof listener.pollOnce, 'function');
  assert.equal(typeof listener.statusText, 'function');
});

test('보안(지령 048): 비허용 chat_id의 callback_query는 무응답(토큰 소진·주문 0)', async () => {
  const dir = setupDir();
  const cbUpdate = { update_id: 900, callback_query: { id: 'cb1', from: { id: 999999 }, data: 'exec:aaaaaaaaaaaaaaaaaa' } };
  const tg = await fakeTg([cbUpdate]);
  try {
    const r = await listener.pollOnce({ dataDir: dir, telegramUrl: tg.url });
    assert.equal(tg.sent.length, 0, '무응답(존재 노출 방지)');
    assert.equal(r.ignored >= 1, true, '무시 집계');
  } finally {
    await tg.close();
    rm(dir);
  }
});
