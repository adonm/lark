(function () {
  "use strict";

  const bootParams = new URLSearchParams(location.search);
  const token = document.body.dataset.token || bootParams.get("token") || "";
  delete document.body.dataset.token;
  if (bootParams.has("token")) {
    bootParams.delete("token");
    const rest = bootParams.toString();
    history.replaceState(null, "", location.pathname + (rest ? "?" + rest : "") + location.hash);
  }
  const supportsUntilFound = "onbeforematch" in HTMLElement.prototype;
  const tabs = ["status", "stories", "history", "diagnostics", "settings"];
  const stateLabels = { idle: "Idle", recording: "Recording", thinking: "Thinking", speaking: "Speaking", sleeping: "Sleeping", offline: "Offline" };
  const chanLabels = { in_person: "In person", deltachat: "Delta Chat" };
  const HISTORY_CHANNELS = [
    { id: "all", label: "All" }, { id: "in_person", label: "In person" },
    { id: "deltachat", label: "My Delta Chat" },
  ];

  let state = { companion: {}, terminals: [], stories: [], voices: [], household: [], models: null };
  let hist = { loaded: false, loading: false, channel: "all", q: "", items: [], has_more: false, next_cursor: null, seq: 0 };
  let cap = { loaded: false, loading: false, items: [], seq: 0, duration: 60, active: null, event: null };
  let bannerTimer = null, bannerPersistent = false, reconnecting = false;
  const pendingCounts = new WeakMap();

  function el(tag, attrs, children) {
    const node = document.createElement(tag);
    if (attrs) for (const [k, v] of Object.entries(attrs)) {
      if (k === "text") node.textContent = v;
      else if (k === "class") node.className = v;
      else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2), v);
      else if (v !== null && v !== undefined) node.setAttribute(k, String(v));
    }
    if (children) for (const c of children) if (c) node.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
    return node;
  }

  function isPending(node) {
    return (pendingCounts.get(node) || 0) > 0;
  }

  function beginPending(node, disable) {
    const count = (pendingCounts.get(node) || 0) + 1;
    pendingCounts.set(node, count);
    node.classList.add("is-pending");
    node.setAttribute("aria-busy", "true");
    if (disable) node.disabled = true;
  }

  function endPending(node, disable) {
    const next = (pendingCounts.get(node) || 1) - 1;
    if (next > 0) {
      pendingCounts.set(node, next);
      return;
    }
    pendingCounts.delete(node);
    node.classList.remove("is-pending");
    node.removeAttribute("aria-busy");
    if (disable) node.disabled = false;
  }

  function hasOnlineTerminal() {
    return state.terminals.some((t) => t.online);
  }

  function bindTwoTapConfirm(btn, idleLabel, confirmLabel, onConfirm) {
    let timer = null;
    function disarm() {
      clearTimeout(timer);
      timer = null;
      delete btn.dataset.confirm;
      btn.textContent = idleLabel;
    }
    btn.addEventListener("click", () => {
      if (btn.disabled) return;
      if (btn.dataset.confirm === "true") {
        disarm();
        onConfirm();
        return;
      }
      btn.dataset.confirm = "true";
      btn.textContent = confirmLabel;
      clearTimeout(timer);
      timer = setTimeout(disarm, 4000);
    });
  }

  function showBanner(msg, tone, opts) {
    const b = document.getElementById("feedback");
    const resolvedTone = tone || "info";
    b.textContent = msg;
    b.dataset.tone = resolvedTone;
    b.dataset.visible = "true";
    b.setAttribute("role", resolvedTone === "error" ? "alert" : "status");
    b.setAttribute("aria-live", resolvedTone === "error" ? "assertive" : "polite");
    clearTimeout(bannerTimer);
    if (opts && opts.persistent) {
      bannerPersistent = true;
    } else {
      bannerPersistent = false;
      bannerTimer = setTimeout(() => { b.dataset.visible = "false"; }, 4000);
    }
  }

  function clearPersistentBanner() {
    if (!bannerPersistent) return;
    bannerPersistent = false;
    clearTimeout(bannerTimer);
    document.getElementById("feedback").dataset.visible = "false";
  }

  function fmtHistoryTime(tsMs) {
    if (!tsMs) return "";
    const d = new Date(tsMs);
    if (Number.isNaN(d.getTime())) return "";
    const now = new Date();
    const sameDay = d.getFullYear() === now.getFullYear() &&
      d.getMonth() === now.getMonth() &&
      d.getDate() === now.getDate();
    return sameDay
      ? d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
      : d.toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  }

  function applyState(prev, next) {
    if (!next) return prev || { companion: {}, terminals: [], stories: [], voices: [] };
    const oldComp = (prev && prev.companion) || {};
    const companion = Object.assign({}, oldComp, next.companion || {});
    // The portrait URL is compact and stable until the portrait generation
    // changes; keep the last one when a state push omits it.
    if (!(next.companion && next.companion.portraitUrl) && oldComp.portraitUrl) {
      companion.portraitUrl = oldComp.portraitUrl;
    }
    return {
      companion,
      terminals: Array.isArray(next.terminals) ? next.terminals : [],
      stories: Array.isArray(next.stories) ? next.stories : [],
      voices: Array.isArray(next.voices) ? next.voices : [],
      household: Array.isArray(next.household) ? next.household : (prev && prev.household) || [],
      models: next.models !== undefined ? next.models : (prev && prev.models) || null,
    };
  }

  // JSON calls authenticate with the header; only EventSource and audio URLs,
  // which cannot set headers, carry the token in the query string.
  function apiURL(path, params) {
    const url = new URL(path, location.origin);
    if (params) for (const [k, v] of Object.entries(params)) if (v !== null && v !== undefined && v !== "") url.searchParams.set(k, String(v));
    return url.pathname + url.search;
  }

  function mediaURL(path) {
    const url = new URL(path, location.origin);
    url.searchParams.set("token", token);
    return url.pathname + url.search;
  }

  function fmtBytes(n) {
    n = Number(n) || 0;
    return n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`;
  }

  async function call(path, body, method) {
    const init = { method: method || (body === undefined ? "GET" : "POST"), headers: { "X-Lark-Remote-Token": token } };
    if (body !== undefined) {
      init.headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    const res = await fetch(apiURL("/remote/api/" + path), init);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Request failed.");
    if (data.state) state = applyState(state, data.state);
    return data;
  }

  function ensure(root, selector, build) {
    const existing = root.querySelector(selector);
    if (existing) return existing;
    root.replaceChildren();
    const node = build();
    if (!node.parentNode) root.appendChild(node);
    return node;
  }

  // One pending/banner lifecycle for every remote action. Pending state is
  // tracked per control so concurrent actions do not clobber one another.
  async function runCommand(path, body, pendingMsg, btn, options) {
    const opts = options || {};
    if (btn) {
      if (opts.disable && isPending(btn)) return undefined;
      beginPending(btn, !!opts.disable);
    }
    if (pendingMsg) showBanner(pendingMsg, "info");
    if (opts.before) opts.before();
    try {
      const data = await call(path, body, opts.method);
      if (opts.after) opts.after(data);
      showBanner(opts.message ? opts.message(data) : data.message || "Done.", "ok");
      return data;
    } catch (err) {
      showBanner(opts.errorMessage || err.message || "Failed.", "error");
      return undefined;
    } finally {
      if (btn) endPending(btn, !!opts.disable);
      if (opts.finish) opts.finish();
      (opts.render || renderAll)();
    }
  }

  function renderHeader() {
    const c = state.companion || {};
    const name = c.name || "Lark";
    document.title = name;
    document.getElementById("comp-name").textContent = name;
    document.getElementById("comp-form").textContent = c.form || "Waiting for status…";
    const live = c.live_state || (state.terminals.some((t) => t.online) ? "idle" : "offline");
    document.getElementById("live-state").dataset.state = live;
    document.getElementById("live-state-text").textContent = stateLabels[live] || live;
    const wrap = document.getElementById("portrait-wrap");
    let img = wrap.querySelector("img.portrait");
    const portrait = c.portraitUrl;
    if (portrait) {
      if (!img) {
        wrap.className = "";
        wrap.innerHTML = "";
        img = el("img", { class: "portrait", alt: name + " portrait" });
        wrap.appendChild(img);
      }
      if (img.getAttribute("src") !== portrait) img.src = portrait;
      img.alt = name + " portrait";
      wrap.removeAttribute("aria-hidden");
    } else if (img) {
      img.remove();
      wrap.className = "portrait-placeholder";
      wrap.setAttribute("aria-hidden", "true");
    }
  }

  function keyed(parent, selector, key, make) {
    let node = parent.querySelector(`${selector}[data-key="${CSS.escape(key)}"]`);
    if (!node) { node = make(); node.dataset.key = key; parent.appendChild(node); }
    return node;
  }

  function prune(parent, selector, keys) {
    for (const node of [...parent.querySelectorAll(selector)]) {
      if (!keys.has(node.dataset.key)) node.remove();
    }
  }

  function renderStatus() {
    const root = document.getElementById("body-status");
    const online = hasOnlineTerminal();
    const quick = ensure(root, "section.status-quick", () => {
      const sayInput = el("input", { id: "say-input", name: "text", type: "text", placeholder: "Say something aloud…", maxlength: 500 });
      const sayBtn = el("button", { type: "submit", text: "Say" });
      const broadcastBtn = el("button", {
        type: "button",
        class: "btn-compact btn-ghost broadcast-btn",
        text: "All rooms",
        onclick: () => {
          const text = sayInput.value.trim();
          if (!text || broadcastBtn.disabled) return;
          runCommand("broadcast", { text }, "Announcing to all rooms…", broadcastBtn, {
            disable: true,
            after: () => { sayInput.value = ""; },
          });
        },
      });
      const sayForm = el("form", { class: "inline-form", "aria-labelledby": "quick-actions-heading", onsubmit: (e) => {
        e.preventDefault();
        const text = sayInput.value.trim();
        if (!text || sayBtn.disabled) return;
        runCommand("say", { text }, "Speaking on device…", sayBtn, {
          disable: true,
          after: () => { sayInput.value = ""; },
        });
      } }, [el("label", { for: "say-input", class: "visually-hidden", text: "Words to say aloud" }), sayInput, sayBtn, broadcastBtn]);
      const quick = el("section", { class: "card-box status-quick" }, [
        el("div", { id: "quick-actions-heading", class: "row-title", text: "Quick actions" }), sayForm,
        el("div", { id: "status-offline", class: "row-sub", hidden: "", text: "No device is online right now." }),
        el("div", { id: "volume-rows", class: "volume-rows" }),
      ]);
      root.append(
        quick,
        el("p", { class: "section-label", text: "Devices" }),
        el("div", { id: "device-list", class: "panel-list" }),
        el("p", { id: "household-label", class: "section-label", hidden: "", text: "Household" }),
        el("div", { id: "household-list", class: "panel-list", hidden: "" }),
      );
      return quick;
    });
    const sayBtn = quick.querySelector('button[type="submit"]');
    sayBtn.disabled = !online || isPending(sayBtn);
    const broadcastBtn = quick.querySelector(".broadcast-btn");
    const anyRoomOnline = online || (Array.isArray(state.household) && state.household.some((r) => r.online));
    broadcastBtn.disabled = !anyRoomOnline || isPending(broadcastBtn);
    broadcastBtn.hidden = !(Array.isArray(state.household) && state.household.length > 1);
    quick.querySelector("#status-offline").hidden = online;
    const volumes = quick.querySelector("#volume-rows");
    const terminalKeys = new Set(state.terminals.map((t) => t.id));
    prune(volumes, ".volume-row", terminalKeys);
    for (const t of state.terminals) {
      const row = keyed(volumes, ".volume-row", t.id, () => {
        const valLabel = el("span", { class: "row-sub" });
        const slider = el("input", { type: "range", min: 0, max: 100, step: 5, "aria-label": `Volume for ${t.name || t.id}` });
        slider.addEventListener("input", () => { valLabel.textContent = `${slider.value}%`; });
        slider.addEventListener("change", () => runCommand("volume", { terminal: t.id, volume: Number(slider.value) }, "Setting volume…", slider));
        return el("div", { class: "volume-row", "data-terminal": t.id }, [
          el("div", { class: "row-sub", text: `Volume · ${t.name || t.id}` }), el("div", { class: "range-row" }, [slider, valLabel]),
        ]);
      });
      const slider = row.querySelector('input[type="range"]');
      const valLabel = row.querySelector(".row-sub + .range-row .row-sub");
      slider.setAttribute("aria-label", `Volume for ${t.name || t.id}`);
      slider.disabled = !t.online;
      if (document.activeElement !== slider && !isPending(slider)) slider.value = t.volume ?? 60;
      if (valLabel) valLabel.textContent = `${slider.value}%`;
    }
    const list = root.querySelector("#device-list");
    prune(list, ".row-card", terminalKeys);
    if (!state.terminals.length) {
      if (!list.querySelector(".empty")) list.replaceChildren(el("p", { class: "empty", text: "No devices attached." }));
      return;
    }
    list.querySelector(".empty")?.remove();
    for (const t of state.terminals) {
      const card = keyed(list, ".row-card", t.id, () => el("article", { class: "row-card" }, [
        el("div", { class: "row-info" }, [el("div", { class: "row-title" }), el("div", { class: "row-sub" })]),
        el("span", { class: "state-pill" }, [el("span", { class: "state-dot", "aria-hidden": "true" }), el("span")]),
      ]));
      const parts = [t.online ? "Online" : "Offline"];
      if (typeof t.battery_pct === "number" && t.battery_pct >= 0) parts.push(`${t.battery_pct}%${t.charging ? " charging" : ""}`);
      card.querySelector(".row-title").textContent = t.name || t.id;
      card.querySelector(".row-sub").textContent = parts.join(" · ");
      const pill = card.querySelector(".state-pill");
      pill.dataset.state = t.online ? "idle" : "offline";
      pill.lastElementChild.textContent = t.online ? "Ready" : "Away";
    }
    const rooms = Array.isArray(state.household) ? state.household : [];
    const hhLabel = root.querySelector("#household-label");
    const hhList = root.querySelector("#household-list");
    const showHousehold = rooms.length > 1;
    hhLabel.hidden = !showHousehold;
    hhList.hidden = !showHousehold;
    if (showHousehold) {
      const roomKeys = new Set(rooms.map((r) => r.companion_id));
      prune(hhList, ".household-row", roomKeys);
      for (const r of rooms) {
        const row = keyed(hhList, ".household-row", r.companion_id, () => el("article", { class: "row-card household-row" }, [
          el("div", { class: "row-info" }, [el("div", { class: "row-title" }), el("div", { class: "row-sub" })]),
          el("span", { class: "state-pill" }, [el("span", { class: "state-dot", "aria-hidden": "true" }), el("span")]),
        ]));
        const meta = [];
        if (typeof r.volume === "number") meta.push(`Vol ${r.volume}%`);
        if (typeof r.battery_pct === "number" && r.battery_pct >= 0) meta.push(`${r.battery_pct}%${r.charging ? " charging" : ""}`);
        row.querySelector(".row-title").textContent = r.name || r.companion_id;
        row.querySelector(".row-sub").textContent = meta.join(" · ") || (r.online ? "Online" : "Offline");
        const rPill = row.querySelector(".state-pill");
        const st = r.live_state || (r.online ? "idle" : "offline");
        rPill.dataset.state = st;
        rPill.lastElementChild.textContent = stateLabels[st] || st;
      }
    }
  }

  function renderStories() {
    const root = document.getElementById("body-stories");
    const online = hasOnlineTerminal();
    const list = ensure(root, ".panel-list.stories", () => {
      const hint = el("p", { id: "stories-offline", class: "row-sub", hidden: "", text: "No device is online right now." });
      const list = el("div", { class: "panel-list stories" });
      root.append(hint, list);
      return list;
    });
    root.querySelector("#stories-offline").hidden = online;
    const keys = new Set(state.stories.map((s) => s.name));
    prune(list, "article.story-card", keys);
    list.querySelector(".empty")?.remove();
    if (!state.stories.length) {
      if (!list.querySelector(".empty")) list.appendChild(el("p", { class: "empty", text: "No stories saved yet." }));
      return;
    }
    for (const s of state.stories) {
      const card = keyed(list, "article.story-card", s.name, () => {
        const openBtn = el("button", { type: "button", class: "btn-compact story-open", onclick: () => runCommand("story/open", { story: s.name }, `Opening ${s.title || s.name}…`, openBtn, { disable: true }) });
        const readBtn = el("button", { type: "button", class: "btn-compact btn-ghost story-read", text: "Read aloud", onclick: () => runCommand("story/open", { story: s.name, read_aloud: true }, `Reading ${s.title || s.name}…`, readBtn, { disable: true }) });
        return el("article", { class: "card-box story-card" }, [
          el("div", { class: "row-info" }, [el("div", { class: "row-title" }), el("div", { class: "row-sub" })]),
          el("progress", { class: "story-bar", max: 100 }),
          el("div", { class: "btn-row" }, [openBtn, readBtn]),
        ]);
      });
      const pct = Number(s.progress || 0);
      const status = pct >= 100 ? "Finished" : pct > 0 ? `In progress · ${pct}%` : "Not started";
      const title = s.title || s.name;
      card.querySelector(".row-title").textContent = title;
      card.querySelector(".row-sub").textContent = `${s.passages ? s.passages + " passages · " : ""}${status}`;
      const bar = card.querySelector("progress");
      bar.value = pct;
      bar.setAttribute("aria-label", `${title} progress: ${pct}%`);
      const openBtn = card.querySelector(".story-open");
      openBtn.textContent = pct > 0 ? "Continue on device" : "Open on device";
      openBtn.disabled = !online || isPending(openBtn);
      const readBtn = card.querySelector(".story-read");
      if (readBtn) readBtn.disabled = !online || isPending(readBtn);
      let resetBtn = card.querySelector(".story-reset");
      if (pct > 0 && !resetBtn) {
        resetBtn = el("button", { type: "button", class: "btn-compact btn-ghost story-reset", text: "Start over" });
        bindTwoTapConfirm(resetBtn, "Start over", "Tap again to start over", () =>
          runCommand("story/restart", { story: s.name }, `Starting ${title} over…`, resetBtn, { disable: true }));
        card.querySelector(".btn-row").appendChild(resetBtn);
      } else if (pct === 0 && resetBtn) {
        resetBtn.remove();
        resetBtn = null;
      }
      if (resetBtn) resetBtn.disabled = !online || isPending(resetBtn);
    }
  }

  async function loadHistory(append) {
    hist.loading = true;
    hist.seq += 1;
    const seq = hist.seq;
    const params = { channel: hist.channel };
    if (hist.q) params.q = hist.q;
    params.limit = 20;
    if (append && hist.next_cursor) params.cursor = hist.next_cursor;
    renderHistory();
    try {
      const data = await call("history?" + new URLSearchParams(params).toString());
      if (seq !== hist.seq) return;
      hist.loaded = true;
      hist.loading = false;
      hist.has_more = !!data.has_more;
      hist.next_cursor = data.next_cursor || null;
      hist.items = append ? hist.items.concat(data.items || []) : (data.items || []);
      renderHistory();
    } catch (err) {
      if (seq !== hist.seq) return;
      hist.loading = false;
      renderHistory();
      showBanner(err.message || "Could not load history.", "error");
    }
  }

  function renderHistory() {
    const root = document.getElementById("body-history");
    const controls = ensure(root, "section.hist-controls", () => {
      const chips = el("div", { class: "pill-group", role: "group", "aria-label": "Filter by channel" });
      for (const ch of HISTORY_CHANNELS) {
        const btn = el("button", { type: "button", class: "pill-btn", "aria-pressed": "false", text: ch.label });
        btn.dataset.channel = ch.id;
        btn.addEventListener("click", () => { hist.channel = ch.id; loadHistory(false); });
        chips.appendChild(btn);
      }
      const qInput = el("input", { id: "hist-search", type: "search", placeholder: "Search history…", maxlength: 100 });
      const searchForm = el("form", { class: "inline-form", onsubmit: (e) => { e.preventDefault(); hist.q = qInput.value.trim(); loadHistory(false); } }, [
        el("label", { for: "hist-search", class: "visually-hidden", text: "Search history" }), qInput, el("button", { type: "submit", text: "Find" }),
      ]);
      const controls = el("section", { class: "card-box hist-controls" }, [
        el("p", { class: "row-sub", text: "Shows in-person notes and your Delta Chat conversation with this contact. Room recordings are under Diagnostics." }),
        chips, searchForm,
      ]);
      root.append(controls, el("ul", { class: "hist-list" }), el("div", { id: "hist-footer" }));
      return controls;
    });
    for (const btn of controls.querySelectorAll(".pill-btn")) {
      btn.setAttribute("aria-pressed", hist.channel === btn.dataset.channel ? "true" : "false");
    }
    const qInput = controls.querySelector("#hist-search");
    if (document.activeElement !== qInput && qInput.value !== hist.q) qInput.value = hist.q;
    const list = root.querySelector(".hist-list");
    const keys = new Set(hist.items.map((item) => item.id));
    prune(list, ".hist-item", keys);
    for (const item of hist.items) {
      const li = keyed(list, ".hist-item", item.id, () => el("li", { class: "hist-item" }, [
        el("div", { class: "hist-meta" }, [el("span", { class: "hist-speaker" }), el("span")]),
        el("div", { class: "hist-text" }),
      ]));
      list.appendChild(li);
      const when = fmtHistoryTime(item.ts_ms);
      li.querySelector(".hist-speaker").textContent = item.speaker || "Unknown";
      li.querySelector(".hist-meta span:last-child").textContent = [chanLabels[item.channel] || item.channel, when].filter(Boolean).join(" · ");
      li.querySelector(".hist-text").textContent = item.text || "";
    }
    const footer = root.querySelector("#hist-footer");
    let foot = footer.firstElementChild;
    if (hist.loading && !hist.items.length) {
      if (!foot || !foot.classList.contains("empty")) footer.replaceChildren(el("p", { class: "empty", text: "Loading history…" }));
    } else if (!hist.items.length) {
      if (!foot || !foot.classList.contains("empty")) footer.replaceChildren(el("p", { class: "empty", text: "No matching messages." }));
    } else if (hist.has_more) {
      if (!foot || foot.tagName !== "BUTTON") {
        const more = el("button", { type: "button", class: "btn-compact btn-ghost", onclick: () => loadHistory(true) });
        footer.replaceChildren(more);
        foot = more;
      }
      foot.textContent = hist.loading ? "Loading…" : "Load more";
    } else {
      footer.replaceChildren();
    }
  }

  async function loadCaptures() {
    cap.loading = true;
    cap.seq += 1;
    const seq = cap.seq;
    renderDiagnostics();
    try {
      const data = await call("captures");
      if (seq !== cap.seq) return;
      cap.loaded = true;
      cap.loading = false;
      cap.items = Array.isArray(data.captures) ? data.captures : [];
      renderDiagnostics();
    } catch (err) {
      if (seq !== cap.seq) return;
      cap.loading = false;
      renderDiagnostics();
      showBanner(err.message || "Could not load captures.", "error");
    }
  }

  function captureReason() {
    if (cap.active) return "A capture is in progress.";
    const live = state.companion.live_state;
    if (live === "recording" || live === "thinking" || live === "speaking") {
      const name = state.companion.name || "The companion";
      return `${name} is ${(stateLabels[live] || live).toLowerCase()}; wait for the turn to finish.`;
    }
    if (live === "offline" || !state.terminals.some((t) => t.online)) return "No online device to record from.";
    return "";
  }

  async function startCapture(btn) {
    await runCommand("capture", { seconds: cap.duration }, "Starting capture…", btn, {
      disable: true,
      render: renderDiagnostics,
      errorMessage: "Could not start the capture.",
      after: (data) => {
        cap.active = { name: data.name, seconds: data.seconds, started_at: data.started_at };
        cap.event = { state: "recording", name: data.name, seconds: data.seconds, remaining: data.seconds, started_at: data.started_at };
      },
      message: (data) => `Recording ${data.seconds} s…`,
    });
  }

  async function transcribeCapture(name, btn) {
    const item = cap.items.find((c) => c.name === name);
    const computing = item ? item.computing : false;
    await runCommand("captures/" + encodeURIComponent(name) + "/transcribe", {}, "Transcribing…", btn, {
      disable: true,
      render: renderDiagnostics,
      errorMessage: "Could not transcribe the capture.",
      before: () => {
        if (item) item.computing = true;
        renderDiagnostics();
      },
      after: (data) => {
        if (item) item.transcript = data.transcript || "";
      },
      message: () => "Transcript ready.",
      finish: () => {
        if (item) item.computing = computing;
      },
    });
  }

  async function deleteCapture(name, btn) {
    await runCommand("captures/" + encodeURIComponent(name), undefined, "Deleting capture…", btn, {
      method: "DELETE",
      disable: true,
      render: renderDiagnostics,
      errorMessage: "Could not delete the capture.",
      after: () => {
        cap.items = cap.items.filter((c) => c.name !== name);
      },
      message: () => "Capture deleted.",
    });
  }

  function captureEventText() {
    const event = cap.event;
    if (event && event.state === "recording") {
      const left = typeof event.remaining === "number" ? event.remaining : event.seconds;
      return `Recording… ${left} s left.`;
    }
    if (event && event.state === "done" && event.ok !== false) return `Saved ${event.name}.`;
    if (event && event.state === "done") return "Capture failed.";
    return "";
  }

  function renderDiagnostics() {
    const root = document.getElementById("body-diagnostics");
    const card = ensure(root, "section.capture-card", () => {
      const durations = el("div", { class: "pill-group", role: "group", "aria-label": "Capture duration" });
      for (const seconds of [15, 30, 60]) {
        const btn = el("button", { type: "button", class: "pill-btn", text: `${seconds} s` });
        btn.dataset.seconds = String(seconds);
        btn.addEventListener("click", () => { cap.duration = seconds; renderDiagnostics(); });
        durations.appendChild(btn);
      }
      const start = el("button", { type: "button", id: "capture-start", class: "btn-compact", text: "Start capture" });
      start.addEventListener("click", () => startCapture(start));
      const card = el("section", { class: "card-box capture-card" }, [
        el("div", { class: "row-title", text: "Capture microphone" }),
        el("div", { class: "row-sub", text: "Records this companion's microphone through the normal capture path." }),
        durations, start,
        el("div", { id: "capture-progress", class: "row-sub", role: "status", "aria-live": "polite" }),
        el("div", { id: "capture-reason", class: "row-sub" }),
        el("p", { class: "capture-privacy", text: "Room audio stays on this server and is served only to the holder of this scoped link; it is never uploaded to a third party." }),
      ]);
      root.append(card, el("p", { class: "section-label", text: "Recent captures" }), el("div", { id: "capture-list", class: "panel-list" }));
      return card;
    });
    for (const btn of card.querySelectorAll(".pill-btn")) {
      btn.setAttribute("aria-pressed", Number(btn.dataset.seconds) === cap.duration ? "true" : "false");
    }
    const start = card.querySelector("#capture-start");
    const reason = captureReason();
    start.disabled = reason !== "" || isPending(start);
    card.querySelector("#capture-reason").textContent = reason || "Ready to record.";
    card.querySelector("#capture-progress").textContent = captureEventText();

    const list = root.querySelector("#capture-list");
    const keys = new Set(cap.items.map((item) => item.name));
    prune(list, "article.capture-row", keys);
    list.querySelector(".empty")?.remove();
    if (!cap.items.length) {
      if (!list.querySelector(".empty")) list.appendChild(el("p", { class: "empty", text: cap.loading ? "Loading captures…" : "No captures yet." }));
      return;
    }
    for (const item of cap.items) {
      const row = keyed(list, "article.capture-row", item.name, () => {
        const src = mediaURL("/remote/api/captures/" + encodeURIComponent(item.name) + ".wav");
        const audio = el("audio", { controls: "", preload: "none", src, "aria-label": `Recording ${item.name}` });
        const play = el("button", { type: "button", class: "btn-compact btn-ghost", text: "Play" });
        play.addEventListener("click", () => {
          if (!audio.getAttribute("src")) {
            audio.src = src;
            audio.load();
          }
          if (!audio.paused) {
            audio.pause();
            return;
          }
          const promise = audio.play();
          if (promise && typeof promise.catch === "function") {
            promise.catch((err) => {
              if (err && err.name === "AbortError") return;
              showBanner("Could not play recording.", "error");
            });
          }
        });
        const transcribe = el("button", { type: "button", class: "btn-compact btn-ghost capture-transcribe", text: "Transcribe" });
        transcribe.addEventListener("click", () => transcribeCapture(item.name, transcribe));
        const del = el("button", { type: "button", class: "btn-compact btn-ghost capture-delete", text: "Delete" });
        bindTwoTapConfirm(del, "Delete", "Tap again to delete", () => deleteCapture(item.name, del));
        return el("article", { class: "capture-row" }, [
          el("div", { class: "row-info" }, [el("div", { class: "row-title", text: item.name }), el("div", { class: "row-sub" })]),
          el("div", { class: "btn-row" }, [play, transcribe, del]), audio,
        ]);
      });
      const seconds = Number(item.seconds) || 0;
      const when = item.created ? new Date(item.created).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "";
      row.querySelector(".row-sub").textContent = [seconds ? `${seconds} s` : "", fmtBytes(item.size), when].filter(Boolean).join(" · ");
      const transcribe = row.querySelector(".capture-transcribe");
      transcribe.disabled = !!item.computing || isPending(transcribe);
      transcribe.setAttribute("aria-busy", item.computing ? "true" : "false");
      transcribe.textContent = item.computing ? "Transcribing…" : "Transcribe";
      const del = row.querySelector(".capture-delete");
      del.disabled = isPending(del);
      let details = row.querySelector("details.capture-transcript");
      if (item.transcript || item.computing) {
        if (!details) {
          details = el("details", { class: "capture-transcript" }, [el("summary", { text: "Transcript" }), el("p")]);
          row.appendChild(details);
        }
        details.querySelector("summary").textContent = item.computing ? "Transcribing…" : "Transcript";
        details.querySelector("p").textContent = item.transcript || "";
      } else if (details) {
        details.remove();
      }
    }
  }

  function renderSettings() {
    const root = document.getElementById("body-settings");
    const online = hasOnlineTerminal();
    const section = ensure(root, "section.voice-section", () => {
      const section = el("section", { class: "card-box voice-section" }, [
        el("div", { class: "row-title", text: "Voice" }), el("div", { class: "row-sub", text: "Tap a voice to save and preview it on the device." }),
        el("div", { id: "settings-offline", class: "row-sub", hidden: "", text: "No device is online right now." }),
        el("div", { class: "voice-grid", role: "group", "aria-label": "Voice selection" }),
      ]);
      const modelFields = [
        { key: "primary", id: "model-primary", label: "Primary model", hint: "next" },
        { key: "fallback", id: "model-fallback", label: "Fallback model", hint: "next" },
        { key: "deep", id: "model-deep", label: "Deep helper model", hint: "done" },
      ];
      const modelInputs = {};
      const saveModelsBtn = el("button", { type: "submit", class: "btn-compact models-save", text: "Save models" });
      const resetModelsBtn = el("button", { type: "button", class: "btn-compact btn-ghost models-reset", text: "Reset defaults" });
      bindTwoTapConfirm(resetModelsBtn, "Reset defaults", "Tap again to reset", () => {
        runCommand("models", { reset: true }, "Resetting models…", resetModelsBtn, { disable: true });
      });
      const modelForm = el("form", {
        class: "model-form",
        "aria-labelledby": "models-heading",
        onsubmit: (e) => {
          e.preventDefault();
          if (saveModelsBtn.disabled) return;
          const payload = {};
          for (const f of modelFields) {
            const val = modelInputs[f.key].value.trim();
            if (val !== "") payload[f.key] = val;
          }
          if (Object.keys(payload).length === 0) return;
          runCommand("models", payload, "Saving models…", saveModelsBtn, { disable: true });
        },
      }, [
        ...modelFields.map((f) => {
          const inp = el("input", {
            id: f.id,
            name: f.key,
            type: "text",
            autocomplete: "off",
            autocorrect: "off",
            autocapitalize: "none",
            spellcheck: "false",
            enterkeyhint: f.hint,
            maxlength: 160,
          });
          modelInputs[f.key] = inp;
          return el("div", { class: "field-group" }, [
            el("label", { for: f.id, class: "field-label", text: f.label }),
            inp,
          ]);
        }),
        el("div", { class: "btn-row" }, [saveModelsBtn, resetModelsBtn]),
      ]);
      const modelsSection = el("section", { id: "models-section", class: "card-box", hidden: "" }, [
        el("div", { id: "models-heading", class: "row-title", text: "Models" }),
        el("div", { class: "row-sub", text: "Format: provider/model or provider/model#variant." }),
        modelForm,
      ]);
      const revoke = el("button", { type: "button", class: "btn-compact btn-ghost revoke-link", text: "Forget this link" });
      bindTwoTapConfirm(revoke, "Forget this link", "Tap again to forget", () => {
        runCommand("revoke", {}, "Turning off remote controls…", revoke, { disable: true }).then((data) => {
          if (data && data.ok) window.location.href = "/remote";
        });
      });
      root.append(section, modelsSection, el("section", { class: "card-box" }, [
        el("div", { class: "row-title", text: "This link" }),
        el("div", { class: "row-sub", text: "Ask the companion for /remote again to get a fresh link." }), revoke,
      ]));
      return section;
    });
    section.querySelector("#settings-offline").hidden = online;
    const modelsSection = root.querySelector("#models-section");
    if (modelsSection) {
      const m = state.models;
      modelsSection.hidden = !m;
      if (m) {
        for (const key of ["primary", "fallback", "deep"]) {
          const inp = modelsSection.querySelector(`#model-${key}`);
          if (inp && document.activeElement !== inp) inp.value = m[key] || "";
        }
      }
    }
    const revoke = root.querySelector(".revoke-link");
    revoke.disabled = isPending(revoke);
    const grid = section.querySelector(".voice-grid");
    const keys = new Set(state.voices.map((v) => v.id));
    prune(grid, ".voice-btn", keys);
    for (const v of state.voices) {
      const btn = keyed(grid, ".voice-btn", v.id, () => el("button", { type: "button", class: "voice-btn", onclick: () => runCommand("voice", { voice: v.id }, `Previewing ${v.name}…`, btn, { disable: true }) }, [
        el("span", { class: "voice-name" }),
      ]));
      const active = v.id === state.companion.voice;
      btn.querySelector(".voice-name").textContent = v.name;
      btn.setAttribute("aria-pressed", active ? "true" : "false");
      btn.disabled = !online || isPending(btn);
      let label = btn.querySelector(".row-sub");
      if (active && !label) btn.appendChild(el("span", { class: "row-sub", text: "Active" }));
      else if (!active && label) label.remove();
    }
  }

  function renderAll() { renderHeader(); renderStatus(); renderStories(); renderDiagnostics(); renderSettings(); }

  function setPanelHidden(panel, isHidden) {
    if (!isHidden) {
      panel.removeAttribute("hidden");
    } else if (supportsUntilFound) {
      panel.setAttribute("hidden", "until-found");
    } else {
      panel.setAttribute("hidden", "");
    }
  }

  function switchTab(name, focusTab) {
    if (!tabs.includes(name)) return;
    for (const btn of document.querySelectorAll(".tab-btn")) {
      const sel = btn.dataset.tab === name;
      btn.setAttribute("aria-selected", sel ? "true" : "false");
      btn.tabIndex = sel ? 0 : -1;
      if (sel && focusTab) btn.focus();
    }
    for (const id of tabs) {
      setPanelHidden(document.getElementById("panel-" + id), id !== name);
    }
    if (name === "history" && !hist.loaded && !hist.loading) loadHistory(false);
    if (name === "diagnostics" && !cap.loaded && !cap.loading) loadCaptures();
  }

  const tabBtns = Array.from(document.querySelectorAll(".tab-btn"));
  tabBtns.forEach((btn, idx) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab, false));
    btn.addEventListener("keydown", (e) => {
      const next = e.key === "ArrowRight" ? (idx + 1) % tabBtns.length : e.key === "ArrowLeft" ? (idx - 1 + tabBtns.length) % tabBtns.length : e.key === "Home" ? 0 : e.key === "End" ? tabBtns.length - 1 : -1;
      if (next >= 0) { e.preventDefault(); switchTab(tabBtns[next].dataset.tab, true); }
    });
  });
  for (const id of tabs) {
    const panel = document.getElementById("panel-" + id);
    if (panel.hasAttribute("hidden")) setPanelHidden(panel, true);
    if (supportsUntilFound) panel.addEventListener("beforematch", () => switchTab(id, false));
  }

  if (!token) {
    showBanner("This remote link is missing its token. Ask the companion for /remote again.", "error", { persistent: true });
    return;
  }

  const source = new EventSource(mediaURL("/remote/events"));
  source.onopen = () => {
    if (!reconnecting) return;
    reconnecting = false;
    clearPersistentBanner();
    renderHeader();
  };
  source.addEventListener("state", (event) => {
    let next;
    try { next = JSON.parse(event.data); } catch { return; }
    state = applyState(state, next);
    if (reconnecting) {
      reconnecting = false;
      clearPersistentBanner();
    }
    renderAll();
  });
  source.addEventListener("capture", (event) => {
    let status;
    try { status = JSON.parse(event.data); } catch { return; }
    cap.event = status;
    if (status.state === "recording") {
      cap.active = status;
    } else {
      cap.active = null;
    }
    if (status.state === "done") {
      if (status.ok === false) showBanner(status.error || "Capture failed.", "error");
      else showBanner(`Saved ${status.name}.`, "ok");
      loadCaptures();
      return;
    }
    renderDiagnostics();
  });
  source.onerror = () => {
    const closed = source.readyState === EventSource.CLOSED;
    document.getElementById("live-state").dataset.state = "offline";
    document.getElementById("live-state-text").textContent = closed ? "Offline" : "Reconnecting…";
    if (closed) {
      reconnecting = true;
      showBanner("This remote link is no longer active. Ask the companion for /remote again in Delta Chat.", "error", { persistent: true });
      return;
    }
    if (reconnecting) return;
    reconnecting = true;
    showBanner("Reconnecting to the companion…", "info", { persistent: true });
  };
  const q = bootParams.get("tab");
  if (tabs.includes(q)) switchTab(q, false);
})();
