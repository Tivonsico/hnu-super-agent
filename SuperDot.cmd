@echo off
setlocal
if not "%~2"=="" goto usage
if /I "%~1"=="--mirror" (
  set "SUPERDOT_DOWNLOAD_MIRROR=cn"
) else if not "%~1"=="" (
  goto usage
)
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0message-layer\packaging\source\bootstrap.ps1"
if errorlevel 1 (
  echo SuperDot could not start. See the message above and try again.
  pause
  exit /b 1
)
exit /b 0
:usage
echo Usage: SuperDot.cmd [--mirror]
exit /b 2
