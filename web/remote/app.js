// @ts-check
/**
 * @typedef {{
 *   id: string,
 *   name: string,
 *   owner_name?: string,
 *   form: string,
 *   voice: string,
 *   live_state: string,
 *   portraitUrl?: string,
 * }} RemoteCompanion
 *
 * @typedef {{
 *   temp_c?: number | null,
 *   humidity_pct?: number | null,
 *   battery_mv?: number | null,
 *   muted?: boolean,
 *   env_valid?: boolean,
 *   imu_valid?: boolean,
 * }} TerminalSensorsSnapshot
 *
 * @typedef {{
 *   id: string,
 *   name: string,
 *   online: boolean,
 *   volume: number,
 *   battery_pct?: number | null,
 *   charging?: boolean,
 *   sensors?: TerminalSensorsSnapshot | null,
 * }} RemoteTerminalSnapshot
 *
 * @typedef {{
 *   id: string,
 *   label: string,
 *   say?: string,
 *   chime?: string,
 *   fire_at?: string,
 *   fire_at_local?: string,
 *   remaining_s?: number,
 * }} RemoteTimerSnapshot
 *
 * @typedef {{
 *   scope: string,
 *   key: string,
 *   value: unknown,
 *   version?: number,
 *   updated_at?: number,
 *   updated_by?: string,
 * }} RemoteMemorySnapshot
 *
 * @typedef {{
 *   companion_id: string,
 *   name: string,
 *   owner_name?: string,
 *   online: boolean,
 *   live_state: string,
 *   volume?: number,
 *   battery_pct?: number | null,
 *   charging?: boolean,
 * }} HouseholdCompanion
 *
 * @typedef {{
 *   primary: string,
 *   fallback: string,
 *   deep: string,
 *   defaults?: { primary: string, fallback: string, deep: string },
 * }} RemoteModelsSnapshot
 *
 * @typedef {{
 *   companion: RemoteCompanion,
 *   terminals: RemoteTerminalSnapshot[],
 *   timers: RemoteTimerSnapshot[],
 *   memories: RemoteMemorySnapshot[],
 *   voices: { id: string, name: string }[],
 *   household?: HouseholdCompanion[],
 *   models?: RemoteModelsSnapshot | null,
 * }} RemoteSnapshot
 *
 * @typedef {{
 *   name: string,
 *   seconds: number,
 *   size: number,
 *   created: string,
 *   computing?: boolean,
 *   transcript?: string,
 * }} CaptureItem
 *
 * @typedef {{
 *   state: string,
 *   id?: string,
 *   name?: string,
 *   seconds?: number,
 *   remaining?: number,
 *   started_at?: string,
 *   ok?: boolean,
 *   error?: string,
 * }} CaptureStatus
 *
 * @typedef {"primary" | "fallback" | "deep"} ModelRoleKey
 *
 * @typedef {{
 *   companion: RemoteSnapshot["companion"],
 *   terminals: RemoteTerminalSnapshot[],
 *   timers: RemoteTimerSnapshot[],
 *   memories: RemoteMemorySnapshot[],
 *   voices: RemoteSnapshot["voices"],
 *   household: HouseholdCompanion[],
 *   models: RemoteModelsSnapshot | null,
 * }} RemoteState
 *
 * @typedef {{
 *   id: string,
 *   role?: string,
 *   speaker?: string,
 *   channel: string,
 *   text?: string,
 *   ts_ms?: number,
 * }} HistoryItem
 *
 * @typedef {{
 *   loaded: boolean,
 *   loading: boolean,
 *   channel: string,
 *   q: string,
 *   items: HistoryItem[],
 *   has_more: boolean,
 *   next_cursor: string | null,
 *   seq: number,
 * }} HistoryBox
 *
 * @typedef {{
 *   name: string,
 *   seconds: number,
 *   started_at?: string,
 * }} ActiveCapture
 *
 * @typedef {{
 *   loaded: boolean,
 *   loading: boolean,
 *   items: CaptureItem[],
 *   seq: number,
 *   duration: number,
 *   active: ActiveCapture | CaptureStatus | null,
 *   event: CaptureStatus | null,
 * }} CaptureBox
 *
 * @typedef {{
 *   ok?: boolean,
 *   message?: string,
 *   error?: string,
 *   state?: RemoteSnapshot,
 *   items?: HistoryItem[],
 *   has_more?: boolean,
 *   next_cursor?: string,
 *   captures?: CaptureItem[],
 *   name?: string,
 *   seconds?: number,
 *   started_at?: string,
 *   transcript?: string,
 * }} ApiResponse
 *
 * @typedef {{
 *   disable?: boolean,
 *   method?: string,
 *   before?: () => void,
 *   after?: (data: ApiResponse) => void,
 *   message?: (data: ApiResponse) => string,
 *   errorMessage?: string,
 *   finish?: () => void,
 *   render?: () => void,
 * }} RunCommandOptions
 */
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
  const tabs = ["status", "memories", "history", "settings"];
  /** @type {Record<string, string>} */
  const stateLabels = { idle: "Idle", recording: "Recording", thinking: "Thinking", speaking: "Speaking", sleeping: "Sleeping", offline: "Offline" };
  /** @type {Record<string, string>} */
  const chanLabels = { in_person: "In person", deltachat: "Delta Chat" };
  const HISTORY_CHANNELS = [
    { value: "all", label: "All" }, { value: "in_person", label: "In person" },
    { value: "deltachat", label: "My Delta Chat" },
  ];

  /** @returns {RemoteState} */
  function emptyState() {
    return {
      companion: { id: "", name: "", owner_name: "", form: "", voice: "", live_state: "" },
      terminals: [],
      timers: [],
      memories: [],
      voices: [],
      household: [],
      models: null,
    };
  }

  /** @type {RemoteState} */
  let state = emptyState();
  let intercomTarget = "";
  /** @type {{ scope: "all" | "shared" | "companion", q: string }} */
  let memFilter = { scope: "all", q: "" };
  /** @type {HistoryBox} */
  let hist = { loaded: false, loading: false, channel: "all", q: "", items: [], has_more: false, next_cursor: null, seq: 0 };
  /** @type {CaptureBox} */
  let cap = { loaded: false, loading: false, items: [], seq: 0, duration: 60, active: null, event: null };
  /** @type {ReturnType<typeof setTimeout> | null} */
  let bannerTimer = null;
  let bannerPersistent = false;
  let reconnecting = false;
  /** @type {WeakMap<Element, number>} */
  const pendingCounts = new WeakMap();

  /**
   * @template {keyof HTMLElementTagNameMap} K
   * @param {K} tag
   * @param {Record<string, unknown> | null} [attrs]
   * @param {Array<Node | string | null | undefined>} [children]
   * @returns {HTMLElementTagNameMap[K]}
   */
  function el(tag, attrs, children) {
    const node = document.createElement(tag);
    if (attrs) for (const [k, v] of Object.entries(attrs)) {
      if (k === "text") node.textContent = String(v);
      else if (k === "class") node.className = String(v);
      else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2), /** @type {EventListener} */ (v));
      else if (v !== null && v !== undefined) node.setAttribute(k, String(v));
    }
    if (children) for (const c of children) if (c) node.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
    return node;
  }

  /** @param {Element} node */
  function isPending(node) {
    return (pendingCounts.get(node) || 0) > 0;
  }

  /**
   * @param {HTMLElement} node
   * @param {boolean} [disable]
   */
  function beginPending(node, disable) {
    const count = (pendingCounts.get(node) || 0) + 1;
    pendingCounts.set(node, count);
    node.classList.add("is-pending");
    node.setAttribute("aria-busy", "true");
    if (disable && (node instanceof HTMLButtonElement || node instanceof HTMLInputElement)) node.disabled = true;
  }

  /**
   * @param {HTMLElement} node
   * @param {boolean} [disable]
   */
  function endPending(node, disable) {
    const next = (pendingCounts.get(node) || 1) - 1;
    if (next > 0) {
      pendingCounts.set(node, next);
      return;
    }
    pendingCounts.delete(node);
    node.classList.remove("is-pending");
    node.removeAttribute("aria-busy");
    if (disable && (node instanceof HTMLButtonElement || node instanceof HTMLInputElement)) node.disabled = false;
  }

  function hasOnlineTerminal() {
    return state.terminals.some((t) => t.online);
  }

  /** @param {{ battery_pct?: number, charging?: boolean }} item */
  function fmtBattery(item) {
    return typeof item.battery_pct === "number" && item.battery_pct >= 0
      ? `${item.battery_pct}%${item.charging ? " charging" : ""}`
      : "";
  }

  /** @param {TerminalSensorsSnapshot | undefined} sensors */
  function fmtSensors(sensors) {
    if (!sensors || !sensors.env_valid) return "";
    const parts = [];
    if (typeof sensors.temp_c === "number" && Number.isFinite(sensors.temp_c)) {
      parts.push(`${sensors.temp_c.toFixed(1)}°C`);
    }
    if (typeof sensors.humidity_pct === "number" && Number.isFinite(sensors.humidity_pct)) {
      parts.push(`${Math.round(sensors.humidity_pct)}%`);
    }
    return parts.join(" · ");
  }

  /** @param {unknown} seconds */
  function fmtDuration(seconds) {
    const s = Math.max(0, Math.round(Number(seconds) || 0));
    if (s < 60) return `${s}s`;
    const mins = Math.floor(s / 60);
    const rem = s % 60;
    if (mins < 60) return rem ? `${mins}m ${rem}s` : `${mins}m`;
    const hrs = Math.floor(mins / 60);
    const mRem = mins % 60;
    return mRem ? `${hrs}h ${mRem}m` : `${hrs}h`;
  }

  /** @param {unknown} value */
  function fmtMemoryValue(value) {
    if (typeof value === "string") return value;
    if (Array.isArray(value) && value.every((item) => typeof item === "string" || typeof item === "number" || typeof item === "boolean")) {
      return value.map((item) => `• ${String(item)}`).join("\n");
    }
    try { return JSON.stringify(value); } catch { return String(value); }
  }

  /** @param {unknown} value */
  function fmtMemoryEditable(value) {
    if (typeof value === "string") return value;
    try { return JSON.stringify(value); } catch { return String(value); }
  }

  /** @param {string} raw */
  function parseMemoryInput(raw) {
    if ((raw.startsWith("[") && raw.endsWith("]")) || (raw.startsWith("{") && raw.endsWith("}"))) {
      try { return JSON.parse(raw); } catch { return raw; }
    }
    return raw;
  }

  /** @param {string} extraClass */
  function makeStatusCard(extraClass) {
    return el("article", { class: extraClass ? `row-card ${extraClass}` : "row-card" }, [
      el("div", { class: "row-head" }, [
        el("div", { class: "row-info" }, [el("div", { class: "row-title" }), el("div", { class: "row-sub" })]),
        el("div", { class: "row-pills" }, [
          el("span", { class: "mute-pill", hidden: "" }, [
            el("span", { class: "mute-icon", "aria-hidden": "true", text: "!" }),
            el("span", { text: "Mic muted" }),
          ]),
          el("span", { class: "state-pill" }, [el("span", { class: "state-dot", "aria-hidden": "true" }), el("span")]),
        ]),
      ]),
    ]);
  }

  /**
   * @template {string | number} T
   * @param {string} ariaLabel
   * @param {ReadonlyArray<{ value: T, label: string }>} items
   * @param {(value: T) => void} onPick
   */
  function pillGroup(ariaLabel, items, onPick) {
    return el("div", { class: "pill-group", role: "group", "aria-label": ariaLabel }, items.map((item) => {
      const btn = el("button", { type: "button", class: "pill-btn", "aria-pressed": "false", text: item.label, onclick: () => onPick(item.value) });
      btn.dataset.value = String(item.value);
      return btn;
    }));
  }

  /**
   * @param {ParentNode} container
   * @param {string | number} activeValue
   */
  function syncPills(container, activeValue) {
    const active = String(activeValue);
    for (const btn of container.querySelectorAll(".pill-btn")) {
      if (btn instanceof HTMLElement) {
        btn.setAttribute("aria-pressed", btn.dataset.value === active ? "true" : "false");
      }
    }
  }

  /**
   * @param {{ loaded: boolean, loading: boolean, seq: number }} box
   * @param {() => Promise<ApiResponse>} fetcher
   * @param {(data: ApiResponse) => void} onData
   * @param {() => void} render
   * @param {string} fallbackErr
   */
  async function loadList(box, fetcher, onData, render, fallbackErr) {
    box.loading = true;
    const seq = ++box.seq;
    render();
    try {
      const data = await fetcher();
      if (seq !== box.seq) return;
      box.loaded = true;
      box.loading = false;
      onData(data);
      render();
    } catch (err) {
      if (seq !== box.seq) return;
      box.loading = false;
      render();
      showBanner((err instanceof Error && err.message) || fallbackErr, "error");
    }
  }

  /**
   * @param {HTMLButtonElement} btn
   * @param {string} idleLabel
   * @param {string} confirmLabel
   * @param {() => void} onConfirm
   */
  function bindTwoTapConfirm(btn, idleLabel, confirmLabel, onConfirm) {
    /** @type {ReturnType<typeof setTimeout> | null} */
    let timer = null;
    function disarm() {
      if (timer !== null) clearTimeout(timer);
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
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(disarm, 4000);
    });
  }

  /**
   * @param {string} msg
   * @param {string} [tone]
   * @param {{ persistent?: boolean }} [opts]
   */
  function showBanner(msg, tone, opts) {
    const b = document.getElementById("feedback");
    if (!b) return;
    const resolvedTone = tone || "info";
    b.textContent = msg;
    b.dataset.tone = resolvedTone;
    b.dataset.visible = "true";
    b.setAttribute("role", resolvedTone === "error" ? "alert" : "status");
    b.setAttribute("aria-live", resolvedTone === "error" ? "assertive" : "polite");
    if (bannerTimer !== null) clearTimeout(bannerTimer);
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
    if (bannerTimer !== null) clearTimeout(bannerTimer);
    const b = document.getElementById("feedback");
    if (b) b.dataset.visible = "false";
  }

  /** @param {number | undefined} tsMs */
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

  /**
   * @param {RemoteState | null | undefined} prev
   * @param {RemoteSnapshot | null | undefined} next
   * @returns {RemoteState}
   */
  function applyState(prev, next) {
    if (!next) return prev || emptyState();
    const oldComp = (prev && prev.companion) || emptyState().companion;
    const companion = Object.assign({}, oldComp, next.companion || {});
    if (!(next.companion && next.companion.portraitUrl) && oldComp.portraitUrl) {
      companion.portraitUrl = oldComp.portraitUrl;
    }
    return {
      companion,
      terminals: Array.isArray(next.terminals) ? next.terminals : [],
      timers: Array.isArray(next.timers) ? next.timers : [],
      memories: Array.isArray(next.memories) ? next.memories : [],
      voices: Array.isArray(next.voices) ? next.voices : [],
      household: Array.isArray(next.household) ? next.household : (prev && prev.household) || [],
      models: next.models !== undefined ? next.models : (prev && prev.models) || null,
    };
  }

  // JSON calls authenticate with the header; only EventSource and audio URLs,
  // which cannot set headers, carry the token in the query string.
  /**
   * @param {string} path
   * @param {Record<string, unknown>} [params]
   */
  function apiURL(path, params) {
    const url = new URL(path, location.origin);
    if (params) for (const [k, v] of Object.entries(params)) if (v !== null && v !== undefined && v !== "") url.searchParams.set(k, String(v));
    return url.pathname + url.search;
  }

  /** @param {string} path */
  function mediaURL(path) {
    if (String(path).startsWith("data:")) return path;
    const url = new URL(path, location.origin);
    url.searchParams.set("token", token);
    return url.pathname + url.search;
  }

  /** @param {unknown} n */
  function fmtBytes(n) {
    const bytes = Number(n) || 0;
    return bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : bytes >= 1024 ? `${Math.round(bytes / 1024)} KB` : `${bytes} B`;
  }

  /**
   * @param {string} path
   * @param {unknown} [body]
   * @param {string} [method]
   * @returns {Promise<ApiResponse>}
   */
  async function call(path, body, method) {
    /** @type {Record<string, string>} */
    const headers = { "X-Lark-Remote-Token": token };
    /** @type {RequestInit} */
    const init = { method: method || (body === undefined ? "GET" : "POST"), headers };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    const res = await fetch(apiURL("/remote/api/" + path), init);
    /** @type {ApiResponse} */
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Request failed.");
    if (data.state) state = applyState(state, data.state);
    return data;
  }

  /**
   * @template {HTMLElement} T
   * @param {Element} root
   * @param {string} selector
   * @param {() => T} build
   * @returns {T}
   */
  function ensure(root, selector, build) {
    const existing = root.querySelector(selector);
    if (existing) return /** @type {T} */ (existing);
    root.replaceChildren();
    const node = build();
    if (!node.parentNode) root.appendChild(node);
    return node;
  }

  /**
   * @param {string} path
   * @param {unknown} body
   * @param {string} pendingMsg
   * @param {HTMLElement | null} [btn]
   * @param {RunCommandOptions} [options]
   * @returns {Promise<ApiResponse | undefined>}
   */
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
      showBanner(opts.errorMessage || (err instanceof Error && err.message) || "Failed.", "error");
      return undefined;
    } finally {
      if (btn) endPending(btn, !!opts.disable);
      if (opts.finish) opts.finish();
      (opts.render || renderAll)();
    }
  }

  function renderHeader() {
    const c = state.companion || emptyState().companion;
    const name = c.name || "Lark";
    const owner = (c.owner_name || "").trim();
    document.title = name;
    const compNameEl = document.getElementById("comp-name");
    if (compNameEl) compNameEl.textContent = name;
    const ownerEl = document.getElementById("comp-owner");
    if (ownerEl) {
      if (owner) {
        ownerEl.textContent = `${owner}'s companion`;
        ownerEl.hidden = false;
      } else {
        ownerEl.textContent = "";
        ownerEl.hidden = true;
      }
    }
    const compFormEl = document.getElementById("comp-form");
    if (compFormEl) compFormEl.textContent = c.form || "Waiting for status…";
    const live = c.live_state || (hasOnlineTerminal() ? "idle" : "offline");
    const liveStateEl = document.getElementById("live-state");
    if (liveStateEl) liveStateEl.dataset.state = live;
    const liveStateTextEl = document.getElementById("live-state-text");
    if (liveStateTextEl) liveStateTextEl.textContent = stateLabels[live] || live;
    const wrap = document.getElementById("portrait-wrap");
    if (!wrap) return;
    let img = /** @type {HTMLImageElement | null} */ (wrap.querySelector("img.portrait"));
    const portrait = c.portraitUrl;
    if (portrait) {
      if (!img) {
        wrap.className = "";
        wrap.innerHTML = "";
        img = el("img", { class: "portrait", alt: name + " portrait" });
        wrap.appendChild(img);
      }
      const portraitSrc = mediaURL(portrait);
      if (img.getAttribute("src") !== portraitSrc) img.src = portraitSrc;
      img.alt = name + " portrait";
      wrap.removeAttribute("aria-hidden");
    } else if (img) {
      img.remove();
      wrap.className = "portrait-placeholder";
      wrap.setAttribute("aria-hidden", "true");
    }
  }

  /**
   * @template {HTMLElement} T
   * @param {Element} parent
   * @param {string} selector
   * @param {string} key
   * @param {() => T} make
   * @returns {T}
   */
  function keyed(parent, selector, key, make) {
    let node = /** @type {T | null} */ (parent.querySelector(`${selector}[data-key="${CSS.escape(key)}"]`));
    if (!node) { node = make(); node.dataset.key = key; parent.appendChild(node); }
    return node;
  }

  /**
   * @param {Element} parent
   * @param {string} selector
   * @param {Set<string>} keys
   */
  function prune(parent, selector, keys) {
    for (const node of [...parent.querySelectorAll(selector)]) {
      if (!(node instanceof HTMLElement) || node.dataset.key === undefined || !keys.has(node.dataset.key)) node.remove();
    }
  }

  function intercomTargets() {
    const rooms = Array.isArray(state.household) && state.household.length
      ? state.household
      : state.companion.id
        ? [{ companion_id: state.companion.id, name: state.companion.name || state.companion.id, owner_name: state.companion.owner_name || "", online: hasOnlineTerminal() }]
        : [];
    const list = rooms.map((r) => {
      const owner = (r.owner_name || "").trim();
      const base = owner ? `${owner} (${r.name || r.companion_id})` : (r.name || r.companion_id);
      return {
        value: r.companion_id,
        label: base,
        online: !!r.online,
      };
    });
    if (rooms.length > 1) {
      list.push({
        value: "all",
        label: "All rooms",
        online: rooms.some((r) => r.online),
      });
    }
    return list;
  }

  function renderStatus() {
    const root = document.getElementById("body-status");
    if (!root) return;
    const online = hasOnlineTerminal();
    const intercomCard = ensure(root, "section.intercom-card", () => {
      const targetGroup = el("div", { id: "intercom-targets", class: "pill-group", role: "group", "aria-label": "Intercom recipient" });
      const msgInput = el("input", { id: "intercom-input", name: "text", type: "text", placeholder: "Send a message over intercom…", maxlength: 500 });
      const sendBtn = el("button", { type: "submit", class: "intercom-send", text: "Send" });
      const intercomForm = el("form", {
        class: "inline-form",
        "aria-labelledby": "intercom-heading",
        onsubmit: (/** @type {SubmitEvent} */ e) => {
          e.preventDefault();
          const text = msgInput.value.trim();
          if (!text || sendBtn.disabled) return;
          const target = intercomTarget || state.companion.id || "all";
          const pendingLabel = target === "all" ? "Announcing to all rooms…" : "Sending intercom…";
          runCommand("intercom", { to: target, text }, pendingLabel, sendBtn, {
            disable: true,
            after: () => { msgInput.value = ""; },
          });
        },
      }, [
        el("label", { for: "intercom-input", class: "visually-hidden", text: "Intercom message" }),
        msgInput,
        sendBtn,
      ]);
      const card = el("section", { class: "card-box intercom-card" }, [
        el("h2", { id: "intercom-heading", class: "card-heading", text: "Intercom" }),
        targetGroup,
        intercomForm,
        el("div", { id: "status-offline", class: "row-sub", hidden: "", text: "No device is online right now." }),
        el("div", { id: "volume-rows", class: "volume-rows" }),
      ]);

      const timerLabel = el("input", { id: "timer-label", name: "label", type: "text", placeholder: "Pasta, bedtime…", maxlength: 60 });
      const timerMins = el("input", { id: "timer-minutes", name: "minutes", type: "number", min: 1, max: 1440, step: 1, inputmode: "numeric", value: "5" });
      const timerAddBtn = el("button", { type: "submit", class: "btn-compact timer-add", text: "Add timer" });
      const timerForm = el("form", {
        class: "timer-form",
        "aria-labelledby": "timers-heading",
        onsubmit: (/** @type {SubmitEvent} */ e) => {
          e.preventDefault();
          if (timerAddBtn.disabled) return;
          const minutes = Number(timerMins.value);
          if (!Number.isFinite(minutes) || minutes <= 0) {
            showBanner("Enter a positive number of minutes.", "error");
            return;
          }
          const label = timerLabel.value.trim();
          /** @type {{ in_seconds: number, label?: string }} */
          const payload = { in_seconds: Math.round(minutes * 60) };
          if (label) payload.label = label;
          runCommand("timers", payload, "Setting timer…", timerAddBtn, {
            disable: true,
            after: () => { timerLabel.value = ""; },
          });
        },
      }, [
        el("div", { class: "timer-fields" }, [
          el("div", { class: "field-group" }, [
            el("label", { for: "timer-label", class: "field-label", text: "Label" }),
            timerLabel,
          ]),
          el("div", { class: "field-group" }, [
            el("label", { for: "timer-minutes", class: "field-label", text: "Minutes" }),
            timerMins,
          ]),
        ]),
        timerAddBtn,
      ]);
      const timersCard = el("section", { class: "card-box timers-card" }, [
        el("h2", { id: "timers-heading", class: "card-heading", text: "Timers" }),
        el("ul", { id: "timer-list", class: "item-list" }),
        timerForm,
      ]);

      root.append(
        card,
        timersCard,
        el("p", { class: "section-label", text: "Devices" }),
        el("div", { id: "device-list", class: "panel-list" }),
        el("p", { id: "household-label", class: "section-label", hidden: "", text: "Household" }),
        el("div", { id: "household-list", class: "panel-list", hidden: "" }),
      );
      return card;
    });

    const targets = intercomTargets();
    if (!targets.some((t) => t.value === intercomTarget)) {
      intercomTarget = targets.some((t) => t.value === state.companion.id)
        ? state.companion.id
        : (targets[0] ? targets[0].value : "all");
    }
    const targetGroup = intercomCard.querySelector("#intercom-targets");
    if (targetGroup) {
      const targetKeys = new Set(targets.map((t) => t.value));
      prune(targetGroup, ".pill-btn", targetKeys);
      for (const t of targets) {
        const btn = keyed(targetGroup, ".pill-btn", t.value, () => {
          const b = el("button", {
            type: "button",
            class: "pill-btn",
            "aria-pressed": "false",
            onclick: () => { intercomTarget = t.value; renderStatus(); },
          });
          b.dataset.value = t.value;
          return b;
        });
        btn.textContent = t.label;
        btn.setAttribute("aria-pressed", t.value === intercomTarget ? "true" : "false");
      }
    }
    const selectedTarget = targets.find((t) => t.value === intercomTarget);
    const targetOnline = selectedTarget ? selectedTarget.online : online;
    const sendBtn = intercomCard.querySelector(".intercom-send");
    if (sendBtn instanceof HTMLButtonElement) sendBtn.disabled = !targetOnline || isPending(sendBtn);
    const offlineNotice = intercomCard.querySelector("#status-offline");
    if (offlineNotice instanceof HTMLElement) {
      offlineNotice.hidden = targetOnline;
      if (!targetOnline) {
        offlineNotice.textContent = selectedTarget && selectedTarget.value !== "all"
          ? `${selectedTarget.label} is offline right now.`
          : "No device is online right now.";
      }
    }

    const volumes = intercomCard.querySelector("#volume-rows");
    const terminalKeys = new Set(state.terminals.map((t) => t.id));
    if (volumes) {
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
        if (slider instanceof HTMLInputElement) {
          slider.setAttribute("aria-label", `Volume for ${t.name || t.id}`);
          slider.disabled = !t.online;
          if (document.activeElement !== slider && !isPending(slider)) slider.value = String(t.volume ?? 60);
          if (valLabel) valLabel.textContent = `${slider.value}%`;
        }
      }
    }

    const timerList = root.querySelector("#timer-list");
    if (timerList) {
      const timerKeys = new Set(state.timers.map((t) => t.id));
      prune(timerList, "li.timer-row", timerKeys);
      timerList.querySelector(".empty-item")?.remove();
      if (!state.timers.length) {
        timerList.appendChild(el("li", { class: "empty-item" }, [el("p", { class: "empty", text: "No active timers." })]));
      } else {
        for (const tm of state.timers) {
          const li = keyed(timerList, "li.timer-row", tm.id, () => {
            const cancelBtn = el("button", {
              type: "button",
              class: "btn-compact btn-ghost timer-cancel",
              text: "Cancel",
            });
            bindTwoTapConfirm(cancelBtn, "Cancel", "Tap again to cancel", () => {
              runCommand("timers/" + encodeURIComponent(tm.id), undefined, "Cancelling timer…", cancelBtn, {
                method: "DELETE",
                disable: true,
              });
            });
            return el("li", { class: "timer-row" }, [
              el("div", { class: "row-head" }, [
                el("div", { class: "row-info" }, [el("div", { class: "row-title" }), el("div", { class: "row-sub" })]),
                cancelBtn,
              ]),
            ]);
          });
          const label = tm.label || "Timer";
          const titleEl = li.querySelector(".row-title");
          if (titleEl) titleEl.textContent = label;
          const meta = [
            tm.fire_at_local || "",
            typeof tm.remaining_s === "number" ? `in ${fmtDuration(tm.remaining_s)}` : "",
            tm.recur ? `repeats ${tm.recur}` : "",
          ].filter(Boolean);
          const subEl = li.querySelector(".row-sub");
          if (subEl) subEl.textContent = meta.join(" · ");
          const cancelBtn = li.querySelector(".timer-cancel");
          if (cancelBtn instanceof HTMLButtonElement) {
            cancelBtn.setAttribute("aria-label", `Cancel timer ${label}`);
            cancelBtn.disabled = isPending(cancelBtn);
          }
        }
      }
    }

    const list = root.querySelector("#device-list");
    if (list) {
      prune(list, ".row-card", terminalKeys);
      if (!state.terminals.length) {
        if (!list.querySelector(".empty")) list.replaceChildren(el("p", { class: "empty", text: "No devices attached." }));
      } else {
        list.querySelector(".empty")?.remove();
        for (const t of state.terminals) {
          const card = keyed(list, ".row-card", t.id, () => makeStatusCard(""));
          const titleEl = card.querySelector(".row-title");
          if (titleEl) titleEl.textContent = t.name || t.id;
          const subEl = card.querySelector(".row-sub");
          if (subEl) {
            subEl.textContent = [
              t.online ? "Online" : "Offline",
              fmtBattery(t),
              fmtSensors(t.sensors),
            ].filter(Boolean).join(" · ");
          }
          const mutePill = card.querySelector(".mute-pill");
          if (mutePill instanceof HTMLElement) mutePill.hidden = !(t.online && t.sensors && t.sensors.muted);
          const pill = card.querySelector(".state-pill");
          if (pill instanceof HTMLElement) {
            pill.dataset.state = t.online ? "idle" : "offline";
            if (pill.lastElementChild) pill.lastElementChild.textContent = t.online ? "Ready" : "Away";
          }
        }
      }
    }

    const rooms = Array.isArray(state.household) ? state.household : [];
    const hhLabel = root.querySelector("#household-label");
    const hhList = root.querySelector("#household-list");
    const showHousehold = rooms.length > 1;
    if (hhLabel instanceof HTMLElement) hhLabel.hidden = !showHousehold;
    if (hhList instanceof HTMLElement) {
      hhList.hidden = !showHousehold;
      if (showHousehold) {
        const roomKeys = new Set(rooms.map((r) => r.companion_id));
        prune(hhList, ".household-row", roomKeys);
        for (const r of rooms) {
          const row = keyed(hhList, ".household-row", r.companion_id, () => makeStatusCard("household-row"));
          const meta = [
            typeof r.volume === "number" ? `Vol ${r.volume}%` : "",
            fmtBattery(r),
            fmtSensors(r.sensors),
          ].filter(Boolean);
          const titleNode = row.querySelector(".row-title");
          if (titleNode) titleNode.textContent = r.name || r.companion_id;
          const owner = (r.owner_name || "").trim();
          let badge = row.querySelector(".owner-badge");
          if (owner) {
            if (!badge) {
              badge = el("span", { class: "owner-badge" });
              row.querySelector(".row-info")?.insertBefore(badge, row.querySelector(".row-sub"));
            }
            badge.textContent = owner;
          } else if (badge) {
            badge.remove();
          }
          const subEl = row.querySelector(".row-sub");
          if (subEl) subEl.textContent = meta.join(" · ") || (r.online ? "Online" : "Offline");
          const mutePill = row.querySelector(".mute-pill");
          if (mutePill instanceof HTMLElement) mutePill.hidden = !(r.online && r.sensors && r.sensors.muted);
          const rPill = row.querySelector(".state-pill");
          const st = r.live_state || (r.online ? "idle" : "offline");
          if (rPill instanceof HTMLElement) {
            rPill.dataset.state = st;
            if (rPill.lastElementChild) rPill.lastElementChild.textContent = stateLabels[st] || st;
          }
        }
      }
    }
  }

  function renderMemories() {
    const root = document.getElementById("body-memories");
    if (!root) return;
    const editor = ensure(root, "section.memory-editor", () => {
      const scopeSel = el("select", { id: "memory-scope", name: "scope" }, [
        el("option", { value: "companion", text: "This companion" }),
        el("option", { value: "shared", text: "Shared household" }),
      ]);
      const keyInput = el("input", {
        id: "memory-key",
        name: "key",
        type: "text",
        placeholder: "groceries, wifi_guest…",
        autocomplete: "off",
        autocorrect: "off",
        autocapitalize: "none",
        spellcheck: "false",
        maxlength: 128,
      });
      const valInput = el("input", {
        id: "memory-value",
        name: "value",
        type: "text",
        placeholder: "milk, eggs — or JSON list",
        maxlength: 2000,
      });
      keyInput.addEventListener("input", () => {
        if (keyInput.value.trim()) keyInput.removeAttribute("aria-invalid");
      });
      valInput.addEventListener("input", () => {
        if (valInput.value.trim()) valInput.removeAttribute("aria-invalid");
      });
      const saveBtn = el("button", { type: "submit", class: "btn-compact memory-save", text: "Save memory" });
      const form = el("form", {
        class: "memory-form",
        "aria-labelledby": "memory-form-heading",
        onsubmit: (/** @type {SubmitEvent} */ e) => {
          e.preventDefault();
          if (saveBtn.disabled) return;
          const key = keyInput.value.trim();
          const rawVal = valInput.value.trim();
          if (!key || !rawVal) {
            if (!key) keyInput.setAttribute("aria-invalid", "true");
            else keyInput.removeAttribute("aria-invalid");
            if (!rawVal) valInput.setAttribute("aria-invalid", "true");
            else valInput.removeAttribute("aria-invalid");
            showBanner("Enter both a key and a value.", "error");
            (!key ? keyInput : valInput).focus();
            return;
          }
          keyInput.removeAttribute("aria-invalid");
          valInput.removeAttribute("aria-invalid");
          const scope = scopeSel.value === "shared" ? "shared" : `companion:${state.companion.id || ""}`;
          runCommand("memories", { scope, key, value: parseMemoryInput(rawVal) }, "Saving memory…", saveBtn, {
            disable: true,
            after: () => {
              keyInput.value = "";
              valInput.value = "";
            },
          });
        },
      }, [
        el("div", { class: "field-group" }, [
          el("label", { for: "memory-scope", class: "field-label", text: "Scope" }),
          scopeSel,
        ]),
        el("div", { class: "field-group" }, [
          el("label", { for: "memory-key", class: "field-label", text: "Key" }),
          keyInput,
        ]),
        el("div", { class: "field-group" }, [
          el("label", { for: "memory-value", class: "field-label", text: "Value" }),
          valInput,
        ]),
        saveBtn,
      ]);
      const card = el("section", { class: "card-box memory-editor" }, [
        el("h2", { id: "memory-form-heading", class: "card-heading", text: "Save a memory" }),
        form,
      ]);

      const filterPills = pillGroup("Filter memories by scope", [
        { value: "all", label: "All" },
        { value: "shared", label: "Shared" },
        { value: "companion", label: "Personal" },
      ], (val) => {
        if (val === "all" || val === "shared" || val === "companion") {
          memFilter.scope = val;
          renderMemories();
        }
      });
      const filterInput = el("input", {
        id: "memory-filter",
        name: "memory_filter",
        type: "search",
        placeholder: "Filter memories…",
        autocomplete: "off",
        autocorrect: "off",
        autocapitalize: "none",
        spellcheck: "false",
        maxlength: 100,
      });
      filterInput.addEventListener("input", () => {
        memFilter.q = filterInput.value.trim();
        renderMemories();
      });
      const filterBar = el("search", { class: "card-box memory-filter-bar", "aria-label": "Filter saved memories" }, [
        filterPills,
        el("div", { class: "field-group" }, [
          el("label", { for: "memory-filter", class: "visually-hidden", text: "Filter saved memories" }),
          filterInput,
        ]),
      ]);

      root.append(
        card,
        el("p", { class: "section-label", text: "Saved memories" }),
        filterBar,
        el("ul", { id: "memory-list", class: "item-list" }),
      );
      return card;
    });

    const filterBar = root.querySelector("search.memory-filter-bar");
    if (filterBar) {
      syncPills(filterBar, memFilter.scope);
      const personalBtn = filterBar.querySelector('.pill-btn[data-value="companion"]');
      if (personalBtn) personalBtn.textContent = state.companion.name || "Personal";
      const filterInput = filterBar.querySelector("#memory-filter");
      if (filterInput instanceof HTMLInputElement && document.activeElement !== filterInput && filterInput.value !== memFilter.q) {
        filterInput.value = memFilter.q;
      }
    }

    const list = root.querySelector("#memory-list");
    if (!list) return;
    const tokens = memFilter.q.toLowerCase().split(/\s+/).filter(Boolean);
    const visible = state.memories.filter((m) => {
      if (memFilter.scope === "shared" && m.scope !== "shared") return false;
      if (memFilter.scope === "companion" && m.scope === "shared") return false;
      if (!tokens.length) return true;
      const hay = `${m.key} ${fmtMemoryEditable(m.value)} ${m.updated_by || ""}`.toLowerCase();
      return tokens.every((tok) => hay.includes(tok));
    });

    const keys = new Set(visible.map((m) => `${m.scope}/${m.key}`));
    prune(list, "li.memory-row", keys);
    list.querySelector(".empty-item")?.remove();
    if (!visible.length) {
      const emptyText = state.memories.length ? "No matching memories." : "No memories saved yet.";
      list.appendChild(el("li", { class: "empty-item" }, [el("p", { class: "empty", text: emptyText })]));
      return;
    }
    for (const m of visible) {
      const rowKey = `${m.scope}/${m.key}`;
      const li = keyed(list, "li.memory-row", rowKey, () => {
        const editBtn = el("button", { type: "button", class: "btn-compact btn-ghost memory-edit", text: "Edit" });
        const delBtn = el("button", { type: "button", class: "btn-compact btn-ghost memory-delete", text: "Delete" });
        return el("li", { class: "memory-row" }, [
          el("div", { class: "row-head" }, [
            el("div", { class: "row-title" }),
            el("span", { class: "scope-badge" }),
          ]),
          el("div", { class: "memory-val" }),
          el("div", { class: "row-sub memory-meta", hidden: "" }),
          el("div", { class: "btn-row" }, [editBtn, delBtn]),
        ]);
      });
      list.appendChild(li);
      const valText = fmtMemoryValue(m.value);
      const editText = fmtMemoryEditable(m.value);
      const titleEl = li.querySelector(".row-title");
      if (titleEl) titleEl.textContent = m.key;
      const scopeBadge = li.querySelector(".scope-badge");
      if (scopeBadge) {
        scopeBadge.textContent = m.scope === "shared" ? "Shared" : (state.companion.name || "Companion");
        if (scopeBadge instanceof HTMLElement) scopeBadge.dataset.scope = m.scope === "shared" ? "shared" : "companion";
      }
      const valEl = li.querySelector(".memory-val");
      if (valEl) valEl.textContent = valText;
      const metaEl = li.querySelector(".memory-meta");
      if (metaEl instanceof HTMLElement) {
        const by = (m.updated_by || "").trim();
        if (by) {
          metaEl.textContent = `Saved by ${by}`;
          metaEl.hidden = false;
        } else {
          metaEl.textContent = "";
          metaEl.hidden = true;
        }
      }

      const editBtn = li.querySelector(".memory-edit");
      if (editBtn instanceof HTMLButtonElement) {
        editBtn.setAttribute("aria-label", `Edit memory ${m.key}`);
        editBtn.onclick = () => {
          const scopeEl = editor.querySelector("#memory-scope");
          if (scopeEl instanceof HTMLSelectElement) scopeEl.value = m.scope === "shared" ? "shared" : "companion";
          const keyEl = editor.querySelector("#memory-key");
          if (keyEl instanceof HTMLInputElement) {
            keyEl.value = m.key;
            keyEl.removeAttribute("aria-invalid");
          }
          const valInput = editor.querySelector("#memory-value");
          if (valInput instanceof HTMLInputElement) {
            valInput.value = editText;
            valInput.removeAttribute("aria-invalid");
            valInput.focus();
          }
        };
      }

      const delBtn = li.querySelector(".memory-delete");
      if (delBtn instanceof HTMLButtonElement) {
        delBtn.setAttribute("aria-label", `Delete memory ${m.key}`);
        delBtn.disabled = isPending(delBtn);
        if (!delBtn.dataset.bound) {
          delBtn.dataset.bound = "true";
          bindTwoTapConfirm(delBtn, "Delete", "Tap again to delete", () => {
            const path = "memories/" + encodeURIComponent(m.scope) + "/" + encodeURIComponent(m.key);
            runCommand(path, undefined, "Deleting memory…", delBtn, { method: "DELETE", disable: true });
          });
        }
      }
    }
  }

  /** @param {boolean} append */
  function loadHistory(append) {
    /** @type {Record<string, string>} */
    const params = { channel: hist.channel, limit: "20" };
    if (hist.q) params.q = hist.q;
    if (append && hist.next_cursor) params.cursor = hist.next_cursor;
    return loadList(
      hist,
      () => call("history?" + new URLSearchParams(params).toString()),
      (data) => {
        hist.has_more = !!data.has_more;
        hist.next_cursor = data.next_cursor || null;
        hist.items = append ? hist.items.concat(data.items || []) : (data.items || []);
      },
      renderHistory,
      "Could not load history.",
    );
  }

  function renderHistory() {
    const root = document.getElementById("body-history");
    if (!root) return;
    const controls = ensure(root, "section.hist-controls", () => {
      const chips = pillGroup("Filter by channel", HISTORY_CHANNELS, (ch) => { hist.channel = ch; loadHistory(false); });
      const qInput = el("input", { id: "hist-search", name: "q", type: "search", placeholder: "Search history…", maxlength: 100 });
      const searchForm = el("form", {
        class: "inline-form",
        "aria-labelledby": "hist-heading",
        onsubmit: (/** @type {SubmitEvent} */ e) => { e.preventDefault(); hist.q = qInput.value.trim(); loadHistory(false); },
      }, [
        el("label", { for: "hist-search", class: "visually-hidden", text: "Search history" }), qInput, el("button", { type: "submit", text: "Find" }),
      ]);
      const controls = el("section", { class: "card-box hist-controls" }, [
        el("h2", { id: "hist-heading", class: "card-heading", text: "Conversation history" }),
        el("p", { class: "row-sub", text: "Shows in-person notes and your Delta Chat conversation with this contact. Room recordings are under Settings." }),
        chips,
        el("search", {}, [searchForm]),
      ]);
      root.append(controls, el("ul", { class: "hist-list" }), el("div", { id: "hist-footer" }));
      return controls;
    });
    syncPills(controls, hist.channel);
    const qInput = controls.querySelector("#hist-search");
    if (qInput instanceof HTMLInputElement && document.activeElement !== qInput && qInput.value !== hist.q) qInput.value = hist.q;
    const list = root.querySelector(".hist-list");
    if (list) {
      const keys = new Set(hist.items.map((item) => item.id));
      prune(list, ".hist-item", keys);
      for (const item of hist.items) {
        const li = keyed(list, ".hist-item", item.id, () => el("li", { class: "hist-item" }, [
          el("div", { class: "hist-meta" }, [el("span", { class: "hist-speaker" }), el("span")]),
          el("div", { class: "hist-text" }),
        ]));
        list.appendChild(li);
        const when = fmtHistoryTime(item.ts_ms);
        const speakerEl = li.querySelector(".hist-speaker");
        if (speakerEl) speakerEl.textContent = item.speaker || "Unknown";
        const metaEl = li.querySelector(".hist-meta span:last-child");
        if (metaEl) metaEl.textContent = [chanLabels[item.channel] || item.channel, when].filter(Boolean).join(" · ");
        const textEl = li.querySelector(".hist-text");
        if (textEl) textEl.textContent = item.text || "";
      }
    }
    const footer = root.querySelector("#hist-footer");
    if (!footer) return;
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

  function loadCaptures() {
    return loadList(
      cap,
      () => call("captures"),
      (data) => { cap.items = Array.isArray(data.captures) ? data.captures : []; },
      renderDiagnostics,
      "Could not load captures.",
    );
  }

  function captureReason() {
    if (cap.active) return "A capture is in progress.";
    const live = state.companion.live_state;
    if (live === "recording" || live === "thinking" || live === "speaking") {
      const name = state.companion.name || "The companion";
      return `${name} is ${(stateLabels[live] || live).toLowerCase()}; wait for the turn to finish.`;
    }
    if (live === "offline" || !hasOnlineTerminal()) return "No online device to record from.";
    return "";
  }

  /** @param {HTMLButtonElement} btn */
  async function startCapture(btn) {
    await runCommand("capture", { seconds: cap.duration }, "Starting capture…", btn, {
      disable: true,
      render: renderDiagnostics,
      errorMessage: "Could not start the capture.",
      after: (data) => {
        const name = data.name || "";
        const seconds = typeof data.seconds === "number" ? data.seconds : cap.duration;
        cap.active = { name, seconds, started_at: data.started_at };
        cap.event = { state: "recording", name, seconds, remaining: seconds, started_at: data.started_at };
      },
      message: (data) => `Recording ${data.seconds} s…`,
    });
  }

  /**
   * @param {string} name
   * @param {HTMLButtonElement} btn
   */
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

  /**
   * @param {string} name
   * @param {HTMLButtonElement} btn
   */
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
    const root = document.getElementById("diagnostics-root");
    if (!root) return;
    const card = ensure(root, "section.capture-card", () => {
      const durations = pillGroup("Capture duration", [15, 30, 60].map((s) => ({ value: s, label: `${s} s` })), (s) => {
        cap.duration = s;
        renderDiagnostics();
      });
      const start = el("button", { type: "button", id: "capture-start", class: "btn-compact", text: "Start capture" });
      start.addEventListener("click", () => startCapture(start));
      const card = el("section", { class: "card-box capture-card" }, [
        el("h2", { class: "card-heading", text: "Diagnostics" }),
        el("div", { class: "row-sub", text: "Records this companion's microphone through the normal capture path." }),
        durations, start,
        el("div", { id: "capture-progress", class: "row-sub", role: "status", "aria-live": "polite" }),
        el("div", { id: "capture-reason", class: "row-sub" }),
        el("p", { class: "capture-privacy", text: "Room audio stays on this server and is transcribed locally with Hex STT — nothing leaves your home network." }),
      ]);
      root.append(card, el("p", { class: "section-label", text: "Recent captures" }), el("div", { id: "capture-list", class: "panel-list" }));
      return card;
    });
    syncPills(card, cap.duration);
    const start = card.querySelector("#capture-start");
    const reason = captureReason();
    if (start instanceof HTMLButtonElement) start.disabled = reason !== "" || isPending(start);
    const reasonEl = card.querySelector("#capture-reason");
    if (reasonEl) reasonEl.textContent = reason || "Ready to record.";
    const progressEl = card.querySelector("#capture-progress");
    if (progressEl) progressEl.textContent = captureEventText();

    const list = root.querySelector("#capture-list");
    if (!list) return;
    const keys = new Set(cap.items.map((item) => item.name));
    prune(list, "article.capture-row", keys);
    list.querySelector(".empty")?.remove();
    if (!cap.items.length) {
      list.appendChild(el("p", { class: "empty", text: cap.loading ? "Loading captures…" : "No captures yet." }));
      return;
    }
    for (const item of cap.items) {
      const row = keyed(list, "article.capture-row", item.name, () => {
        const src = mediaURL("/remote/api/captures/" + encodeURIComponent(item.name) + ".wav");
        const audio = el("audio", { controls: "", preload: "none", src, "aria-label": `Recording ${item.name}` });
        const play = el("button", { type: "button", class: "btn-compact btn-ghost", text: "Play" });
        play.addEventListener("click", () => {
          if (!audio.paused) {
            audio.pause();
            return;
          }
          audio.play()?.catch((err) => {
            if (err && err.name === "AbortError") return;
            showBanner("Could not play recording.", "error");
          });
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
      const subEl = row.querySelector(".row-sub");
      if (subEl) subEl.textContent = [seconds ? `${seconds} s` : "", fmtBytes(item.size), when].filter(Boolean).join(" · ");
      const transcribe = row.querySelector(".capture-transcribe");
      if (transcribe instanceof HTMLButtonElement) {
        transcribe.disabled = !!item.computing || isPending(transcribe);
        transcribe.setAttribute("aria-busy", item.computing ? "true" : "false");
        transcribe.textContent = item.computing ? "Transcribing…" : "Transcribe";
      }
      const del = row.querySelector(".capture-delete");
      if (del instanceof HTMLButtonElement) del.disabled = isPending(del);
      let details = row.querySelector("details.capture-transcript");
      if (item.transcript || item.computing) {
        if (!details) {
          details = el("details", { class: "capture-transcript" }, [el("summary", { text: "Transcript" }), el("p")]);
          row.appendChild(details);
        }
        const summaryEl = details.querySelector("summary");
        if (summaryEl) summaryEl.textContent = item.computing ? "Transcribing…" : "Transcript";
        const bodyEl = details.querySelector("p");
        if (bodyEl) bodyEl.textContent = item.transcript || "";
      } else if (details) {
        details.remove();
      }
    }
  }

  function renderSettings() {
    const root = document.getElementById("body-settings");
    if (!root) return;
    const online = hasOnlineTerminal();
    const ownerSection = ensure(root, "section.owner-section", () => {
      const ownerInput = el("input", {
        id: "owner-input",
        name: "owner_name",
        type: "text",
        autocomplete: "given-name",
        placeholder: "e.g. Sam",
        maxlength: 80,
      });
      const ownerSaveBtn = el("button", { type: "submit", class: "btn-compact owner-save", text: "Save" });
      const ownerForm = el("form", {
        class: "inline-form owner-form",
        "aria-labelledby": "owner-heading",
        onsubmit: (/** @type {SubmitEvent} */ e) => {
          e.preventDefault();
          if (ownerSaveBtn.disabled) return;
          runCommand("owner", { owner_name: ownerInput.value.trim() }, "Saving owner name…", ownerSaveBtn, { disable: true });
        },
      }, [
        el("label", { for: "owner-input", class: "visually-hidden", text: "Primary user name" }),
        ownerInput,
        ownerSaveBtn,
      ]);
      const ownerBox = el("section", { class: "card-box owner-section" }, [
        el("h2", { id: "owner-heading", class: "card-heading", text: "Primary user" }),
        el("div", { class: "row-sub", text: "Who usually talks to this companion in person." }),
        ownerForm,
      ]);

      const voiceSection = el("section", { class: "card-box voice-section" }, [
        el("h2", { class: "card-heading", text: "Voice" }),
        el("div", { class: "row-sub", text: "Tap a Phonon voice to save and preview it on the device." }),
        el("div", { id: "settings-offline", class: "row-sub", hidden: "", text: "No device is online right now." }),
        el("div", { class: "voice-grid", role: "group", "aria-label": "Voice selection" }),
      ]);

      /** @type {ReadonlyArray<{ key: ModelRoleKey, id: string, label: string, hint: string }>} */
      const modelFields = [
        { key: "primary", id: "model-primary", label: "Primary model", hint: "next" },
        { key: "fallback", id: "model-fallback", label: "Fallback model", hint: "next" },
        { key: "deep", id: "model-deep", label: "Deep helper model", hint: "done" },
      ];
      /** @type {Partial<Record<ModelRoleKey, HTMLInputElement>>} */
      const modelInputs = {};
      const saveModelsBtn = el("button", { type: "submit", class: "btn-compact models-save", text: "Save models" });
      const resetModelsBtn = el("button", { type: "button", class: "btn-compact btn-ghost models-reset", text: "Reset defaults" });
      bindTwoTapConfirm(resetModelsBtn, "Reset defaults", "Tap again to reset", () => {
        runCommand("models", { reset: true }, "Resetting models…", resetModelsBtn, { disable: true });
      });
      const modelForm = el("form", {
        class: "model-form",
        "aria-labelledby": "models-heading",
        onsubmit: (/** @type {SubmitEvent} */ e) => {
          e.preventDefault();
          if (saveModelsBtn.disabled) return;
          /** @type {Partial<Record<ModelRoleKey, string>>} */
          const payload = {};
          for (const f of modelFields) {
            const inp = modelInputs[f.key];
            const val = inp ? inp.value.trim() : "";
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
        el("h2", { id: "models-heading", class: "card-heading", text: "Models" }),
        el("div", { class: "row-sub", text: "Format: provider/model or provider/model#variant." }),
        modelForm,
      ]);

      const diagRoot = el("div", { id: "diagnostics-root", class: "panel-list" });

      const revoke = el("button", { type: "button", class: "btn-compact btn-ghost revoke-link", text: "Forget this link" });
      bindTwoTapConfirm(revoke, "Forget this link", "Tap again to forget", () => {
        runCommand("revoke", {}, "Turning off remote controls…", revoke, { disable: true }).then((data) => {
          if (data && data.ok) window.location.href = "/remote";
        });
      });
      const revokeSection = el("section", { class: "card-box" }, [
        el("h2", { class: "card-heading", text: "This link" }),
        el("div", { class: "row-sub", text: "Ask the companion for /remote again to get a fresh link." }),
        revoke,
      ]);

      root.append(ownerBox, voiceSection, modelsSection, diagRoot, revokeSection);
      return ownerBox;
    });

    const ownerInput = ownerSection.querySelector("#owner-input");
    const ownerSaveBtn = ownerSection.querySelector(".owner-save");
    if (ownerInput instanceof HTMLInputElement && ownerSaveBtn instanceof HTMLButtonElement) {
      if (document.activeElement !== ownerInput && !isPending(ownerSaveBtn)) {
        ownerInput.value = state.companion.owner_name || "";
      }
      ownerSaveBtn.disabled = isPending(ownerSaveBtn);
    }

    const voiceSection = root.querySelector("section.voice-section");
    if (voiceSection) {
      const settingsOffline = voiceSection.querySelector("#settings-offline");
      if (settingsOffline instanceof HTMLElement) settingsOffline.hidden = online;
      const grid = voiceSection.querySelector(".voice-grid");
      if (grid) {
        const keys = new Set(state.voices.map((v) => v.id));
        prune(grid, ".voice-btn", keys);
        for (const v of state.voices) {
          const btn = keyed(grid, ".voice-btn", v.id, () => {
            const b = el("button", { type: "button", class: "voice-btn", onclick: () => runCommand("voice", { voice: v.id }, `Previewing ${v.name}…`, b, { disable: true }) }, [
              el("span", { class: "voice-name" }),
            ]);
            return b;
          });
          const active = v.id === state.companion.voice;
          const nameEl = btn.querySelector(".voice-name");
          if (nameEl) nameEl.textContent = v.name;
          btn.setAttribute("aria-pressed", active ? "true" : "false");
          if (btn instanceof HTMLButtonElement) btn.disabled = !online || isPending(btn);
          let label = btn.querySelector(".row-sub");
          if (active && !label) btn.appendChild(el("span", { class: "row-sub", text: "Active" }));
          else if (!active && label) label.remove();
        }
      }
    }

    const modelsSection = root.querySelector("#models-section");
    const m = state.models;
    if (modelsSection instanceof HTMLElement) {
      modelsSection.hidden = !m;
      if (m) {
        /** @type {readonly ModelRoleKey[]} */
        const roleKeys = ["primary", "fallback", "deep"];
        for (const key of roleKeys) {
          const inp = modelsSection.querySelector(`#model-${key}`);
          if (inp instanceof HTMLInputElement && document.activeElement !== inp) inp.value = m[key] || "";
        }
      }
    }

    const revoke = root.querySelector(".revoke-link");
    if (revoke instanceof HTMLButtonElement) revoke.disabled = isPending(revoke);

    renderDiagnostics();
  }

  function renderAll() { renderHeader(); renderStatus(); renderMemories(); renderSettings(); }

  /**
   * @param {HTMLElement | null} panel
   * @param {boolean} isHidden
   */
  function setPanelHidden(panel, isHidden) {
    if (!panel) return;
    if (!isHidden) {
      panel.removeAttribute("hidden");
    } else if (supportsUntilFound) {
      panel.setAttribute("hidden", "until-found");
    } else {
      panel.setAttribute("hidden", "");
    }
  }

  /**
   * @param {string} name
   * @param {boolean} focusTab
   */
  function switchTab(name, focusTab) {
    if (!tabs.includes(name)) return;
    for (const btn of document.querySelectorAll(".tab-btn")) {
      if (!(btn instanceof HTMLElement)) continue;
      const sel = btn.dataset.tab === name;
      btn.setAttribute("aria-selected", sel ? "true" : "false");
      btn.tabIndex = sel ? 0 : -1;
      if (sel && focusTab) btn.focus();
    }
    for (const id of tabs) {
      setPanelHidden(document.getElementById("panel-" + id), id !== name);
    }
    if (name === "history" && !hist.loaded && !hist.loading) loadHistory(false);
    if (name === "settings" && !cap.loaded && !cap.loading) loadCaptures();
  }

  const tabBtns = Array.from(document.querySelectorAll(".tab-btn")).filter((n) => n instanceof HTMLElement);
  tabBtns.forEach((btn, idx) => {
    btn.addEventListener("click", () => { if (btn.dataset.tab) switchTab(btn.dataset.tab, false); });
    btn.addEventListener("keydown", (e) => {
      const next = e.key === "ArrowRight" ? (idx + 1) % tabBtns.length : e.key === "ArrowLeft" ? (idx - 1 + tabBtns.length) % tabBtns.length : e.key === "Home" ? 0 : e.key === "End" ? tabBtns.length - 1 : -1;
      const targetTab = next >= 0 ? tabBtns[next]?.dataset.tab : undefined;
      if (targetTab) { e.preventDefault(); switchTab(targetTab, true); }
    });
  });
  for (const id of tabs) {
    const panel = document.getElementById("panel-" + id);
    if (!panel) continue;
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
    if (!(event instanceof MessageEvent)) return;
    /** @type {RemoteSnapshot} */
    let next;
    try { next = JSON.parse(String(event.data)); } catch { return; }
    state = applyState(state, next);
    if (reconnecting) {
      reconnecting = false;
      clearPersistentBanner();
    }
    renderAll();
  });
  source.addEventListener("capture", (event) => {
    if (!(event instanceof MessageEvent)) return;
    /** @type {CaptureStatus} */
    let status;
    try { status = JSON.parse(String(event.data)); } catch { return; }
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
    const liveStateEl = document.getElementById("live-state");
    if (liveStateEl) liveStateEl.dataset.state = "offline";
    const liveStateTextEl = document.getElementById("live-state-text");
    if (liveStateTextEl) liveStateTextEl.textContent = closed ? "Offline" : "Reconnecting…";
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
  if (q && tabs.includes(q)) switchTab(q, false);
})();
