'use strict';

// 선발대 운용 정책 (지령 024 규칙 2·3 / 12/4 선발대 회고)
//
// 한 줄 요약: 장료 선발대는 ① 일시 중지 플래그(config/vanguard.json — 기본 중지)와
// ② 금지 조건(신호5 꺼짐 / 코스피 5일 +10% 초과) 두 겹으로 막는다.
// 장료의 의견·채점은 계속되고, 계책에는 '참고' 한 줄만 남는다(gunshi가 사용).
//
// 재개(active:true)는 백테스트 + 군주 승인 후 config 수정으로 — 커밋이 남아 추적 가능.

const fs = require('node:fs');
const path = require('node:path');

const CONFIG_PATH = path.join(__dirname, '..', 'config', 'vanguard.json');
const KOSPI_5D_MAX_PCT = 10; // 코스피 최근 5거래일 수익률 상한('초과'면 금지 — 12/4 과열 +17% 교훈)

function isActive(opts) {
  let cfg = opts && opts.vanguardConfig;
  if (!cfg) {
    try {
      cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    } catch (e) {
      cfg = {};
    }
  }
  return cfg.active === true; // 파일 부재·오류·미설정 전부 '중지'(보수 기본값)
}

// 금지 조건 판정. signal5On: 당일 신호5(이벤트 통과) 켜짐 여부 — 결측은 꺼짐 취급(보수).
// kospi5dPct: 코스피 최근 5거래일 수익률(%) — 결측이면 과열 검사만 생략(신호5가 1차 방어).
function ban(inp) {
  const reasons = [];
  if (!inp || inp.signal5On !== true) reasons.push('신호5(이벤트 통과) 꺼짐');
  if (inp && typeof inp.kospi5dPct === 'number' && inp.kospi5dPct > KOSPI_5D_MAX_PCT) {
    reasons.push(`코스피 5일 +${inp.kospi5dPct}% 과열(+${KOSPI_5D_MAX_PCT}% 초과)`);
  }
  return { banned: reasons.length > 0, reasons };
}

module.exports = { isActive, ban, KOSPI_5D_MAX_PCT, CONFIG_PATH };
