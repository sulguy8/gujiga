# 개인 PC 이관 안내 (지령 031 D — 분기 결정 12/15)

한 줄 요약: 코드는 clone 한 줄, 데이터는 폴더 복사, **키만 새 PC에서 다시 암호화**하면 끝(예상 반나절).

## 1. 설치 순서 (개인 Windows PC)

| # | 할 일 | 명령/방법 |
|---|---|---|
| 1 | Node.js LTS 설치 | nodejs.org (외부 패키지 없음 — npm install 불필요) |
| 2 | 코드 받기 | `git clone https://github.com/sulguy8/gujiga.git C:\workspace\gujiga` |
| 3 | 데이터 복사 | 아래 2절 범위를 회사 PC에서 USB/드라이브로 → 새 PC `C:\Users\<이름>\gujiga-data\` |
| 4 | **키 재암호화** | DPAPI는 'PC+계정' 묶음이라 **복사한 .enc는 새 PC에서 안 풀린다.** 새 PC 일반 PowerShell에서 `node bin\convert-secrets.js`(또는 키 등록 스크립트)로 원본 키를 다시 입력·암호화. DART·FRED 키도 동일(`bin\register-dart-key.js`·`register-fred-key.js`) |
| 5 | 기동 | `cd C:\workspace\gujiga; npm start; npm run status` |
| 6 | 자동 기동 등록 | `powershell -ExecutionPolicy Bypass -File bin\autostart-register.ps1` (로그온 트리거 — 회사 PC에선 자동 중단) |

## 2. gujiga-data 복사 범위

- **전부 복사**: ledger/ state/ council/ history/ market_snapshot/ briefings/ shadow/ backtest/ hypothesis/ nations/ market_cache/ logs/(선택) .git(백업 이력 원하면)
- **복사해도 못 쓰는 것(새로 만들 것)**: secrets/(토큰 캐시 — 재발급), *.enc 키 파일(4번에서 재암호화)
- 완료 확인: `npm run status` + 현황판(48900)에서 보유·논공 숫자가 회사 PC와 일치

## 3. 포트·연결

| 항목 | 값 | 비고 |
|---|---|---|
| 관문 | 127.0.0.1:48910 | config/gatekeeper.json — 61543~63518 차단은 회사 정책이었음(새 PC에서 기본 사용 가능, 막히면 포트 재검) |
| 현황판 | 127.0.0.1:48900 | config/web.json |
| Aside 연결 | config/shadow.json aside_root | Aside 앱도 같은 PC로 이관 후 경로 갱신. gatekeeper.json token_file 경로도 Aside secrets 위치로 |

## 4. 이관 후 1일 점검 체크리스트

- [ ] 08:30 스냅샷·08:31 군의 정상 실행(briefings/ 날짜 파일 생성, [정지] 줄 없음)
- [ ] 관문 경유 모의 잔고 조회 성공(군령 10 — /ping만으론 부족)
- [ ] 척후 5분 회차 로그(scout_log)·15:05 점검·15:40 Aside 대조 1회씩 확인
- [ ] 현황판 숫자(보유·전공·정찰 예산) = 이관 전 마지막 값
- [ ] 15:50 백업 잡 정상(gujiga-data 커밋)
- [ ] 재부팅 1회 → 로그온 후 자동 기동 확인(12/9 공백 5.5h 재발 방지)
- [ ] 회사 PC 쪽: npm run stop + 자동 기동 미등록 상태 유지(이중 가동 금지 — 같은 계좌에 데몬 2개 금지)

## 5. 예상 작업량

지령 2~3개: ① 이관 실행·검증(이 문서) ② Aside 경로·루틴 연결 ③ (선택) 포트·보안 재검. 코드 수정 0(Node 내장만이라 무수정 이식).
