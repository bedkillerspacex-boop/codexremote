$ErrorActionPreference = "Stop"

$root = Split-Path -Parent $PSScriptRoot
$agentDir = Join-Path $root "apps\agent"
$logDir = Join-Path $root "logs"
$pidFile = Join-Path $logDir "agent.pid"
$outLog = Join-Path $logDir "agent.out.log"
$errLog = Join-Path $logDir "agent.err.log"

New-Item -ItemType Directory -Force -Path $logDir | Out-Null

$agentEntry = Join-Path $agentDir "dist\index.js"
$existingAgents = Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.CommandLine -like "*dist/index.js*" -or $_.CommandLine -like "*dist\index.js*" } |
  Where-Object { $_.CommandLine -like "*$agentDir*" -or $_.ExecutablePath -like "*node.exe" }

if (Test-Path $pidFile) {
  $oldPid = [int](Get-Content $pidFile -Raw)
  $oldProc = Get-Process -Id $oldPid -ErrorAction SilentlyContinue
  if ($oldProc) {
    Write-Output "Codex Remote agent already running: PID $oldPid"
    exit 0
  }
}

foreach ($agent in $existingAgents) {
  Stop-Process -Id $agent.ProcessId -Force -ErrorAction SilentlyContinue
}

$node = (Get-Command node.exe).Source
$proc = Start-Process `
  -FilePath $node `
  -ArgumentList @($agentEntry) `
  -WorkingDirectory $agentDir `
  -WindowStyle Hidden `
  -RedirectStandardOutput $outLog `
  -RedirectStandardError $errLog `
  -PassThru

Set-Content -Path $pidFile -Value $proc.Id -Encoding ascii
Write-Output "Started Codex Remote agent: PID $($proc.Id)"
