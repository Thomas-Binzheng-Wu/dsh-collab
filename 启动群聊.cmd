@echo off
setlocal
cd /d "%~dp0"
where node >nul 2>&1
if errorlevel 1 (
  echo 需要 Node.js
  pause
  exit /b 1
)
start "" http://127.0.0.1:47832/
node "%~dp0serve.mjs"
