'use strict';

// 백테스트 데이터 계층 — 일봉 히스토리 캐시 (지령 019)
//
// 한 줄 요약: 과거 몇 년치 일봉을 관문 경유(조회 전용)로 한 번 수집해
// `<운영 데이터>\history\<심볼>.json`에 쌓아두고, 백테스트는 캐시만 읽는다.
//
// 원칙:
//  - KIS 기간별 시세는 한 번에 최대 100건 — 구간을 쪼개 과거로 거슬러 반복 조회.
//  - 이어받기: 캐시에 이미 있는 구간은 다시 받지 않는다(끊겨도 재실행하면 이어서).
//  - 출처 강제: krx_official 봉만 저장(비공식 출처 섞이면 거부 — 채점·백테스트 오염 방지).
//  - 속도 제한은 관문/어댑터의 호출 간격(gap)이 자연 적용 — 여기서 추가 지연 없음.

const fs = require('node:fs');
const path = require('node:path');

const paths = require('./paths');

const CHUNK_CAL_DAYS = 140; // 달력일 — 거래일 약 95개(KIS 100건 한도 안)

function cacheFile(symbol, opts) {
  return path.join(paths.resolveDataDir(opts), 'history', `${symbol}.json`);
}

function loadCache(symbol, opts) {
  const f = cacheFile(symbol, opts);
  if (!fs.existsSync(f)) return null;
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return null; }
}

// 캐시의 일봉 배열만(없으면 null) — 백테스트 러너용, 조회 0
function loadBars(symbol, opts) {
  const c = loadCache(symbol, opts);
  return c && Array.isArray(c.bars) ? c.bars : null;
}

function ymdOf(dateStr) { return dateStr.replace(/-/g, ''); }
function dateStr(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function addDays(dateStr0, n) {
  const d = new Date(`${dateStr0}T00:00:00`);
  d.setDate(d.getDate() + n);
  return dateStr(d);
}

// 한 구간 수집: [from, to]를 과거로 거슬러 CHUNK 단위 조회해 bars 맵에 합침
async function fetchSpan(fetchRange, from, to, byDate) {
  let end = to;
  while (end >= from) {
    const start = addDays(end, -(CHUNK_CAL_DAYS - 1)) < from ? from : addDays(end, -(CHUNK_CAL_DAYS - 1));
    const rows = await fetchRange(ymdOf(start), ymdOf(end));
    for (const b of rows || []) {
      if (b.source !== 'krx_official') throw new Error(`히스토리 수집 거부: 출처는 krx_official만(받음: ${b.source || '없음'})`);
      if (b.date >= from && b.date <= to) byDate.set(b.date, b);
    }
    // 응답이 구간을 전부 못 덮으면(100건 한도) 가장 과거 응답일 앞으로 당겨 반복
    const oldest = (rows || []).length > 0 ? rows[0].date : null;
    if (oldest != null && oldest > start) {
      end = addDays(oldest, -1); // 같은 구간의 더 과거 부분 재조회
    } else {
      end = addDays(start, -1); // 구간 완료 — 다음(더 과거) 구간
    }
  }
}

// 수집(이어받기): opts { dataDir, from('YYYY-MM-DD'), to, fetchRange(startYmd, endYmd)→bars }
// 반환 { bars(오름차순·중복 없음), fetched(이번에 받은 수) }
async function collect(symbol, opts) {
  const { from, to, fetchRange } = opts;
  if (!from || !to || typeof fetchRange !== 'function') throw new Error('from·to·fetchRange 필수');
  const prev = loadCache(symbol, opts);
  const byDate = new Map();
  for (const b of (prev && prev.bars) || []) byDate.set(b.date, b);
  const had = byDate.size;

  // 빠진 구간만 계산(이어받기): 캐시가 비었으면 전체, 있으면 과거 끝 + '마지막 날짜부터' 최신.
  // 마지막 캐시 봉은 항상 재조회(군사 지적 2건 대응): ① 장중 수집된 잠정 봉이 영구 고착되는 것 방지
  // ② 수정주가(분배락 재조정) 기준이 캐시와 어긋나면 감지 — 값 불일치 시 전체 재수집.
  const spans = [];
  if (had === 0) {
    spans.push([from, to]);
  } else {
    const have = [...byDate.keys()].sort();
    const last = have[have.length - 1];
    if (from < have[0]) spans.push([from, addDays(have[0], -1)]);
    if (to >= last) {
      const prevLastBar = byDate.get(last);
      const probe = new Map();
      await fetchSpan(fetchRange, last, to, probe);
      const fresh = probe.get(last);
      if (fresh && prevLastBar && fresh.close !== prevLastBar.close) {
        // 기준 어긋남(장중 잠정치였거나 수정주가 재조정) — 캐시 전체 무효화 후 전 구간 재수집
        byDate.clear();
        spans.length = 0;
        spans.push([from, to]);
      } else {
        for (const [k, v] of probe) byDate.set(k, v);
      }
    }
  }
  for (const [s, e] of spans) await fetchSpan(fetchRange, s, e, byDate);

  const bars = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
  // 중간 결측 경고(휴장과 구별 불가 — 5달력일 초과 간격만 알림, 복구는 수동 판단)
  const gaps = [];
  for (let i = 1; i < bars.length; i++) {
    const diff = (new Date(`${bars[i].date}T00:00:00`) - new Date(`${bars[i - 1].date}T00:00:00`)) / 864e5;
    if (diff > 5) gaps.push(`${bars[i - 1].date}~${bars[i].date}(${diff}일)`);
  }
  const dir = path.join(paths.resolveDataDir(opts), 'history');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(cacheFile(symbol, opts), JSON.stringify({
    symbol, bars, source: 'krx_official',
    adjusted: '0', // 수정주가 기준(FID_ORG_ADJ_PRC) — 분배락 재조정 감지의 기록(군사 지적)
    from: bars.length ? bars[0].date : null, to: bars.length ? bars[bars.length - 1].date : null,
    gaps, // 5달력일 초과 간격(휴장 가능성 포함 — 참고)
    updated_at: new Date().toISOString(),
  }), 'utf8');
  return { bars, fetched: byDate.size - had, gaps };
}

module.exports = { collect, loadBars, loadCache };
