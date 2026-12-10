@echo off
cd /d "%~dp0"
set /p "INST=Instance name (letters/digits/_/-, default: shop): "
if "%INST%"=="" set "INST=shop"
set /p "PORT=Port (default: 18081): "
if "%PORT%"=="" set "PORT=18081"
echo.
echo Starting instance "%INST%" on port %PORT%...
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
