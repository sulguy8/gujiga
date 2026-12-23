// 적벽 군영 클라이언트(지령 043) — 보기 전용: 서버 쓰기 0(본 사건은 localStorage만).
// 외부 참조 0: three.js는 로컬 vendoring(/game/vendor/...), 소리는 WebAudio 합성음(기본 꺼짐).
import { filterUnseen, ambientScenes, shouldUse3D, motionLevel, mapCastles, BIG_TYPES } from './scenes.js';

const DATA = window.GAME_DATA || { events: [], state: {} };
const reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const MOTION = motionLevel(reduced);
const LS_SEEN = 'gujiga_game_seen_v1';
const LS_MODE = 'gujiga_game_mode'; // '3d' | '2d' | ''(auto)
const LS_SOUND = 'gujiga_game_sound'; // 'on' | 기본 꺼짐

const seen = (() => { try { return JSON.parse(localStorage.getItem(LS_SEEN) || '[]'); } catch (e) { return []; } })();
const markSeen = (id) => { if (!seen.includes(id)) { seen.push(id); try { localStorage.setItem(LS_SEEN, JSON.stringify(seen.slice(-500))); } catch (e) {} } };

// ---- 소리(기본 꺼짐 — 회사 PC). 합성 비프만, 파일 0 ----
let soundOn = localStorage.getItem(LS_SOUND) === 'on';
function beep(freq, ms) {
  if (!soundOn) return;
  try {
    const ctx = beep.ctx || (beep.ctx = new (window.AudioContext || window.webkitAudioContext)());
    const o = ctx.createOscillator();
    const gn = ctx.createGain();
    o.frequency.value = freq;
    gn.gain.value = 0.04;
    o.connect(gn).connect(ctx.destination);
    o.start();
    o.stop(ctx.currentTime + ms / 1000);
  } catch (e) { /* 소리 실패 무해 */ }
}

// ---- 배너(모든 장면의 공통 연출 — reduced면 이것만) ----
const SCENE_TEXT = {
  enter: (e) => [`입성 — ${e.name}`, `${e.date} · ${e.qty}주 @ ${Number(e.price).toLocaleString()}원, 성에 깃발을 꽂았다`],
  victory: (e) => [`승전 — ${e.name}`, `${e.date} · +${Number(e.pnl).toLocaleString()}원, 금화가 본진으로`],
  retreat: (e) => [`회군 — ${e.name}`, `${e.date} · ${Number(e.pnl).toLocaleString()}원, 깃발을 내리고 귀환`],
  levelup: (e) => [`괄목상대 — ${e.advisor}`, e.detail || ''],
  southeast_wind: () => ['동남풍이 분다', '등불 4개 이상 — 배가 출항한다'],
  market_open: () => ['개장', '북이 울리고 성문이 열린다'],
  wall_alert: (e) => ['성벽 경보', `${e.symbol} — 성벽까지 2% 이내, 성벽에 금이 간다`],
  flag_near: (e) => ['깃발이 가깝다', `${e.symbol} — 깃발까지 2% 이내, 깃발이 금빛으로 펄럭인다`],
  scout_arrive: () => ['척후 도착', '말 탄 척후가 두루마리를 떨궜다 — 척후 소식 참조'],
  council: () => ['책사 회의', '오늘 표결이 끝났다 — 원탁의 말풍선 참조'],
};
function showBanner(title, sub, ms) {
  const host = document.getElementById('banner');
  if (!host) return;
  // textContent 조립(군사 지적 043: 장부 문자열(교훈 문장 등)이 innerHTML로 가면 저장형 XSS 싱크)
  host.textContent = '';
  const card = document.createElement('div');
  card.className = 'banner-card';
  card.textContent = title;
  const subEl = document.createElement('div');
  subEl.className = 'banner-sub';
  subEl.textContent = sub || '';
  card.appendChild(subEl);
  host.appendChild(card);
  clearTimeout(showBanner.t);
  showBanner.t = setTimeout(() => { host.textContent = ''; }, ms || 3200);
}

// ---- 큰 사건 재생 큐(한 번만 — 지령 원칙 5) ----
const queue = filterUnseen(DATA.events, seen);
function playBig(e, replay) {
  const txt = (SCENE_TEXT[e.type] || (() => [e.type, '']))(e);
  showBanner(txt[0], txt[1], 3600);
  beep(e.type === 'victory' ? 880 : e.type === 'retreat' ? 220 : 660, 180);
  if (!replay) markSeen(e.id);
  if (use3d && stage) stage.pulse(e);
}
function drainQueue() {
  if (!queue.length) return;
  const e = queue.shift();
  playBig(e);
  setTimeout(drainQueue, 4000);
}

// ---- 다시 보기(연대기 — 클라이언트 재생만) ----
document.addEventListener('click', (ev) => {
  const t = ev.target.closest && ev.target.closest('[data-replay]');
  if (t) {
    const id = t.getAttribute('data-replay');
    const e = (DATA.events || []).find((x) => x.id === id);
    if (e) playBig(e, true);
    else showBanner('기록 재생', id, 1800);
  }
});

// ---- 토글(3D/2D·소리) ----
let use3d = false;
let stage = null;
const sky = document.getElementById('sky');
function setMode(on) {
  use3d = on;
  if (sky) sky.classList.toggle('mode-3d', on);
  const t = document.getElementById('toggle-3d');
  if (t) t.textContent = on ? '[3D 지도 — 2D로]' : '[2D — 3D 지도로]';
  if (on && !stage) initStage();
  else if (on && stage && stage.resume) stage.resume(); // 2D→3D 재토글 시 루프 재가동(군사 지적 043)
}
const t3 = document.getElementById('toggle-3d');
if (t3) t3.addEventListener('click', () => { const next = !use3d; localStorage.setItem(LS_MODE, next ? '3d' : '2d'); setMode(next); });
const ts = document.getElementById('toggle-sound');
if (ts) ts.addEventListener('click', () => { soundOn = !soundOn; localStorage.setItem(LS_SOUND, soundOn ? 'on' : 'off'); ts.textContent = soundOn ? '[소리: 켜짐]' : '[소리: 꺼짐]'; });

// ---- 3D 중원 지도(지령 F) — 저사양 폴백·백그라운드 정지 ----
async function initStage() {
  try {
    const THREE = await import('./vendor/three.module.min.js');
    const canvas = document.getElementById('stage3d');
    const renderer = new THREE.WebGLRenderer({ canvas, antialias: false });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
    const scene = new THREE.Scene();
    scene.fog = new THREE.Fog(0x141a24, 14, 30);
    const cam = new THREE.PerspectiveCamera(50, 2, 0.1, 100);
    cam.position.set(0, 7, 11);
    scene.add(new THREE.AmbientLight(0x8899bb, 0.9));
    const sun = new THREE.DirectionalLight(0xffe2a8, DATA.state.weather === 'attack' ? 1.3 : 0.6);
    sun.position.set(5, 8, 3);
    scene.add(sun);
    // 지형: 낮은 폴리곤(결정적 요철) + 강
    const geo = new THREE.PlaneGeometry(26, 26, 24, 24);
    const pos = geo.attributes.position;
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i);
      const y = pos.getY(i);
      pos.setZ(i, (Math.sin(x * 0.7) + Math.cos(y * 0.9)) * 0.35 + ((Math.abs(x * 13 + y * 7) % 1) - 0.5) * 0.25);
    }
    geo.computeVertexNormals();
    const ground = new THREE.Mesh(geo, new THREE.MeshLambertMaterial({ color: 0x3a5a3a, flatShading: true }));
    ground.rotation.x = -Math.PI / 2;
    scene.add(ground);
    const river = new THREE.Mesh(new THREE.PlaneGeometry(26, 2.4), new THREE.MeshLambertMaterial({ color: 0x2b4e6e }));
    river.rotation.x = -Math.PI / 2;
    river.position.y = 0.06;
    scene.add(river);
    // 성(코드 도형 조합) + 깃발/안개
    const castles = mapCastles(DATA.state.open, DATA.state.watch);
    const pickables = [];
    for (const c of castles) {
      const grp = new THREE.Group();
      const body = new THREE.Mesh(new THREE.BoxGeometry(0.9, 0.7, 0.9), new THREE.MeshLambertMaterial({ color: c.kind === 'held' ? 0x9a855a : 0x6b7280, flatShading: true }));
      body.position.y = 0.55;
      grp.add(body);
      const keep = new THREE.Mesh(new THREE.ConeGeometry(0.42, 0.6, 4), new THREE.MeshLambertMaterial({ color: 0x7a6a45, flatShading: true }));
      keep.position.y = 1.2;
      grp.add(keep);
      if (c.flag) {
        const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.02, 0.02, 0.8), new THREE.MeshBasicMaterial({ color: 0xcaa65a }));
        pole.position.y = 1.9;
        grp.add(pole);
        const flag = new THREE.Mesh(new THREE.PlaneGeometry(0.4, 0.22), new THREE.MeshBasicMaterial({ color: 0xd6554a, side: THREE.DoubleSide }));
        flag.position.set(0.22, 2.1, 0);
        grp.add(flag);
        grp.userData.flag = flag;
      }
      if (c.fog > 0) {
        const fog = new THREE.Mesh(new THREE.SphereGeometry(1.1, 8, 6), new THREE.MeshBasicMaterial({ color: 0xcfd6df, transparent: true, opacity: c.fog * 0.55 }));
        fog.position.y = 0.8;
        grp.add(fog);
      }
      grp.position.set(c.x, 0.1, c.z);
      grp.userData.symbol = c.symbol;
      scene.add(grp);
      pickables.push({ grp, body, symbol: c.symbol });
    }
    // 입자: 날씨(비)·바람(동남풍)·승전 불꽃(펄스)
    const mkParticles = (n, color, size) => {
      const g2 = new THREE.BufferGeometry();
      const arr = new Float32Array(n * 3);
      for (let i = 0; i < n * 3; i++) arr[i] = (((i * 2654435761) % 1000) / 1000 - 0.5) * 20;
      g2.setAttribute('position', new THREE.BufferAttribute(arr, 3));
      const pts = new THREE.Points(g2, new THREE.PointsMaterial({ color, size, transparent: true, opacity: 0.7 }));
      return pts;
    };
    let rain = null;
    if (DATA.state.weather === 'defense' && MOTION === 'full') {
      rain = mkParticles(400, 0xa0bee6, 0.07);
      scene.add(rain);
    }
    let windPts = null;
    if (DATA.state.windy && MOTION === 'full') {
      windPts = mkParticles(150, 0xffe2a8, 0.1);
      scene.add(windPts);
    }
    let pulseUntil = 0;
    let pulsePts = null;
    stage = {
      pulse(e) {
        if (MOTION !== 'full') return;
        if (pulsePts) scene.remove(pulsePts);
        pulsePts = mkParticles(200, e.type === 'victory' ? 0xffd700 : e.type === 'enter' ? 0xd6554a : 0x8d99ad, 0.12);
        pulsePts.position.y = 1;
        scene.add(pulsePts);
        pulseUntil = performance.now() + 2500;
      },
      resume() { requestAnimationFrame(loop); }, // 재토글 복귀(루프는 use3d=false면 스스로 멈춘다)
    };
    // 카메라: 자동 회전 + 드래그 회전·휠 확대
    let theta = 0;
    let userTheta = null;
    let radius = 12;
    let dragging = false;
    let lastX = 0;
    canvas.addEventListener('pointerdown', (e) => { dragging = true; lastX = e.clientX; });
    window.addEventListener('pointerup', () => { dragging = false; });
    window.addEventListener('pointermove', (e) => {
      if (dragging) { userTheta = (userTheta == null ? theta : userTheta) + (e.clientX - lastX) * 0.01; lastX = e.clientX; }
    });
    canvas.addEventListener('wheel', (e) => { e.preventDefault(); radius = Math.max(6, Math.min(20, radius + e.deltaY * 0.01)); }, { passive: false });
    // 성 클릭 → 기존 성 카드로 스크롤(보기 전용)
    const ray = new THREE.Raycaster();
    const mouse = new THREE.Vector2();
    canvas.addEventListener('click', (e) => {
      const r = canvas.getBoundingClientRect();
      mouse.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
      ray.setFromCamera(mouse, cam);
      const hit = ray.intersectObjects(pickables.map((p) => p.body));
      if (hit.length) {
        const sym = hit[0].object.parent.userData.symbol;
        const el = [...document.querySelectorAll('.card')].find((x) => x.textContent.includes(sym));
        if (el) { el.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'center' }); el.style.outline = '2px solid #caa65a'; setTimeout(() => { el.style.outline = ''; }, 1600); }
      }
    });
    // 루프: fps 측정(첫 2초 평균 < 20 → 2D 폴백), 백그라운드 정지
    let frames = 0;
    const t0 = performance.now();
    let fpsChecked = localStorage.getItem(LS_MODE) === '3d'; // 수동 3D 강제면 측정 생략
    function fit() {
      const w = canvas.clientWidth || 800;
      const h = canvas.clientHeight || 340;
      renderer.setSize(w, h, false);
      cam.aspect = w / h;
      cam.updateProjectionMatrix();
    }
    fit();
    window.addEventListener('resize', fit);
    function loop() {
      if (!use3d) return; // 2D 전환 시 정지
      if (document.hidden) { requestAnimationFrame(loop); return; } // 백그라운드 정지(렌더 생략)
      frames++;
      const now = performance.now();
      if (!fpsChecked && now - t0 > 2000) {
        fpsChecked = true;
        const avg = frames / ((now - t0) / 1000);
        if (!shouldUse3D({ webglOk: true, avgFps: avg, forced: localStorage.getItem(LS_MODE) || '' })) {
          showBanner('3D 지도 성능 부족', `평균 ${avg.toFixed(0)}fps — 2D로 전환`, 2500);
          setMode(false);
          return;
        }
      }
      if (MOTION === 'full') {
        theta += 0.0012;
        const th = userTheta != null ? userTheta : theta;
        cam.position.set(Math.sin(th) * radius, 7, Math.cos(th) * radius);
        cam.lookAt(0, 0, 0);
        if (rain) { rain.position.y = -((now / 60) % 8); }
        if (windPts) { windPts.position.x = ((now / 40) % 26) - 13; }
        for (const p of pickables) if (p.grp.userData.flag) p.grp.userData.flag.rotation.y = Math.sin(now / 300) * 0.5;
        if (pulsePts) {
          if (now > pulseUntil) { scene.remove(pulsePts); pulsePts = null; } else { pulsePts.position.y = 1 + ((pulseUntil - now) % 500) / 500; }
        }
      } else {
        cam.position.set(0, 7, 11);
        cam.lookAt(0, 0, 0);
      }
      renderer.render(scene, cam);
      requestAnimationFrame(loop);
    }
    requestAnimationFrame(loop);
  } catch (e) {
    showBanner('3D 사용 불가', 'WebGL 미지원 또는 로드 실패 — 2D 화면 유지', 2500);
    setMode(false);
  }
}

// ---- 시작: 모드 결정(WebGL 탐지 → 자동 3D, 저장된 선택 우선) ----
function webglOk() {
  try {
    const c = document.createElement('canvas');
    return !!(c.getContext('webgl2') || c.getContext('webgl'));
  } catch (e) { return false; }
}
const savedMode = localStorage.getItem(LS_MODE) || '';
setMode(shouldUse3D({ webglOk: webglOk(), avgFps: null, forced: savedMode }));
if (ts && soundOn) ts.textContent = '[소리: 켜짐]';

// 상시 장면(상태 기반 — 로드마다, reduced면 생략): 배너 순차(최대 3개, 3초 간격) +
// 성벽 경보/깃발 근접은 해당 성 카드 하이라이트(지령 장면 4·5 — 군사 지적 043 반영)
function highlightCard(symbol, cls) {
  const el = [...document.querySelectorAll('.card')].find((x) => x.textContent.includes(symbol));
  if (el) el.classList.add(cls);
}
if (MOTION === 'full') {
  const nowK = new Date(Date.now() + 9 * 3600e3);
  const ambient = ambientScenes(DATA.state, nowK.getUTCHours() * 60 + nowK.getUTCMinutes());
  for (const a of ambient) {
    if (a.type === 'wall_alert') highlightCard(a.symbol, 'alert-wall');
    if (a.type === 'flag_near') highlightCard(a.symbol, 'alert-flag');
    if (a.type === 'fog_lift') highlightCard(a.symbol, 'fog-lifting'); // 장면 10: 안개 서서히 걷힘
  }
  const bannerable = ambient.filter((a) => SCENE_TEXT[a.type]).slice(0, 3);
  bannerable.forEach((a, i) => {
    setTimeout(() => {
      if (queue.length) return; // 큰 사건 재생이 우선
      const txt = SCENE_TEXT[a.type](a);
      showBanner(txt[0], txt[1], 2600);
    }, 800 + i * 3200);
  });
}
// 큰 사건 재생 시작(페이지 안정 후)
setTimeout(drainQueue, 1200);
