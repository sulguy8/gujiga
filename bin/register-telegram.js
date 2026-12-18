'use strict';

// 텔레그램 봇 토큰·chat_id 등록(군주 전용 — 군주의 문, 지령 034 B1)
//
// 사용법(일반 PowerShell에서 — Claude Code 셸은 DPAPI 복호화가 막힘):
//   $env:TG_TOKEN = 'BotFather가 준 토큰'; $env:TG_CHAT = '내 chat_id 숫자'
//   node bin\register-telegram.js
//   Remove-Item Env:TG_TOKEN; Remove-Item Env:TG_CHAT
//
// 토큰 발급: 텔레그램에서 @BotFather 검색 → /newbot → 봇 이름 두 번 입력 → 토큰 수신.
// chat_id 확인: 만든 봇에게 아무 메시지 1개 전송 후 브라우저에서
//   https://api.telegram.org/bot<토큰>/getUpdates 열기 → "chat":{"id":숫자} 가 내 chat_id.
// 저장 위치: <운영 데이터>\token_telegram_bot.enc — DPAPI 암호화(현재 Windows 계정만 복호화).
// 인자로 안 받는 이유: PowerShell 히스토리에 평문이 남기 때문(환경변수는 지우면 끝).

const secret = require('../src/secret');

const token = (process.env.TG_TOKEN || '').trim();
const chatId = (process.env.TG_CHAT || '').trim();
if (!token || !chatId) {
  console.error('TG_TOKEN·TG_CHAT 환경변수가 비어 있음 — 사용법은 이 파일 머리 주석 참조');
  process.exit(1);
}
if (!/^\d+:[A-Za-z0-9_-]{20,}$/.test(token)) {
  console.error('토큰 형식 이상(숫자:영숫자 35자 안팎) — BotFather 메시지의 토큰을 다시 확인');
  process.exit(1);
}
if (!/^-?\d+$/.test(chatId)) {
  console.error('chat_id 형식 이상(숫자) — getUpdates 응답의 "chat":{"id":…} 숫자를 그대로');
  process.exit(1);
}
secret.saveToken('telegram_bot', { token, chat_id: chatId }, {});
console.log('등록 완료 (DPAPI 암호화 — 원문은 출력하지 않음)');
console.log('발신: config/notify.json의 telegram 채널을 켜면 다음 알림부터 전송.');
console.log('수신: 그림자 틱이 1분마다 폴링 — "현황"(조회)·"STOP"(비상 정지)만 동작. 재기동 필요(장 마감 뒤).');
