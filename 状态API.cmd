@echo off
cd /d "%~dp0"
echo Usage: %~nx0 [instance] [port]   (default: default 18080)
node windows/manage.mjs status %*
echo.
echo Press any key to close this window.
pause
