@echo off
chcp 65001 >nul 2>&1
cd /d "%~dp0"
title Naver API Control Center

if exist "%~dp0runtime\node.exe" set "PATH=%~dp0runtime;%PATH%"
where node >nul 2>&1
if errorlevel 1 (
  echo.
  echo   [ERROR] Node.js not found.
  echo   Please install Node.js 24 or 26 from https://nodejs.org/
  echo.
  pause
  exit /b 1
)

echo.
echo   Starting Naver API Control Center...
echo.

node windows/gui-server.mjs

if errorlevel 1 (
  echo.
  echo   [ERROR] Failed to start GUI console.
  echo   Check log: .windows\gui-server.log
  echo.
  pause
  exit /b 1
)

echo.
echo   ==============================================
echo    GUI console started successfully.
echo    The manager window opens automatically.
echo    If not visible, visit http://127.0.0.1:18090/
echo   ==============================================
echo.
echo   This window closes in a few seconds...
ping -n 8 127.0.0.1 >nul
exit /b 0
