@echo off
setlocal
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0message-layer\packaging\source\bootstrap.ps1"
if errorlevel 1 (
  echo SuperDot could not start. See the message above and try again.
  pause
  exit /b 1
)
