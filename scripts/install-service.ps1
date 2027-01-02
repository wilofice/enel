param([ValidateSet('Install', 'Remove', 'Status')][string]$Action = 'Status')

$repo = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$taskName = 'ENEL WhatsApp Collector'
$existing = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue

if ($Action -eq 'Status') {
  if ($existing) { $existing | Select-Object TaskName, State, TaskPath }
  else { Write-Output 'ENEL task is not installed.' }
  exit 0
}

if ($Action -eq 'Remove') {
  if ($existing) { Unregister-ScheduledTask -TaskName $taskName -Confirm:$false }
  exit 0
}

if ($existing) { throw 'ENEL task already exists; inspect it before changing it.' }
if (-not (Test-Path (Join-Path $repo '.env'))) { throw 'Local .env is required before service installation.' }
if ($env:ENEL_RESET_WHATSAPP_SESSION -eq 'true') { throw 'Session reset must be disabled.' }
if (Select-String -Path (Join-Path $repo '.env') -Pattern '^\s*ENEL_RESET_WHATSAPP_SESSION\s*=\s*true\s*$' -Quiet) {
  throw 'Session reset must be disabled in .env.'
}
$running = Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object {
  $_.CommandLine -and $_.CommandLine.Contains($repo) -and $_.CommandLine.Contains('src/index.js')
}
if ($running) { throw 'An ENEL Node process is already running.' }
$node = (Get-Command node.exe -ErrorAction Stop).Source
$taskAction = New-ScheduledTaskAction -Execute $node -Argument 'src/index.js' -WorkingDirectory $repo
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Seconds 0)
Register-ScheduledTask -TaskName $taskName -Action $taskAction -Trigger $trigger -Principal $principal -Settings $settings -Description 'ENEL local WhatsApp collection service' | Out-Null
Write-Output 'ENEL task installed for user logon. Start it after manual validation.'
