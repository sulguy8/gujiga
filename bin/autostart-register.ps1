# 자동 기동 등록(지령 031 D) — 로그온 시 관문·그림자·현황판을 한 번에(npm start) 띄운다.
# 사용(개인 PC, 일반 PowerShell): powershell -ExecutionPolicy Bypass -File bin\autostart-register.ps1
# 해제: bin\autostart-unregister.ps1
#
# 트리거는 '로그온 시'(부팅 아님) — 키가 DPAPI(로그온 세션 필요)라서다.
# 회사 PC(도메인 가입)에서는 보안 정책상 등록 보류(12/15 분기 회의) — 경고 후 중단(-Force로 무시).

param([switch]$Force)

$cs = Get-CimInstance Win32_ComputerSystem
if ($cs.PartOfDomain -and -not $Force) {
  Write-Host "[중단] 이 PC는 도메인 가입(회사 PC로 판단: $($cs.Domain)) - 자동 기동 등록은 보류 결정(12/15)." -ForegroundColor Yellow
  Write-Host "개인 PC가 맞으면 -Force로 다시 실행."
  exit 1
}

$repo = Split-Path -Parent $PSScriptRoot
$action = New-ScheduledTaskAction -Execute "powershell.exe" `
  -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -Command `"Set-Location '$repo'; npm start`""
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
Register-ScheduledTask -TaskName "gujiga-autostart" -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
Write-Host "[완료] 예약 작업 'gujiga-autostart' 등록(로그온 시 npm start - 관문·그림자·현황판)."
Write-Host "확인: Get-ScheduledTask -TaskName gujiga-autostart / 지금 검증: npm run status"
