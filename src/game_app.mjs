// 적벽 군영 클라이언트(지령 043) — 보기 전용: 서버 쓰기 0(본 사건은 localStorage만).
// 외부 참조 0: three.js는 로컬 vendoring(/game/vendor/...), 소리는 WebAudio 합성음(기본 꺼짐).
import { filterUnseen, ambientScenes, shouldUse3D, motionLevel, mapCastles, createFpsMeter, BIG_TYPES } from './scenes.js';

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
    // alpha: 하늘은 CSS 그라데이션(천시별 — 지령 044 B1, 완전 검정 금지)이 비치게 투명 렌더
    const renderer = new THREE.WebGLRenderer({ canvas, antialias: false, alpha: true });
    renderer.setClearColor(0x000000, 0);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
    const scene = new THREE.Scene();
    // 약한 거리 안개(B3) — 색은 천시별 하늘 하단색에 맞춤(군사 지적 044: 맑은 날 톤 불일치)
    const fogColor = DATA.state.weather === 'attack' ? 0x9db8d8 : DATA.state.weather === 'defense' ? 0x46546a : 0x6b7687;
    scene.fog = new THREE.Fog(fogColor, 16, 34);
    const cam = new THREE.PerspectiveCamera(50, 2, 0.1, 100);
    scene.add(new THREE.AmbientLight(0xaabbcc, 0.9));
    const sun = new THREE.DirectionalLight(0xffe2a8, DATA.state.weather === 'attack' ? 1.2 : DATA.state.weather === 'defense' ? 0.45 : 0.75);
    sun.position.set(6, 10, 4);
    scene.add(sun);
    // 지형: 낮은 폴리곤(결정적 요철) + 강(가운데 한 줄기 — B3)
    const geo = new THREE.PlaneGeometry(26, 26, 24, 24);
    const pos = geo.attributes.position;
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i);
      const y = pos.getY(i);
      const nearRiver = Math.abs(y) < 1.6 ? 0 : 1; // 강가는 평평하게
      pos.setZ(i, nearRiver * ((Math.sin(x * 0.7) + Math.cos(y * 0.9)) * 0.35 + ((Math.abs(x * 13 + y * 7) % 1) - 0.5) * 0.25));
    }
    geo.computeVertexNormals();
    const ground = new THREE.Mesh(geo, new THREE.MeshLambertMaterial({ color: 0x4a6a44, flatShading: true }));
    ground.rotation.x = -Math.PI / 2;
    scene.add(ground);
    const river = new THREE.Mesh(new THREE.PlaneGeometry(26, 2.4), new THREE.MeshLambertMaterial({ color: 0x3a6a96 }));
    river.rotation.x = -Math.PI / 2;
    river.position.y = 0.06;
    scene.add(river);
    // 이름표(B2): 캔버스 텍스처 스프라이트(종목명·현재가) — 시스템 폰트, 외부 자원 0
    const label = (text) => {
      const cv = document.createElement('canvas');
      cv.width = 256;
      cv.height = 64;
      const cx = cv.getContext('2d');
      cx.fillStyle = 'rgba(20,16,10,0.65)';
      cx.fillRect(0, 0, 256, 64);
      cx.strokeStyle = '#caa65a';
      cx.strokeRect(1, 1, 254, 62);
      cx.fillStyle = '#e8e2d2';
      cx.font = 'bold 26px sans-serif';
      cx.textAlign = 'center';
      cx.fillText(text, 128, 42);
      const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: new THREE.CanvasTexture(cv), transparent: true }));
      sp.scale.set(2.4, 0.6, 1);
      return sp;
    };
    // 성(B2): 성벽 4변 + 모서리 망루 + 중앙 천수 + 깃발. 관심 성은 안개 '입자'(구 껍데기 대신)
    const castles = mapCastles(DATA.state.open, DATA.state.watch);
    const priceOf = (sym) => {
      const o = (DATA.state.open || []).find((p) => p.symbol === sym) || (DATA.state.watch || []).find((p) => p.symbol === sym);
      return o && o.price != null ? Number(o.price).toLocaleString() : null;
    };
    const pickables = [];
    const heldCenters = [];
    for (const c of castles) {
      const grp = new THREE.Group();
      const wallMat = new THREE.MeshLambertMaterial({ color: c.kind === 'held' ? 0x9a855a : 0x76808c, flatShading: true });
      // 성벽(둘레 4변)
      for (const [wx, wz, ww, wd] of [[0, 0.55, 1.3, 0.14], [0, -0.55, 1.3, 0.14], [0.58, 0, 0.14, 1.0], [-0.58, 0, 0.14, 1.0]]) {
        const wall = new THREE.Mesh(new THREE.BoxGeometry(ww, 0.5, wd), wallMat);
        wall.position.set(wx, 0.35, wz);
        grp.add(wall);
      }
      // 모서리 망루 4개
      for (const [tx, tz] of [[0.58, 0.55], [-0.58, 0.55], [0.58, -0.55], [-0.58, -0.55]]) {
        const tower = new THREE.Mesh(new THREE.BoxGeometry(0.24, 0.8, 0.24), wallMat);
        tower.position.set(tx, 0.5, tz);
        grp.add(tower);
        const roof = new THREE.Mesh(new THREE.ConeGeometry(0.2, 0.25, 4), new THREE.MeshLambertMaterial({ color: 0x6a5a3a, flatShading: true }));
        roof.position.set(tx, 1.0, tz);
        grp.add(roof);
      }
      // 중앙 천수(본채) — 피킹 대상
      const body = new THREE.Mesh(new THREE.BoxGeometry(0.6, 0.9, 0.6), wallMat);
      body.position.y = 0.55;
      grp.add(body);
      const keep = new THREE.Mesh(new THREE.ConeGeometry(0.5, 0.55, 4), new THREE.MeshLambertMaterial({ color: 0x7a6a45, flatShading: true }));
      keep.position.y = 1.3;
      grp.add(keep);
      if (c.flag) {
        const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.02, 0.02, 0.9), new THREE.MeshBasicMaterial({ color: 0xcaa65a }));
        pole.position.y = 2.0;
        grp.add(pole);
        const flag = new THREE.Mesh(new THREE.PlaneGeometry(0.45, 0.25), new THREE.MeshBasicMaterial({ color: 0xd6554a, side: THREE.DoubleSide }));
        flag.position.set(0.24, 2.2, 0);
        grp.add(flag);
        grp.userData.flag = flag;
      }
      if (c.fog > 0) {
        // 안개 입자(지령 044 B2 — 구 껍데기 대체): 성 주변 옅은 점 구름. 정지물이라
        // 모션 축소와 무관(게이트 제거 — 군사 지적 044: 축소 사용자도 '관심 성 안개' 정보 유지)
        const n = 60;
        const fg = new THREE.BufferGeometry();
        const arr = new Float32Array(n * 3);
        for (let i = 0; i < n; i++) {
          const h = ((i * 2654435761) % 1000) / 1000;
          const a = h * Math.PI * 2;
          const rr = 0.7 + h * 0.9;
          arr[i * 3] = Math.cos(a) * rr;
          arr[i * 3 + 1] = 0.3 + ((i * 97) % 100) / 100 * 1.2;
          arr[i * 3 + 2] = Math.sin(a) * rr;
        }
        fg.setAttribute('position', new THREE.BufferAttribute(arr, 3));
        const fogPts = new THREE.Points(fg, new THREE.PointsMaterial({ color: 0xcfd6df, size: 0.16, transparent: true, opacity: Math.min(0.75, c.fog) }));
        grp.add(fogPts);
      }
      // 이름표 상시(B2): 종목명 + 현재가
      const pr = priceOf(c.symbol);
      const sp = label(pr ? `${c.name} ${pr}` : c.name);
      sp.position.y = 2.7;
      grp.add(sp);
      grp.position.set(c.x, 0.1, c.z);
      grp.userData.symbol = c.symbol;
      scene.add(grp);
      pickables.push({ grp, body, symbol: c.symbol });
      if (c.kind === 'held') heldCenters.push({ x: c.x, z: c.z });
    }
    // 길(B3): 중심(본진)에서 각 성으로 — 관심 성 길 밝기는 '상단까지 거리'가 가까울수록 밝게
    for (const c of castles) {
      const w = (DATA.state.watch || []).find((x) => x.symbol === c.symbol);
      const near = w && w.fogNearPct != null ? Math.max(0, 1 - Math.abs(w.fogNearPct) / 12) : (c.kind === 'held' ? 1 : 0.25);
      const lg = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(0, 0.12, 0), new THREE.Vector3(c.x, 0.12, c.z)]);
      scene.add(new THREE.Line(lg, new THREE.LineBasicMaterial({ color: 0xcaa65a, transparent: true, opacity: 0.15 + near * 0.55 })));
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
      // 재토글 복귀 — 옛 rAF 체인이 아직 살아 있으면 새로 걸지 않는다(이중 루프 방지, 군사 지적 044)
      resume() { if (!looping) { lastT = null; requestAnimationFrame(loop); } },
    };
    // 카메라(B4): 처음엔 보유 성이 화면 가운데 오게(보유 평균 방향에서 바라봄),
    // 자동 회전은 한 바퀴 약 75초(60초 이상), 마우스 조작 시 자동 회전 멈춤(userTheta 고정).
    const heldAvg = heldCenters.length
      ? heldCenters.reduce((s, c) => ({ x: s.x + c.x / heldCenters.length, z: s.z + c.z / heldCenters.length }), { x: 0, z: 0 })
      : null;
    let theta = heldAvg ? Math.atan2(heldAvg.x, heldAvg.z) : 0;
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
    // 루프: fps 측정은 '보이는 동안' 연속 2초만(지령 044 A1 — 백그라운드로 열린 탭이
    // 저fps로 오판돼 2D로 떨어지던 버그). 숨김이 끼면 측정 리셋(createFpsMeter).
    const meter = createFpsMeter(2000);
    let fpsChecked = localStorage.getItem(LS_MODE) === '3d'; // 수동 3D 강제면 측정 생략
    let looping = false; // 루프 체인 생존 여부(resume 이중 스케줄 방지)
    let lastT = null; // 직전 프레임 시각 — 회전은 시간 기반(주사율 무관)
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
      if (!use3d) { looping = false; return; } // 2D 전환 시 정지
      looping = true;
      const now = performance.now();
      if (document.hidden) { meter.tick(now, true); lastT = null; requestAnimationFrame(loop); return; } // 백그라운드: 렌더·측정 보류
      if (!fpsChecked) {
        const avg = meter.tick(now, false);
        if (avg != null) {
          fpsChecked = true;
          if (!shouldUse3D({ webglOk: true, avgFps: avg, forced: localStorage.getItem(LS_MODE) || '' })) {
            showBanner('3D 지도 성능 부족', `평균 ${avg.toFixed(0)}fps — 2D로 전환`, 2500);
            looping = false; // 체인 종료 표시 — 안 하면 이후 수동 3D 재토글 때 resume 가드가 재가동을 막는다
            setMode(false);
            return;
          }
        }
      }
      // 자동 회전은 시간 기반 0.084 rad/s(한 바퀴 약 75초 — 주사율 무관, 군사 지적 044).
      // dt 상한 0.1s: 탭 전환 직후 큰 점프 방지.
      const dt = lastT == null ? 0 : Math.min(0.1, (now - lastT) / 1000);
      lastT = now;
      if (MOTION === 'full') {
        theta += dt * 0.084;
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
        // 모션 축소: 자동 회전 없이 고정 — 방향은 보유 성 평균(초기 theta, 군사 지적 044)
        const th = userTheta != null ? userTheta : theta;
        cam.position.set(Math.sin(th) * radius, 7, Math.cos(th) * radius);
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
