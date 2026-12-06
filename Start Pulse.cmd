@echo off
rem Double-click to start Pulse. The first run sets everything up (needs Python and Node.js).
cd /d "%~dp0"
set "PULSE_PY=%LOCALAPPDATA%\Pulse\venv\Scripts\python.exe"

if not exist "%PULSE_PY%" (
  echo First run: setting up Pulse, this takes a minute...
  python -m venv "%LOCALAPPDATA%\Pulse\venv" || goto :fail
  "%PULSE_PY%" -m pip install --disable-pip-version-check -r helper\requirements.txt || goto :fail
)
if not exist "node_modules\electron\dist\electron.exe" (
  call npm install --no-audit --no-fund || goto :fail
)
start "" "node_modules\electron\dist\electron.exe" .
exit /b 0

:fail
echo.
echo Setup failed. Make sure Python 3 and Node.js are installed, then try again.
pause
exit /b 1
