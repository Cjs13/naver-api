@echo off
cd /d "%~dp0"
node windows/manage.mjs list
echo.
echo Press any key to close this window.
pause
