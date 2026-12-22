@echo off
setlocal
cd /d "%~dp0"

if not exist ".venv" (
  python -m venv .venv
)

call .venv\Scripts\activate.bat
pip install -q -r requirements.txt
playwright install chromium

if "%HOST%"=="" set HOST=127.0.0.1
if "%PORT%"=="" set PORT=8765
echo Starting Live Takeover Browser at http://%HOST%:%PORT%
uvicorn server:app --host %HOST% --port %PORT%
