(() => {
  const htmlEl = document.documentElement;
  const wsDot = document.getElementById("ws-dot");
  const screen = document.getElementById("screen");
  const stage = document.getElementById("stage");
  const stageOverlay = document.getElementById("stage-overlay");
  const agentShield = document.getElementById("agent-shield");
  const urlForm = document.getElementById("url-form");
  const urlInput = document.getElementById("url-input");
  const tabBadge = document.getElementById("tab-badge");
  const modePill = document.getElementById("mode-pill");
  const modeLabel = document.getElementById("mode-label");
  const btnTakeover = document.getElementById("btn-takeover");
  const btnHandback = document.getElementById("btn-handback");
  const btnBack = document.getElementById("btn-back");
  const btnForward = document.getElementById("btn-forward");
  const btnReload = document.getElementById("btn-reload");
  const btnTheme = document.getElementById("btn-theme");
  const iconSun = document.getElementById("theme-icon-sun");
  const iconMoon = document.getElementById("theme-icon-moon");
  const workspace = document.getElementById("workspace");
  const btnToggleSidebar = document.getElementById("btn-toggle-sidebar");
  const handoffBanner = document.getElementById("handoff-banner");
  const handoffMessage = document.getElementById("handoff-message");
  const btnBannerResume = document.getElementById("btn-banner-resume");

  const sessionTitle = document.getElementById("session-title");
  const keyBadge = document.getElementById("key-badge");
  const btnNewChat = document.getElementById("btn-new-chat");
  const btnApiModal = document.getElementById("btn-api-modal");
  const tipsModal = document.getElementById("tips-modal");
  const btnCloseModal = document.getElementById("btn-close-modal");

  const thread = document.getElementById("thread");
  const emptyState = document.getElementById("empty-state");
  const messagesEl = document.getElementById("messages");
  const stepsCard = document.getElementById("steps-card");
  const stepsToggle = document.getElementById("steps-toggle");
  const stepsDot = document.getElementById("steps-dot");
  const stepsSummary = document.getElementById("steps-summary");
  const stepsList = document.getElementById("steps-list");

  const toolsPopover = document.getElementById("tools-popover");
  const btnPlus = document.getElementById("btn-plus");
  const goalInput = document.getElementById("goal-input");
  const btnSend = document.getElementById("btn-send");
  const iconSend = document.getElementById("icon-send");
  const iconStop = document.getElementById("icon-stop");
  const focusHint = document.getElementById("focus-hint");
  const sitePill = document.getElementById("site-pill");
  const siteSub = document.getElementById("site-sub");
  const btnRestoreCheckpoint = document.getElementById("btn-restore-checkpoint");

  const STRESS_TEST_PROMPT =
    "ChatGPT is already open and logged in. Pick any complex topic of your choice and run a continuous multi-turn exploration to stress-test ChatGPT's reasoning.\n\n" +
    "Loop until I intervene (Take Over or Stop):\n" +
    "1. Start with a tough, nuanced opening question on your chosen topic.\n" +
    "2. Wait until ChatGPT completely finishes generating its reply (scroll down if needed).\n" +
    "3. Read the reply carefully and spot weak assumptions, vague claims, missing edge cases, or logical gaps.\n" +
    "4. Send a sharper follow-up that probes deeper, tests boundary conditions, asks for counterarguments, or challenges contradictions.\n" +
    "5. Do not stop or declare the task done on your own—keep iterating until I take over.";

  let ws = null;
  let currentUrlBlob = null;
  let viewport = { width: 1280, height: 720 };
  let mode = "human";
  let agentStatus = "idle";
  let stepCount = 0;
  let lastMoveSent = 0;
  let hasMessages = false;

  // Theme initialization
  function applyTheme(theme) {
    htmlEl.setAttribute("data-theme", theme);
    localStorage.setItem("ltb_theme", theme);
    iconSun.classList.toggle("hidden", theme === "dark");
    iconMoon.classList.toggle("hidden", theme !== "dark");
  }
  applyTheme(localStorage.getItem("ltb_theme") || "light");

  btnTheme.addEventListener("click", () => {
    const next = htmlEl.getAttribute("data-theme") === "dark" ? "light" : "dark";
    applyTheme(next);
  });

  function formatHostname(url) {
    if (!url || url === "about:blank") return "New tab";
    try {
      return new URL(url).hostname.replace(/^www\./, "") || url;
    } catch {
      return url.slice(0, 28);
    }
  }

  function autoResizeInput() {
    goalInput.style.height = "auto";
    goalInput.style.height = `${Math.min(120, Math.max(22, goalInput.scrollHeight))}px`;
    updateSendButton();
  }

  function updateSendButton() {
    const isAgent = mode === "agent";
    const hasText = goalInput.value.trim().length > 0;
    const showStop = isAgent && !hasText;
    iconSend.classList.toggle("hidden", showStop);
    iconStop.classList.toggle("hidden", !showStop);
    btnSend.classList.toggle("is-running", isAgent && !hasText);
    btnSend.title = showStop
      ? "Stop agent"
      : isAgent
      ? "Steer agent with this message"
      : "Start agent";
    goalInput.placeholder = isAgent
      ? "Send a steering note mid-run..."
      : "Ask, instruct, or steer this page...";
  }

  function scrollThreadBottom() {
    thread.scrollTop = thread.scrollHeight;
  }

  function ensureThreadVisible() {
    hasMessages = true;
    emptyState.classList.add("hidden");
  }

  function addChatBubble(kind, text) {
    ensureThreadVisible();
    const div = document.createElement("div");
    div.className = `msg msg-${kind}`;
    div.textContent = text;
    if (kind === "handoff") {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn btn-primary";
      btn.textContent = "I'm Done — Hand Back";
      btn.addEventListener("click", () => postJson("/api/agent/resume"));
      div.appendChild(btn);
    }
    messagesEl.appendChild(div);
    scrollThreadBottom();
  }

  function addStepEntry(entry) {
    ensureThreadVisible();
    stepsCard.classList.remove("hidden");
    stepCount += 1;
    stepsSummary.textContent =
      mode === "agent"
        ? `Working · ${stepCount} ${stepCount === 1 ? "step" : "steps"}`
        : `Worked · ${stepCount} ${stepCount === 1 ? "step" : "steps"}`;

    const row = document.createElement("div");
    row.className = `step-item kind-${entry.kind || "system"}`;
    const ts = document.createElement("span");
    ts.className = "step-ts";
    ts.textContent = entry.ts || "";
    const txt = document.createElement("span");
    txt.className = "step-text";
    txt.textContent = entry.message || "";
    row.appendChild(ts);
    row.appendChild(txt);
    stepsList.appendChild(row);
    stepsList.scrollTop = stepsList.scrollHeight;
  }

  function handleLogEntry(entry) {
    if (!entry || !entry.message) return;
    const kind = entry.kind || "system";

    if (kind === "user") {
      addChatBubble("user", entry.message);
      return;
    }
    if (kind === "agent" && entry.message.startsWith("Goal: ")) {
      const goalText = entry.message.slice(6);
      sessionTitle.textContent =
        goalText.length > 26 ? `${goalText.slice(0, 26)}…` : goalText;
      addChatBubble("user", goalText);
      return;
    }
    if (kind === "handoff") {
      addChatBubble("handoff", entry.message.replace(/^Waiting for you:\s*/i, ""));
      return;
    }
    if (kind === "done") {
      addChatBubble("done", entry.message);
      return;
    }
    if (kind === "error") {
      addChatBubble("error", entry.message);
      return;
    }
    addStepEntry(entry);
  }

  function resetThreadUI() {
    messagesEl.innerHTML = "";
    stepsList.innerHTML = "";
    stepCount = 0;
    hasMessages = false;
    stepsCard.classList.add("hidden");
    stepsList.classList.add("hidden");
    stepsToggle.classList.remove("open");
    emptyState.classList.remove("hidden");
    sessionTitle.textContent = "Browser Agent";
  }

  function connect() {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    ws = new WebSocket(`${proto}//${location.host}/ws`);
    ws.binaryType = "blob";

    ws.onopen = () => wsDot.classList.add("connected");

    ws.onclose = () => {
      wsDot.classList.remove("connected");
      stageOverlay.classList.remove("hidden");
      stageOverlay.querySelector("span").textContent = "Reconnecting to Chromium...";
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
          handleLogEntry(msg.entry);
        } else if (msg.type === "logs_init") {
          resetThreadUI();
          const logs = msg.logs || [];
          // Only populate thread if there's real agent/user activity
          const interesting = logs.filter((l) =>
            ["user", "agent", "thought", "handoff", "done", "error", "nav"].includes(l.kind)
          );
          if (interesting.length > 0) {
            interesting.forEach(handleLogEntry);
          }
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

    if (document.activeElement !== urlInput && typeof s.url === "string") {
      urlInput.value = s.url;
    }

    sitePill.textContent = formatHostname(s.url);
    sitePill.title = s.url || "";
    tabBadge.textContent = String(s.tabs || 1);

    const isAgent = mode === "agent";
    modePill.className = `mode-pill ${isAgent ? "mode-agent" : "mode-human"}`;
    modeLabel.textContent = isAgent ? "Agent active" : "You have control";
    stage.classList.toggle("mode-agent", isAgent);
    stage.classList.toggle("mode-human", !isAgent);
    agentShield.classList.toggle("hidden", !isAgent);
    btnTakeover.classList.toggle("hidden", !isAgent);
    stepsDot.classList.toggle("running", isAgent);

    if (stepCount > 0) {
      stepsSummary.textContent = isAgent
        ? `Working · ${stepCount} ${stepCount === 1 ? "step" : "steps"}`
        : `Worked · ${stepCount} ${stepCount === 1 ? "step" : "steps"}`;
    }

    siteSub.textContent = isAgent
      ? "Working..."
      : agentStatus === "waiting_human"
      ? "Paused for you"
      : agentStatus === "done"
      ? "Done"
      : "Ready";

    const canResume = !isAgent && Boolean(s.agent_goal) && agentStatus !== "done";
    btnHandback.classList.toggle("hidden", !canResume);

    const showBanner =
      !isAgent &&
      (agentStatus === "waiting_human" || agentStatus === "error") &&
      Boolean(s.agent_prompt);
    handoffBanner.classList.toggle("hidden", !showBanner);
    if (showBanner) {
      handoffMessage.textContent = s.agent_prompt;
      btnBannerResume.classList.toggle("hidden", !s.agent_goal);
    }

    btnRestoreCheckpoint.disabled = !s.checkpoint_url;
    btnRestoreCheckpoint.title = s.checkpoint_url
      ? `Restore: ${s.checkpoint_url}`
      : "No checkpoint saved yet";

    if (s.has_gemini_key) {
      keyBadge.textContent = "Gemini Ready";
      keyBadge.className = "key-badge ok";
    } else {
      keyBadge.textContent = "Manual Mode (No Key)";
      keyBadge.className = "key-badge missing";
    }

    if (isAgent) {
      focusHint.textContent = "Agent controlling";
    } else if (document.activeElement === stage) {
      focusHint.textContent = "Keyboard active";
    } else {
      focusHint.textContent = "Click page to type";
    }

    updateSendButton();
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
        addChatBubble("error", err.detail || "Request failed");
      }
    } catch (err) {
      addChatBubble("error", String(err));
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
    return {
      x: Math.max(0, Math.min(viewport.width, Math.round(rawX * viewport.width))),
      y: Math.max(0, Math.min(viewport.height, Math.round(rawY * viewport.height))),
    };
  }

  function mapMouseButton(btn) {
    if (btn === 2) return "right";
    if (btn === 1) return "middle";
    return "left";
  }

  // Mouse events on live browser viewport
  screen.addEventListener("mousedown", (e) => {
    stage.focus();
    toolsPopover.classList.add("hidden");
    if (mode !== "human") return;
    e.preventDefault();
    const { x, y } = getScaledCoords(e);
    sendWS({ type: "mouse_down", x, y, button: mapMouseButton(e.button) });
  });

  window.addEventListener("mouseup", (e) => {
    if (mode !== "human" || e.target !== screen) return;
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

  screen.addEventListener(
    "wheel",
    (e) => {
      if (mode !== "human") return;
      e.preventDefault();
      sendWS({ type: "wheel", deltaX: e.deltaX, deltaY: e.deltaY });
    },
    { passive: false }
  );

  // Keyboard events when viewport stage is focused
  stage.addEventListener("focus", () => {
    if (mode === "human") focusHint.textContent = "Keyboard active";
  });
  stage.addEventListener("blur", () => {
    if (mode === "human") focusHint.textContent = "Click page to type";
  });

  stage.addEventListener("keydown", (e) => {
    if (mode !== "human") return;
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

  // Navigation & controls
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
  btnRestoreCheckpoint.addEventListener("click", () => postJson("/api/checkpoint/restore"));

  btnToggleSidebar.addEventListener("click", () => {
    workspace.classList.toggle("sidebar-collapsed");
  });

  btnNewChat.addEventListener("click", () => {
    postJson("/api/agent/stop");
    resetThreadUI();
  });

  // Collapsible steps drawer
  stepsToggle.addEventListener("click", () => {
    const open = stepsList.classList.toggle("hidden") === false;
    stepsToggle.classList.toggle("open", open);
  });

  // Composer submit / stop / steer
  function submitComposer() {
    const text = goalInput.value.trim();
    if (mode === "agent" && !text) {
      postJson("/api/agent/stop");
      return;
    }
    if (!text) {
      goalInput.focus();
      return;
    }
    goalInput.value = "";
    autoResizeInput();
    if (mode === "agent") {
      postJson("/api/agent/steer", { message: text });
    } else {
      postJson("/api/agent/start", { goal: text });
    }
  }

  btnSend.addEventListener("click", submitComposer);
  goalInput.addEventListener("input", autoResizeInput);
  goalInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submitComposer();
    }
  });

  // Starter chips
  document.querySelectorAll(".starter-chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      const url = chip.getAttribute("data-url");
      const goal = chip.getAttribute("data-goal");
      if (url) {
        urlInput.value = url;
        postJson("/api/navigate", { url });
        stage.focus();
      } else if (goal) {
        postJson("/api/agent/start", { goal });
      }
    });
  });

  // Floating + tools popover
  btnPlus.addEventListener("click", (e) => {
    e.stopPropagation();
    toolsPopover.classList.toggle("hidden");
  });

  document.addEventListener("click", (e) => {
    if (!toolsPopover.contains(e.target) && e.target !== btnPlus) {
      toolsPopover.classList.add("hidden");
    }
  });

  document.querySelectorAll(".tool-item").forEach((item) => {
    item.addEventListener("click", () => {
      toolsPopover.classList.add("hidden");
      const url = item.getAttribute("data-url");
      const action = item.getAttribute("data-action");
      if (url) {
        urlInput.value = url;
        postJson("/api/navigate", { url });
        stage.focus();
      } else if (action === "save-checkpoint") {
        postJson("/api/checkpoint");
      } else if (action === "prompt-stresstest") {
        goalInput.value = STRESS_TEST_PROMPT;
        autoResizeInput();
        goalInput.focus();
      } else if (action === "open-tips") {
        tipsModal.classList.remove("hidden");
      }
    });
  });

  // Tips / API modal
  btnApiModal.addEventListener("click", () => tipsModal.classList.remove("hidden"));
  btnCloseModal.addEventListener("click", () => tipsModal.classList.add("hidden"));
  tipsModal.addEventListener("click", (e) => {
    if (e.target === tipsModal) tipsModal.classList.add("hidden");
  });

  // Keepalive ping
  setInterval(() => {
    if (ws && ws.readyState === WebSocket.OPEN) {
      sendWS({ type: "ping" });
    }
  }, 20000);

  connect();
})();
