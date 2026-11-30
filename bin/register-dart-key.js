'use strict';

// DART OpenAPI 키 등록(군주 전용 — 군주의 문)
//
// 사용법(일반 PowerShell에서 — Claude Code 셸은 DPAPI 복호화가 막힘):
//   $env:DART_API_KEY = '발급받은 40자 키'
//   node bin\register-dart-key.js
//   Remove-Item Env:DART_API_KEY
//
// 키 발급: https://opendart.fss.or.kr (무료, 이메일 인증).
// 저장 위치: <운영 데이터>\dart_key.enc — DPAPI 암호화(현재 Windows 계정만 복호화 가능).
// 키를 명령 인자로 넘기지 않는 이유: PowerShell 히스토리에 남기 때문.

const path = require('node:path');
const secret = require('../src/secret');
const paths = require('../src/paths');

const key = (process.env.DART_API_KEY || '').trim();
if (!key) {
  console.error('DART_API_KEY 환경변수가 비어 있음 — 사용법은 이 파일 머리 주석 참조');
  process.exit(1);
}
if (!/^[0-9a-f]{40}$/i.test(key)) {
  console.error(`키 형식 이상(40자 16진수 아님 — 길이 ${key.length}). 발급 메일의 인증키를 다시 확인`);
  process.exit(1);
}
const p = path.join(paths.resolveDataDir({}), 'dart_key.enc');
secret.encryptToFile(key, p);
console.log(`등록 완료: ${p} (DPAPI 암호화 — 키 원문은 출력하지 않음)`);
console.log('다음 그림자 군의(08:31)부터 공시 수집이 켜진다. 재기동 불필요(틱마다 키 파일 확인).');
