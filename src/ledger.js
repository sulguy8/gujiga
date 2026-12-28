'use strict';

// 원장 유틸 — append-only(추가 전용)
//
// 불변식(ARC-002 / DAT-002): 원장은 "추가만" 한다. 수정·삭제 API는
// 아예 존재하지 않는다(감사 추적을 깨지 않기 위함). 노출은 append(쓰기)와
// readAll(읽기 전용 — 지령 051에서 20여 파일의 중복 읽기를 통합) 둘뿐이다.
//
// 저장 형식: jsonl — 1행 = 1이벤트. 월별 파일로 분할한다.
//   <dataDir>/ledger/<name>/<YYYY-MM>.jsonl

const fs = require('node:fs');
const path = require('node:path');
const paths = require('./paths');

// name  : 원장 이름(order_log·violation·rule_change·captive_ledger)
// record: 기록할 이벤트 객체(1행이 됨)
// opts  : { dataDir, now } — now는 record.created_at이 없을 때의 월 분할 기준
// 반환  : 기록된 파일의 절대경로
function append(name, record, opts) {
  if (!name || typeof name !== 'string') {
    throw new Error('원장 이름(name)이 필요합니다.');
  }
  if (record === null || typeof record !== 'object' || Array.isArray(record)) {
    throw new Error('기록 대상(record)은 객체여야 합니다.');
  }

  const dataDir = paths.resolveDataDir(opts);
  const month = paths.monthKey(record, opts && opts.now);
  const file = paths.ledgerFile(dataDir, name, month);

  // 디렉터리가 없으면 생성(파일 없을 때 첫 append = 생성 후 기록).
  fs.mkdirSync(path.dirname(file), { recursive: true });

  // JSON.stringify는 문자열 값 안의 개행(\n·\r)을 이스케이프하므로
  // 입력에 개행이 있어도 물리적으로 1행이 유지된다(jsonl 불변식).
  const line = JSON.stringify(record) + '\n';

  // appendFileSync: 기존 내용을 건드리지 않고 끝에만 덧붙인다(덮어쓰기 없음).
  fs.appendFileSync(file, line, 'utf8');

  return file;
}

// 전체 읽기(지령 051 — 20여 파일에 중복이던 jsonl 읽기를 한 곳으로).
// append-only 불변식은 그대로다: 이 함수는 '읽기'만 하며 수정·삭제 API는 여전히 없다.
// 월별 파일을 이름순(= 시간순)으로 읽는다. 파싱 실패는 기존 중복 구현들과 같이 throw.
function readAll(name, opts) {
  const dir = paths.ledgerDir(paths.resolveDataDir(opts), name);
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const f of fs.readdirSync(dir).sort()) {
    if (!f.endsWith('.jsonl')) continue;
    for (const line of fs.readFileSync(path.join(dir, f), 'utf8').split('\n')) {
      if (line.trim()) out.push(JSON.parse(line));
    }
  }
  return out;
}

// 수정·삭제 함수는 두지 않는다(AC1·TST-001 시나리오3) — append + 읽기(readAll)만.
module.exports = { append, readAll };
