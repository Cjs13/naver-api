@echo off
cd /d "%~dp0"
echo Stopping ALL API instances...
echo (this stops every instance started from this folder, not other Node programs)
echo.
node windows/manage.mjs stopall
set "RC=%ERRORLEVEL%"
echo.
if not "%RC%"=="0" (
  echo [WARNING] Some instances may not have stopped. See the message above.
  echo You can check with:  instance list  /  status API
  pause
  exit /b 1
)
echo All API instances stopped.
echo Verify with:  instance list
echo.
echo Press any key to close this window.
pause
