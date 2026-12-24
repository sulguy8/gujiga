'use strict';

// 텔레그램 [실행]/[보류] 버튼 (지령 048 B — 안건 7 앞당김)
//
// 한 줄 요약: gujiga가 만든 출사표(장기 몫 포함)에 1회용 토큰 버튼을 달아 보내고,
// 군주가 [실행]을 누르면 "정말 실행?" 2단계 확인 뒤 관문(gate) '정상 경로'로 제출한다.
//
// 원칙(지령 048 B):
//  - 관문 규칙 그대로: created_by 'telegram', user_confirmed true — 7단계 검사·STOP 최우선.
//  - 출사표 1건당 1회용 토큰, 당일 15:00 만료, 가격·수량 변경 불가(변경은 새 출사표).
//  - 수습: 처음 10거래일(텔레그램 등록일부터)은 '모의 계좌'로만 — 실전 출사표도 모의로 전환
//    실행(표시). 10거래일 오작동 0이면 실전 자동 개방 + 알림. 오작동 1건이라도 있으면 보류.
//  - 오작동 = 시스템 오류(unknown·error). 관문 '차단'은 정상 동작(오작동 아님).

const crypto = require('node:crypto');

const gate = require('./gate');
const state = require('./state');
const ledger = require('./ledger');
const calendar = require('./market_calendar');
const { kstParts } = require('./kst');

const PROBATION_DAYS = 10;
const TOKENS_STATE = 'telegram_exec_tokens';
const PROBATION_STATE = 'telegram_exec_probation';

function todayKst(opts) {
  return kstParts(opts && opts.now ? new Date(opts.now) : new Date()).date;
}

function logExec(row, opts) {
  ledger.append('telegram_exec_log', Object.assign({ id: crypto.randomUUID(), created_at: new Date().toISOString() }, row), opts);
}

// 등록일부터 '지난' 거래일 수(등록일·오늘 제외 아님 — 등록일 포함 경과 거래일, 오늘 포함)
function tradingDaysSince(fromDate, toDate, opts) {
  let n = 0;
  const d = new Date(`${fromDate}T00:00:00`);
  for (let i = 0; i < 400; i++) {
    const s = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    if (s > toDate) break;
    if (calendar.isTradingDay(s, opts)) n++;
    d.setDate(d.getDate() + 1);
  }
  return n;
}

// 수습 상태 — 최초 사용 시 자동 등록(등록일 = 그날, 개인 PC 이관 뒤부터 계산되는 효과).
// 반환: { registered_at, days, incidents, cleared, justCleared }
function probationStatus(opts) {
  const today = todayKst(opts);
  let p = state.read(PROBATION_STATE, opts);
  if (!p || !p.registered_at) {
    p = { registered_at: today, incidents: [], cleared: false };
    state.write(PROBATION_STATE, p, Object.assign({ message: 'state: 텔레그램 [실행] 수습 시작(지령 048 B — 10거래일 모의)' }, opts));
  }
  const days = tradingDaysSince(p.registered_at, today, opts);
  let justCleared = false;
  if (!p.cleared && days > PROBATION_DAYS && (p.incidents || []).length === 0) {
    // 10거래일을 '넘긴' 뒤(11거래일째부터) 오작동 0 → 실전 자동 개방
    p.cleared = true;
    p.cleared_at = today;
    state.write(PROBATION_STATE, p, Object.assign({ message: 'state: 텔레그램 [실행] 실전 개방(수습 10거래일 오작동 0)' }, opts));
    justCleared = true;
  }
  return { registered_at: p.registered_at, days, incidents: p.incidents || [], cleared: p.cleared === true, justCleared };
}

function recordIncident(reason, opts) {
  const p = state.read(PROBATION_STATE, opts) || { registered_at: todayKst(opts), incidents: [], cleared: false };
  p.incidents = p.incidents || [];
  p.incidents.push({ at: new Date().toISOString(), reason: String(reason).slice(0, 120) });
  const wasCleared = p.cleared === true;
  if (!wasCleared) p.cleared = false; // 수습 중 오작동 — 개방 보류
  state.write(PROBATION_STATE, p, Object.assign({ message: `state: 텔레그램 [실행] 오작동 기록(${String(reason).slice(0, 40)})` }, opts));
  // 개방 '후' 오작동(군사 지적 048 중3): 자동 폐쇄는 하지 않되(실전 회군 경로를 막지 않기 위해)
  // 군주에게 즉시 보고 — 폐쇄 여부는 군주 결정(STOP이 비상 수단).
  if (wasCleared) {
    try {
      const notify = require('./notify');
      notify.send({ kind: 'exec_incident', title: '[실행] 오작동(개방 상태)', body: `실전 개방 중 오작동: ${String(reason).slice(0, 100)} - 개방은 유지됨. 폐쇄가 필요하면 STOP 또는 군주 점검.` }, opts).catch(() => {});
    } catch (e) { /* 알림 실패 — 장부 기록은 남음 */ }
  }
  return { wasCleared };
}

// 출사표에 1회용 토큰 발급 — 반환 { token, buttons } (발송은 호출자: notify.send(event.buttons)).
// draft: gate.submit에 그대로 들어갈 출사표(전 필드 고정 — 가격·수량 변경 불가).
function issueToken(draft, opts) {
  const st = state.read(TOKENS_STATE, opts) || { tokens: [] };
  const today = todayKst(opts);
  // 같은 request_id의 미사용 토큰이 있으면 재사용(재발송 중복 방지 — 멱등)
  const dup = st.tokens.find((t) => t.draft && t.draft.request_id && draft.request_id
    && t.draft.request_id === draft.request_id && !t.used && t.date === today);
  if (dup) return { token: dup.token, buttons: buttonsFor(dup.token), reused: true };
  const token = crypto.randomBytes(9).toString('hex');
  st.tokens.push({ token, date: today, draft, used: false, issued_at: new Date().toISOString() });
  // 지난 날짜 토큰 청소(상태 비대 방지 — 미사용이어도 만료라 보관 가치 0, 군사 지적 048 하6)
  st.tokens = st.tokens.filter((t) => t.date === today);
  state.write(TOKENS_STATE, st, Object.assign({ message: `state: [실행] 토큰 발급(${draft.symbol} ${draft.qty}주)` }, opts));
  logExec({ type: 'token_issued', token_tail: token.slice(-4), symbol: draft.symbol, qty: draft.qty, price: draft.price, request_id: draft.request_id || null }, opts);
  return { token, buttons: buttonsFor(token) };
}

function buttonsFor(token) {
  return [[{ text: '[실행]', callback_data: `exec:${token}` }, { text: '[보류]', callback_data: `hold:${token}` }]];
}

// 토큰 조회·만료 검사(당일 15:00 KST 만료·1회용)
function findToken(token, opts) {
  const st = state.read(TOKENS_STATE, opts) || { tokens: [] };
  const t = st.tokens.find((x) => x.token === token);
  if (!t) return { error: '토큰 없음(만료 청소됨) - 새 출사표로' };
  if (t.used) return { error: '이미 처리된 출사표(1회용)' };
  const now = kstParts(opts && opts.now ? new Date(opts.now) : new Date());
  if (now.date !== t.date || now.minutes >= 15 * 60) return { error: '만료(당일 15:00까지) - 새 출사표로' };
  return { t, st };
}

function markUsed(st, t, result, opts) {
  t.used = true;
  t.result = result;
  t.used_at = new Date().toISOString();
  state.write(TOKENS_STATE, st, Object.assign({ message: `state: [실행] 토큰 처리(${result})` }, opts));
}

// 콜백 처리 — data: 'exec:<token>'(1단계) / 'exec2:<token>'(2단계 확인) / 'hold:<token>'(보류)
// 반환 { reply, buttons? } — 발송은 호출자(listener).
async function handleCallback(data, opts) {
  opts = opts || {};
  const m = String(data || '').match(/^(exec2|exec|hold):([0-9a-f]{18})$/);
  if (!m) return { reply: null }; // 모르는 콜백 — 무응답
  const [, action, token] = m;
  const found = findToken(token, opts);
  if (found.error) return { reply: `[실행 불가] ${found.error}` };
  const { t, st } = found;
  const d = t.draft;

  if (action === 'hold') {
    markUsed(st, t, 'hold', opts);
    logExec({ type: 'hold', token_tail: token.slice(-4), symbol: d.symbol }, opts);
    return { reply: `[보류] ${d.symbol} ${d.qty}주 ${Number(d.price).toLocaleString('en-US')}원 - 기록만 남김(주문 없음)` };
  }

  if (action === 'exec') {
    // 1단계 → 2단계 확인(종목·수량·지정가 — 변경 불가)
    const prob = probationStatus(opts);
    const probNote = !prob.cleared ? `\n[수습 ${Math.min(prob.days, PROBATION_DAYS)}/${PROBATION_DAYS}거래일] 모의 계좌로 실행된다(오작동 0이면 실전 자동 개방)` : '';
    return {
      reply: `정말 실행? ${d.symbol} ${d.side === 'sell' ? '매도' : '매수'} ${d.qty}주 지정가 ${Number(d.price).toLocaleString('en-US')}원${probNote}`,
      buttons: [[{ text: '확인 - 실행', callback_data: `exec2:${token}` }, { text: '취소(보류)', callback_data: `hold:${token}` }]],
    };
  }

  // exec2 — 2단계 확인 완료 → 관문 정상 경로 제출
  const prob = probationStatus(opts);
  const draft = Object.assign({}, d, { created_by: 'telegram', user_confirmed: true });
  let probSwitched = false;
  if (!prob.cleared && draft.account_type === 'real') {
    // 수습: 모의 계좌로만 — 실전 출사표를 모의로 전환 실행(표시). 모의 매수는 nation 필수.
    // probation_drill(군사 지적 048 중1): 리허설 표식 — 세력전 집계(nation.computeLedger)가
    // 이 행을 제외해 촉 성적·분기 카드·연말 결산이 오염되지 않는다.
    draft.account_type = 'paper';
    if (!draft.nation) draft.nation = 'chok';
    draft.probation_drill = true;
    probSwitched = true;
  }
  markUsed(st, t, 'exec', opts); // 제출 '전' 소진 — 더블클릭·재전송으로 2중 제출 방지(1회용 보장)
  let r;
  try {
    r = await gate.submit(draft, opts);
  } catch (e) {
    const inc1 = recordIncident(`submit_throw: ${e.message}`, opts);
    logExec({ type: 'exec_error', token_tail: token.slice(-4), error: String(e.message || '').slice(0, 120) }, opts);
    return { reply: `[오류] 제출 실패(${String(e.message || '').slice(0, 80)}) - 오작동 기록·${inc1.wasCleared ? '개방 유지(군주 점검 요망)' : '개방 보류'}. 재시도는 새 출사표로.` };
  }
  if (r.ok) {
    logExec({ type: 'exec_ok', token_tail: token.slice(-4), symbol: draft.symbol, account: draft.account_type, odno: r.result && r.result.odno || null }, opts);
    const probMsg = probSwitched ? ` [수습 - 모의 실행 ${Math.min(prob.days, PROBATION_DAYS)}/${PROBATION_DAYS}]` : '';
    return { reply: `[접수] ${draft.symbol} ${draft.qty}주 ${Number(draft.price).toLocaleString('en-US')}원 (${draft.account_type === 'real' ? '실전' : '모의'})${probMsg} - 체결은 감시가 따라붙는다` };
  }
  if (r.blocked) {
    // 관문 차단 = 정상 동작(오작동 아님)
    logExec({ type: 'exec_blocked', token_tail: token.slice(-4), reason: r.reason }, opts);
    return { reply: `[관문 차단] ${r.reason}${r.detail && r.detail.note ? ` - ${r.detail.note}` : ''} (규칙 정상 동작 - 주문 미전송)` };
  }
  const inc2 = recordIncident(`submit_fail: ${r.error || r.reason || 'unknown'}`, opts);
  logExec({ type: 'exec_fail', token_tail: token.slice(-4), error: String(r.error || '').slice(0, 120), unknown: r.unknown === true }, opts);
  return { reply: `[실패] ${String(r.error || '전송 실패').slice(0, 100)}${r.unknown ? ' - 결과 불명: 주문체결조회 확인 필수, 재전송 금지' : ''} - 오작동 기록·${inc2.wasCleared ? '개방 유지(군주 점검 요망)' : '개방 보류'}` };
}

module.exports = { issueToken, handleCallback, probationStatus, recordIncident, tradingDaysSince, PROBATION_DAYS };
