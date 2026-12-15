# 자동 기동 해제(지령 031 D) — gujiga-autostart 예약 작업 제거.
# 사용: powershell -ExecutionPolicy Bypass -File bin\autostart-unregister.ps1
try {
  Unregister-ScheduledTask -TaskName "gujiga-autostart" -Confirm:$false -ErrorAction Stop
  Write-Host "[완료] 'gujiga-autostart' 해제."
} catch {
  Write-Host "[없음] 'gujiga-autostart' 예약 작업이 등록돼 있지 않음."
}
