'use strict';

// 일일 전황 영상 (지령 048 C — 안건 8, 게임 화면 3단계)
//
// 한 줄 요약: 장 마감 뒤 15초 전황 애니메이션(GIF — 외부 라이브러리 0, 순수 LZW 인코더)을
// 만들어 텔레그램으로 보낸다. 실패해도 다른 기능에 영향 0(호출부 try/catch), 보기 전용.
//
// 렌더러: HyperFrames 대신 '동등한 오프라인 렌더러' 조항 적용 — three.js는 브라우저 전용이라
// 서버에서는 /game 3D 장면을 쓸 수 없다. 같은 데이터(날씨·보유 성·손익)를 2D 절차 렌더링
// (픽셀 버퍼)으로 그린다. 한글 글꼴이 없어 화면엔 숫자·기호만 — 설명은 텔레그램 캡션(한글)으로.
//
// 원칙: 장부·스냅샷 숫자만(새 판단 0), 네트워크는 텔레그램 발송뿐(sendAnimation multipart).

const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');
const http = require('node:http');

const state = require('./state');
const paths = require('./paths');
const secret = require('./secret');

const W = 320;
const H = 180;
const FPS = 8;
const SECONDS = 15;
const FRAMES = FPS * SECONDS; // 120프레임

// ---- 3x5 비트맵 숫자 폰트(0-9 + - % .) — 한글 글꼴 없이 숫자만 ----
const FONT = {
  '0': ['111', '101', '101', '101', '111'], '1': ['010', '110', '010', '010', '111'],
  '2': ['111', '001', '111', '100', '111'], '3': ['111', '001', '111', '001', '111'],
  '4': ['101', '101', '111', '001', '001'], '5': ['111', '100', '111', '001', '111'],
  '6': ['111', '100', '111', '101', '111'], '7': ['111', '001', '010', '010', '010'],
  '8': ['111', '101', '111', '101', '111'], '9': ['111', '101', '111', '001', '111'],
  '+': ['000', '010', '111', '010', '000'], '-': ['000', '000', '111', '000', '000'],
  '%': ['101', '001', '010', '100', '101'], '.': ['000', '000', '000', '000', '010'],
  ',': ['000', '000', '000', '010', '100'], ' ': ['000', '000', '000', '000', '000'],
};

// ---- 팔레트(고정 256색 미만 — 날씨별 하늘·땅·성·글자) ----
function palette(weather) {
  const sky = weather === 'attack' ? [[125, 179, 232], [200, 221, 240]]
    : weather === 'defense' ? [[40, 50, 70], [90, 100, 120]]
      : [[120, 130, 145], [180, 188, 198]];
  const colors = [];
  for (let i = 0; i < 32; i++) { // 하늘 그라데이션 32단
    const t = i / 31;
    colors.push([
      Math.round(sky[0][0] + (sky[1][0] - sky[0][0]) * t),
      Math.round(sky[0][1] + (sky[1][1] - sky[0][1]) * t),
      Math.round(sky[0][2] + (sky[1][2] - sky[0][2]) * t),
    ]);
  }
  colors.push([58, 108, 79]);   // 32 땅
  colors.push([47, 86, 63]);    // 33 땅 어두움
  colors.push([155, 142, 110]); // 34 성벽
  colors.push([110, 100, 78]);  // 35 성벽 그늘
  colors.push([214, 85, 74]);   // 36 깃발(빨강)
  colors.push([47, 143, 91]);   // 37 이익(초록)
  colors.push([192, 69, 58]);   // 38 손실(빨강 글자)
  colors.push([240, 236, 226]); // 39 글자(흰빛)
  colors.push([202, 166, 90]);  // 40 금빛(제목 바)
  while (colors.length < 64) colors.push([0, 0, 0]);
  return colors;
}

function drawText(buf, text, x, y, colorIdx, scale) {
  scale = scale || 2;
  let cx = x;
  for (const ch of String(text)) {
    const g = FONT[ch];
    if (!g) { cx += 4 * scale; continue; }
    for (let r = 0; r < 5; r++) {
      for (let c = 0; c < 3; c++) {
        if (g[r][c] === '1') {
          for (let sy = 0; sy < scale; sy++) {
            for (let sx = 0; sx < scale; sx++) {
              const px = cx + c * scale + sx;
              const py = y + r * scale + sy;
              if (px >= 0 && px < W && py >= 0 && py < H) buf[py * W + px] = colorIdx;
            }
          }
        }
      }
    }
    cx += 4 * scale;
  }
}

// 한 프레임 렌더(인덱스 컬러 버퍼) — 장부 숫자만. frame: 0..FRAMES-1
function renderFrame(frame, scene) {
  const buf = new Uint8Array(W * H);
  const horizon = Math.round(H * 0.55);
  // 하늘 그라데이션(수직) + 느린 팬(구름 느낌 — 밴드 오프셋)
  for (let y = 0; y < horizon; y++) {
    const band = Math.min(31, Math.round((y / horizon) * 31));
    for (let x = 0; x < W; x++) buf[y * W + x] = band;
  }
  // 땅(두 톤 — 느린 파도)
  for (let y = horizon; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const wave = Math.round(2 * Math.sin((x + frame * 1.5) / 24));
      buf[y * W + x] = (y + wave) % 7 < 5 ? 32 : 33;
    }
  }
  // 성(보유 — 최대 4): 성벽 + 망루 + 깃발(흔들림), 위에 손익 % 숫자
  const castles = scene.castles.slice(0, 4);
  const gap = Math.floor(W / (castles.length + 1));
  castles.forEach((c, i) => {
    const cx = gap * (i + 1);
    const baseY = horizon + 8;
    const wH = 26;
    const wW = 34;
    // 성벽
    for (let y = baseY - wH; y < baseY; y++) {
      for (let x = cx - wW / 2; x < cx + wW / 2; x++) buf[y * W + x] = 34;
    }
    // 총안(성가퀴)
    for (let x = cx - wW / 2; x < cx + wW / 2; x += 6) {
      for (let y = baseY - wH - 4; y < baseY - wH; y++) {
        for (let k = 0; k < 4 && x + k < cx + wW / 2; k++) buf[y * W + (x + k)] = 34;
      }
    }
    // 망루(가운데)
    for (let y = baseY - wH - 14; y < baseY - wH; y++) {
      for (let x = cx - 5; x < cx + 5; x++) buf[y * W + x] = 35;
    }
    // 깃대 + 깃발(프레임별 흔들림)
    const poleTop = baseY - wH - 24;
    for (let y = poleTop; y < baseY - wH - 14; y++) buf[y * W + cx] = 35;
    const flap = Math.round(2 * Math.sin(frame / 4));
    for (let y = poleTop; y < poleTop + 5; y++) {
      for (let x = cx + 1; x < cx + 10 + flap; x++) {
        if (x < W) buf[y * W + x] = 36;
      }
    }
    // 손익 %(있으면) — 성 위 숫자
    if (c.pnlPct != null) {
      const txt = `${c.pnlPct >= 0 ? '+' : ''}${c.pnlPct.toFixed(1)}%`;
      drawText(buf, txt, cx - txt.length * 4, poleTop - 14, c.pnlPct >= 0 ? 37 : 38, 2);
    }
  });
  // 상단 바: 날짜 숫자(YYYYMMDD) + 총평가(원) — 금빛 바 배경
  for (let y = 4; y < 20; y++) for (let x = 4; x < W - 4; x++) if (y < 6 || y > 17) buf[y * W + x] = 40;
  drawText(buf, scene.dateDigits, 8, 7, 39, 2);
  if (scene.totalEval != null) {
    const t = String(Math.round(scene.totalEval)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    drawText(buf, t, W - 8 - t.length * 8, 7, 39, 2);
  }
  // 하단: 수익률(순투입 기준) 큰 숫자 — 마지막 5초 깜빡임 강조
  if (scene.returnPct != null && (frame < FRAMES - FPS * 5 || frame % 8 < 6)) {
    const txt = `${scene.returnPct >= 0 ? '+' : ''}${scene.returnPct}%`;
    drawText(buf, txt, Math.round(W / 2 - txt.length * 6), H - 24, scene.returnPct >= 0 ? 37 : 38, 3);
  }
  return buf;
}

// ---- GIF89a 인코더(순수 — LZW) ----
function lzwEncode(indices, minCodeSize) {
  const clearCode = 1 << minCodeSize;
  const eoiCode = clearCode + 1;
  let codeSize = minCodeSize + 1;
  let dict = new Map();
  let nextCode = eoiCode + 1;
  const resetDict = () => {
    dict = new Map();
    for (let i = 0; i < clearCode; i++) dict.set(String(i), i);
    nextCode = eoiCode + 1;
    codeSize = minCodeSize + 1;
  };
  const out = [];
  let cur = 0;
  let curBits = 0;
  const emit = (code) => {
    cur |= code << curBits;
    curBits += codeSize;
    while (curBits >= 8) {
      out.push(cur & 0xff);
      cur >>= 8;
      curBits -= 8;
    }
  };
  resetDict();
  emit(clearCode);
  let w = String(indices[0]);
  for (let i = 1; i < indices.length; i++) {
    const k = indices[i];
    const wk = w + ',' + k;
    if (dict.has(wk)) {
      w = wk;
    } else {
      emit(dict.get(w));
      dict.set(wk, nextCode++);
      if (nextCode === (1 << codeSize) + 1) {
        if (codeSize < 12) codeSize++;
        else { emit(clearCode); resetDict(); }
      }
      w = String(k);
    }
  }
  emit(dict.get(w));
  emit(eoiCode);
  if (curBits > 0) out.push(cur & 0xff);
  return Buffer.from(out);
}

function gifEncode(frames, colors, delayCs) {
  const parts = [];
  parts.push(Buffer.from('GIF89a', 'ascii'));
  const gctBits = 6; // 64색
  const screen = Buffer.alloc(7);
  screen.writeUInt16LE(W, 0);
  screen.writeUInt16LE(H, 2);
  screen[4] = 0x80 | ((gctBits - 1) << 4) | (gctBits - 1);
  screen[5] = 0;
  screen[6] = 0;
  parts.push(screen);
  const gct = Buffer.alloc(3 * 64);
  colors.forEach((c, i) => { gct[i * 3] = c[0]; gct[i * 3 + 1] = c[1]; gct[i * 3 + 2] = c[2]; });
  parts.push(gct);
  // 무한 반복(NETSCAPE)
  parts.push(Buffer.from([0x21, 0xff, 0x0b, ...Buffer.from('NETSCAPE2.0', 'ascii'), 0x03, 0x01, 0x00, 0x00, 0x00]));
  for (const f of frames) {
    parts.push(Buffer.from([0x21, 0xf9, 0x04, 0x04, delayCs & 0xff, (delayCs >> 8) & 0xff, 0x00, 0x00]));
    const id = Buffer.alloc(10);
    id[0] = 0x2c;
    id.writeUInt16LE(0, 1);
    id.writeUInt16LE(0, 3);
    id.writeUInt16LE(W, 5);
    id.writeUInt16LE(H, 7);
    id[9] = 0; // 로컬 색표 없음
    parts.push(id);
    const minCode = 6;
    parts.push(Buffer.from([minCode]));
    const data = lzwEncode(f, minCode);
    for (let i = 0; i < data.length; i += 255) {
      const chunk = data.subarray(i, Math.min(i + 255, data.length));
      parts.push(Buffer.from([chunk.length]), chunk);
    }
    parts.push(Buffer.from([0x00]));
  }
  parts.push(Buffer.from([0x3b]));
  return Buffer.concat(parts);
}

// ---- 장면 데이터(장부 숫자만) ----
function buildScene(date, opts) {
  const scene = { dateDigits: date.replace(/-/g, ''), castles: [], totalEval: null, returnPct: null, weather: 'neutral' };
  try {
    const snaps = fs.readdirSync(path.join(paths.resolveDataDir(opts), 'market_snapshot')).filter((f) => f.endsWith('.json')).sort();
    if (snaps.length) {
      const j = JSON.parse(fs.readFileSync(path.join(paths.resolveDataDir(opts), 'market_snapshot', snaps[snaps.length - 1]), 'utf8'));
      if (j.judge && j.judge.weather) scene.weather = j.judge.weather;
      else if (j.weather) scene.weather = j.weather;
    }
  } catch (e) { /* 날씨 미상 — 중립 */ }
  let quotes = {};
  try {
    quotes = (JSON.parse(fs.readFileSync(path.join(paths.resolveDataDir(opts), 'market_cache', 'quotes_latest.json'), 'utf8')).quotes) || {};
  } catch (e) { /* 시세 없음 */ }
  try {
    for (const p of (state.read('positions', opts) || []).filter((x) => x.status === 'open' && x.account_type === 'real')) {
      const price = quotes[p.symbol];
      scene.castles.push({ symbol: p.symbol, pnlPct: price != null && p.avg_price ? Math.round(((price / p.avg_price) - 1) * 1000) / 10 : null });
    }
  } catch (e) { /* 보유 없음 */ }
  try {
    const benchmark = require('./benchmark');
    const s = benchmark.summary(opts);
    if (s && s.ours) {
      scene.returnPct = s.ours.returnPct != null ? s.ours.returnPct : null;
      scene.totalEval = s.ours.totalEval != null ? s.ours.totalEval : null;
    }
  } catch (e) { /* 기준선 없음 */ }
  return scene;
}

// GIF 생성 — 파일로 저장(멱등: 같은 날 파일 있으면 재생성 생략). 반환 { file, created }
function generate(date, opts) {
  const dir = path.join(paths.resolveDataDir(opts), 'videos');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `전황-${date}.gif`);
  if (fs.existsSync(file)) return { file, created: false };
  const scene = buildScene(date, opts);
  const colors = palette(scene.weather);
  const frames = [];
  for (let i = 0; i < FRAMES; i++) frames.push(renderFrame(i, scene));
  const gif = gifEncode(frames, colors, Math.round(100 / FPS));
  fs.writeFileSync(file, gif);
  return { file, created: true, bytes: gif.length };
}

// 텔레그램 sendAnimation(multipart) — 실패해도 조용히(결과만 반환).
function sendAnimation(file, caption, opts) {
  return new Promise((resolve) => {
    let cred;
    try { cred = secret.loadToken((opts && opts.tokenName) || 'telegram_bot', opts); } catch (e) { cred = null; }
    if (!cred || !cred.token || !cred.chat_id) return resolve({ ok: false, error: 'token_missing' });
    let data;
    try { data = fs.readFileSync(file); } catch (e) { return resolve({ ok: false, error: 'file_missing' }); }
    const boundary = '----gujiga' + Date.now().toString(36);
    const head = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="chat_id"\r\n\r\n${cred.chat_id}\r\n` +
      `--${boundary}\r\nContent-Disposition: form-data; name="caption"\r\n\r\n${caption || ''}\r\n` +
      `--${boundary}\r\nContent-Disposition: form-data; name="animation"; filename="war.gif"\r\nContent-Type: image/gif\r\n\r\n`, 'utf8');
    const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
    const body = Buffer.concat([head, data, tail]);
    let u;
    try { u = new URL(`${(opts && opts.telegramUrl) || 'https://api.telegram.org'}/bot${cred.token}/sendAnimation`); } catch (e) { return resolve({ ok: false, error: 'url' }); }
    const mod = u.protocol === 'http:' ? http : https;
    const req = mod.request(u, {
      method: 'POST', timeout: 30000,
      headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}`, 'Content-Length': body.length },
    }, (res) => {
      res.resume();
      res.on('end', () => resolve({ ok: res.statusCode === 200, status: res.statusCode }));
    });
    req.on('error', (e) => resolve({ ok: false, error: `net_${e.code || 'error'}` })); // 토큰 미노출(코드만)
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: 'timeout' }); });
    req.write(body);
    req.end();
  });
}

// 하루 1회 실행(15:40 — shadow 잡에서): 생성 + 발송. 실패해도 조용히.
// 발송 멱등은 shadow의 video_1540 완료 기록이 보장(여기서는 생성 멱등만 — 군사 지적 048 하7 정리).
async function runDaily(date, opts) {
  const g = generate(date, opts);
  const caption = `[전황] ${date} 적벽 군영 15초 - 숫자는 장부 그대로(위 날짜·총평가, 성 위 손익%, 아래 수익률)`;
  const sent = await sendAnimation(g.file, caption, opts);
  return Object.assign({}, g, { sent });
}

module.exports = { generate, sendAnimation, runDaily, renderFrame, gifEncode, buildScene, W, H, FRAMES };
