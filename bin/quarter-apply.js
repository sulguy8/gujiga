'use strict';

// 분기 회의 결정 일괄 적용 (지령 029 B) — 실행은 '군주'가 장 마감 뒤 직접.
// 승인(approve)은 사람 전용(OCTET 불변식 1) — 이 스크립트는 군주가 CLI로 하는 승인의 일괄형이며,
// AI(장수)는 작성·테스트만 하고 실행하지 않는다.
//
// 사용(기본 dry-run — 바뀔 내용만 출력, 아무것도 안 바꿈):
//   node bin\quarter-apply.js --core-mode=mix --mix-ratio=50 --budget=1000000 --scout-active=true
// 실제 반영:
//   ... --apply
// 재기동은 하지 않는다 — 마지막 줄에 재기동 명령만 안내.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// 승인 카드 상수(보고 027 10절 + 029 + 031 추가분) — 보고 031 F절에 같은 표.
const CARDS = {
  draft: ['REQ-038', 'REQ-039', 'REQ-040', 'REQ-041', 'REQ-042', 'REQ-043', 'REQ-044', 'DAT-018', 'DAT-019', 'RET-001', 'RET-002'], // 031 추가: REQ-043(책사 부대)·REQ-044(결정 분류)·DAT-019(corps_ledger)
  needs_review: ['REQ-001', 'REQ-027', 'REQ-028', 'REQ-032', 'REQ-033', 'ARC-003', 'ARC-010', 'DAT-014', 'DAT-016'], // 031 추가: REQ-027(출금 반영 보강)
  tasks: ['TSK-003', 'TSK-006', 'TSK-012', 'TSK-020', 'TSK-024', 'TSK-025', 'TSK-029', 'TSK-031', 'TSK-032'],
};

const CORE_MODES = ['off', 'hold', 'mix', 'signal'];
const MIX_RATIOS = [30, 50, 70];

function parseArgs(argv) {
  const out = { apply: false };
  for (const a of argv) {
    if (a === '--apply') out.apply = true;
    else if (a === '--dry-run') out.apply = false;
    else if (a.startsWith('--core-mode=')) out.coreMode = a.split('=')[1];
    else if (a.startsWith('--mix-ratio=')) out.mixRatio = Number(a.split('=')[1]);
    else if (a.startsWith('--budget=')) out.budget = Number(a.split('=')[1]);
    else if (a.startsWith('--scout-active=')) out.scoutActive = a.split('=')[1];
    else return { error: `알 수 없는 인자: ${a}` };
  }
  return out;
}

// 값 검증 — 잘못된 값은 거부(테스트 대상)
function validate(args) {
  const errs = [];
  if (args.coreMode != null && !CORE_MODES.includes(args.coreMode)) errs.push(`core-mode는 ${CORE_MODES.join('/')} 중 하나: ${args.coreMode}`);
  if (args.mixRatio != null && !MIX_RATIOS.includes(args.mixRatio)) errs.push(`mix-ratio는 ${MIX_RATIOS.join('/')} 중 하나(보유 몫 %): ${args.mixRatio}`);
  if (args.budget != null && (!Number.isInteger(args.budget) || args.budget < 0)) errs.push(`budget은 0 이상 정수(원): ${args.budget}`);
  if (args.scoutActive != null && !['true', 'false'].includes(args.scoutActive)) errs.push(`scout-active는 true/false: ${args.scoutActive}`);
  return errs;
}

// config 변경 계획(쓰기 전 diff 산출 — dry-run 출력용)
function planConfig(args, repoDir) {
  const plans = [];
  const load = (f) => JSON.parse(fs.readFileSync(path.join(repoDir, 'config', f), 'utf8'));
  if (args.coreMode != null || args.mixRatio != null || args.budget != null) {
    const cur = load('core.json');
    const next = Object.assign({}, cur);
    if (args.coreMode != null) next.mode = args.coreMode;
    if (args.mixRatio != null) next.mix_ratio = args.mixRatio;
    if (args.budget != null) next.budget_won = args.budget;
    plans.push({ file: 'core.json', cur, next, changed: JSON.stringify(cur) !== JSON.stringify(next) });
  }
  if (args.scoutActive != null) {
    const cur = load('scout.json');
    const next = Object.assign({}, cur, { active: args.scoutActive === 'true' });
    plans.push({ file: 'scout.json', cur, next, changed: cur.active !== next.active });
  }
  return plans;
}

// octet 승인 1건 — 이미 승인된 카드는 건너뜀(출력 메시지로 감지). octetCmd는 테스트 주입용.
function approveCard(id, octetCmd) {
  const r = spawnSync(octetCmd || 'octet', ['approve', id], { encoding: 'utf8', shell: process.platform === 'win32' });
  const out = `${r.stdout || ''}${r.stderr || ''}`;
  if (r.status === 0) return { id, result: 'approved' };
  if (/already approved|이미 승인|이미 approved/i.test(out)) return { id, result: 'skipped(이미 승인)' }; // 좁은 패턴 — 'not approved' 류 실패를 건너뜀으로 오분류하지 않는다(군사 지적 12/14)
  return { id, result: `실패: ${out.trim().slice(0, 120) || 'exit ' + r.status}` };
}

function run(argv, opts) {
  opts = opts || {};
  const repoDir = opts.repoDir || path.join(__dirname, '..');
  const log = opts.log || console.log;
  const args = parseArgs(argv);
  if (args.error) { log(args.error); return 1; }
  const errs = validate(args);
  if (errs.length) { for (const e of errs) log(`거부: ${e}`); return 1; }

  const plans = planConfig(args, repoDir);
  const allCards = [...CARDS.draft, ...CARDS.needs_review, ...CARDS.tasks];
  log(args.apply ? '=== 적용 모드 ===' : '=== dry-run(기본) — 아무것도 바꾸지 않음. 반영은 --apply ===');
  for (const p of plans) {
    log(`[config/${p.file}] ${p.changed ? '변경' : '변경 없음'}: ${JSON.stringify(stripComment(p.cur))} -> ${JSON.stringify(stripComment(p.next))}`);
  }
  log(`[octet 승인 대상 ${allCards.length}건] draft ${CARDS.draft.length} + 재승인 ${CARDS.needs_review.length} + TSK ${CARDS.tasks.length}`);
  log('  ' + allCards.join(' '));
  log('확인 1건(승인 시): DAT-002 order_type enum에 scout·status에 dryrun_pass 추가 여부 - 카드 본문 참조(보고 027 10절)');

  if (!args.apply) {
    log('dry-run 끝 — 반영하려면 같은 인자에 --apply');
    return 0;
  }
  // --- 실제 반영(군주 실행 전제) ---
  for (const p of plans) {
    if (!p.changed) continue;
    fs.writeFileSync(path.join(repoDir, 'config', p.file), JSON.stringify(p.next, null, 2) + '\n', 'utf8');
    log(`써짐: config/${p.file}`);
  }
  let ok = 0, skip = 0, fail = 0;
  for (const id of allCards) {
    const r = approveCard(id, opts.octetCmd);
    log(`  ${r.id}: ${r.result}`);
    if (r.result === 'approved') ok++;
    else if (r.result.startsWith('skipped')) skip++;
    else fail++;
  }
  log(`승인 결과: 승격 ${ok} · 건너뜀 ${skip} · 실패 ${fail}`);
  log('재기동은 이 스크립트가 하지 않습니다 - 다음 한 줄(장 마감 뒤): cd C:\\workspace\\gujiga; npm run stop; npm start; npm run status');
  return fail > 0 ? 2 : 0;
}

function stripComment(o) { const c = Object.assign({}, o); delete c._comment; return c; }

if (require.main === module) process.exit(run(process.argv.slice(2)));
module.exports = { run, parseArgs, validate, planConfig, CARDS, CORE_MODES, MIX_RATIOS };
