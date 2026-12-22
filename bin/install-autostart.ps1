# 자동 기동 설치(지령 040 B2) — 개인 PC 전용. autostart-register.ps1의 개선판:
#   로그온 시 시작 + 실패 시 재시도(3회/1분) + 숨김 실행 + 로그 파일 + 드라이런 기본.
#
# 사용(개인 PC, 일반 PowerShell):
#   powershell -ExecutionPolicy Bypass -File bin\install-autostart.ps1            # 드라이런(등록 안 함)
#   powershell -ExecutionPolicy Bypass -File bin\install-autostart.ps1 -Apply     # 실제 등록
#   powershell -ExecutionPolicy Bypass -File bin\install-autostart.ps1 -Uninstall # 해제
#
# 트리거는 '로그온 시'(부팅 아님) — 키가 DPAPI(로그온 세션 필요)라서다.
# 회사 PC(도메인 가입)에서는 보안 정책상 등록 보류(12/15 분기 회의) — 확인 문구 후 중단(-Force로 무시).
# 로그: gujiga-data\logs\autostart-<날짜시각>.log

param([switch]$Apply, [switch]$Uninstall, [switch]$Force)

$TaskName = "gujiga-autostart"

if ($Uninstall) {
  try {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction Stop
    Write-Host "[완료] 예약 작업 '$TaskName' 해제."
  } catch {
    Write-Host "[안내] 해제할 작업 없음('$TaskName' 미등록)."
  }
  exit 0
}

# 회사 PC 가드(지령 040: 회사 PC에서 실수로 돌지 않게)
$cs = Get-CimInstance Win32_ComputerSystem
if ($cs.PartOfDomain -and -not $Force) {
  Write-Host "[중단] 이 PC는 도메인 가입(회사 PC로 판단: $($cs.Domain)) - 자동 기동 등록은 보류 결정(12/15)." -ForegroundColor Yellow
  Write-Host "개인 PC가 맞으면 -Force와 함께 다시 실행."
  exit 1
}

$repo = Split-Path -Parent $PSScriptRoot
$logDir = Join-Path $env:USERPROFILE "gujiga-data\logs"
$cmd = "Set-Location '$repo'; `$log = Join-Path '$logDir' ('autostart-' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '.log'); New-Item -ItemType Directory -Force '$logDir' | Out-Null; npm start *>> `$log"

Write-Host "등록 내용(예약 작업 '$TaskName'):"
Write-Host "  트리거 : 로그온 시(사용자 $env:USERNAME)"
Write-Host "  동작   : powershell 숨김 창에서 npm start (저장소: $repo)"
Write-Host "  재시도 : 실패 시 1분 간격 3회 (StartWhenAvailable 포함)"
Write-Host "  로그   : $logDir\autostart-*.log"
Write-Host "  실제 Argument(등록 때 그대로 쓰임):"
Write-Host "    -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -Command `"$cmd`""

if (-not $Apply) {
  Write-Host ""
  Write-Host "[드라이런] 아직 등록 안 함 - 실제 등록은 -Apply 를 붙여 다시 실행." -ForegroundColor Yellow
  exit 0
}

$action = New-ScheduledTaskAction -Execute "powershell.exe" `
  -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -Command `"$cmd`""
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -StartWhenAvailable -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
Write-Host "[완료] 예약 작업 '$TaskName' 등록(로그온 시 npm start - 관문·그림자·현황판, 실패 시 1분x3 재시도)."
Write-Host "확인: Get-ScheduledTask -TaskName $TaskName / 지금 검증: npm run status / 해제: -Uninstall"
