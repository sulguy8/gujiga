'use strict';

// 지령 029 B — 분기 일괄 적용 스크립트: dry-run 기본·값 거부·이미 승인 건너뜀·config 반영

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const qa = require('../bin/quarter-apply');

function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gujiga-c029-'));
  fs.mkdirSync(path.join(dir, 'config'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'config', 'core.json'), JSON.stringify({ _comment: 'x', mode: 'off', mix_ratio: 50, budget_won: 0 }), 'utf8');
  fs.writeFileSync(path.join(dir, 'config', 'scout.json'), JSON.stringify({ _comment: 'x', active: false, max_units: 2 }), 'utf8');
  return dir;
}
function rm(dir) { fs.rmSync(dir, { recursive: true, force: true }); }
// 가짜 octet: 인자로 받은 카드 중 일부는 '이미 승인' 메시지(비0 종료)
function fakeOctet(dir, approvedAlready) {
  const f = path.join(dir, 'fake-octet.cmd');
  const already = approvedAlready.join(' ');
  // 출력은 ASCII(already approved) — .cmd 한글은 코드페이지에 따라 깨져 패턴 매칭이 흔들린다
  fs.writeFileSync(f, `@echo off\r\nfor %%A in (${already}) do if "%%A"=="%2" ( echo already approved & exit /b 1 )\r\necho ok %2\r\nexit /b 0\r\n`, 'utf8');
  return f;
}

test('값 검증: mix-ratio 40·모르는 mode·음수 budget·엉뚱한 scout 값 거부', () => {
  assert.ok(qa.validate({ mixRatio: 40 }).length === 1, 'mix 40 거부');
  assert.ok(qa.validate({ coreMode: 'half' }).length === 1);
  assert.ok(qa.validate({ budget: -1 }).length === 1);
  assert.ok(qa.validate({ scoutActive: 'yes' }).length === 1);
  assert.equal(qa.validate({ coreMode: 'mix', mixRatio: 30, budget: 1000000, scoutActive: 'true' }).length, 0);
});

test('dry-run 기본: 바뀔 내용만 출력, config 파일 미변경·octet 미호출', () => {
  const dir = makeRepo();
  try {
    const before = fs.readFileSync(path.join(dir, 'config', 'core.json'), 'utf8');
    const lines = [];
    const code = qa.run(['--core-mode=mix', '--mix-ratio=50', '--budget=1000000', '--scout-active=true'], { repoDir: dir, log: (l) => lines.push(l), octetCmd: path.join(dir, '없는octet.cmd') });
    assert.equal(code, 0);
    assert.ok(lines[0].includes('dry-run'), '기본이 dry-run');
    assert.ok(lines.some((l) => l.includes('core.json') && l.includes('변경')), '변경 계획 출력');
    assert.ok(lines.some((l) => l.includes('승인 대상 29건')), '카드 29건(11+9+9) 목록');
    assert.equal(fs.readFileSync(path.join(dir, 'config', 'core.json'), 'utf8'), before, 'config 미변경');
  } finally { rm(dir); }
});

test('--apply: config 반영 + 이미 승인된 카드 건너뜀 + 재기동은 안내만', () => {
  const dir = makeRepo();
  try {
    const octet = fakeOctet(dir, ['REQ-001', 'TSK-003']); // 2건은 이미 승인
    const lines = [];
    const code = qa.run(['--core-mode=mix', '--mix-ratio=30', '--budget=500000', '--scout-active=true', '--apply'], { repoDir: dir, log: (l) => lines.push(l), octetCmd: octet });
    assert.equal(code, 0);
    const core = JSON.parse(fs.readFileSync(path.join(dir, 'config', 'core.json'), 'utf8'));
    assert.equal(core.mode, 'mix');
    assert.equal(core.mix_ratio, 30);
    assert.equal(core.budget_won, 500000);
    assert.equal(core._comment, 'x', '_comment 보존(파일엔 stripComment 미적용)');
    const scout = JSON.parse(fs.readFileSync(path.join(dir, 'config', 'scout.json'), 'utf8'));
    assert.equal(scout.active, true);
    assert.equal(scout.max_units, 2, '다른 키 보존');
    const summary = lines.find((l) => l.startsWith('승인 결과'));
    assert.ok(summary.includes('승격 27') && summary.includes('건너뜀 2') && summary.includes('실패 0'), summary);
    assert.ok(lines[lines.length - 1].includes('npm start'), '재기동 안내만(실행 없음)');
  } finally { rm(dir); }
});

test('카드 상수가 보고 027 10절과 정합(개수·대표 ID)', () => {
  assert.equal(qa.CARDS.draft.length, 11); // 031 추가: REQ-043·REQ-044·DAT-019
  assert.equal(qa.CARDS.needs_review.length, 9); // 031 추가: REQ-027
  assert.equal(qa.CARDS.tasks.length, 9);
  assert.ok(qa.CARDS.draft.includes('REQ-042') && qa.CARDS.draft.includes('REQ-043') && qa.CARDS.draft.includes('DAT-019') && qa.CARDS.draft.includes('RET-002'));
  assert.ok(qa.CARDS.needs_review.includes('ARC-010') && qa.CARDS.needs_review.includes('DAT-016'));
});
