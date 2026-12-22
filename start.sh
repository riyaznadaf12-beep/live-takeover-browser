#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

if [ ! -d ".venv" ]; then
  python3 -m venv .venv
fi

source .venv/bin/activate
pip install -q -r requirements.txt
playwright install chromium

HOST="${HOST:-127.0.0.1}"
PORT="${PORT:-8765}"
echo "Starting Live Takeover Browser at http://${HOST}:${PORT}"
exec uvicorn server:app --host "$HOST" --port "$PORT"
