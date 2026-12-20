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
  const stateLabels = { idle: "Idle", recording: "Recording", thinking: "Thinking", speaking: "Speaking", sleeping: "Sleeping", offline: "Offline" };
  const chanLabels = { in_person: "In person", deltachat: "Delta Chat" };
  const HISTORY_CHANNELS = [
    { value: "all", label: "All" }, { value: "in_person", label: "In person" },
    { value: "deltachat", label: "My Delta Chat" },
  ];

  let state = { companion: {}, terminals: [], timers: [], memories: [], voices: [], household: [], models: null };
  let intercomTarget = "";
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

  function fmtBattery(item) {
    return typeof item.battery_pct === "number" && item.battery_pct >= 0
      ? `${item.battery_pct}%${item.charging ? " charging" : ""}`
      : "";
  }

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

  function fmtMemoryValue(value) {
    if (typeof value === "string") return value;
    try { return JSON.stringify(value); } catch { return String(value); }
  }

  function makeStatusCard(extraClass) {
    return el("article", { class: extraClass ? `row-card ${extraClass}` : "row-card" }, [
      el("div", { class: "row-head" }, [
        el("div", { class: "row-info" }, [el("div", { class: "row-title" }), el("div", { class: "row-sub" })]),
        el("span", { class: "state-pill" }, [el("span", { class: "state-dot", "aria-hidden": "true" }), el("span")]),
      ]),
    ]);
  }

  function pillGroup(ariaLabel, items, onPick) {
    return el("div", { class: "pill-group", role: "group", "aria-label": ariaLabel }, items.map((item) => {
      const btn = el("button", { type: "button", class: "pill-btn", "aria-pressed": "false", text: item.label, onclick: () => onPick(item.value) });
      btn.dataset.value = String(item.value);
      return btn;
    }));
  }

  function syncPills(container, activeValue) {
    const active = String(activeValue);
    for (const btn of container.querySelectorAll(".pill-btn")) {
      btn.setAttribute("aria-pressed", btn.dataset.value === active ? "true" : "false");
    }
  }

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
      showBanner(err.message || fallbackErr, "error");
    }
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
    if (!next) return prev || { companion: {}, terminals: [], timers: [], memories: [], voices: [], household: [], models: null };
    const oldComp = (prev && prev.companion) || {};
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
  function apiURL(path, params) {
    const url = new URL(path, location.origin);
    if (params) for (const [k, v] of Object.entries(params)) if (v !== null && v !== undefined && v !== "") url.searchParams.set(k, String(v));
    return url.pathname + url.search;
  }

  function mediaURL(path) {
    if (String(path).startsWith("data:")) return path;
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
    const owner = (c.owner_name || "").trim();
    document.title = name;
    document.getElementById("comp-name").textContent = name;
    const ownerEl = document.getElementById("comp-owner");
    if (owner) {
      ownerEl.textContent = `${owner}'s companion`;
      ownerEl.hidden = false;
    } else {
      ownerEl.textContent = "";
      ownerEl.hidden = true;
    }
    document.getElementById("comp-form").textContent = c.form || "Waiting for status…";
    const live = c.live_state || (hasOnlineTerminal() ? "idle" : "offline");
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
    const online = hasOnlineTerminal();
    const intercomCard = ensure(root, "section.intercom-card", () => {
      const targetGroup = el("div", { id: "intercom-targets", class: "pill-group", role: "group", "aria-label": "Intercom recipient" });
      const msgInput = el("input", { id: "intercom-input", name: "text", type: "text", placeholder: "Send a message over intercom…", maxlength: 500 });
      const sendBtn = el("button", { type: "submit", class: "intercom-send", text: "Send" });
      const intercomForm = el("form", {
        class: "inline-form",
        "aria-labelledby": "intercom-heading",
        onsubmit: (e) => {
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
        onsubmit: (e) => {
          e.preventDefault();
          if (timerAddBtn.disabled) return;
          const minutes = Number(timerMins.value);
          if (!Number.isFinite(minutes) || minutes <= 0) {
            showBanner("Enter a positive number of minutes.", "error");
            return;
          }
          const label = timerLabel.value.trim();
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
    const selectedTarget = targets.find((t) => t.value === intercomTarget);
    const targetOnline = selectedTarget ? selectedTarget.online : online;
    const sendBtn = intercomCard.querySelector(".intercom-send");
    sendBtn.disabled = !targetOnline || isPending(sendBtn);
    const offlineNotice = intercomCard.querySelector("#status-offline");
    offlineNotice.hidden = targetOnline;
    if (!targetOnline) {
      offlineNotice.textContent = selectedTarget && selectedTarget.value !== "all"
        ? `${selectedTarget.label} is offline right now.`
        : "No device is online right now.";
    }

    const volumes = intercomCard.querySelector("#volume-rows");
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

    const timerList = root.querySelector("#timer-list");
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
        li.querySelector(".row-title").textContent = label;
        const meta = [
          tm.fire_at_local || "",
          typeof tm.remaining_s === "number" ? `in ${fmtDuration(tm.remaining_s)}` : "",
          tm.recur ? `repeats ${tm.recur}` : "",
        ].filter(Boolean);
        li.querySelector(".row-sub").textContent = meta.join(" · ");
        const cancelBtn = li.querySelector(".timer-cancel");
        cancelBtn.setAttribute("aria-label", `Cancel timer ${label}`);
        cancelBtn.disabled = isPending(cancelBtn);
      }
    }

    const list = root.querySelector("#device-list");
    prune(list, ".row-card", terminalKeys);
    if (!state.terminals.length) {
      if (!list.querySelector(".empty")) list.replaceChildren(el("p", { class: "empty", text: "No devices attached." }));
    } else {
      list.querySelector(".empty")?.remove();
      for (const t of state.terminals) {
        const card = keyed(list, ".row-card", t.id, () => makeStatusCard(""));
        card.querySelector(".row-title").textContent = t.name || t.id;
        card.querySelector(".row-sub").textContent = [t.online ? "Online" : "Offline", fmtBattery(t)].filter(Boolean).join(" · ");
        const pill = card.querySelector(".state-pill");
        pill.dataset.state = t.online ? "idle" : "offline";
        pill.lastElementChild.textContent = t.online ? "Ready" : "Away";
      }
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
        const row = keyed(hhList, ".household-row", r.companion_id, () => makeStatusCard("household-row"));
        const meta = [typeof r.volume === "number" ? `Vol ${r.volume}%` : "", fmtBattery(r)].filter(Boolean);
        const titleNode = row.querySelector(".row-title");
        titleNode.textContent = r.name || r.companion_id;
        const owner = (r.owner_name || "").trim();
        let badge = row.querySelector(".owner-badge");
        if (owner) {
          if (!badge) {
            badge = el("span", { class: "owner-badge" });
            row.querySelector(".row-info").insertBefore(badge, row.querySelector(".row-sub"));
          }
          badge.textContent = owner;
        } else if (badge) {
          badge.remove();
        }
        row.querySelector(".row-sub").textContent = meta.join(" · ") || (r.online ? "Online" : "Offline");
        const rPill = row.querySelector(".state-pill");
        const st = r.live_state || (r.online ? "idle" : "offline");
        rPill.dataset.state = st;
        rPill.lastElementChild.textContent = stateLabels[st] || st;
      }
    }
  }

  function renderMemories() {
    const root = document.getElementById("body-memories");
    const editor = ensure(root, "section.memory-editor", () => {
      const scopeSel = el("select", { id: "memory-scope", name: "scope" }, [
        el("option", { value: "companion", text: "This companion" }),
        el("option", { value: "shared", text: "Shared household" }),
      ]);
      const keyInput = el("input", {
        id: "memory-key",
        name: "key",
        type: "text",
        placeholder: "favorite_color",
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
        placeholder: "Green",
        maxlength: 1000,
      });
      const saveBtn = el("button", { type: "submit", class: "btn-compact memory-save", text: "Save memory" });
      const form = el("form", {
        class: "memory-form",
        "aria-labelledby": "memory-form-heading",
        onsubmit: (e) => {
          e.preventDefault();
          if (saveBtn.disabled) return;
          const key = keyInput.value.trim();
          const rawVal = valInput.value.trim();
          if (!key || !rawVal) {
            showBanner("Enter both a key and a value.", "error");
            return;
          }
          const scope = scopeSel.value === "shared" ? "shared" : `companion:${state.companion.id || ""}`;
          runCommand("memories", { scope, key, value: rawVal }, "Saving memory…", saveBtn, {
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
      root.append(
        card,
        el("p", { class: "section-label", text: "Saved memories" }),
        el("ul", { id: "memory-list", class: "item-list" }),
      );
      return card;
    });

    const list = root.querySelector("#memory-list");
    const keys = new Set(state.memories.map((m) => `${m.scope}/${m.key}`));
    prune(list, "li.memory-row", keys);
    list.querySelector(".empty-item")?.remove();
    if (!state.memories.length) {
      list.appendChild(el("li", { class: "empty-item" }, [el("p", { class: "empty", text: "No memories saved yet." })]));
      return;
    }
    for (const m of state.memories) {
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
          el("div", { class: "btn-row" }, [editBtn, delBtn]),
        ]);
      });
      const valText = fmtMemoryValue(m.value);
      li.querySelector(".row-title").textContent = m.key;
      li.querySelector(".scope-badge").textContent = m.scope === "shared" ? "Shared" : (state.companion.name || "Companion");
      li.querySelector(".memory-val").textContent = valText;

      const editBtn = li.querySelector(".memory-edit");
      editBtn.setAttribute("aria-label", `Edit memory ${m.key}`);
      editBtn.onclick = () => {
        editor.querySelector("#memory-scope").value = m.scope === "shared" ? "shared" : "companion";
        editor.querySelector("#memory-key").value = m.key;
        const valInput = editor.querySelector("#memory-value");
        valInput.value = valText;
        valInput.focus();
      };

      const delBtn = li.querySelector(".memory-delete");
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

  function loadHistory(append) {
    const params = { channel: hist.channel, limit: 20 };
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
    const controls = ensure(root, "section.hist-controls", () => {
      const chips = pillGroup("Filter by channel", HISTORY_CHANNELS, (ch) => { hist.channel = ch; loadHistory(false); });
      const qInput = el("input", { id: "hist-search", name: "q", type: "search", placeholder: "Search history…", maxlength: 100 });
      const searchForm = el("form", {
        class: "inline-form",
        "aria-labelledby": "hist-heading",
        onsubmit: (e) => { e.preventDefault(); hist.q = qInput.value.trim(); loadHistory(false); },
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
    start.disabled = reason !== "" || isPending(start);
    card.querySelector("#capture-reason").textContent = reason || "Ready to record.";
    card.querySelector("#capture-progress").textContent = captureEventText();

    const list = root.querySelector("#capture-list");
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
        onsubmit: (e) => {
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
    if (document.activeElement !== ownerInput && !isPending(ownerSaveBtn)) {
      ownerInput.value = state.companion.owner_name || "";
    }
    ownerSaveBtn.disabled = isPending(ownerSaveBtn);

    const voiceSection = root.querySelector("section.voice-section");
    voiceSection.querySelector("#settings-offline").hidden = online;
    const grid = voiceSection.querySelector(".voice-grid");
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

    const modelsSection = root.querySelector("#models-section");
    const m = state.models;
    modelsSection.hidden = !m;
    if (m) {
      for (const key of ["primary", "fallback", "deep"]) {
        const inp = modelsSection.querySelector(`#model-${key}`);
        if (inp && document.activeElement !== inp) inp.value = m[key] || "";
      }
    }

    const revoke = root.querySelector(".revoke-link");
    revoke.disabled = isPending(revoke);

    renderDiagnostics();
  }

  function renderAll() { renderHeader(); renderStatus(); renderMemories(); renderSettings(); }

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
    if (name === "settings" && !cap.loaded && !cap.loading) loadCaptures();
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
