'use strict';

// 리팩토링 동작 동일 검증 도구(지령 051 ③ — 보존용. 군사 지적 051 하4: 재현 가능하게 레포에).
// 사용: node bin/verify-refactor.js <출력.json>  — 운영 장부는 읽기만, 관문 검사는 사본 dry-run.
// 전후 덤프를 각각 만들어 diff 0이면 동작 동일. 실서버 주문 0.
// 지령 051 ③ 동작 동일 검증 — 12월 운영 입력(스냅샷·장부 사본)으로 전후 출력 비교.
// 읽기 전용: 운영 장부를 읽기만 하고, 쓰기는 사본(임시 dir)에서만.
const fs = require('fs');
const path = require('path');
const os = require('os');
process.env.GUJIGA_DATA_DIR = ''; delete process.env.GUJIGA_DATA_DIR;
const REPO = require('path').join(__dirname, '..');
const D = process.env.GUJIGA_DATA_DIR || path.join(os.homedir(), 'gujiga-data'); // OS·계정 중립(군사 지적)
const judge = require(path.join(REPO, 'src/judge'));
const corePlan = require(path.join(REPO, 'src/core_plan'));
const council = require(path.join(REPO, 'src/council'));
const gate = require(path.join(REPO, 'src/gate'));
const gunshi = require(path.join(REPO, 'src/gunshi'));
const out = { judge: [], verify: [], apprentice: [], longTrigger: [], gateDry: [] };

if (!process.argv[2]) { console.error('사용: node bin/verify-refactor.js <출력.json>'); process.exit(1); }
(async () => {
  // 1) 12월 전 스냅샷의 judgeInputs → judgeAll(weather·stage·signals)
  const snapDir = path.join(D, 'market_snapshot');
  const files = fs.readdirSync(snapDir).filter(f => /^2026-12-\d{2}/.test(f) && f.endsWith('.json')).sort();
  for (const f of files) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(snapDir, f), 'utf8'));
      const inp = j.judgeInputs || j.judge_inputs || j.inputs;
      if (!inp) { out.judge.push([f, 'no-inputs']); continue; }
      const r = judge.judgeAll(inp, []);
      out.judge.push([f, r.weather, r.stage, r.signals.map(s => (s.on ? 1 : 0)).join('')]);
    } catch (e) { out.judge.push([f, 'err', String(e.message).slice(0, 60)]); }
  }
  // 2) verifyNumbers 대표 입력(050 수정 분 — 명칭·수치)
  const VI = { kospi_close: 5006.03, us_summary: 'S&P -0.3%' };
  for (const t of ['S&P500 반등', 'S&P 5006으로', '코스피 5,006.03', '지수 500포인트', '코스피200.']) {
    out.verify.push([t, gunshi.verifyNumbers(t, VI).ok]);
  }
  // 3) 결정적 책사 함수(견습·승격 일부)
  out.apprentice.push(['조운', JSON.stringify(council.APPRENTICE_FNS['조운']({ agenda_type: 'hold', inputs: { stopDistPct: 2.1 } }))]);
  out.apprentice.push(['등애', JSON.stringify(council.APPRENTICE_FNS['등애']({ agenda_type: 'entry', inputs: { ration: { cashAfterPct: 8 } } }))]);
  // 4) 장기 몫 판정(dip/drop/safety)
  const flat = (n, b) => Array.from({ length: n }, () => b);
  out.longTrigger.push(JSON.stringify(corePlan.judgeLongTrigger(flat(25, 82000))));
  out.longTrigger.push(JSON.stringify(corePlan.judgeLongTrigger(flat(23, 80000).concat([90000, 88200]))));
  out.longTrigger.push(corePlan.monthEndSafetyDay('2027-01', {}), corePlan.monthEndSafetyDay('2027-02', {}));
  // 5) 관문 dryRun — 운영 '사본'으로 대표 출사표 3종(장기 통과·장기 한도 초과·현금 부족)
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'v051-'));
  fs.cpSync(path.join(D, 'state'), path.join(tmp, 'state'), { recursive: true });
  for (const L of ['daily_account_snapshot', 'captive_ledger', 'order_log']) {
    const s = path.join(D, 'ledger', L);
    if (fs.existsSync(s)) fs.cpSync(s, path.join(tmp, 'ledger', L), { recursive: true });
  }
  // HYP-CORE가 운영에 없을 수 있어 사본에 보충(비교 목적 — 전후 동일 조건)
  const st = require(path.join(REPO, 'src/state'));
  const book = st.read('hypothesis_book', { dataDir: tmp }) || { items: [] };
  if (!book.items.some(x => x.id === 'HYP-CORE')) {
    book.items.push({ id: 'HYP-CORE', status: 'verified', citable: true, statement: 'v' });
    st.write('hypothesis_book', book, { dataDir: tmp });
  }
  const wl = st.read('watchlist', { dataDir: tmp }) || [];
  if (!wl.some(w => w.symbol === '360750')) { wl.push({ symbol: '360750', status: 'ready' }); st.write('watchlist', wl, { dataDir: tmp }); }
  const adapter = {
    balance: async () => ({ rt: '0', total: 512000, cash: 429689, holdings: [] }),
    dailyCandle: async () => { throw new Error('nocandle'); },
  };
  const mk = (over) => Object.assign({
    account_type: 'real', symbol: '069500', side: 'buy', qty: 1, price: 82000,
    entry_low: 82000, entry_high: 82000, stop_price: 57400, target_price: 106600,
    deadline: '2027-12-31', troops: 8, hypothesis_ids: ['HYP-CORE'],
    // 검증 픽스처 — dryRun+사본+가짜 adapter라 실전송 불가
    user_confirmed: true, created_by: 'aside_chat', reason: 'v', slot: 'long', request_id: 'core-long-20270105-069500',
  }, over);
  const cases = [
    ['장기 1주', mk({})],
    ['장기 한도 초과', mk({ qty: 4, price: 82000, troops: 32 })],
    ['모의 nation 없음', mk({ account_type: 'paper', nation: undefined, slot: undefined, request_id: undefined })],
    ['시장가', mk({ price: 0.5 })],
  ];
  for (const [label, d] of cases) {
    const r = await gate.submit(d, { dataDir: tmp, adapter, dryRun: true, now: new Date('2027-01-05T10:00:00+09:00') });
    out.gateDry.push([label, r.ok === true, r.reason || null]);
  }
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.writeFileSync(process.argv[2], JSON.stringify(out, null, 1), 'utf8');
  console.log('dumped', process.argv[2]);
})();
