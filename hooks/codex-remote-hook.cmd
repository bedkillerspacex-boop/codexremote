@echo off
setlocal

set "CODEX_HOOK_NAME=%~1"

if "%CODEX_REMOTE_SERVER_URL%"=="" (
  echo CODEX_REMOTE_SERVER_URL is not set 1>&2
  exit /b 2
)

if "%CODEX_REMOTE_DEVICE_TOKEN%"=="" (
  echo CODEX_REMOTE_DEVICE_TOKEN is not set 1>&2
  exit /b 2
)

node "%~dp0codex-remote-hook.mjs"
