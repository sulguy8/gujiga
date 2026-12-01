'use strict';

// 히스토리 일봉 수집(지령 019 — 관문 경유 조회 전용, 재실행 시 이어받기)
// 사용: node bin\collect-history.js [from=2021-01-01] [to=오늘]
// 대상: KODEX 200(069500 — 종목), KOSPI(0001 — 지수). 캐시: <운영 데이터>\history\

const gate = require('../src/gate');
const history = require('../src/history');

const from = process.argv[2] || '2021-01-01';
const to = process.argv[3] || new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
const gateOpts = {}; // 운영 기본(키·포트 — 관문이 처리)

async function main() {
  console.log(`수집 구간 ${from} ~ ${to} (관문 경유 조회 전용 — 주문 0)`);
  const t0 = Date.now();
  const kodex = await history.collect('069500', {
    from, to,
    fetchRange: (s, e) => gate.query('real', 'dailyCandleRange', ['069500', s, e], gateOpts),
  });
  console.log(`KODEX 200: ${kodex.bars.length}봉(신규 ${kodex.fetched})`);
  const kospi = await history.collect('KOSPI', {
    from, to,
    fetchRange: (s, e) => gate.query('real', 'dailyIndexCandleRange', ['0001', s, e], gateOpts),
  });
  console.log(`KOSPI: ${kospi.bars.length}봉(신규 ${kospi.fetched})`);
  console.log(`완료 — ${Math.round((Date.now() - t0) / 1000)}초`);
}

if (!process.argv.includes('--investor')) main().catch((e) => { console.error('수집 실패:', e.message); process.exit(1); });

// 시장 투자자(외국인 순매수) 과거치 수집(지령 021 B1 — 신호 4용. 기준일을 거슬러 반복 조회)
// 사용: node bin\collect-history.js --investor [from]
if (process.argv.includes('--investor')) {
  (async () => {
    const paths = require('../src/paths');
    const fs = require('node:fs');
    const path = require('node:path');
    const fromArg = (process.argv[process.argv.indexOf('--investor') + 1] || '2021-01-01');
    const byDate = new Map();
    let baseYmd = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
    for (let i = 0; i < 12; i++) { // 300행/회 — 5년이면 5~6회(안전 상한 12)
      const rows = await gate.query('real', 'investorDailyAt', [baseYmd, 300], gateOpts);
      if (!rows.length) break;
      for (const r of rows) if (r.date >= fromArg) byDate.set(r.date, r.foreignNet);
      await new Promise((r2) => setTimeout(r2, 300)); // 호출 간 추가 여유(어댑터 gap 1.2s 위에 보수적)
      const oldest = rows[rows.length - 1].date;
      console.log(`  ${oldest} ~ ${rows[0].date} (${rows.length}행)`);
      if (oldest <= fromArg) break;
      const d = new Date(`${oldest}T00:00:00`);
      d.setDate(d.getDate() - 1);
      baseYmd = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
    }
    const points = [...byDate.entries()].map(([date, foreignNet]) => ({ date, value: foreignNet }))
      .sort((a, b) => a.date.localeCompare(b.date));
    const dir = path.join(paths.resolveDataDir({}), 'history');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'INVESTOR.json'), JSON.stringify({
      series: 'kospi_foreign_net', source: 'kis_FHPTJ04040000', points, updated_at: new Date().toISOString(),
    }), 'utf8');
    console.log(`투자자(외국인 순매수): ${points.length}일 저장`);
    process.exit(0);
  })().catch((e) => { console.error('투자자 수집 실패:', e.message); process.exit(1); });
}
