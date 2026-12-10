@echo off
chcp 65001 >nul 2>&1
cd /d "%~dp0"
title Naver API 总控台

where node >nul 2>&1
if errorlevel 1 (
  echo [ERROR] Node.js not found. Install Node.js 20+ first.
  pause
  exit /b 1
)

:loop
node windows/menu.mjs
if errorlevel 1 (
  echo.
  echo [ERROR] Console exited with an error. See message above.
  echo.
  choice /C YN /N /M "Restart? [Y/N]: "
  if errorlevel 2 goto :end
  goto :loop
)

:end
echo.
echo Bye.
exit /b 0
