@echo off
cd /d "%~dp0"
echo Stopping API instance...
echo Usage: %~nx0 [instance]   (default: default)
node windows/manage.mjs stop %*
if errorlevel 1 (
  echo.
  echo [FAILED] See the message above.
  pause
  exit /b 1
)
echo.
echo Press any key to close this window.
pause
