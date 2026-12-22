(() => {
  const wsDot = document.getElementById("ws-dot");
  const screen = document.getElementById("screen");
  const stage = document.getElementById("stage");
  const stageOverlay = document.getElementById("stage-overlay");
  const agentShield = document.getElementById("agent-shield");
  const urlForm = document.getElementById("url-form");
  const urlInput = document.getElementById("url-input");
  const modePill = document.getElementById("mode-pill");
  const modeLabel = document.getElementById("mode-label");
  const btnTakeover = document.getElementById("btn-takeover");
  const btnHandback = document.getElementById("btn-handback");
  const btnBack = document.getElementById("btn-back");
  const btnForward = document.getElementById("btn-forward");
  const btnReload = document.getElementById("btn-reload");
  const tabBadge = document.getElementById("tab-badge");
  const focusHint = document.getElementById("focus-hint");
  const handoffBanner = document.getElementById("handoff-banner");
  const handoffMessage = document.getElementById("handoff-message");
  const btnBannerResume = document.getElementById("btn-banner-resume");
  const goalInput = document.getElementById("goal-input");
  const btnStartAgent = document.getElementById("btn-start-agent");
  const btnStopAgent = document.getElementById("btn-stop-agent");
  const keyBadge = document.getElementById("key-badge");
  const logList = document.getElementById("log-list");
  const btnClearLog = document.getElementById("btn-clear-log");
  const workspace = document.querySelector(".workspace");
  const btnToggleSidebar = document.getElementById("btn-toggle-sidebar");

  let ws = null;
  let currentUrlBlob = null;
  let viewport = { width: 1280, height: 720 };
  let mode = "human";
  let agentStatus = "idle";
  let lastMoveSent = 0;

  function connect() {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    ws = new WebSocket(`${proto}//${location.host}/ws`);
    ws.binaryType = "blob";

    ws.onopen = () => {
      wsDot.classList.add("connected");
    };

    ws.onclose = () => {
      wsDot.classList.remove("connected");
      stageOverlay.classList.remove("hidden");
      stageOverlay.querySelector("span").textContent = "Disconnected — reconnecting...";
      setTimeout(connect, 1500);
    };

    ws.onmessage = (event) => {
      if (event.data instanceof Blob) {
        const nextUrl = URL.createObjectURL(event.data);
        screen.src = nextUrl;
        if (currentUrlBlob) URL.revokeObjectURL(currentUrlBlob);
        currentUrlBlob = nextUrl;
        stageOverlay.classList.add("hidden");
        return;
      }
      try {
        const msg = JSON.parse(event.data);
        if (msg.type === "state") {
          applyState(msg);
        } else if (msg.type === "log") {
          appendLog(msg.entry);
        } else if (msg.type === "logs_init") {
          logList.innerHTML = "";
          (msg.logs || []).forEach(appendLog);
        }
      } catch (err) {
        console.error("Bad WS message", err);
      }
    };
  }

  function applyState(s) {
    mode = s.mode || "human";
    agentStatus = s.agent_status || "idle";
    if (s.viewport && s.viewport.width && s.viewport.height) {
      viewport = s.viewport;
      stage.style.aspectRatio = `${viewport.width} / ${viewport.height}`;
    }

    // Only update URL bar if the user isn't actively typing in it
    if (document.activeElement !== urlInput && typeof s.url === "string") {
      urlInput.value = s.url;
    }

    tabBadge.textContent = `${s.tabs || 1} ${(s.tabs || 1) === 1 ? "tab" : "tabs"}`;

    const isAgent = mode === "agent";
    modePill.className = `mode-pill ${isAgent ? "mode-agent" : "mode-human"}`;
    modeLabel.textContent = isAgent ? "Agent active" : "You have control";
    stage.classList.toggle("mode-agent", isAgent);
    stage.classList.toggle("mode-human", !isAgent);
    agentShield.classList.toggle("hidden", !isAgent);

    btnTakeover.classList.toggle("hidden", !isAgent);
    btnStopAgent.classList.toggle("hidden", !isAgent);
    const canResume = !isAgent && Boolean(s.agent_goal) && agentStatus !== "done";
    btnHandback.classList.toggle("hidden", !canResume);

    // Handoff banner
    const showBanner = !isAgent && (agentStatus === "waiting_human" || agentStatus === "error") && Boolean(s.agent_prompt);
    handoffBanner.classList.toggle("hidden", !showBanner);
    if (showBanner) {
      handoffMessage.textContent = s.agent_prompt;
      btnBannerResume.classList.toggle("hidden", !s.agent_goal);
    }

    // API key badge
    if (s.has_gemini_key) {
      keyBadge.textContent = "Gemini Ready";
      keyBadge.className = "key-badge ok";
    } else {
      keyBadge.textContent = "Manual Mode (No Key)";
      keyBadge.className = "key-badge missing";
    }

    if (isAgent) {
      focusHint.textContent = "Agent controlling page";
    } else if (document.activeElement === stage) {
      focusHint.textContent = "Keyboard focused on page";
    } else {
      focusHint.textContent = "Click page to type & interact";
    }
  }

  function appendLog(entry) {
    if (!entry) return;
    const div = document.createElement("div");
    div.className = `log-entry kind-${entry.kind || "system"}`;
    const ts = document.createElement("span");
    ts.className = "log-ts";
    ts.textContent = entry.ts || "";
    div.appendChild(ts);
    div.appendChild(document.createTextNode(entry.message || ""));
    logList.appendChild(div);
    logList.scrollTop = logList.scrollHeight;
  }

  function sendWS(payload) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  }

  async function postJson(path, body = {}) {
    try {
      const resp = await fetch(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!resp.ok) {
        const err = await resp.json().catch(() => ({ detail: resp.statusText }));
        appendLog({ ts: "", kind: "error", message: err.detail || "Request failed" });
      }
    } catch (err) {
      appendLog({ ts: "", kind: "error", message: String(err) });
    }
  }

  function getScaledCoords(event) {
    const rect = screen.getBoundingClientRect();
    const imgRatio = viewport.width / viewport.height;
    const rectRatio = rect.width / rect.height;

    let renderW = rect.width;
    let renderH = rect.height;
    let offsetX = 0;
    let offsetY = 0;
    if (rectRatio > imgRatio) {
      renderW = rect.height * imgRatio;
      offsetX = (rect.width - renderW) / 2;
    } else {
      renderH = rect.width / imgRatio;
      offsetY = (rect.height - renderH) / 2;
    }

    const rawX = (event.clientX - rect.left - offsetX) / renderW;
    const rawY = (event.clientY - rect.top - offsetY) / renderH;
    const x = Math.max(0, Math.min(viewport.width, Math.round(rawX * viewport.width)));
    const y = Math.max(0, Math.min(viewport.height, Math.round(rawY * viewport.height)));
    return { x, y };
  }

  function mapMouseButton(btn) {
    if (btn === 2) return "right";
    if (btn === 1) return "middle";
    return "left";
  }

  // Mouse interaction on live stream
  screen.addEventListener("mousedown", (e) => {
    stage.focus();
    if (mode !== "human") return;
    e.preventDefault();
    const { x, y } = getScaledCoords(e);
    sendWS({ type: "mouse_down", x, y, button: mapMouseButton(e.button) });
  });

  window.addEventListener("mouseup", (e) => {
    if (mode !== "human") return;
    if (e.target !== screen) return;
    const { x, y } = getScaledCoords(e);
    sendWS({ type: "mouse_up", x, y, button: mapMouseButton(e.button) });
  });

  screen.addEventListener("mousemove", (e) => {
    if (mode !== "human") return;
    const now = performance.now();
    if (now - lastMoveSent < 35) return;
    lastMoveSent = now;
    const { x, y } = getScaledCoords(e);
    sendWS({ type: "mouse_move", x, y });
  });

  screen.addEventListener("dblclick", (e) => {
    if (mode !== "human") return;
    e.preventDefault();
    const { x, y } = getScaledCoords(e);
    sendWS({ type: "click", x, y, button: "left", clickCount: 2 });
  });

  screen.addEventListener("contextmenu", (e) => {
    if (mode === "human") e.preventDefault();
  });

  screen.addEventListener("wheel", (e) => {
    if (mode !== "human") return;
    e.preventDefault();
    sendWS({ type: "wheel", deltaX: e.deltaX, deltaY: e.deltaY });
  }, { passive: false });

  // Keyboard interaction when live page stage is focused
  stage.addEventListener("focus", () => {
    if (mode === "human") focusHint.textContent = "Keyboard focused on page";
  });
  stage.addEventListener("blur", () => {
    if (mode === "human") focusHint.textContent = "Click page to type & interact";
  });

  stage.addEventListener("keydown", (e) => {
    if (mode !== "human") return;
    // Allow browser paste event to handle Ctrl/Cmd+V cleanly
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "v") return;
    e.preventDefault();
    if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      sendWS({ type: "insert_text", text: e.key });
      return;
    }
    const combo = [];
    if (e.ctrlKey && e.key !== "Control") combo.push("Control");
    if (e.metaKey && e.key !== "Meta") combo.push("Meta");
    if (e.altKey && e.key !== "Alt") combo.push("Alt");
    if (e.shiftKey && e.key !== "Shift" && e.key.length === 1) combo.push("Shift");
    combo.push(e.key);
    sendWS({ type: "key_press", key: combo.join("+") });
  });

  stage.addEventListener("paste", (e) => {
    if (mode !== "human") return;
    const text = (e.clipboardData || window.clipboardData).getData("text");
    if (text) {
      e.preventDefault();
      sendWS({ type: "insert_text", text });
    }
  });

  // Toolbar controls
  urlForm.addEventListener("submit", (e) => {
    e.preventDefault();
    const url = urlInput.value.trim();
    if (url) {
      postJson("/api/navigate", { url });
      stage.focus();
    }
  });

  btnBack.addEventListener("click", () => postJson("/api/back"));
  btnForward.addEventListener("click", () => postJson("/api/forward"));
  btnReload.addEventListener("click", () => postJson("/api/reload"));
  btnTakeover.addEventListener("click", () => postJson("/api/control", { mode: "human" }));
  btnHandback.addEventListener("click", () => postJson("/api/agent/resume"));
  btnBannerResume.addEventListener("click", () => postJson("/api/agent/resume"));
  btnStopAgent.addEventListener("click", () => postJson("/api/agent/stop"));

  btnStartAgent.addEventListener("click", () => {
    const goal = goalInput.value.trim();
    if (!goal) {
      goalInput.focus();
      return;
    }
    postJson("/api/agent/start", { goal });
  });

  btnClearLog.addEventListener("click", () => {
    logList.innerHTML = "";
  });

  if (btnToggleSidebar && workspace) {
    btnToggleSidebar.addEventListener("click", () => {
      const collapsed = workspace.classList.toggle("sidebar-collapsed");
      btnToggleSidebar.textContent = collapsed ? "Show Panel" : "Panel";
    });
  }

  document.querySelectorAll(".bm-chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      const url = chip.getAttribute("data-url");
      if (url) {
        urlInput.value = url;
        postJson("/api/navigate", { url });
        stage.focus();
      }
    });
  });

  // Sidebar tabs
  document.querySelectorAll(".tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      const target = btn.getAttribute("data-tab");
      document.querySelectorAll(".tab").forEach((b) => b.classList.toggle("active", b === btn));
      document.querySelectorAll(".tab-panel").forEach((p) => {
        p.classList.toggle("active", p.id === `panel-${target}`);
      });
    });
  });

  // Keepalive ping
  setInterval(() => {
    if (ws && ws.readyState === WebSocket.OPEN) {
      sendWS({ type: "ping" });
    }
  }, 20000);

  connect();
})();
