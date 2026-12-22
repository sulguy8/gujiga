# 개인 PC 이관 안내 (지령 031 D 작성 → 지령 040 B 전면 갱신)

한 줄 요약: 코드는 clone 한 줄, 데이터는 백업 원격에서 clone(또는 폴더 복사), **키만 새 PC에서 다시 암호화**하고, 자동 기동을 등록하면 끝(예상 반나절). 이 문서의 적용은 **개인 PC에서만** — 회사 PC에서는 아무것도 실행하지 않는다.

## 0. 준비물

| 항목 | 내용 |
|---|---|
| Node.js | v24 LTS(운영 검증 v24.18.0). 외부 패키지 0 — `npm install` 불필요 |
| Git | 코드·데이터 clone용. GitHub 로그인(sulguy8 계정, 비공개 저장소 접근) |
| Claude Code | 군사 엔진(strategist)이 `claude -p`를 호출 — 설치 후 **로그인 1회**(안 하면 군의 해석·신호 1이 보수 꺼짐으로만 돌 뿐 장애는 아님) |
| KIS 키 | 앱키·시크릿·계좌번호(모의·실전) — 새 PC에서 재입력(아래 3절. **복사 불가**) |
| FRED·DART 키 | 각 발급 메일/사이트에서 키 값(재등록용) |
| 텔레그램(선택) | BotFather 토큰·chat_id — 알림·'현황'/'STOP' 수신 쓸 때만 |

## 1. 설치 순서 (개인 Windows PC, 일반 PowerShell)

| # | 할 일 | 명령/방법 |
|---|---|---|
| 1 | 코드 받기 | `git clone https://github.com/sulguy8/gujiga.git C:\workspace\gujiga` |
| 2 | 데이터 받기 | **권장**: 회사 PC에서 마지막 백업(`node bin\backup-data.js` — 15:50 자동 백업과 동일) 후, 새 PC에서 `git clone https://github.com/sulguy8/gujiga-data "$env:USERPROFILE\gujiga-data"` · **대안**: USB로 폴더 복사(아래 2절 범위) |
| 3 | 키 재암호화 | 아래 3절 — DPAPI는 'PC+계정' 묶음이라 복사한 .enc·secrets는 **반드시 재등록** |
| 4 | 수동 기동 1회 | `cd C:\workspace\gujiga; npm start; npm run status` (관문·그림자·현황판 3개 모두 떠야 함) |
| 5 | 이관 점검 | `node bin\check-migration.js` — 관문 ping·모의 잔고(키 검증)·현황판·그림자 기록·알림 토스트 5종 자동 점검 |
| 6 | 자동 기동 등록 | `powershell -ExecutionPolicy Bypass -File bin\install-autostart.ps1` 로 내용 확인(드라이런) → `-Apply` 붙여 등록. 로그온 시 숨김 실행 + 실패 시 1분x3 재시도, 로그는 gujiga-data\logs\autostart-*.log. 해제는 `-Uninstall` |
| 7 | 회사 PC 정리 | 회사 PC에서 `npm run stop` + 자동 기동 미등록 유지 — **같은 계좌에 데몬 2개 금지(이중 가동 금지)** |

## 2. gujiga-data 범위 (git 백업이 자동으로 지키는 규칙)

- **옮겨지는 것(백업 원격에 있음)**: ledger/ state/ council/ history/ market_snapshot/ briefings/ shadow/ backtest/ hypothesis/ nations/ market_cache/
- **옮겨지지 않는 것(.gitignore — 새로 만든다)**: `secrets/`(KIS 토큰 캐시 — 첫 조회 때 자동 재발급), `*.enc`(키 파일 — 3절 재등록), logs/·tmp/·*.lock
- 완료 확인: `npm run status` + 현황판(48900)·/game 숫자가 회사 PC 마지막 값과 일치

## 3. 키 재등록 (전부 새 PC '일반 PowerShell' — Claude Code 셸은 DPAPI가 막힘)

| 키 | 명령 |
|---|---|
| KIS(모의·실전) | ① 평문 키 파일을 임시로 작성(예: `C:\Users\<이름>\kis-keys.json`) — 내용 형식: `{"mock":{"appkey":"...","appsecret":"...","account":"모의 계좌번호"},"real":{"appkey":"...","appsecret":"...","account":"실전 계좌번호"}}` ② `node bin\convert-secrets.js C:\Users\<이름>\kis-keys.json` → 같은 자리에 `.enc` 생성(왕복 검증 포함) ③ 관문 기동 전 `$env:GUJIGA_KIS_KEYS = 'C:\Users\<이름>\kis-keys.json.enc'`(영구로 하려면 사용자 환경변수 등록) ④ **평문 파일 삭제**(스크립트는 안 지움 — .enc 동작 확인 뒤 직접) |
| DART | `$env:DART_API_KEY='키'; node bin\register-dart-key.js; Remove-Item Env:DART_API_KEY` |
| FRED | `$env:FRED_API_KEY='키'; node bin\register-fred-key.js; Remove-Item Env:FRED_API_KEY` |
| 텔레그램(선택) | `$env:TG_TOKEN='토큰'; $env:TG_CHAT='chat_id'; node bin\register-telegram.js; Remove-Item Env:TG_TOKEN; Remove-Item Env:TG_CHAT` |

## 4. 포트·연결

| 항목 | 값 | 비고 |
|---|---|---|
| 관문 | 127.0.0.1:48910 | config/gatekeeper.json — 61543~63518 차단은 회사 정책이었음(개인 PC는 무관할 것, 막히면 포트 재검) |
| 현황판 | 127.0.0.1:48900 | config/web.json — 게임 화면은 /game |
| Aside 연결 | config/shadow.json aside_root | Aside 앱도 같은 PC로 이관 후 경로 갱신. gatekeeper.json token_file 경로도 Aside secrets 위치로 |

## 5. 이관 후 1일 점검 체크리스트

- [ ] `node bin\check-migration.js` 전부 OK
- [ ] 08:30 스냅샷·08:31 군의 정상(briefings/ 날짜 파일, [정지] 줄 없음) — 미국장 수집(VIX·SOX)·이벤트 파일 반영 확인
- [ ] 척후 5분 회차(scout_log)·15:05 점검·15:40 Aside 대조 각 1회
- [ ] 현황판·/game 숫자 = 이관 전 마지막 값
- [ ] 15:50 백업 잡 정상(gujiga-data 커밋·push)
- [ ] **재부팅 1회 → 로그온 후 자동 기동 확인**(gujiga-data\logs\autostart-*.log 생성 — 12/9 공백 5.5h·12/21·12/22 아침 꺼짐 재발 방지가 이관의 목적)
- [ ] 회사 PC: npm run stop 상태 유지 확인

## 6. 롤백 (새 PC에 문제가 생기면)

1. 새 PC: `npm run stop` + `install-autostart.ps1 -Uninstall` (이중 가동 금지 — 먼저 끈다).
2. 새 PC에서 마지막 백업 push: `node bin\backup-data.js` (그 사이 장부 변경분 보존).
3. 회사 PC: `git -C "$env:USERPROFILE\gujiga-data" pull` 로 장부 동기화 → `npm start; npm run status`.
4. 키는 회사 PC에 그대로 있으므로(DPAPI) 재등록 불필요. 원인 해결 후 1절부터 재시도.

## 7. 예상 작업량

이 문서 1회 수행(반나절). 코드 수정 0(Node 내장만이라 무수정 이식). Aside 쪽 이관(경로·루틴)은 별도 — 군사 몫.
