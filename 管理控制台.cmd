@echo off
cd /d "%~dp0"
set "INST=%~1"
if "%INST%"=="" set "INST=default"
set "PORT=%~2"
if "%PORT%"=="" set "PORT=18080"
echo Checking API instance "%INST%" on port %PORT%...
node windows/manage.mjs start "%INST%" "%PORT%"
if errorlevel 1 (
  echo.
  echo [FAILED] See the message above.
  pause
  exit /b 1
)
echo.
echo Opening console...
start "" http://127.0.0.1:%PORT%/
if exist "naver-api\data\%INST%\admin-token.txt" (
  echo Opening admin token in Notepad...
  start "" notepad "naver-api\data\%INST%\admin-token.txt"
)
echo.
echo Done. Press any key to close this window.
pause
