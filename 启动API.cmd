@echo off
cd /d "%~dp0"
echo Starting API instance...
echo Usage: %~nx0 [instance] [port]   (default: default 18080)
node windows/manage.mjs start %*
if errorlevel 1 (
  echo.
  echo [FAILED] See the message above.
  pause
  exit /b 1
)
echo.
echo Service is ready. Press any key to close this window.
pause
