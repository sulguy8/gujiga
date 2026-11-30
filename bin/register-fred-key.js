'use strict';

// FRED API 키 등록(군주 전용 — 군주의 문). VIX 과거치 수집용(지령 019 군주 결정 2026-11-30).
//
// 사용법(일반 PowerShell에서):
//   $env:FRED_API_KEY = '발급받은 32자 키'
//   node bin\register-fred-key.js
//   Remove-Item Env:FRED_API_KEY
//
// 키 발급: https://fred.stlouisfed.org (무료, 계정 생성 후 API Keys).
// 저장 위치: <운영 데이터>\fred_key.enc — DPAPI 암호화. 키를 인자로 넘기지 않는 이유: 히스토리 노출.

const path = require('node:path');
const secret = require('../src/secret');
const paths = require('../src/paths');

const key = (process.env.FRED_API_KEY || '').trim();
if (!key) {
  console.error('FRED_API_KEY 환경변수가 비어 있음 — 사용법은 이 파일 머리 주석 참조');
  process.exit(1);
}
if (!/^[0-9a-f]{32}$/i.test(key)) {
  console.error(`키 형식 이상(32자 16진수 아님 — 길이 ${key.length}). FRED API Keys 페이지에서 다시 확인`);
  process.exit(1);
}
const p = path.join(paths.resolveDataDir({}), 'fred_key.enc');
secret.encryptToFile(key, p);
console.log(`등록 완료: ${p} (DPAPI 암호화 — 키 원문은 출력하지 않음)`);
console.log('VIX 과거치 수집은 본 백테스트 지령에서 연결된다(키만 미리 등록해 두면 됨).');
