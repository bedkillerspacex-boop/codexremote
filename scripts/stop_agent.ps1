$ErrorActionPreference = "SilentlyContinue"

$root = Split-Path -Parent $PSScriptRoot
$pidFile = Join-Path $root "logs\agent.pid"

if (!(Test-Path $pidFile)) {
  Write-Output "No PID file found."
  exit 0
}

$pidValue = [int](Get-Content $pidFile -Raw)
$proc = Get-Process -Id $pidValue -ErrorAction SilentlyContinue
if ($proc) {
  Stop-Process -Id $pidValue -Force
  Write-Output "Stopped Codex Remote agent: PID $pidValue"
} else {
  Write-Output "Codex Remote agent was not running: PID $pidValue"
}

Remove-Item $pidFile -Force

Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.CommandLine -match 'dist/index.js|dist\\index.js' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
