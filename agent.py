"""Optional Gemini-powered vision/action browser agent.

Uses the Gemini REST API directly via httpx (with GEMINI_API_KEY from env).
If the agent hits a login screen, 2FA prompt, CAPTCHA, or needs human judgment,
it returns `ask_human` so the server automatically pauses and hands control back
to the user in the live takeover UI.
"""

from __future__ import annotations

import base64
import json
import os
import re
from dataclasses import dataclass
from typing import Any

import httpx

GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta/models"
DEFAULT_MODEL = os.getenv("GEMINI_MODEL", "gemini-3.5-flash-lite")

SYSTEM_PROMPT = """You are an autonomous browser control agent operating a live Chromium browser.
You receive:
- The user's goal/task
- The current page URL and title
- A screenshot of the viewport (width x height given)
- A compact list of interactive elements with their center coordinates (x, y)
- Recent action history

Respond with EXACTLY ONE valid JSON object (no markdown fences) describing the next single action:
{
  "thought": "Brief 1-sentence reasoning",
  "action": "click" | "type" | "press" | "scroll" | "goto" | "wait" | "ask_human" | "done",
  "x": 0,          // required for click (viewport pixels)
  "y": 0,          // required for click (viewport pixels)
  "text": "",      // required for type (or message/reason for ask_human / done)
  "key": "",       // required for press (e.g. Enter, Tab, Escape, Backspace)
  "url": "",       // required for goto
  "delta_y": 500,  // for scroll (+down, -up)
  "submit": false  // optional for type: press Enter after typing
}

Safety & handoff rules:
- If you encounter a login/sign-in page, password field, 2FA/OTP prompt, CAPTCHA, payment page, or anything requiring personal credentials/confirmation, DO NOT guess credentials or try to bypass checks. Return {"action": "ask_human", "thought": "...", "text": "Clear instruction telling the user what to do before handing control back"}.
- When the user's goal is achieved, return {"action": "done", "thought": "...", "text": "Brief summary of the result"}.
- Prefer clicking interactive element coordinates accurately from the provided list and screenshot.
- Never repeat the exact same failing action more than twice; try scrolling, another element, or ask_human.
"""


@dataclass
class AgentDecision:
    action: str
    thought: str = ""
    x: float | None = None
    y: float | None = None
    text: str = ""
    key: str = ""
    url: str = ""
    delta_y: float = 500
    submit: bool = False


def has_api_key() -> bool:
    return bool(os.getenv("GEMINI_API_KEY", "").strip())


def _extract_json(raw: str) -> dict[str, Any]:
    raw = raw.strip()
    # Strip optional ```json ... ``` fences
    if raw.startswith("```"):
        raw = re.sub(r"^```(?:json)?\s*", "", raw)
        raw = re.sub(r"\s*```$", "", raw)
    try:
        return json.loads(raw)
    except json.JSONDecodeError:
        match = re.search(r"\{.*\}", raw, re.DOTALL)
        if not match:
            raise ValueError(f"Agent returned non-JSON output: {raw[:200]}")
        return json.loads(match.group(0))


async def decide_next_action(
    *,
    goal: str,
    url: str,
    title: str,
    viewport_width: int,
    viewport_height: int,
    screenshot_jpeg: bytes,
    elements: list[dict[str, Any]],
    history: list[str],
    model: str | None = None,
) -> AgentDecision:
    api_key = os.getenv("GEMINI_API_KEY", "").strip()
    if not api_key:
        raise RuntimeError(
            "GEMINI_API_KEY is not set. Add it to your environment or .env file "
            "to enable the built-in AI agent."
        )

    chosen_model = (model or DEFAULT_MODEL).strip()
    endpoint = f"{GEMINI_API_BASE}/{chosen_model}:generateContent"

    elem_lines = []
    for el in elements[:60]:
        label = (el.get("text") or el.get("placeholder") or el.get("aria") or "").strip()
        label = label.replace("\n", " ")[:70]
        elem_lines.append(
            f"- [{el.get('tag')}] ({el.get('x')}, {el.get('y')}) {label!r}"
        )

    user_text = (
        f"Goal: {goal}\n"
        f"Current URL: {url}\n"
        f"Title: {title}\n"
        f"Viewport: {viewport_width}x{viewport_height}\n\n"
        f"Recent actions:\n"
        + ("\n".join(history[-8:]) if history else "(none)")
        + "\n\nVisible interactive elements (center x, y):\n"
        + ("\n".join(elem_lines) if elem_lines else "(none found)")
    )

    payload = {
        "system_instruction": {"parts": [{"text": SYSTEM_PROMPT}]},
        "contents": [
            {
                "role": "user",
                "parts": [
                    {"text": user_text},
                    {
                        "inline_data": {
                            "mime_type": "image/jpeg",
                            "data": base64.b64encode(screenshot_jpeg).decode("ascii"),
                        }
                    },
                ],
            }
        ],
        "generationConfig": {
            "temperature": 0.2,
            "responseMimeType": "application/json",
            "maxOutputTokens": 400,
        },
    }

    async with httpx.AsyncClient(timeout=45.0) as client:
        resp = await client.post(
            endpoint,
            headers={"x-goog-api-key": api_key, "Content-Type": "application/json"},
            json=payload,
        )
        if resp.status_code >= 400:
            raise RuntimeError(f"Gemini API error ({resp.status_code}): {resp.text[:300]}")
        data = resp.json()

    candidates = data.get("candidates") or []
    if not candidates:
        raise RuntimeError("Gemini API returned no candidates.")
    parts = candidates[0].get("content", {}).get("parts") or []
    raw_text = "".join(p.get("text", "") for p in parts).strip()
    parsed = _extract_json(raw_text)

    action = str(parsed.get("action", "ask_human")).strip().lower()
    if action not in {
        "click",
        "type",
        "press",
        "scroll",
        "goto",
        "wait",
        "ask_human",
        "done",
    }:
        action = "ask_human"

    return AgentDecision(
        action=action,
        thought=str(parsed.get("thought", "")).strip(),
        x=float(parsed["x"]) if parsed.get("x") is not None else None,
        y=float(parsed["y"]) if parsed.get("y") is not None else None,
        text=str(parsed.get("text", "")),
        key=str(parsed.get("key", "")),
        url=str(parsed.get("url", "")),
        delta_y=float(parsed.get("delta_y", 500) or 500),
        submit=bool(parsed.get("submit", False)),
    )
