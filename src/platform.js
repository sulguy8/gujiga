'use strict';

// OS 의존 격리 (지령 051 ② — 맥 이식(049) 대비)
//
// 한 줄 요약: Windows에만 있는 것(DPAPI 암복호화, PowerShell 실행, 토스트 알림)을
// 이 파일 한 곳에 모은다 — 맥 이식 때는 이 파일만 바꾸면 된다(DPAPI→Keychain,
// 토스트→osascript). 경로는 원래 OS 중립(paths.js — os.homedir 기반)이라 제외.
//
// 보안 불변식(secret.js에서 이관): 평문은 '항상 stdin'으로 전달(인자로 넘기면 프로세스
// 목록에 노출), 오류 메시지에 값·경로를 적지 않는다.

const { spawnSync, spawn } = require('node:child_process');

const isWindows = process.platform === 'win32';

// --- PowerShell 실행(동기 — stdin 전달) ---
function psRunSync(script, stdinText) {
  return spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    input: Buffer.from(stdinText || '', 'utf8'),
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 8 * 1024 * 1024,
  });
}

// --- DPAPI(CurrentUser) — 맥 이식 시 Keychain(security add-generic-password) 대체 지점 ---
// PowerShell 내장 [Security.Cryptography.ProtectedData] 호출(외부 패키지 0).
const PS_ENCRYPT = [
  'Add-Type -AssemblyName System.Security;',
  '$raw = [Console]::In.ReadToEnd();',
  '$bytes = [Text.Encoding]::UTF8.GetBytes($raw);',
  "$enc = [Security.Cryptography.ProtectedData]::Protect($bytes, $null, 'CurrentUser');",
  '[Console]::Out.Write([Convert]::ToBase64String($enc));',
].join(' ');

const PS_DECRYPT = [
  'Add-Type -AssemblyName System.Security;',
  '$b64 = [Console]::In.ReadToEnd().Trim();',
  '$enc = [Convert]::FromBase64String($b64);',
  "$bytes = [Security.Cryptography.ProtectedData]::Unprotect($enc, $null, 'CurrentUser');",
  '[Console]::Out.Write([Text.Encoding]::UTF8.GetString($bytes));',
].join(' ');

function dpapiRun(script, stdinText) {
  const r = psRunSync(script, stdinText);
  if (r.error || r.status !== 0 || typeof r.stdout !== 'string' || r.stdout.length === 0) {
    // 실패 상세(stderr)에 값이 섞일 수 있으므로 메시지에 포함하지 않는다.
    throw new Error('DPAPI 작업 실패(복호화 불가 또는 손상) — 같은 Windows 계정인지 확인');
  }
  return r.stdout;
}

// 평문(base64 포장 문자열) → DPAPI 암호문(base64). CurrentUser 귀속.
function protectBase64(wrappedBase64) {
  return dpapiRun(PS_ENCRYPT, wrappedBase64);
}

// DPAPI 암호문(base64) → 평문(base64 포장 문자열).
function unprotectBase64(blobBase64) {
  return dpapiRun(PS_DECRYPT, blobBase64);
}

// --- OS 알림(토스트) — 맥 이식 시 osascript display notification 대체 지점 ---
// Windows 기본 토스트(PowerShell WinRT, 외부 패키지 0). 비동기 분리 실행(데몬 비차단).
function sendToast(payload) {
  const title = String(payload.title || '구지가').replace(/"/g, "'");
  const body = String(payload.body || '').replace(/"/g, "'");
  const link = String(payload.deeplink || '').replace(/"/g, "'");
  const ps = [
    "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType=WindowsRuntime] | Out-Null;",
    "$xml = [Windows.Data.Xml.Dom.XmlDocument]::new();",
    `$xml.LoadXml('<toast activationType="protocol" launch="${link}"><visual><binding template="ToastGeneric"><text>${title}</text><text>${body}</text></binding></visual></toast>');`,
    "$toast = [Windows.UI.Notifications.ToastNotification]::new($xml);",
    "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('구지가').Show($toast);",
  ].join(' ');
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
    windowsHide: true, detached: true, stdio: 'ignore',
  });
  child.unref();
}

module.exports = { isWindows, psRunSync, protectBase64, unprotectBase64, sendToast };
