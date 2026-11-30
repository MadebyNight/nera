$ErrorActionPreference = "Stop"
$BaseUrl = if ($env:NERA_BASE_URL) { $env:NERA_BASE_URL } else { "https://nera.example.com" }
$NodeDir = Join-Path $env:USERPROFILE ".nera-node"
$EnvDir = Join-Path $env:USERPROFILE ".config\nera"
$EnvFile = Join-Path $EnvDir "local-daemon.env"

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  throw "Node.js (>= 20) is required."
}
$NodeBin = (Get-Command node).Source

New-Item -ItemType Directory -Force -Path $NodeDir, $EnvDir | Out-Null
foreach ($f in @("daemon.mjs", "idle-detector.mjs", "runner.mjs", "claude-hooks.mjs")) {
  Invoke-WebRequest -Uri "$BaseUrl/nera-node/$f" -OutFile (Join-Path $NodeDir $f)
}

if (-not (Test-Path (Join-Path $NodeDir "node_modules\ws"))) {
  Push-Location $NodeDir
  if (-not (Test-Path "package.json")) { npm init -y | Out-Null }
  npm install --no-save --silent ws | Out-Null
  Pop-Location
}

if (-not (Test-Path $EnvFile)) {
  $NodeId = if ($env:NERA_NODE_ID) { $env:NERA_NODE_ID } else { $env:COMPUTERNAME }
  $WsUrl = if ($env:NERA_CLOUD_WS_URL) { $env:NERA_CLOUD_WS_URL } else { "wss://nera.example.com/ws/node" }
  $Secret = if ($env:NERA_NODE_SECRET) { $env:NERA_NODE_SECRET } else { "" }
  @"
NERA_CLOUD_WS_URL=$WsUrl
NERA_NODE_ID=$NodeId
NERA_NODE_SECRET=$Secret
"@ | Set-Content -Path $EnvFile -Encoding UTF8
}

$RunnerPs1 = Join-Path $NodeDir "run-daemon.ps1"
@"
Get-Content "$EnvFile" | ForEach-Object {
  if (`$_ -match '^\s*([^#=]+)=(.*)$') {
    [Environment]::SetEnvironmentVariable(`$matches[1].Trim(), `$matches[2].Trim(), "Process")
  }
}
& "$NodeBin" "$NodeDir\daemon.mjs" >> "$NodeDir\daemon.log" 2>&1
"@ | Set-Content -Path $RunnerPs1 -Encoding UTF8

$TaskName = "NeraNodeDaemon"
$Action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$RunnerPs1`""
$Trigger = New-ScheduledTaskTrigger -AtLogOn
$Settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
Register-ScheduledTask -TaskName $TaskName -Action $Action -Trigger $Trigger -Settings $Settings -Force | Out-Null
Start-ScheduledTask -TaskName $TaskName

$ShortcutCmd = Join-Path $NodeDir "nera-node.cmd"
@"
@echo off
if "%1"=="restart" (
  schtasks /End /TN "$TaskName" >nul 2>&1
  schtasks /Run /TN "$TaskName"
  exit /b 0
)
if "%1"=="stop" (
  schtasks /End /TN "$TaskName"
  exit /b 0
)
schtasks /Query /TN "$TaskName" /FO LIST
"@ | Set-Content -Path $ShortcutCmd -Encoding ASCII

Write-Host "Nera node installed & started. Shortcut: $ShortcutCmd {status|restart|stop}"
