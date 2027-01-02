// Lark /remote thin browser I/O bridge for lark_wasm (pkg/web).
// Pure UI state (sleep timer countdown/fade, 8s checkpoints, CORS proxy retry, MediaSession
// metadata, error copy, and dialog state) lives in lark_wasm; JS only touches browser APIs.
const states = new WeakMap();
const b64FromBytes = (b) => {
  let o = "";
  for (let i = 0; i < b.length; i += 0x8000) o += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000));
  return btoa(o);
};
const concatChunks = (cs) => {
  const o = new Uint8Array(cs.reduce((n, c) => n + c.length, 0));
  let p = 0;
  for (const c of cs) { o.set(c, p); p += c.length; }
  return o;
};
const ensureCtx = (st) => st.audioCtx || (window.AudioContext || window.webkitAudioContext ? (st.audioCtx = new (window.AudioContext || window.webkitAudioContext)()) : null);
const stopVU = (st) => { if (st.vuTimer) { clearInterval(st.vuTimer); st.vuTimer = null; } st.vuAnalyser = null; };
const startVU = (st, analyser) => {
  stopVU(st);
  if (!analyser) return;
  st.vuAnalyser = analyser;
  const freq = new Uint8Array(64);
  st.vuTimer = setInterval(() => {
    if (!st.ctx || !st.vuAnalyser) return;
    try {
      st.vuAnalyser.getByteFrequencyData(freq);
      const bars = [];
      for (let b = 0; b < 12; b++) bars.push(Math.min(255, Math.round(Math.max(freq[1 + b * 2] || 0, freq[2 + b * 2] || 0) * 1.15)));
      st.ctx.push("vu", bars.join(","));
    } catch {}
  }, 50);
};
const stopMic = (st) => {
  for (const k of ["micProc", "micSource", "micAnalyser"]) if (st[k]) { try { st[k].disconnect(); } catch {} st[k] = null; }
  if (st.micStream) { try { st.micStream.getTracks().forEach((t) => t.stop()); } catch {} st.micStream = null; }
  st.recording = false;
  if (!st.speaking) stopVU(st);
};
const stopPlayback = (st) => {
  st.speakToken++;
  if (st.speakerSource) { try { st.speakerSource.stop(); } catch {} st.speakerSource = null; }
  for (const k of ["speakerGain", "speakerAnalyser"]) if (st[k]) { try { st[k].disconnect(); } catch {} st[k] = null; }
  st.speaking = false;
  if (!st.recording) stopVU(st);
};
const startMic = (st) => {
  if (st.recording) return;
  if (!navigator.mediaDevices?.getUserMedia) return st.ctx.push("error", "Microphone capture requires HTTPS or localhost.");
  const ac = ensureCtx(st);
  if (!ac?.audioWorklet) return st.ctx.push("error", "AudioWorklet is unavailable in this browser.");
  if (ac.state === "suspended") ac.resume().catch(() => {});
  st.recording = true; st.workletChunks = [];
  const url = st.el.getAttribute("data-worklet-url") || "/remote/voice-worklet.js";
  const ready = st.workletLoaded ? Promise.resolve() : ac.audioWorklet.addModule(url).then(() => { st.workletLoaded = true; });
  Promise.all([ready, navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } })])
    .then(([, stream]) => {
      if (!st.recording) return stream.getTracks().forEach((t) => t.stop());
      st.micStream = stream;
      st.micSource = ac.createMediaStreamSource(stream);
      st.micAnalyser = ac.createAnalyser();
      st.micAnalyser.fftSize = 128; st.micAnalyser.smoothingTimeConstant = 0.55;
      st.micSource.connect(st.micAnalyser);
      startVU(st, st.micAnalyser);
      const node = new AudioWorkletNode(ac, "lark-voice-capture");
      node.port.onmessage = (ev) => { if (st.recording && ev.data?.pcm) st.workletChunks.push(new Uint8Array(ev.data.pcm)); };
      st.micSource.connect(node);
      st.micProc = node;
    }).catch((e) => {
      stopMic(st);
      st.ctx.push("error", e?.name === "NotAllowedError" ? "Microphone permission denied." : "Could not access microphone.");
    });
};
const finishMic = (st) => {
  if (!st.recording) return;
  const chunks = st.workletChunks; st.workletChunks = []; stopMic(st);
  const pcm = concatChunks(chunks);
  if (pcm.length < 3200) return st.ctx.push("error", "Recording too short — hold and speak clearly.");
  st.ctx.push("pcm", b64FromBytes(pcm));
};
const speak = (st, lines) => {
  stopPlayback(st);
  const b64 = (lines[0] || "").trim();
  if (!b64) return;
  const ac = ensureCtx(st);
  if (!ac) return st.ctx.push("speak-done", "");
  if (ac.state === "suspended") ac.resume().catch(() => {});
  const tok = ++st.speakToken;
  const raw = atob(b64), buf = new ArrayBuffer(raw.length), u8 = new Uint8Array(buf);
  for (let i = 0; i < raw.length; i++) u8[i] = raw.charCodeAt(i);
  ac.decodeAudioData(buf).then((decoded) => {
    if (tok !== st.speakToken) return;
    const src = ac.createBufferSource(), gain = ac.createGain(), an = ac.createAnalyser();
    src.buffer = decoded; an.fftSize = 128; an.smoothingTimeConstant = 0.55;
    src.connect(gain); gain.connect(an); an.connect(ac.destination);
    st.speakerSource = src; st.speakerGain = gain; st.speakerAnalyser = an; st.speaking = true;
    startVU(st, an);
    src.onended = () => { if (tok === st.speakToken) { stopPlayback(st); st.ctx.push("speak-done", ""); } };
    src.start(0);
  }).catch(() => { if (tok === st.speakToken) { stopPlayback(st); st.ctx.push("speak-done", ""); } });
};

// Copy Invoker Commands (command="--copy" commandfor="...")
const copyTimers = new WeakMap();
const runCopy = async (btn, target) => {
  const text = target?.matches("input, textarea") ? target.value : (target?.innerText || target?.textContent || "").trim();
  if (!text) return;
  let ok = false;
  try { await navigator.clipboard.writeText(text); ok = true; } catch {}
  clearTimeout(copyTimers.get(btn));
  btn.removeAttribute("data-copied"); btn.removeAttribute("data-failed"); void btn.offsetWidth;
  btn.setAttribute(ok ? "data-copied" : "data-failed", "");
  const tip = btn.nextElementSibling;
  if (tip) tip.textContent = ok ? "Copied" : "Copy failed";
  copyTimers.set(btn, setTimeout(() => { btn.removeAttribute("data-copied"); btn.removeAttribute("data-failed"); if (tip) tip.textContent = ""; }, 2000));
};
if (typeof document !== "undefined") {
  document.addEventListener("command", (e) => { if (e.command === "--copy" && e.source && e.target) runCopy(e.source, e.target); });
  if (typeof HTMLButtonElement !== "undefined" && !("commandForElement" in HTMLButtonElement.prototype)) {
    document.addEventListener("click", (e) => {
      const btn = e.target?.closest?.('button[command="--copy"][commandfor]');
      const t = btn && document.getElementById(btn.getAttribute("commandfor"));
      if (btn && t) runCopy(btn, t);
    });
  }
}

// Listening <audio>, MediaSession, <dialog>, pagehide keepalive, and chunked upload I/O
const flushKeepalive = (st) => {
  const kaRaw = st.el?.getAttribute("data-listen-keepalive"), tok = st.el?.getAttribute("data-listen-token"), a = st.listen.audio;
  if (!kaRaw || !tok || !a || st.listen.pendingSeek > 0.5) return;
  try {
    const ka = JSON.parse(kaRaw);
    const pos = Number.isFinite(a.currentTime) ? Math.max(0, a.currentTime) : ka.position_secs || 0;
    const dur = Number.isFinite(a.duration) && a.duration > 0 ? a.duration : ka.duration_secs || 0;
    if (pos <= 0 && !a.ended) return;
    fetch("/remote/api/listen/progress", {
      method: "POST", keepalive: true,
      headers: { "Content-Type": "application/json", "X-Lark-Remote-Token": tok },
      body: JSON.stringify({ media_key: ka.media_key, file_index: ka.file_index || 0, position_secs: pos, duration_secs: dur, finished: false }),
    }).catch(() => {});
  } catch {}
};
const syncPos = (st) => {
  const a = st.listen.audio;
  if (!navigator.mediaSession?.setPositionState || !a || !Number.isFinite(a.duration) || a.duration <= 0) return;
  try { navigator.mediaSession.setPositionState({ duration: a.duration, playbackRate: a.playbackRate || 1, position: Math.min(a.duration, Math.max(0, a.currentTime || 0)) }); } catch {}
};
const setMediaMeta = (st, lines) => {
  if (!navigator.mediaSession) return;
  const a = st.listen.audio;
  try {
    if (typeof MediaMetadata !== "undefined") {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: lines[0] || "Lark Listening", artist: lines[1] || "Lark Household",
        artwork: lines[2] ? [{ src: lines[2], sizes: "512x512" }] : [],
      });
    }
    navigator.mediaSession.setActionHandler("play", () => a?.play().catch(() => {}));
    navigator.mediaSession.setActionHandler("pause", () => a?.pause());
    navigator.mediaSession.setActionHandler("seekbackward", (d) => { if (a) a.currentTime = Math.max(0, (a.currentTime || 0) - (d?.seekOffset || 15)); });
    navigator.mediaSession.setActionHandler("seekforward", (d) => { if (a) a.currentTime = Math.min(Number.isFinite(a.duration) ? a.duration : Infinity, (a.currentTime || 0) + (d?.seekOffset || 30)); });
    navigator.mediaSession.setActionHandler("seekto", (d) => { if (a && typeof d?.seekTime === "number") a.currentTime = Math.max(0, d.seekTime); });
    navigator.mediaSession.setActionHandler("previoustrack", () => st.ctx?.push("listen-prev", ""));
    navigator.mediaSession.setActionHandler("nexttrack", () => st.ctx?.push("listen-next", ""));
  } catch {}
};
const ensureDialog = (st) => {
  const dlg = document.getElementById("listen-player-dialog");
  if (!dlg || st.listen.dialog === dlg) return dlg;
  st.listen.dialog = dlg;
  const opts = st.listen.abort ? { signal: st.listen.abort.signal } : undefined;
  dlg.addEventListener("close", () => st.ctx?.push("listen-sheet-closed", ""), opts);
  if (!("closedBy" in HTMLDialogElement.prototype)) {
    dlg.addEventListener("click", (ev) => {
      if (ev.target !== dlg) return;
      const r = dlg.getBoundingClientRect();
      if (ev.clientY < r.top || ev.clientY > r.bottom || ev.clientX < r.left || ev.clientX > r.right) dlg.close();
    }, opts);
  }
  return dlg;
};
const uploadFiles = async (st, files) => {
  const tok = st.el?.getAttribute("data-listen-token") || "";
  if (!files?.length || !tok) return;
  const title = document.getElementById("listen-upload-title")?.value?.trim() || "";
  const author = document.getElementById("listen-upload-author")?.value?.trim() || "";
  const CHUNK = 2 * 1024 * 1024, total = files.reduce((n, f) => n + (f.size || 0), 0);
  let sent = 0;
  try {
    for (const file of files) {
      let off = 0, sz = file.size || 0;
      do {
        const end = Math.min(sz, off + CHUNK);
        const qs = new URLSearchParams({ title, author, filename: file.name, offset: String(off), final: end >= sz ? "1" : "0" });
        const r = await fetch("/remote/api/listen/upload?" + qs, {
          method: "POST", headers: { "Content-Type": "application/octet-stream", "X-Lark-Remote-Token": tok }, body: file.slice(off, end),
        });
        if (!r.ok) { const j = await r.json().catch(() => null); return st.ctx?.push("listen-upload-error", j?.error || "Upload failed (HTTP " + r.status + ")"); }
        sent += end - off; off = end;
        const pct = total > 0 ? Math.min(100, Math.round((sent / total) * 100)) : 100;
        st.ctx?.push("listen-upload-progress", pct + "\tUploading " + file.name + " (" + pct + "%)");
      } while (off < sz);
    }
    st.ctx?.push("listen-upload-done", "Uploaded " + files.length + " file(s) to local library.");
  } catch (err) { st.ctx?.push("listen-upload-error", "Upload error: " + (err?.message || err)); }
};
const ensureAudio = (st) => {
  if (typeof document === "undefined") return null;
  let a = document.getElementById("listen-audio");
  if (!a) { a = document.createElement("audio"); a.id = "listen-audio"; a.preload = "metadata"; a.hidden = true; document.body.appendChild(a); }
  if (st.listen.audio === a) return a;
  st.listen.abort?.abort();
  st.listen.abort = typeof AbortController !== "undefined" ? new AbortController() : null;
  st.listen.audio = a;
  const opts = st.listen.abort ? { signal: st.listen.abort.signal } : undefined;
  const pushTime = (force) => {
    const pos = Number.isFinite(a.currentTime) ? Math.max(0, a.currentTime) : 0;
    const dur = Number.isFinite(a.duration) && a.duration > 0 ? a.duration : 0;
    const s = Math.floor(pos), d = Math.floor(dur);
    if (!force && s === st.listen.lastSec && d === st.listen.lastDur) return;
    st.listen.lastSec = s; st.listen.lastDur = d;
    st.ctx?.push("listen-time", pos + "\t" + dur);
    syncPos(st);
  };
  const onReady = () => {
    if (st.listen.pendingSeek > 0.5 && a.readyState >= 1) {
      const dur = Number.isFinite(a.duration) && a.duration > 0 ? a.duration : Infinity;
      try { a.currentTime = Math.min(st.listen.pendingSeek, Math.max(0, dur - 1)); } catch {}
      st.listen.pendingSeek = 0;
    }
    pushTime(true);
    if (!st.listen.initSeek) { st.listen.initSeek = true; a.play()?.catch(() => st.ctx?.push("listen-autoplay-blocked", "")); }
  };
  a.addEventListener("loadedmetadata", onReady, opts);
  a.addEventListener("canplay", onReady, opts);
  a.addEventListener("play", () => { st.ctx?.push("listen-state", "playing"); syncPos(st); }, opts);
  a.addEventListener("pause", () => { pushTime(true); st.ctx?.push("listen-state", "paused"); }, opts);
  a.addEventListener("timeupdate", () => pushTime(false), opts);
  a.addEventListener("seeked", () => pushTime(true), opts);
  a.addEventListener("ended", () => { const dur = Number.isFinite(a.duration) && a.duration > 0 ? a.duration : 0; st.ctx?.push("listen-ended", (a.currentTime || dur) + "\t" + dur); }, opts);
  a.addEventListener("error", () => st.ctx?.push("listen-error", String(a.error?.code || "")), opts);
  document.addEventListener("change", (ev) => { if (ev.target?.id === "listen-upload-input" && ev.target.files?.length) { uploadFiles(st, Array.from(ev.target.files)); ev.target.value = ""; } }, opts);
  document.addEventListener("dragover", (ev) => { const dz = ev.target?.closest?.("#listen-dropzone"); if (dz) { ev.preventDefault(); dz.classList.add("is-dragover"); } }, opts);
  document.addEventListener("dragleave", (ev) => ev.target?.closest?.("#listen-dropzone")?.classList.remove("is-dragover"), opts);
  document.addEventListener("drop", (ev) => {
    const dz = ev.target?.closest?.("#listen-dropzone");
    if (!dz) return;
    ev.preventDefault(); dz.classList.remove("is-dragover");
    if (ev.dataTransfer?.files?.length) uploadFiles(st, Array.from(ev.dataTransfer.files));
  }, opts);
  return a;
};

export default {
  mounted(el, ctx) {
    const st = {
      el, ctx, es: null, audioCtx: null, workletLoaded: false, recording: false, speaking: false,
      micStream: null, micSource: null, micAnalyser: null, micProc: null, workletChunks: [],
      speakerSource: null, speakerGain: null, speakerAnalyser: null, speakToken: 0, vuTimer: null, vuAnalyser: null,
      listen: { audio: null, dialog: null, abort: null, pendingSeek: 0, initSeek: false, lastSec: -1, lastDur: -1, onHide: null, onVis: null },
    };
    states.set(el, st); ensureAudio(st);
    st.listen.onHide = () => flushKeepalive(st);
    st.listen.onVis = () => { if (document.visibilityState === "hidden") flushKeepalive(st); };
    window?.addEventListener("pagehide", st.listen.onHide);
    document?.addEventListener("visibilitychange", st.listen.onVis);
    const pushUi = (raw) => {
      if (!raw) return;
      try { const s = JSON.parse(raw)?.stations || {}; ctx.push("ui_states", Object.keys(s).map((k) => k + "\t" + s[k]).join("\n")); } catch {}
    };
    const sseUrl = el.getAttribute("data-sse-url");
    if (typeof window !== "undefined" && window.__larkP2p?.subscribe) {
      st.unsubP2p = window.__larkP2p.subscribe((raw) => raw && ctx.push("state", raw), pushUi);
    } else if (sseUrl && typeof EventSource !== "undefined") {
      try {
        const es = (st.es = new EventSource(sseUrl));
        es.addEventListener("state", (ev) => ev.data && ctx.push("state", ev.data));
        es.addEventListener("ui_state", (ev) => pushUi(ev.data));
      } catch {}
    }
  },
  onPort(el, data, ctx) {
    const st = states.get(el);
    if (!st) return;
    st.ctx = ctx;
    const lines = String(data || "").split("\n"), cmd = lines.shift() || "", a = st.listen.audio || ensureAudio(st);
    if (cmd === "mic-start") startMic(st);
    else if (cmd === "mic-stop") finishMic(st);
    else if (cmd === "mic-cancel") { st.workletChunks = []; stopMic(st); }
    else if (cmd === "stop-speak") stopPlayback(st);
    else if (cmd === "speak") speak(st, lines);
    else if (cmd === "listen-load" && a && lines[0]) {
      st.listen.pendingSeek = Number(lines[1] || "0") || 0;
      st.listen.initSeek = false; st.listen.lastSec = -1; st.listen.lastDur = -1;
      a.playbackRate = Math.min(3, Math.max(0.5, Number(lines[2] || "1") || 1));
      a.volume = 1; a.src = lines[0]; a.load();
    } else if (cmd === "listen-meta") setMediaMeta(st, lines);
    else if (cmd === "listen-toggle" && a) { if (a.paused) a.play().catch(() => {}); else a.pause(); }
    else if (cmd === "listen-pause" && a && !a.paused) { try { a.pause(); } catch {} }
    else if (cmd === "listen-seek" && a) { try { a.currentTime = Math.max(0, Number(lines[0] || "0") || 0); } catch {} }
    else if (cmd === "listen-skip" && a) { try { a.currentTime = Math.min(Number.isFinite(a.duration) ? a.duration : Infinity, Math.max(0, (a.currentTime || 0) + (Number(lines[0] || "0") || 0))); } catch {} }
    else if (cmd === "listen-rate" && a) { a.playbackRate = Math.min(3, Math.max(0.5, Number(lines[0] || "1") || 1)); syncPos(st); }
    else if (cmd === "listen-vol" && a) { a.volume = Math.min(1, Math.max(0, Number(lines[0] || "1") || 0)); }
    else if (cmd === "listen-dialog") { const dlg = ensureDialog(st); if (dlg) { try { if (lines[0] === "1") { if (!dlg.open) dlg.showModal(); } else if (dlg.open) dlg.close(); } catch {} } }
    else if (cmd === "listen-clear" && a) { a.volume = 1; }
  },
  destroyed(el) {
    const st = states.get(el);
    if (!st) return;
    states.delete(el);
    window?.removeEventListener("pagehide", st.listen.onHide);
    document?.removeEventListener("visibilitychange", st.listen.onVis);
    try { st.listen.abort?.abort(); } catch {}
    try { st.unsubP2p?.(); } catch {}
    try { st.es?.close(); } catch {}
    stopMic(st); stopPlayback(st); stopVU(st);
  },
};
