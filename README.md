# Live Takeover Browser

A lightweight local **Chromium + Playwright** browser app with a live web UI where you can click, type, scroll, and log in directly—then hand control back to an AI agent.

## Features
- **Live low-latency stream:** Uses Chrome DevTools Protocol (`Page.startScreencast`) over WebSocket.
- **Persistent logins:** Cookies and sessions are saved in `./user_data` across restarts.
- **Instant Human Takeover:** Click **Take Over** at any time to interrupt the agent and control the mouse/keyboard yourself.
- **Safe AI Handoff:** Optional built-in Gemini vision agent (`agent.py`) automatically pauses and asks you to step in on login, 2FA, CAPTCHA, or payment screens—then resumes when you click **I'm Done — Hand Back**.
- **Scriptable REST API:** Connect your own external AI agent or script via `/api/action`, `/api/screenshot`, `/api/control`, and `/api/navigate`.

## Quick Start (on your machine)

### macOS / Linux
```bash
chmod +x start.sh
./start.sh
```

### Windows
```bat
start.bat
```

Then open **http://127.0.0.1:8765** in your browser.

### Optional: Enable the Built-in AI Agent
Copy `.env.example` to `.env` and add your Gemini API key:
```bash
cp .env.example .env
# Edit .env and set GEMINI_API_KEY=...
```
Manual takeover mode and the REST API work even without an API key.

## Architecture
- `server.py` — FastAPI + WebSocket server, persistent Playwright Chromium lifecycle, CDP screencast streaming, input forwarding, and REST API.
- `agent.py` — Gemini vision/action loop that reads screenshots + interactive DOM coordinates and safely hands off to you when credentials or confirmation are needed.
- `static/` — Pure HTML/CSS/JS live-viewport UI (no build step required).
- `user_data/` — Created automatically to persist your Chromium profile and logins (gitignored).

## Local REST API
| Endpoint | Description |
| --- | --- |
| `GET /api/status` | Current URL, title, mode, agent status, recent logs |
| `GET /api/screenshot` | Latest viewport JPEG |
| `POST /api/navigate` | `{"url": "https://chatgpt.com"}` |
| `POST /api/control` | `{"mode": "human" \| "agent"}` |
| `POST /api/action` | `{"action": "click"\|"type"\|"press"\|"scroll"\|"goto"\|"wait", ...}` |
| `POST /api/agent/start` | `{"goal": "..."}` |
| `POST /api/agent/resume` | Resume a paused task after you finish a manual step |
| `POST /api/agent/stop` | Stop the agent and return control to you |

> **Security note:** The server binds to `127.0.0.1` by default so only your local machine can access it. Do not expose it to the public internet without adding authentication.
