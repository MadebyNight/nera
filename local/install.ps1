$ErrorActionPreference = "Stop"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$BaseUrl = if ($env:NERA_BASE_URL) { $env:NERA_BASE_URL } else { "https://nera.example.com" }
$NodeDir = if ($env:NERA_NODE_DIR) { $env:NERA_NODE_DIR } else { Join-Path $env:USERPROFILE ".nera-node" }
$EnvDir = Join-Path $env:USERPROFILE ".config\nera"
$EnvFile = Join-Path $EnvDir "local-daemon.env"

$registered = Get-ScheduledTask -TaskName "NeraNodeDaemon" -ErrorAction SilentlyContinue
if ($registered) {
  $account = ($registered.Principal.UserId -split '\\')[-1]
  $current = [Security.Principal.WindowsIdentity]::GetCurrent().Name
  if ($account -ne ($current -split '\\')[-1] -and $registered.Principal.UserId -ne [Security.Principal.WindowsIdentity]::GetCurrent().User.Value) {
    throw "NeraNodeDaemon belongs to $account. Run the upgrade as that service principal; current account is $current."
  }
}

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  throw "Node.js (>= 20) is required. Please install Node.js LTS from https://nodejs.org/ and re-run."
}
$NodeBin = (Get-Command node).Source

if ((Test-Path $EnvFile) -and (Test-Path (Join-Path $NodeDir "daemon.mjs")) -and (Test-Path (Join-Path $NodeDir "run-daemon.ps1"))) {
  $explicitOrigin = $env:NERA_BASE_URL
  foreach ($line in Get-Content -LiteralPath $EnvFile -Encoding UTF8) {
    if ($line -match '^\s*([^#=]+)=(.*)$') { [Environment]::SetEnvironmentVariable($matches[1].Trim(),$matches[2].Trim(),"Process") }
  }
  if (-not $env:NERA_NODE_ID) { throw "Existing node identity is missing" }
  if ($explicitOrigin) { $BaseUrl = $explicitOrigin }
  elseif ($env:NERA_LOCAL_CONTROL_ORIGIN) { $BaseUrl = $env:NERA_LOCAL_CONTROL_ORIGIN }
  elseif ($env:NERA_CLOUD_WS_URL) { $BaseUrl = ([uri]($env:NERA_CLOUD_WS_URL -replace '^ws','http')).GetLeftPart('Authority') }
  $env:NERA_NODE_DIR = $NodeDir
  $incoming = Join-Path $NodeDir ("adopt-" + $PID + ".mjs")
  if (-not $registered) { throw "Existing installation has no NeraNodeDaemon task; registration must be reconciled." }
  try {
    if ($env:NERA_UPGRADE_BOOTSTRAP) { Copy-Item -LiteralPath $env:NERA_UPGRADE_BOOTSTRAP -Destination $incoming }
    else { Invoke-WebRequest -UseBasicParsing -Uri "$BaseUrl/nera-node/watchdog.mjs" -OutFile $incoming }
    & $NodeBin --check $incoming
    if ($LASTEXITCODE -ne 0) { throw "Invalid downloaded supervisor" }
    & $NodeBin $incoming --adopt $BaseUrl (Join-Path $NodeDir "run-daemon.ps1")
    if ($LASTEXITCODE -ne 0) { throw "Upgrade failed before service switch" }
  } finally { Remove-Item -LiteralPath $incoming -Force -ErrorAction SilentlyContinue }
  if (-not $registered) { throw "Candidate was staged; existing scheduled task was not found" }
  # The historical VBS returns immediately. Stop only the exact Node process from this installation.
  $legacyEntry = Join-Path $NodeDir "daemon.mjs"
  $monitorEntry = Join-Path $NodeDir "watchdog.mjs"
  $workers = Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object {
    ($_.CommandLine -match ('(?:^|\s)"?' + [regex]::Escape($legacyEntry) + '"?(?:\s|$)')) -or
    ($_.CommandLine -match ('(?:^|\s)"?' + [regex]::Escape($monitorEntry) + '"?\s+--supervise'))
  }
  foreach ($worker in $workers) { & taskkill.exe /PID $worker.ProcessId /T /F | Out-Null }
  Start-ScheduledTask -TaskName "NeraNodeDaemon"
  $wrapper = Join-Path $NodeDir "nera-node.cmd"
  $previous = Join-Path $NodeDir "nera-node.before-supervisor.cmd"
  if ((Test-Path $wrapper) -and -not (Test-Path $previous)) { Copy-Item -LiteralPath $wrapper -Destination $previous }
  if (Test-Path $previous) {
    $manage = Join-Path $NodeDir "control-daemon.ps1"
    @'
param([ValidateSet("status","restart","stop","update")][string]$Command="status")
$ErrorActionPreference="Stop"
$root=$PSScriptRoot
$env:NERA_NODE_DIR=$root
$runner = Get-Content -LiteralPath (Join-Path $root "run-daemon.ps1") -Encoding UTF8 -Raw
$entry = [regex]::Match($runner,'(?m)^&\s+"([^"]+)"\s+"[^"]*watchdog\.mjs"')
if (-not $entry.Success) { throw "Cannot resolve registered Node executable" }
$node=$entry.Groups[1].Value
if ($Command -eq "status") { & $node (Join-Path $root "watchdog.mjs") --status; exit $LASTEXITCODE }
if ($Command -eq "update") {
  & $node (Join-Path $root "watchdog.mjs") --update
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}
$processing = Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object {
  $part = $_.CommandLine
  $part -match ('(?:^|\s)"?' + [regex]::Escape((Join-Path $root "watchdog.mjs")) + '"?\s+--supervise') -or $part -match ('(?:^|\s)"?' + [regex]::Escape((Join-Path $root "daemon.mjs")) + '"?(?:\s|$)')
}
foreach ($worker in $processing) { & taskkill.exe /PID $worker.ProcessId /T /F | Out-Null }
if ($Command -ne "stop") { Start-ScheduledTask -TaskName "NeraNodeDaemon" }
'@ | Set-Content -LiteralPath "$manage.tmp" -Encoding UTF8
    Move-Item -Force "$manage.tmp" $manage
    $cmd = @"
@echo off
set "NERA_NODE_DIR=$NodeDir"
if "%1"=="update" (
  "$NodeBin" "$NodeDir\watchdog.mjs" --update "$BaseUrl"
  if errorlevel 1 exit /b 1
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$manage" restart
  exit /b
)
if "%1"=="" (
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$manage" status
) else (
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$manage" %1
)
exit /b %ERRORLEVEL%
"@
    [IO.File]::WriteAllText("$wrapper.tmp",$cmd,[Text.Encoding]::Default)
    # Windows PowerShell 5.1 converts a null backup argument to an empty path.
    # Preserve the first-install recovery copy above and keep this operation's backup unique.
    $replacementBackup = Join-Path $NodeDir ("nera-node.replace-" + [Guid]::NewGuid().ToString("N") + ".bak")
    [IO.File]::Replace("$wrapper.tmp",$wrapper,$replacementBackup)
    Remove-Item -LiteralPath $replacementBackup -Force -ErrorAction SilentlyContinue
  }
  Write-Output "Existing Nera node updated under $account."
  return
}

$WorkDir = if ($env:NERA_WORKDIR) { $env:NERA_WORKDIR } else { $env:NERA_WORKSPACES_DIR }
if (-not $WorkDir) {
  try {
    Add-Type -AssemblyName System.Windows.Forms
    $dialog = New-Object System.Windows.Forms.FolderBrowserDialog
    $dialog.Description = "Select Nera workspace folder"
    if ($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
      $WorkDir = $dialog.SelectedPath
    }
  } catch {}
}
if (-not $WorkDir) {
  $WorkDir = Join-Path $env:USERPROFILE "workspaces"
}
New-Item -ItemType Directory -Force -Path $NodeDir, $EnvDir, $WorkDir | Out-Null

$major = & $NodeBin -p "Number(process.versions.node.split('.')[0])"
if ([int]$major -lt 20) { throw "Node.js >= 20 is required" }
$supervisor = Join-Path $NodeDir "watchdog.mjs"
$incoming = Join-Path $NodeDir "watchdog-incoming.mjs"
Invoke-WebRequest -UseBasicParsing -Uri "$BaseUrl/nera-node/watchdog.mjs" -OutFile $incoming
& $NodeBin --check $incoming
if ($LASTEXITCODE -ne 0) { throw "Invalid supervisor download" }
$env:NERA_NODE_DIR = $NodeDir
& $NodeBin $incoming --update $BaseUrl
if ($LASTEXITCODE -ne 0) { throw "Release verification failed" }
Move-Item -Force $incoming $supervisor

$NpmCmd = Join-Path (Split-Path $NodeBin) "npm.cmd"
if (-not (Test-Path (Join-Path $NodeDir "node_modules\ws"))) {
  Push-Location $NodeDir
  $prevPref = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  # npm init -y rejects the dotted directory name ".nera-node"; npm then walks
  # up and installs ws into the parent profile, where the daemon cannot see it.
  # Write a valid manifest so the dependency stays inside $NodeDir.
  if (-not (Test-Path "package.json")) {
    '{ "name": "nera-node", "private": true }' | Set-Content -Path "package.json" -Encoding ASCII
  }
  if (Test-Path $NpmCmd) { & $NpmCmd install --no-save --silent ws 2>$null | Out-Null }
  else { npm install --no-save --silent ws 2>$null | Out-Null }
  $ErrorActionPreference = $prevPref
  Pop-Location
  if (-not (Test-Path (Join-Path $NodeDir "node_modules\ws"))) {
    throw "Failed to install the 'ws' dependency into $NodeDir\node_modules. Check that npm works and the npm registry is reachable."
  }
}

$oldEnv = @{}
if (Test-Path $EnvFile) {
  Get-Content $EnvFile -Encoding UTF8 -ErrorAction SilentlyContinue | ForEach-Object {
    if ($_ -match '^\s*([^#=]+)=(.*)$') {
      $oldEnv[$matches[1].Trim()] = $matches[2].Trim()
    }
  }
}

$NodeId = if ($env:NERA_NODE_ID) { $env:NERA_NODE_ID } elseif ($oldEnv["NERA_NODE_ID"]) { $oldEnv["NERA_NODE_ID"] } else { $env:COMPUTERNAME }
$WsUrl = if ($env:NERA_CLOUD_WS_URL) { $env:NERA_CLOUD_WS_URL } elseif ($oldEnv["NERA_CLOUD_WS_URL"]) { $oldEnv["NERA_CLOUD_WS_URL"] } else { "wss://nera.example.com/ws/node" }
$Secret = if ($env:NERA_NODE_SECRET) { $env:NERA_NODE_SECRET } elseif ($oldEnv["NERA_NODE_SECRET"]) { $oldEnv["NERA_NODE_SECRET"] } else { "" }
$MagpieHost = if ($env:MAGPIE_HOST) { $env:MAGPIE_HOST } elseif ($oldEnv["MAGPIE_HOST"]) { $oldEnv["MAGPIE_HOST"] } else { $BaseUrl }
$MagpieKey = if ($env:MAGPIE_CLIENT_KEY) { $env:MAGPIE_CLIENT_KEY } elseif ($oldEnv["MAGPIE_CLIENT_KEY"]) { $oldEnv["MAGPIE_CLIENT_KEY"] } else { "" }
$NotifyEnabled = if ($env:NERA_NOTIFY_ENABLED) { $env:NERA_NOTIFY_ENABLED } elseif ($oldEnv["NERA_NOTIFY_ENABLED"]) { $oldEnv["NERA_NOTIFY_ENABLED"] } else { "true" }
$NotifyCopyPrompt = if ($env:NERA_NOTIFY_COPY_PROMPT) { $env:NERA_NOTIFY_COPY_PROMPT } elseif ($oldEnv["NERA_NOTIFY_COPY_PROMPT"]) { $oldEnv["NERA_NOTIFY_COPY_PROMPT"] } else { "false" }

@"
NERA_NODE_DIR=$NodeDir
NERA_LOCAL_STATUS_FILE=$EnvDir\node-status.json
NERA_CLOUD_WS_URL=$WsUrl
NERA_LOCAL_CONTROL_ORIGIN=$BaseUrl
NERA_NODE_ID=$NodeId
NERA_NODE_SECRET=$Secret
NERA_WORKSPACES_DIR=$WorkDir
MAGPIE_HOST=$MagpieHost
MAGPIE_CLIENT_KEY=$MagpieKey
NERA_NOTIFY_ENABLED=$NotifyEnabled
NERA_NOTIFY_COPY_PROMPT=$NotifyCopyPrompt
"@ | Set-Content -Path $EnvFile -Encoding UTF8

$RunnerPs1 = Join-Path $NodeDir "run-daemon.ps1"
@"
Get-Content "$EnvFile" -Encoding UTF8 | ForEach-Object {
  if (`$_ -match '^\s*([^#=]+)=(.*)$') {
    [Environment]::SetEnvironmentVariable(`$matches[1].Trim(), `$matches[2].Trim(), "Process")
  }
}
& "$NodeBin" "$NodeDir\watchdog.mjs" --supervise >> "$NodeDir\daemon.log" 2>&1
"@ | Set-Content -Path $RunnerPs1 -Encoding UTF8

$VbsLauncher = Join-Path $NodeDir "run-daemon.vbs"
@"
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
sh.Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & fso.GetParentFolderName(WScript.ScriptFullName) & "\run-daemon.ps1""", 0, False
"@ | Set-Content -Path $VbsLauncher -Encoding ASCII

# Stop any previous daemon.mjs instance before starting cleanly in hidden mode
try {
  Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -like "*\.nera-node\daemon.mjs*" -or $_.CommandLine -like "*\.nera-node\watchdog.mjs*--supervise*" } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
} catch {}

$TaskName = "NeraNodeDaemon"
try {
  $Action = New-ScheduledTaskAction -Execute "wscript.exe" -Argument "`"$VbsLauncher`""
  $Trigger = New-ScheduledTaskTrigger -AtLogOn
  $Settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
  Register-ScheduledTask -TaskName $TaskName -Action $Action -Trigger $Trigger -Settings $Settings -Force | Out-Null
  Start-ScheduledTask -TaskName $TaskName
} catch {
  Write-Warning "Could not register the '$TaskName' logon task ($($_.Exception.Message)). Starting the daemon for this session only; it will not come back after logoff."
  Start-Process -FilePath "wscript.exe" -ArgumentList "`"$VbsLauncher`""
}

$ShortcutCmd = Join-Path $NodeDir "nera-node.cmd"
@"
@echo off
if "%1"=="restart" (
  schtasks /End /TN "$TaskName" >nul 2>&1
  powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-CimInstance Win32_Process -Filter \"Name = 'node.exe'\" -ErrorAction SilentlyContinue | Where-Object { `$_.CommandLine -like '*\.nera-node\watchdog.mjs*--supervise*' -or `$_.CommandLine -like '*\.nera-node\daemon.mjs*' } | ForEach-Object { Stop-Process -Id `$_.ProcessId -Force -ErrorAction SilentlyContinue }" >nul 2>&1
  schtasks /Run /TN "$TaskName"
  exit /b 0
)
if "%1"=="stop" (
  schtasks /End /TN "$TaskName" >nul 2>&1
  powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-CimInstance Win32_Process -Filter \"Name = 'node.exe'\" -ErrorAction SilentlyContinue | Where-Object { `$_.CommandLine -like '*\.nera-node\watchdog.mjs*--supervise*' -or `$_.CommandLine -like '*\.nera-node\daemon.mjs*' } | ForEach-Object { Stop-Process -Id `$_.ProcessId -Force -ErrorAction SilentlyContinue }" >nul 2>&1
  exit /b 0
)
if "%1"=="update" (
  set "NERA_NODE_DIR=$NodeDir"
  "$NodeBin" "$NodeDir\watchdog.mjs" --update "$BaseUrl"
  if errorlevel 1 exit /b 1
  call "%~f0" restart
  exit /b
)
set "NERA_LOCAL_STATUS_FILE=$EnvDir\node-status.json"
"$NodeBin" "$NodeDir\watchdog.mjs" --status
exit /b %ERRORLEVEL%
"@ | Set-Content -Path $ShortcutCmd -Encoding ASCII

Write-Host "Nera node ($NodeId) installed & started! Workspace: $WorkDir"
