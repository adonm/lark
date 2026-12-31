// Lark /remote blood-web client hook: SSE event bridge, AudioWorklet mic capture,
// VU meter taps, WebAudio TTS playback, HTMLAudioElement listen bridge, clipboard & focusgroup.
const states = new WeakMap();

function b64FromBytes(bytes) {
  let out = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    out += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
  }
  return btoa(out);
}

function concatChunks(chunks) {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

function resampleTo16kS16(chunks, srcRate) {
  let total = 0;
  for (const c of chunks) total += c.length;
  const mono = new Float32Array(total);
  let off = 0;
  for (const c of chunks) {
    mono.set(c, off);
    off += c.length;
  }
  const alpha = Math.exp((-2 * Math.PI * 75) / srcRate);
  let prevX = 0, prevY = 0;
  for (let n = 0; n < mono.length; n++) {
    const x = mono[n];
    const y = alpha * (prevY + x - prevX);
    prevX = x;
    prevY = y;
    mono[n] = y;
  }
  const ratio = srcRate / 16000;
  const outLen = Math.max(1, Math.floor(mono.length / ratio));
  const out = new Int16Array(outLen);
  for (let k = 0; k < outLen; k++) {
    const start = k * ratio;
    const end = Math.min(mono.length, (k + 1) * ratio);
    const i0 = Math.floor(start);
    const i1 = Math.min(mono.length - 1, Math.floor(end));
    let sum = 0, wSum = 0;
    for (let m = i0; m <= i1; m++) {
      const lo = Math.max(start, m);
      const hi = Math.min(end, m + 1);
      const w = hi - lo;
      if (w > 0) {
        sum += mono[m] * w;
        wSum += w;
      }
    }
    let s = wSum > 0 ? sum / wSum : 0;
    s = Math.max(-1, Math.min(1, s));
    out[k] = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
  }
  return new Uint8Array(out.buffer);
}

function ensureCtx(st) {
  if (st.audioCtx) return st.audioCtx;
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return null;
  st.audioCtx = new AC();
  return st.audioCtx;
}

function stopVU(st) {
  if (st.vuTimer) {
    clearInterval(st.vuTimer);
    st.vuTimer = null;
  }
  st.vuAnalyser = null;
}

function startVU(st, analyser) {
  stopVU(st);
  if (!analyser) return;
  st.vuAnalyser = analyser;
  const freq = new Uint8Array(64);
  st.vuTimer = setInterval(() => {
    const ctx = st.ctx;
    if (!ctx || !st.vuAnalyser) return;
    try {
      st.vuAnalyser.getByteFrequencyData(freq);
      const bars = [];
      for (let b = 0; b < 12; b++) {
        const idx = 1 + b * 2;
        const v = Math.max(freq[idx] || 0, freq[idx + 1] || 0);
        bars.push(Math.min(255, Math.round(v * 1.15)));
      }
      ctx.push("vu", bars.join(","));
    } catch {}
  }, 50);
}

function stopMic(st) {
  if (st.micProc) {
    try { st.micProc.disconnect(); } catch {}
    st.micProc = null;
  }
  if (st.micSource) {
    try { st.micSource.disconnect(); } catch {}
    st.micSource = null;
  }
  if (st.micAnalyser) {
    try { st.micAnalyser.disconnect(); } catch {}
    st.micAnalyser = null;
  }
  if (st.micStream) {
    try { st.micStream.getTracks().forEach((t) => t.stop()); } catch {}
    st.micStream = null;
  }
  st.recording = false;
  if (!st.speaking) stopVU(st);
}

function stopPlayback(st) {
  st.speakToken++;
  if (st.speakerSource) {
    try { st.speakerSource.stop(); } catch {}
    st.speakerSource = null;
  }
  if (st.speakerGain) {
    try { st.speakerGain.disconnect(); } catch {}
    st.speakerGain = null;
  }
  if (st.speakerAnalyser) {
    try { st.speakerAnalyser.disconnect(); } catch {}
    st.speakerAnalyser = null;
  }
  st.speaking = false;
  if (!st.recording) stopVU(st);
}

function startMic(st) {
  if (st.recording) return;
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    st.ctx.push("error", "Microphone capture requires HTTPS or localhost.");
    return;
  }
  const audioCtx = ensureCtx(st);
  if (!audioCtx) {
    st.ctx.push("error", "Web Audio is unavailable.");
    return;
  }
  if (audioCtx.state === "suspended") audioCtx.resume().catch(() => {});
  st.recording = true;
  st.micChunks = [];
  st.workletChunks = [];
  st.useWorklet = false;
  const workletUrl = st.el.getAttribute("data-worklet-url") || "/remote/voice-worklet.js";
  const workletReady = (audioCtx.audioWorklet && !st.workletLoaded)
    ? audioCtx.audioWorklet.addModule(workletUrl).then(() => { st.workletLoaded = true; return true; }).catch(() => false)
    : Promise.resolve(!!st.workletLoaded);
  Promise.all([
    workletReady,
    navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: true, channelCount: 1 },
    }),
  ]).then(([hasWorklet, stream]) => {
    if (!st.recording) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    st.micStream = stream;
    st.micSampleRate = audioCtx.sampleRate || 48000;
    st.micSource = audioCtx.createMediaStreamSource(stream);
    st.micAnalyser = audioCtx.createAnalyser();
    st.micAnalyser.fftSize = 128;
    if (hasWorklet && typeof AudioWorkletNode !== "undefined") {
      st.useWorklet = true;
      st.micProc = new AudioWorkletNode(audioCtx, "lark-voice-capture");
      st.micProc.port.onmessage = (ev) => {
        if (!st.recording || !ev.data) return;
        if (ev.data.type === "pcm" && ev.data.samples) {
          st.workletChunks.push(new Uint8Array(ev.data.samples));
        } else if (ev.data.type === "speech_end") {
          finishMic(st);
        }
      };
      st.micSource.connect(st.micAnalyser);
      st.micAnalyser.connect(st.micProc);
      try { st.micProc.connect(audioCtx.destination); } catch {}
    } else {
      st.micProc = audioCtx.createScriptProcessor(4096, 1, 1);
      st.micProc.onaudioprocess = (e) => {
        if (!st.recording) return;
        const ch = e.inputBuffer.getChannelData(0);
        st.micChunks.push(new Float32Array(ch));
        if (st.micChunks.length * 4096 / st.micSampleRate >= 20) finishMic(st);
      };
      st.micSource.connect(st.micAnalyser);
      st.micAnalyser.connect(st.micProc);
      st.micProc.connect(audioCtx.destination);
    }
    startVU(st, st.micAnalyser);
  }).catch(() => {
    stopMic(st);
    st.ctx.push("error", "Microphone permission denied or unavailable.");
  });
}

function finishMic(st) {
  if (!st.recording) return;
  let pcm;
  if (st.useWorklet && st.workletChunks.length) {
    pcm = concatChunks(st.workletChunks);
  } else if (st.micChunks.length) {
    pcm = resampleTo16kS16(st.micChunks, st.micSampleRate || 48000);
  } else {
    pcm = new Uint8Array(0);
  }
  st.micChunks = [];
  st.workletChunks = [];
  stopMic(st);
  if (!pcm.length) {
    st.ctx.push("error", "Didn't catch any audio.");
    return;
  }
  st.ctx.push("pcm", b64FromBytes(pcm));
}

function speak(st, chunks) {
  stopPlayback(st);
  const list = chunks.filter((c) => c && c.length);
  if (!list.length) {
    st.ctx.push("speak-done", "");
    return;
  }
  const audioCtx = ensureCtx(st);
  if (!audioCtx) {
    st.ctx.push("error", "Web Audio is unavailable.");
    return;
  }
  if (audioCtx.state === "suspended") audioCtx.resume().catch(() => {});
  st.speaking = true;
  const token = ++st.speakToken;
  const analyser = audioCtx.createAnalyser();
  analyser.fftSize = 128;
  st.speakerAnalyser = analyser;
  let idx = 0;
  const next = () => {
    if (st.speakToken !== token) return;
    if (idx >= list.length) {
      st.speaking = false;
      st.speakerSource = null;
      st.speakerGain = null;
      st.speakerAnalyser = null;
      if (!st.recording) stopVU(st);
      st.ctx.push("speak-done", "");
      return;
    }
    const raw = atob(list[idx++]);
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    audioCtx.decodeAudioData(copy).then((decoded) => {
      if (st.speakToken !== token) return;
      const gain = audioCtx.createGain();
      gain.gain.value = 1;
      const src = audioCtx.createBufferSource();
      src.buffer = decoded;
      src.connect(gain);
      gain.connect(analyser);
      analyser.connect(audioCtx.destination);
      st.speakerSource = src;
      st.speakerGain = gain;
      src.onended = next;
      startVU(st, analyser);
      src.start(0);
    }).catch(next);
  };
  next();
}

// Accessible copy-button handler (modern-web-guidance: copy-button) using
// Invoker Commands (`command="--copy" commandfor="..."`) with feature-detected
// fallback for browsers without native command events.
const copyTimers = new WeakMap();

function reportCopy(button, ok) {
  const tip = button.nextElementSibling;
  clearTimeout(copyTimers.get(button));
  button.removeAttribute("data-copied");
  button.removeAttribute("data-failed");
  const msg = ok ? "Copied" : "Copy failed";
  if (tip) tip.textContent = "";
  void button.offsetWidth;
  button.setAttribute(ok ? "data-copied" : "data-failed", "");
  requestAnimationFrame(() => {
    if (tip) tip.textContent = msg;
  });
  copyTimers.set(
    button,
    setTimeout(() => {
      button.removeAttribute("data-copied");
      button.removeAttribute("data-failed");
      if (tip) tip.textContent = "";
    }, 2000)
  );
}

async function runCopyCommand(button, target) {
  if (!button || !target) return;
  const text = target.matches("input, textarea")
    ? target.value
    : (target.innerText || target.textContent || "").trim();
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    reportCopy(button, true);
  } catch {
    reportCopy(button, false);
  }
}

if (typeof document !== "undefined") {
  // `command` events do not bubble: capture on document.
  document.addEventListener(
    "command",
    (event) => {
      if (event.command === "--copy") {
        runCopyCommand(event.source, event.target);
      }
    },
    true
  );
  // Fallback for browsers without Invoker Commands (`commandfor`).
  if (typeof HTMLButtonElement !== "undefined" && !("command" in HTMLButtonElement.prototype)) {
    document.addEventListener("click", (event) => {
      const btn = event.target?.closest?.('button[command="--copy"][commandfor]');
      if (!btn) return;
      const target = document.getElementById(btn.getAttribute("commandfor") || "");
      runCopyCommand(btn, target);
    });
  }
  // Fallback truncation flag for browsers without container style queries or scroll(self inline).
  const markTruncated = (event) => {
    const el = event.target?.matches?.(".yt-row-title") ? event.target : null;
    if (el) el.classList.toggle("truncated", el.scrollWidth > el.clientWidth);
  };
  document.addEventListener("pointerenter", markTruncated, true);
  document.addEventListener("focusin", markTruncated, true);

  // Roving arrow-key navigation fallback for tablists and toolbars where native `focusgroup` is unavailable.
  if (typeof HTMLElement !== "undefined" && !("focusGroup" in HTMLElement.prototype)) {
    document.addEventListener("keydown", (event) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight" && event.key !== "Home" && event.key !== "End") {
        return;
      }
      const group = event.target?.closest?.('[role="tablist"], [role="toolbar"]');
      if (!group) return;
      const items = Array.from(group.querySelectorAll('button:not(:disabled), [role="tab"]:not(:disabled)'));
      const cur = items.indexOf(event.target);
      if (cur < 0 || items.length < 2) return;
      event.preventDefault();
      let next = cur;
      if (event.key === "ArrowRight") next = (cur + 1) % items.length;
      else if (event.key === "ArrowLeft") next = (cur - 1 + items.length) % items.length;
      else if (event.key === "Home") next = 0;
      else if (event.key === "End") next = items.length - 1;
      items[next].focus();
      if (group.getAttribute("role") === "tablist") items[next].click();
    });
  }
}

// ---- HTMLAudioElement hardware bridge for lark_wasm Listen player -----------
function listenToken(el) {
  const tok = el && el.getAttribute("data-listen-token");
  if (tok) return tok;
  const card = typeof document !== "undefined"
    ? (document.getElementById("media-listen-card") || document.querySelector(".media-listen-card"))
    : null;
  return card ? (card.getAttribute("data-listen-token") || "") : "";
}

function listenAudioTimes(audio, meta) {
  const pos = audio && Number.isFinite(audio.currentTime) ? Math.max(0, audio.currentTime) : 0;
  const rawDur = audio && Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0;
  return [pos, rawDur > 0 ? rawDur : (meta && meta.durationSecs > 0 ? meta.durationSecs : 0)];
}

function flushListenKeepalive(st) {
  const ls = st.listen;
  if (!ls.meta || !ls.meta.mediaKey || !ls.audio || ls.finished || ls.switching) return;
  // Never overwrite a saved bookmark with 0 before the initial resume seek succeeds.
  if (ls.pendingSeek > 0.5) return;
  const [pos, dur] = listenAudioTimes(ls.audio, ls.meta);
  try {
    void fetch("/remote/api/listen/progress", {
      method: "POST",
      keepalive: true,
      headers: { "X-Lark-Remote-Token": listenToken(st.el), "Content-Type": "application/json" },
      body: JSON.stringify({
        media_key: ls.meta.mediaKey,
        file_index: ls.meta.fileIndex,
        position_secs: pos,
        duration_secs: dur,
        finished: false,
      }),
    }).catch(() => {});
  } catch {}
}

function applyPendingSeek(audio, ls) {
  if (!(ls.pendingSeek > 0.5)) return true;
  const dur = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0;
  const target = dur > 0 ? Math.min(ls.pendingSeek, Math.max(0, dur - 0.25)) : ls.pendingSeek;
  if (audio.seekable && audio.seekable.length > 0) {
    const end = audio.seekable.end(audio.seekable.length - 1);
    if (end > 0 && end < target && dur === 0) return false;
  }
  try {
    ls.initSeek = true;
    audio.currentTime = target;
    if (Math.abs(audio.currentTime - target) < 2.0 || audio.currentTime > 0.5) {
      ls.pendingSeek = 0;
      return true;
    }
  } catch {}
  return false;
}

function ensureListenAudio(st) {
  if (typeof document === "undefined") return null;
  const ls = st.listen;
  const audio = document.getElementById("listen-audio");
  if (!audio || ls.audio === audio) return audio;
  if (ls.abort) { try { ls.abort.abort(); } catch {} }
  const ctl = new AbortController();
  ls.abort = ctl;
  ls.audio = audio;
  const opts = { signal: ctl.signal };
  const push = (ev) => {
    if (!st.ctx) return;
    const [pos, dur] = listenAudioTimes(audio, ls.meta);
    st.ctx.push(ev, pos + "\t" + dur);
  };

  audio.addEventListener("loadedmetadata", () => {
    ls.switching = false;
    applyPendingSeek(audio, ls);
    const [pos, dur] = listenAudioTimes(audio, ls.meta);
    ls.lastSec = Math.floor(pos);
    ls.lastDur = Math.floor(dur);
    if (st.ctx) st.ctx.push("listen-time", pos + "\t" + dur);
    const p = audio.play ? audio.play() : null;
    if (p && typeof p.catch === "function") {
      p.catch(() => { if (st.ctx) st.ctx.push("listen-autoplay-blocked", ""); });
    }
  }, opts);

  audio.addEventListener("canplay", () => {
    if (ls.pendingSeek > 0.5) {
      applyPendingSeek(audio, ls);
    }
  }, opts);

  audio.addEventListener("timeupdate", () => {
    if (!st.ctx || ls.switching) return;
    if (ls.pendingSeek > 0.5) {
      applyPendingSeek(audio, ls);
      return;
    }
    const [pos, dur] = listenAudioTimes(audio, ls.meta);
    const sec = Math.floor(pos), dSec = Math.floor(dur);
    if (sec !== ls.lastSec || dSec !== ls.lastDur) {
      ls.lastSec = sec;
      ls.lastDur = dSec;
      st.ctx.push("listen-time", pos + "\t" + dur);
    }
    const now = Date.now();
    if (!audio.paused && now - ls.lastReportMs > 5000) {
      ls.lastReportMs = now;
      st.ctx.push("listen-checkpoint", pos + "\t" + dur);
    }
  }, opts);

  audio.addEventListener("pause", () => {
    if (ls.switching || ls.finished || ls.pendingSeek > 0.5) return;
    if (!audio.ended && ls.meta) push("listen-checkpoint");
  }, opts);

  audio.addEventListener("seeked", () => {
    if (ls.switching) return;
    if (ls.initSeek) { ls.initSeek = false; return; }
    if (!audio.ended && ls.meta && ls.pendingSeek <= 0.5) push("listen-checkpoint");
  }, opts);

  audio.addEventListener("ended", () => {
    if (ls.switching) return;
    push("listen-ended");
  }, opts);
  audio.addEventListener("error", () => {
    if (ls.switching || !st.ctx) return;
    const code = audio.error ? audio.error.code : 0;
    const detail = code === 2 ? "network error" : code === 3 ? "decode error" : code === 4 ? "unsupported format or unreachable URL" : "playback failed";
    st.ctx.push("listen-error", detail);
  }, opts);
  return audio;
}

function loadListenAudio(st, lines) {
  const url = lines[0] || "";
  const audio = ensureListenAudio(st);
  if (!audio || !url) return;
  const ls = st.listen;
  // Save old track progress BEFORE swapping metadata, then suppress pause event from src swap.
  if (ls.meta && ls.meta.mediaKey && !ls.finished && !audio.paused && ls.pendingSeek <= 0.5) {
    flushListenKeepalive(st);
  }
  ls.switching = true;
  try { audio.pause(); } catch {}
  ls.meta = {
    mediaKey: lines[2] || "",
    fileIndex: Math.max(0, parseInt(lines[3] || "0", 10) || 0),
    durationSecs: Number(lines[4] || "0") || 0,
  };
  ls.pendingSeek = Number(lines[1] || "0") || 0;
  ls.initSeek = false;
  ls.finished = false;
  ls.lastReportMs = 0;
  ls.lastSec = -1;
  ls.lastDur = -1;
  audio.src = url;
  audio.load();
}

export default {
  mounted(el, ctx) {
    const st = {
      el, ctx, es: null, audioCtx: null, workletLoaded: false,
      recording: false, speaking: false,
      micStream: null, micSource: null, micAnalyser: null, micProc: null,
      micChunks: [], workletChunks: [], useWorklet: false, micSampleRate: 48000,
      speakerSource: null, speakerGain: null, speakerAnalyser: null, speakToken: 0,
      vuTimer: null, vuAnalyser: null,
      listen: {
        audio: null, abort: null, meta: null, pendingSeek: 0, initSeek: false,
        switching: false, finished: false, lastReportMs: 0, lastSec: -1, lastDur: -1,
        onPageHide: null, onVisChange: null,
      },
    };
    states.set(el, st);
    ensureListenAudio(st);
    if (typeof window !== "undefined") {
      st.listen.onPageHide = () => { flushListenKeepalive(st); };
      window.addEventListener("pagehide", st.listen.onPageHide);
    }
    if (typeof document !== "undefined") {
      st.listen.onVisChange = () => { if (document.visibilityState === "hidden") flushListenKeepalive(st); };
      document.addEventListener("visibilitychange", st.listen.onVisChange);
    }
    const sseUrl = el.getAttribute("data-sse-url");
    if (sseUrl && typeof EventSource !== "undefined") {
      try {
        const es = new EventSource(sseUrl);
        st.es = es;
        es.addEventListener("state", (ev) => { if (ev.data) ctx.push("state", ev.data); });
        es.addEventListener("ui_state", (ev) => {
          if (!ev.data) return;
          try {
            const obj = JSON.parse(ev.data);
            const stations = (obj && obj.stations) || {};
            ctx.push("ui_states", Object.keys(stations).map((k) => k + "\t" + stations[k]).join("\n"));
          } catch {}
        });
      } catch {}
    }
  },
  onPort(el, data, ctx) {
    const st = states.get(el);
    if (!st) return;
    st.ctx = ctx;
    const lines = String(data || "").split("\n");
    const cmd = lines.shift() || "";
    if (cmd === "mic-start") startMic(st);
    else if (cmd === "mic-stop") finishMic(st);
    else if (cmd === "mic-cancel") { st.micChunks = []; st.workletChunks = []; stopMic(st); }
    else if (cmd === "stop-speak") stopPlayback(st);
    else if (cmd === "speak") speak(st, lines);
    else if (cmd === "listen-load") loadListenAudio(st, lines);
    else if (cmd === "listen-pause") {
      if (st.listen.audio && !st.listen.audio.paused) {
        try { st.listen.audio.pause(); } catch {}
      }
    }
    else if (cmd === "listen-clear") { st.listen.finished = true; st.listen.meta = null; }
  },
  destroyed(el) {
    const st = states.get(el);
    if (!st) return;
    states.delete(el);
    if (st.listen.onPageHide && typeof window !== "undefined") {
      window.removeEventListener("pagehide", st.listen.onPageHide);
    }
    if (st.listen.onVisChange && typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", st.listen.onVisChange);
    }
    if (st.listen.abort) { try { st.listen.abort.abort(); } catch {} }
    if (st.es) { try { st.es.close(); } catch {} }
    stopMic(st);
    stopPlayback(st);
    stopVU(st);
    if (st.audioCtx) { try { st.audioCtx.close(); } catch {} }
  },
};
