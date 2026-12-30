"""Live Takeover Browser Server.

A lightweight FastAPI + Playwright + CDP screencast app that streams a live
persistent Chromium browser to a web UI where you can:
  - Click, type, scroll, and log in directly (Human Takeover mode)
  - Start or hand control back to an AI agent (Agent mode)
  - Drive the browser programmatically via REST/WebSocket APIs

Run:
    uvicorn server:app --host 127.0.0.1 --port 8765
"""

from __future__ import annotations

import asyncio
import base64
import json
import os
import time
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

from dotenv import load_dotenv
from fastapi import FastAPI, HTTPException, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, Response
from fastapi.staticfiles import StaticFiles
from playwright.async_api import BrowserContext, CDPSession, Page, Playwright, async_playwright
from pydantic import BaseModel

import agent as ai_agent

BASE_DIR = Path(__file__).resolve().parent
load_dotenv(BASE_DIR / ".env")

STATIC_DIR = BASE_DIR / "static"
USER_DATA_DIR = Path(os.getenv("BROWSER_USER_DATA", str(BASE_DIR / "user_data")))
DEFAULT_URL = os.getenv("START_URL", "https://example.com")
HEADLESS = os.getenv("HEADLESS", "true").lower() not in {"0", "false", "no"}
VIEWPORT_WIDTH = int(os.getenv("VIEWPORT_WIDTH", "1280"))
VIEWPORT_HEIGHT = int(os.getenv("VIEWPORT_HEIGHT", "720"))
MAX_AGENT_STEPS = int(os.getenv("MAX_AGENT_STEPS", "30"))

# Map browser KeyboardEvent.key values to Playwright key names where different
KEY_ALIASES = {
    " ": "Space",
    "Esc": "Escape",
    "Left": "ArrowLeft",
    "Right": "ArrowRight",
    "Up": "ArrowUp",
    "Down": "ArrowDown",
    "Del": "Delete",
    "Win": "Meta",
    "OS": "Meta",
    "Command": "Meta",
    "Ctrl": "Control",
}

EXTRACT_ELEMENTS_JS = """() => {
  const selectors = [
    'a[href]',
    'button',
    'input:not([type="hidden"])',
    'textarea',
    'select',
    '[role="button"]',
    '[role="link"]',
    '[role="textbox"]',
    '[contenteditable="true"]'
  ].join(',');
  const results = [];
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  for (const el of document.querySelectorAll(selectors)) {
    const rect = el.getBoundingClientRect();
    if (rect.width < 6 || rect.height < 6) continue;
    if (rect.bottom < 0 || rect.right < 0 || rect.top > vh || rect.left > vw) continue;
    const style = window.getComputedStyle(el);
    if (style.visibility === 'hidden' || style.display === 'none' || Number(style.opacity) === 0) continue;
    const text = (el.innerText || el.value || '').trim().slice(0, 80);
    const placeholder = (el.getAttribute('placeholder') || '').trim().slice(0, 60);
    const aria = (el.getAttribute('aria-label') || el.getAttribute('title') || '').trim().slice(0, 60);
    results.push({
      tag: el.tagName.toLowerCase(),
      type: el.getAttribute('type') || '',
      text,
      placeholder,
      aria,
      x: Math.round(rect.left + rect.width / 2),
      y: Math.round(rect.top + rect.height / 2),
      w: Math.round(rect.width),
      h: Math.round(rect.height),
    });
    if (results.length >= 80) break;
  }
  return results;
}"""


def normalize_url(raw: str) -> str:
    url = raw.strip()
    if not url:
        return DEFAULT_URL
    if "://" in url:
        return url
    # Plain search query vs hostname
    if " " in url or ("." not in url and not url.startswith("localhost")):
        from urllib.parse import quote_plus

        return f"https://www.google.com/search?q={quote_plus(url)}"
    if url.startswith("localhost"):
        return f"http://{url}"
    return f"https://{url}"


class BrowserManager:
    """Owns the persistent Chromium instance, CDP screencast, WS clients, and agent loop."""

    def __init__(self) -> None:
        self.pw: Playwright | None = None
        self.context: BrowserContext | None = None
        self.page: Page | None = None
        self.cdp: CDPSession | None = None

        self.clients: set[WebSocket] = set()
        self.latest_frame: bytes | None = None
        self.frame_seq: int = 0
        self.viewport = {"width": VIEWPORT_WIDTH, "height": VIEWPORT_HEIGHT}

        self.mode: str = "human"  # "human" | "agent"
        self.agent_status: str = "idle"  # "idle" | "running" | "waiting_human" | "done" | "error"
        self.agent_prompt: str = ""
        self.agent_goal: str = ""
        self.agent_history: list[str] = []
        self.agent_task: asyncio.Task[None] | None = None
        self.checkpoint_url: str = ""
        self.logs: list[dict[str, Any]] = []
        self._page_lock = asyncio.Lock()

    async def start(self) -> None:
        USER_DATA_DIR.mkdir(parents=True, exist_ok=True)
        self.pw = await async_playwright().start()
        launch_kwargs: dict[str, Any] = {
            "user_data_dir": str(USER_DATA_DIR),
            "headless": HEADLESS,
            "viewport": self.viewport,
            "accept_downloads": True,
            "args": [
                "--disable-blink-features=AutomationControlled",
                "--no-sandbox",
                "--disable-dev-shm-usage",
            ],
        }
        exec_path = os.getenv("CHROME_EXECUTABLE_PATH", "").strip()
        if exec_path:
            launch_kwargs["executable_path"] = exec_path
        self.context = await self.pw.chromium.launch_persistent_context(**launch_kwargs)
        self.context.on("page", self._on_new_page)

        initial_page = self.context.pages[0] if self.context.pages else await self.context.new_page()
        await self._attach_page(initial_page)
        await self._log("system", "Persistent Chromium browser started. You have control.")

        try:
            await self.page.goto(DEFAULT_URL, wait_until="domcontentloaded", timeout=20000)
        except Exception as exc:
            await self._log("warn", f"Initial navigation failed: {exc}")

        await self.broadcast_state()

    async def stop(self) -> None:
        await self.stop_agent(reason="Server shutting down", switch_mode=False)
        await self._detach_cdp()
        if self.context:
            try:
                await self.context.close()
            except Exception:
                pass
        if self.pw:
            try:
                await self.pw.stop()
            except Exception:
                pass

    def _on_new_page(self, page: Page) -> None:
        asyncio.create_task(self._switch_to_page(page))

    async def _switch_to_page(self, page: Page) -> None:
        async with self._page_lock:
            if page.is_closed():
                return
            await self._attach_page(page)
            await self._log("system", f"Switched to tab: {page.url or 'about:blank'}")
            await self.broadcast_state()

    async def _on_page_closed(self, closed_page: Page) -> None:
        if not self.context:
            return
        remaining = [p for p in self.context.pages if not p.is_closed()]
        if closed_page == self.page and remaining:
            await self._switch_to_page(remaining[-1])

    async def _detach_cdp(self) -> None:
        if self.cdp:
            try:
                await self.cdp.send("Page.stopScreencast")
            except Exception:
                pass
            try:
                await self.cdp.detach()
            except Exception:
                pass
            self.cdp = None

    async def _attach_page(self, page: Page) -> None:
        await self._detach_cdp()
        self.page = page
        page.on("framenavigated", lambda frame: self._handle_frame_nav(frame))
        page.on("close", lambda p: asyncio.create_task(self._on_page_closed(p)))

        if self.context:
            self.cdp = await self.context.new_cdp_session(page)
            self.cdp.on("Page.screencastFrame", self._handle_screencast_frame)
            await self.cdp.send(
                "Page.startScreencast",
                {
                    "format": "jpeg",
                    "quality": 72,
                    "maxWidth": self.viewport["width"],
                    "maxHeight": self.viewport["height"],
                    "everyNthFrame": 1,
                },
            )
        await self.push_fallback_frame()

    def _handle_frame_nav(self, frame: Any) -> None:
        if self.page and frame == self.page.main_frame:
            asyncio.create_task(self.broadcast_state())

    def _handle_screencast_frame(self, params: dict[str, Any]) -> None:
        data_b64 = params.get("data", "")
        session_id = params.get("sessionId")
        if data_b64:
            self.latest_frame = base64.b64decode(data_b64)
            self.frame_seq += 1
            asyncio.create_task(self._broadcast_frame(self.latest_frame))
        if self.cdp and session_id is not None:
            asyncio.create_task(self._ack_frame(session_id))

    async def _ack_frame(self, session_id: int) -> None:
        if self.cdp:
            try:
                await self.cdp.send("Page.screencastFrameAck", {"sessionId": session_id})
            except Exception:
                pass

    async def push_fallback_frame(self) -> None:
        if not self.page or self.page.is_closed():
            return
        try:
            jpg = await self.page.screenshot(type="jpeg", quality=72)
            self.latest_frame = jpg
            self.frame_seq += 1
            await self._broadcast_frame(jpg)
        except Exception:
            pass

    async def _broadcast_frame(self, jpg_bytes: bytes) -> None:
        if not self.clients:
            return
        dead: list[WebSocket] = []
        for ws in list(self.clients):
            try:
                await ws.send_bytes(jpg_bytes)
            except Exception:
                dead.append(ws)
        for ws in dead:
            self.clients.discard(ws)

    async def _broadcast_json(self, payload: dict[str, Any]) -> None:
        if not self.clients:
            return
        text = json.dumps(payload)
        dead: list[WebSocket] = []
        for ws in list(self.clients):
            try:
                await ws.send_text(text)
            except Exception:
                dead.append(ws)
        for ws in dead:
            self.clients.discard(ws)

    async def _log(self, kind: str, message: str) -> None:
        entry = {
            "ts": time.strftime("%H:%M:%S"),
            "kind": kind,
            "message": message,
        }
        self.logs.append(entry)
        if len(self.logs) > 200:
            self.logs = self.logs[-200:]
        await self._broadcast_json({"type": "log", "entry": entry})

    async def get_state(self) -> dict[str, Any]:
        url = ""
        title = ""
        if self.page and not self.page.is_closed():
            url = self.page.url
            try:
                title = await self.page.title()
            except Exception:
                title = ""
        return {
            "type": "state",
            "mode": self.mode,
            "agent_status": self.agent_status,
            "agent_prompt": self.agent_prompt,
            "agent_goal": self.agent_goal,
            "has_gemini_key": ai_agent.has_api_key(),
            "url": url,
            "title": title,
            "viewport": self.viewport,
            "tabs": len(self.context.pages) if self.context else 0,
            "headless": HEADLESS,
            "checkpoint_url": self.checkpoint_url,
        }

    async def broadcast_state(self) -> None:
        await self._broadcast_json(await self.get_state())

    async def navigate(self, raw_url: str) -> None:
        if not self.page or self.page.is_closed():
            raise RuntimeError("No active browser page.")
        url = normalize_url(raw_url)
        await self._log("nav", f"Navigating to {url}")
        try:
            await self.page.goto(url, wait_until="domcontentloaded", timeout=30000)
        except Exception as exc:
            await self._log("warn", f"Navigation warning: {exc}")
        await self.push_fallback_frame()
        await self.broadcast_state()

    async def set_mode(self, new_mode: str, *, note: str | None = None) -> None:
        if new_mode not in {"human", "agent"}:
            raise ValueError("Mode must be 'human' or 'agent'.")
        if new_mode == "human":
            await self.stop_agent(
                reason=note or "User took over control.",
                status="waiting_human" if self.agent_goal else "idle",
                switch_mode=True,
            )
            return
        # Switching to agent mode resumes paused goal if one exists
        if self.agent_goal:
            await self.resume_agent()
        else:
            self.mode = "agent"
            self.agent_status = "idle"
            await self._log("system", "Agent mode selected. Enter a task to start.")
            await self.broadcast_state()

    async def handle_input(self, msg: dict[str, Any]) -> None:
        if self.mode != "human":
            return
        if not self.page or self.page.is_closed():
            return
        kind = msg.get("type")
        try:
            if kind == "mouse_move":
                await self.page.mouse.move(float(msg["x"]), float(msg["y"]))
            elif kind == "mouse_down":
                btn = msg.get("button", "left")
                await self.page.mouse.move(float(msg["x"]), float(msg["y"]))
                await self.page.mouse.down(button=btn)
            elif kind == "mouse_up":
                btn = msg.get("button", "left")
                await self.page.mouse.move(float(msg["x"]), float(msg["y"]))
                await self.page.mouse.up(button=btn)
            elif kind == "click":
                btn = msg.get("button", "left")
                count = int(msg.get("clickCount", 1))
                await self.page.mouse.click(
                    float(msg["x"]), float(msg["y"]), button=btn, click_count=count
                )
            elif kind == "wheel":
                await self.page.mouse.wheel(float(msg.get("deltaX", 0)), float(msg.get("deltaY", 0)))
            elif kind == "key_down":
                key = self._map_key(str(msg.get("key", "")))
                if key:
                    await self.page.keyboard.down(key)
            elif kind == "key_up":
                key = self._map_key(str(msg.get("key", "")))
                if key:
                    await self.page.keyboard.up(key)
            elif kind == "key_press":
                key = self._map_key(str(msg.get("key", "")))
                if key:
                    await self.page.keyboard.press(key)
            elif kind == "insert_text":
                text = str(msg.get("text", ""))
                if text:
                    await self.page.keyboard.insert_text(text)
        except Exception as exc:
            await self._log("warn", f"Input error ({kind}): {exc}")

    @staticmethod
    def _map_key(raw: str) -> str:
        return KEY_ALIASES.get(raw, raw)

    async def execute_action(self, action: str, params: dict[str, Any]) -> None:
        if not self.page or self.page.is_closed():
            raise RuntimeError("No active browser page.")
        if action == "click":
            x, y = float(params["x"]), float(params["y"])
            await self.page.mouse.click(x, y)
            await self._log("agent", f"Clicked ({int(x)}, {int(y)})")
        elif action == "type":
            text = str(params.get("text", ""))
            if params.get("x") is not None and params.get("y") is not None:
                await self.page.mouse.click(float(params["x"]), float(params["y"]))
            await self.page.keyboard.insert_text(text)
            if params.get("submit"):
                await self.page.keyboard.press("Enter")
            await self._log("agent", f"Typed {text!r}" + (" + Enter" if params.get("submit") else ""))
        elif action == "press":
            key = self._map_key(str(params.get("key", "Enter")))
            await self.page.keyboard.press(key)
            await self._log("agent", f"Pressed {key}")
        elif action == "scroll":
            dy = float(params.get("delta_y", 500))
            await self.page.mouse.wheel(0, dy)
            await self._log("agent", f"Scrolled {'down' if dy > 0 else 'up'} {abs(int(dy))}px")
        elif action == "goto":
            await self.navigate(str(params.get("url", "")))
        elif action == "wait":
            await asyncio.sleep(1.5)
            await self._log("agent", "Waited 1.5s")
        else:
            raise ValueError(f"Unsupported action: {action}")
        await asyncio.sleep(0.35)
        await self.push_fallback_frame()
        await self.broadcast_state()

    async def start_agent(self, goal: str) -> None:
        goal = goal.strip()
        if not goal:
            raise ValueError("Task goal cannot be empty.")
        await self.stop_agent(switch_mode=False)
        if self.page and not self.page.is_closed() and self.page.url:
            self.checkpoint_url = self.page.url
        self.agent_goal = goal
        self.agent_history = []
        self.agent_prompt = ""
        await self._launch_agent_task()

    async def steer_agent(self, message: str) -> None:
        message = message.strip()
        if not message:
            raise ValueError("Steering message cannot be empty.")
        if not self.agent_goal:
            await self.start_agent(message)
            return
        await self.stop_agent(switch_mode=False)
        self.agent_prompt = ""
        self.agent_history.append(f"[USER STEERING]: {message}")
        await self._log("user", message)
        await self._launch_agent_task()

    async def save_checkpoint(self) -> None:
        if not self.page or self.page.is_closed():
            raise RuntimeError("No active browser page.")
        self.checkpoint_url = self.page.url
        await self._log("system", f"Checkpoint saved: {self.checkpoint_url}")
        await self.broadcast_state()

    async def restore_checkpoint(self) -> None:
        if not self.checkpoint_url:
            raise ValueError("No checkpoint saved yet.")
        await self.stop_agent(reason="Restored checkpoint.", status="idle", switch_mode=True)
        await self.navigate(self.checkpoint_url)

    async def resume_agent(self) -> None:
        if not self.agent_goal:
            raise ValueError("No paused agent task to resume.")
        await self.stop_agent(switch_mode=False)
        self.agent_prompt = ""
        self.agent_history.append("[User completed manual step and handed control back]")
        await self._log("system", "Control handed back to agent. Resuming task...")
        await self._launch_agent_task()

    async def _launch_agent_task(self) -> None:
        if not ai_agent.has_api_key():
            self.mode = "human"
            self.agent_status = "error"
            self.agent_prompt = "GEMINI_API_KEY is not set in .env or environment."
            await self._log("error", self.agent_prompt)
            await self.broadcast_state()
            return
        self.mode = "agent"
        self.agent_status = "running"
        await self._log("agent", f"Goal: {self.agent_goal}")
        await self.broadcast_state()
        self.agent_task = asyncio.create_task(self._run_agent_loop())

    async def stop_agent(
        self,
        *,
        reason: str | None = None,
        status: str = "idle",
        switch_mode: bool = True,
    ) -> None:
        task = self.agent_task
        self.agent_task = None
        if task and not task.done():
            task.cancel()
            try:
                await task
            except asyncio.CancelledError:
                pass
        if switch_mode:
            self.mode = "human"
        self.agent_status = status
        if reason:
            await self._log("system", reason)
        if switch_mode:
            await self.broadcast_state()

    async def _run_agent_loop(self) -> None:
        try:
            for step in range(1, MAX_AGENT_STEPS + 1):
                if self.mode != "agent" or not self.page or self.page.is_closed():
                    return
                url = self.page.url
                try:
                    title = await self.page.title()
                except Exception:
                    title = ""
                screenshot = await self.page.screenshot(type="jpeg", quality=68)
                try:
                    elements = await self.page.evaluate(EXTRACT_ELEMENTS_JS)
                except Exception:
                    elements = []

                decision = await ai_agent.decide_next_action(
                    goal=self.agent_goal,
                    url=url,
                    title=title,
                    viewport_width=self.viewport["width"],
                    viewport_height=self.viewport["height"],
                    screenshot_jpeg=screenshot,
                    elements=elements,
                    history=self.agent_history,
                )

                if decision.thought:
                    await self._log("thought", f"Step {step}: {decision.thought}")

                if decision.action == "ask_human":
                    self.mode = "human"
                    self.agent_status = "waiting_human"
                    self.agent_prompt = (
                        decision.text
                        or "Please complete this step manually, then click Hand Back to Agent."
                    )
                    await self._log("handoff", f"Waiting for you: {self.agent_prompt}")
                    self.agent_history.append(f"step {step}: ask_human({self.agent_prompt})")
                    await self.broadcast_state()
                    return

                if decision.action == "done":
                    self.mode = "human"
                    self.agent_status = "done"
                    self.agent_prompt = decision.text or "Task completed."
                    await self._log("done", self.agent_prompt)
                    await self.broadcast_state()
                    return

                params: dict[str, Any] = {
                    "x": decision.x,
                    "y": decision.y,
                    "text": decision.text,
                    "key": decision.key,
                    "url": decision.url,
                    "delta_y": decision.delta_y,
                    "submit": decision.submit,
                }
                await self.execute_action(decision.action, params)
                self.agent_history.append(
                    f"step {step}: {decision.action} {decision.text or decision.url or decision.key or f'({decision.x},{decision.y})'}"
                )

            self.mode = "human"
            self.agent_status = "waiting_human"
            self.agent_prompt = f"Reached max steps ({MAX_AGENT_STEPS}). Take over or resume."
            await self._log("warn", self.agent_prompt)
            await self.broadcast_state()
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            self.mode = "human"
            self.agent_status = "error"
            self.agent_prompt = f"Agent error: {exc}"
            await self._log("error", self.agent_prompt)
            await self.broadcast_state()


manager = BrowserManager()


@asynccontextmanager
async def lifespan(_app: FastAPI):
    await manager.start()
    yield
    await manager.stop()


app = FastAPI(title="Live Takeover Browser", lifespan=lifespan)
app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")


class NavigateRequest(BaseModel):
    url: str


class ControlRequest(BaseModel):
    mode: str


class AgentStartRequest(BaseModel):
    goal: str


class ActionRequest(BaseModel):
    action: str
    x: float | None = None
    y: float | None = None
    text: str = ""
    key: str = ""
    url: str = ""
    delta_y: float = 500
    submit: bool = False


@app.get("/")
async def index() -> FileResponse:
    return FileResponse(str(STATIC_DIR / "index.html"))


@app.get("/api/status")
async def api_status() -> dict[str, Any]:
    state = await manager.get_state()
    state["logs"] = manager.logs[-50:]
    return state


@app.get("/api/screenshot")
async def api_screenshot() -> Response:
    if not manager.latest_frame:
        await manager.push_fallback_frame()
    if not manager.latest_frame:
        raise HTTPException(status_code=503, detail="No frame available yet.")
    return Response(content=manager.latest_frame, media_type="image/jpeg")


@app.post("/api/navigate")
async def api_navigate(req: NavigateRequest) -> dict[str, Any]:
    await manager.navigate(req.url)
    return await manager.get_state()


@app.post("/api/back")
async def api_back() -> dict[str, Any]:
    if manager.page and not manager.page.is_closed():
        try:
            await manager.page.go_back(wait_until="domcontentloaded", timeout=10000)
        except Exception:
            pass
        await manager.push_fallback_frame()
    state = await manager.get_state()
    await manager.broadcast_state()
    return state


@app.post("/api/forward")
async def api_forward() -> dict[str, Any]:
    if manager.page and not manager.page.is_closed():
        try:
            await manager.page.go_forward(wait_until="domcontentloaded", timeout=10000)
        except Exception:
            pass
        await manager.push_fallback_frame()
    state = await manager.get_state()
    await manager.broadcast_state()
    return state


@app.post("/api/reload")
async def api_reload() -> dict[str, Any]:
    if manager.page and not manager.page.is_closed():
        try:
            await manager.page.reload(wait_until="domcontentloaded", timeout=15000)
        except Exception:
            pass
        await manager.push_fallback_frame()
    state = await manager.get_state()
    await manager.broadcast_state()
    return state


@app.post("/api/control")
async def api_control(req: ControlRequest) -> dict[str, Any]:
    try:
        await manager.set_mode(req.mode)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return await manager.get_state()


@app.post("/api/agent/start")
async def api_agent_start(req: AgentStartRequest) -> dict[str, Any]:
    try:
        await manager.start_agent(req.goal)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return await manager.get_state()


@app.post("/api/agent/resume")
async def api_agent_resume() -> dict[str, Any]:
    try:
        await manager.resume_agent()
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return await manager.get_state()


@app.post("/api/agent/stop")
async def api_agent_stop() -> dict[str, Any]:
    await manager.stop_agent(reason="Agent stopped by user.", status="idle", switch_mode=True)
    return await manager.get_state()


class SteerRequest(BaseModel):
    message: str


@app.post("/api/agent/steer")
async def api_agent_steer(req: SteerRequest) -> dict[str, Any]:
    try:
        await manager.steer_agent(req.message)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return await manager.get_state()


@app.post("/api/checkpoint")
async def api_checkpoint_save() -> dict[str, Any]:
    try:
        await manager.save_checkpoint()
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return await manager.get_state()


@app.post("/api/checkpoint/restore")
async def api_checkpoint_restore() -> dict[str, Any]:
    try:
        await manager.restore_checkpoint()
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return await manager.get_state()


@app.post("/api/action")
async def api_action(req: ActionRequest) -> dict[str, Any]:
    try:
        await manager.execute_action(req.action, req.model_dump())
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return await manager.get_state()


@app.websocket("/ws")
async def websocket_endpoint(ws: WebSocket) -> None:
    await ws.accept()
    manager.clients.add(ws)
    try:
        # Send initial state, recent logs, and latest frame immediately
        await ws.send_text(json.dumps(await manager.get_state()))
        await ws.send_text(json.dumps({"type": "logs_init", "logs": manager.logs[-80:]}))
        if manager.latest_frame:
            await ws.send_bytes(manager.latest_frame)

        while True:
            raw = await ws.receive_text()
            msg = json.loads(raw)
            msg_type = msg.get("type")
            if msg_type == "ping":
                await ws.send_text(json.dumps({"type": "pong"}))
            elif msg_type == "navigate":
                await manager.navigate(str(msg.get("url", "")))
            elif msg_type == "set_mode":
                await manager.set_mode(str(msg.get("mode", "human")))
            else:
                await manager.handle_input(msg)
    except WebSocketDisconnect:
        pass
    except Exception:
        pass
    finally:
        manager.clients.discard(ws)
