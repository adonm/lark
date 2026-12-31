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
  if (!ls || !ls.audio || !ls.meta || !ls.meta.mediaKey || ls.finished) return;
  if (ls.pendingSeek > 0.5) return;
  const pos = ls.audio.currentTime || 0;
  const dur = Number.isFinite(ls.audio.duration) && ls.audio.duration > 0 ? ls.audio.duration : ls.meta.durationSecs || 0;
  if (pos <= 0 && !ls.audio.ended) return;
  const token = st.el ? (st.el.getAttribute("data-listen-token") || "") : "";
  if (!token) return;
  try {
    fetch("/remote/api/listen/progress", {
      method: "POST",
      keepalive: true,
      headers: {
        "Content-Type": "application/json",
        "X-Lark-Remote-Token": token,
      },
      body: JSON.stringify({
        media_key: ls.meta.mediaKey,
        file_index: ls.meta.fileIndex || 0,
        position_secs: pos,
        duration_secs: dur,
        finished: false,
      }),
    }).catch(() => {});
  } catch {}
}

function updateMediaSession(st) {
  if (typeof navigator === "undefined" || !("mediaSession" in navigator)) return;
  const ls = st.listen;
  const audio = ls.audio;
  if (!ls.meta) return;
  try {
    const artwork = ls.meta.artwork ? [{ src: ls.meta.artwork, sizes: "512x512" }] : [];
    if (typeof MediaMetadata !== "undefined") {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: ls.meta.title || "Lark Listening",
        artist: ls.meta.author || "Lark Household",
        artwork,
      });
    }
    navigator.mediaSession.setActionHandler("play", () => { if (audio) audio.play().catch(() => {}); });
    navigator.mediaSession.setActionHandler("pause", () => { if (audio) audio.pause(); });
    navigator.mediaSession.setActionHandler("seekbackward", (d) => {
      if (audio) audio.currentTime = Math.max(0, (audio.currentTime || 0) - ((d && d.seekOffset) || 15));
    });
    navigator.mediaSession.setActionHandler("seekforward", (d) => {
      if (audio) {
        const dur = Number.isFinite(audio.duration) ? audio.duration : Infinity;
        audio.currentTime = Math.min(dur, (audio.currentTime || 0) + ((d && d.seekOffset) || 30));
      }
    });
    navigator.mediaSession.setActionHandler("seekto", (d) => {
      if (audio && d && typeof d.seekTime === "number") audio.currentTime = Math.max(0, d.seekTime);
    });
    navigator.mediaSession.setActionHandler("previoustrack", () => {
      if (st.ctx) st.ctx.push("listen-prev", "");
    });
    navigator.mediaSession.setActionHandler("nexttrack", () => {
      if (st.ctx) st.ctx.push("listen-next", "");
    });
  } catch {}
}

function syncMediaPosition(st) {
  if (typeof navigator === "undefined" || !("mediaSession" in navigator)) return;
  const audio = st.listen && st.listen.audio;
  if (!audio || !Number.isFinite(audio.duration) || audio.duration <= 0) return;
  try {
    if (typeof navigator.mediaSession.setPositionState === "function") {
      navigator.mediaSession.setPositionState({
        duration: audio.duration,
        playbackRate: audio.playbackRate || 1,
        position: Math.min(audio.duration, Math.max(0, audio.currentTime || 0)),
      });
    }
  } catch {}
}

function clearSleepTimer(st) {
  const ls = st.listen;
  if (ls.sleepTimer) {
    clearInterval(ls.sleepTimer);
    ls.sleepTimer = null;
  }
  ls.sleepUntilMs = 0;
  if (ls.audio) ls.audio.volume = 1;
}

function setSleepTimer(st, mins) {
  clearSleepTimer(st);
  const ls = st.listen;
  if (!mins || mins <= 0 || mins >= 999) {
    if (st.ctx) st.ctx.push("listen-sleep-tick", "0");
    return;
  }
  ls.sleepUntilMs = Date.now() + mins * 60 * 1000;
  ls.sleepTimer = setInterval(() => {
    const remMs = ls.sleepUntilMs - Date.now();
    const remSec = Math.max(0, Math.ceil(remMs / 1000));
    if (st.ctx) st.ctx.push("listen-sleep-tick", String(remSec));
    if (ls.audio && remMs <= 3000 && remMs > 0) {
      ls.audio.volume = Math.max(0.05, remMs / 3000);
    }
    if (remMs <= 0) {
      clearSleepTimer(st);
      if (ls.audio && !ls.audio.paused) {
        try { ls.audio.pause(); } catch {}
      }
      if (ls.audio) ls.audio.volume = 1;
    }
  }, 1000);
}

function ensureListenDialog(st) {
  const dlg = document.getElementById("listen-player-dialog");
  if (!dlg || st.listen.dialog === dlg) return dlg;
  st.listen.dialog = dlg;
  const sig = st.listen.abort ? st.listen.abort.signal : undefined;
  const opts = sig ? { signal: sig } : undefined;
  dlg.addEventListener("close", () => {
    if (st.ctx) st.ctx.push("listen-sheet-closed", "");
  }, opts);
  // Mandatory fallback for browsers without native <dialog closedby="any"> support (e.g. Safari)
  if (!("closedBy" in HTMLDialogElement.prototype)) {
    dlg.addEventListener("click", (event) => {
      if (event.target !== dlg) return;
      const rect = dlg.getBoundingClientRect();
      const inside =
        rect.top <= event.clientY &&
        event.clientY <= rect.top + rect.height &&
        rect.left <= event.clientX &&
        event.clientX <= rect.left + rect.width;
      if (!inside) dlg.close();
    }, opts);
  }
  return dlg;
}

function openListenDialog(st) {
  const dlg = ensureListenDialog(st);
  if (!dlg) return;
  try {
    if (!dlg.open) dlg.showModal();
  } catch {}
}

function closeListenDialog(st) {
  const dlg = ensureListenDialog(st);
  if (!dlg) return;
  try {
    if (dlg.open) dlg.close();
  } catch {}
}

async function uploadAudiobookFiles(st, files) {
  if (!files || !files.length) return;
  const token = st.el ? (st.el.getAttribute("data-listen-token") || "") : "";
  if (!token) {
    if (st.ctx) st.ctx.push("listen-upload-error", "Missing remote token.");
    return;
  }
  const titleEl = document.getElementById("listen-upload-title");
  const authorEl = document.getElementById("listen-upload-author");
  const title = titleEl ? titleEl.value.trim() : "";
  const author = authorEl ? authorEl.value.trim() : "";
  const CHUNK_SIZE = 2 * 1024 * 1024;
  let totalBytes = 0;
  for (const f of files) totalBytes += f.size || 0;
  let sentBytes = 0;
  try {
    for (let fi = 0; fi < files.length; fi++) {
      const file = files[fi];
      const fsize = file.size || 0;
      let offset = 0;
      do {
        const end = Math.min(fsize, offset + CHUNK_SIZE);
        const slice = file.slice(offset, end);
        const isFinal = end >= fsize;
        const qs = new URLSearchParams({
          title,
          author,
          filename: file.name,
          offset: String(offset),
          final: isFinal ? "1" : "0",
        });
        const resp = await fetch("/remote/api/listen/upload?" + qs.toString(), {
          method: "POST",
          headers: {
            "Content-Type": "application/octet-stream",
            "X-Lark-Remote-Token": token,
          },
          body: slice,
        });
        if (!resp.ok) {
          let msg = "Upload failed (HTTP " + resp.status + ")";
          try {
            const j = await resp.json();
            if (j && j.error) msg = j.error;
          } catch {}
          if (st.ctx) st.ctx.push("listen-upload-error", msg);
          return;
        }
        sentBytes += (end - offset);
        offset = end;
        const pct = totalBytes > 0 ? Math.min(100, Math.round((sentBytes / totalBytes) * 100)) : 100;
        if (st.ctx) st.ctx.push("listen-upload-progress", pct + "\tUploading " + file.name + " (" + pct + "%)");
      } while (offset < fsize);
    }
    if (st.ctx) st.ctx.push("listen-upload-done", "Uploaded " + files.length + " file(s) to local library.");
  } catch (err) {
    if (st.ctx) st.ctx.push("listen-upload-error", "Upload error: " + String(err && err.message ? err.message : err));
  }
}

function wireListenUploadListeners(st) {
  if (typeof document === "undefined") return;
  const sig = st.listen.abort ? st.listen.abort.signal : undefined;
  const opts = sig ? { signal: sig } : undefined;
  document.addEventListener("change", (ev) => {
    const t = ev.target;
    if (t && t.id === "listen-upload-input" && t.files && t.files.length) {
      uploadAudiobookFiles(st, Array.from(t.files));
      t.value = "";
    }
  }, opts);
  document.addEventListener("dragover", (ev) => {
    const dz = ev.target && ev.target.closest ? ev.target.closest("#listen-dropzone") : null;
    if (!dz) return;
    ev.preventDefault();
    dz.classList.add("is-dragover");
  }, opts);
  document.addEventListener("dragleave", (ev) => {
    const dz = ev.target && ev.target.closest ? ev.target.closest("#listen-dropzone") : null;
    if (dz) dz.classList.remove("is-dragover");
  }, opts);
  document.addEventListener("drop", (ev) => {
    const dz = ev.target && ev.target.closest ? ev.target.closest("#listen-dropzone") : null;
    if (!dz) return;
    ev.preventDefault();
    dz.classList.remove("is-dragover");
    if (ev.dataTransfer && ev.dataTransfer.files && ev.dataTransfer.files.length) {
      uploadAudiobookFiles(st, Array.from(ev.dataTransfer.files));
    }
  }, opts);
  document.addEventListener("keydown", (ev) => {
    const audio = st.listen && st.listen.audio;
    if (!audio || !st.listen.meta || !st.listen.meta.mediaKey) return;
    const tag = ev.target && ev.target.tagName ? ev.target.tagName.toLowerCase() : "";
    if (tag === "input" || tag === "textarea" || tag === "select" || (ev.target && ev.target.isContentEditable)) return;
    if (ev.code === "Space" && st.listen.dialog && st.listen.dialog.open) {
      ev.preventDefault();
      if (audio.paused) audio.play().catch(() => {}); else audio.pause();
    } else if (ev.key === "ArrowLeft" && st.listen.dialog && st.listen.dialog.open) {
      ev.preventDefault();
      audio.currentTime = Math.max(0, (audio.currentTime || 0) - 15);
    } else if (ev.key === "ArrowRight" && st.listen.dialog && st.listen.dialog.open) {
      ev.preventDefault();
      const dur = Number.isFinite(audio.duration) ? audio.duration : Infinity;
      audio.currentTime = Math.min(dur, (audio.currentTime || 0) + 30);
    }
  }, opts);
}

function ensureListenAudio(st) {
  const audio = document.getElementById("listen-audio");
  if (!audio) return null;
  if (st.listen.audio === audio) return audio;
  if (st.listen.abort) {
    try { st.listen.abort.abort(); } catch {}
  }
  const ac = new AbortController();
  st.listen.audio = audio;
  st.listen.abort = ac;
  const opts = { signal: ac.signal };

  const applyPendingSeek = () => {
    const ls = st.listen;
    if (ls.pendingSeek <= 0.5) return;
    const dur = Number.isFinite(audio.duration) ? audio.duration : 0;
    const hasSeekable = audio.seekable && audio.seekable.length > 0;
    if (audio.readyState < 1 || (!hasSeekable && dur <= 0)) return;
    const maxPos = dur > 1 ? Math.max(0, dur - 1) : ls.pendingSeek;
    const target = Math.min(ls.pendingSeek, maxPos);
    ls.pendingSeek = 0;
    try { audio.currentTime = target; } catch {}
  };

  const pushTime = (force) => {
    const ls = st.listen;
    const sec = Math.floor(audio.currentTime || 0);
    const dur = Number.isFinite(audio.duration) && audio.duration > 0 ? Math.floor(audio.duration) : 0;
    if (!force && sec === ls.lastSec && dur === ls.lastDur) return;
    ls.lastSec = sec;
    ls.lastDur = dur;
    if (st.ctx) st.ctx.push("listen-time", `${audio.currentTime || 0}\t${dur}`);
    syncMediaPosition(st);
  };

  const reportCheckpoint = (force) => {
    const ls = st.listen;
    if (ls.switching || ls.finished || ls.pendingSeek > 0.5) return;
    const now = Date.now();
    if (!force && now - ls.lastReportMs < 8000) return;
    ls.lastReportMs = now;
    const dur = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0;
    if (st.ctx) st.ctx.push("listen-checkpoint", `${audio.currentTime || 0}\t${dur}`);
  };

  const onReady = () => {
    applyPendingSeek();
    const ls = st.listen;
    ls.switching = false;
    pushTime(true);
    updateMediaSession(st);
    if (!ls.initSeek) {
      ls.initSeek = true;
      const p = audio.play();
      if (p && typeof p.catch === "function") {
        p.catch(() => {
          if (st.ctx) st.ctx.push("listen-autoplay-blocked", "");
        });
      }
    }
  };
  audio.addEventListener("loadedmetadata", onReady, opts);
  audio.addEventListener("canplay", onReady, opts);

  audio.addEventListener("play", () => {
    const ls = st.listen;
    // Smart pause rewind: rewind 2s if paused for >30s so user never misses their sentence.
    if (ls.pausedAtMs > 0 && Date.now() - ls.pausedAtMs > 30000 && audio.currentTime > 2.5) {
      try { audio.currentTime = Math.max(0, audio.currentTime - 2.0); } catch {}
    }
    ls.pausedAtMs = 0;
    if (st.ctx) st.ctx.push("listen-state", "playing");
    syncMediaPosition(st);
  }, opts);

  audio.addEventListener("timeupdate", () => {
    pushTime(false);
    if (!audio.paused) reportCheckpoint(false);
  }, opts);

  audio.addEventListener("pause", () => {
    st.listen.pausedAtMs = Date.now();
    if (st.ctx) st.ctx.push("listen-state", "paused");
    if (!audio.ended) reportCheckpoint(true);
  }, opts);

  audio.addEventListener("seeked", () => {
    pushTime(true);
    reportCheckpoint(true);
  }, opts);

  audio.addEventListener("ended", () => {
    const dur = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0;
    if (st.ctx) st.ctx.push("listen-state", "paused");
    if (st.ctx) st.ctx.push("listen-ended", `${audio.currentTime || dur}\t${dur}`);
  }, opts);

  audio.addEventListener("error", () => {
    const ls = st.listen;
    // Automatic authenticated proxy fallback if third-party host blocks CORS/mixed-content
    if (ls.origUrl && !ls.usedProxy && /^https?:\/\//i.test(ls.origUrl)) {
      ls.usedProxy = true;
      ls.initSeek = false;
      audio.src = "/remote/api/listen/stream?url=" + encodeURIComponent(ls.origUrl);
      audio.load();
      return;
    }
    if (!st.ctx) return;
    const code = audio.error ? audio.error.code : 0;
    const detail = code === 2 ? "network error" : code === 3 ? "decode error" : code === 4 ? "unsupported format or unreachable URL" : "playback failed";
    st.ctx.push("listen-error", detail);
  }, opts);

  wireListenUploadListeners(st);
  ensureListenDialog(st);
  return audio;
}

function loadListenAudio(st, lines) {
  const url = lines[0] || "";
  const audio = ensureListenAudio(st);
  if (!audio || !url) return;
  const ls = st.listen;
  if (ls.meta && ls.meta.mediaKey && !ls.finished && !audio.paused && ls.pendingSeek <= 0.5) {
    flushListenKeepalive(st);
  }
  ls.switching = true;
  try { audio.pause(); } catch {}
  ls.origUrl = url;
  ls.usedProxy = url.startsWith("/remote/api/listen/stream");
  ls.meta = {
    mediaKey: lines[2] || "",
    fileIndex: Math.max(0, parseInt(lines[3] || "0", 10) || 0),
    durationSecs: Number(lines[4] || "0") || 0,
    title: lines[5] || "",
    author: lines[6] || "",
    artwork: lines[7] || "",
  };
  ls.pendingSeek = Number(lines[1] || "0") || 0;
  ls.initSeek = false;
  ls.finished = false;
  ls.pausedAtMs = 0;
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
        audio: null, dialog: null, abort: null, meta: null, pendingSeek: 0, initSeek: false,
        switching: false, finished: false, lastReportMs: 0, lastSec: -1, lastDur: -1,
        pausedAtMs: 0, origUrl: "", usedProxy: false, sleepTimer: null, sleepUntilMs: 0,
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
    const audio = st.listen.audio || ensureListenAudio(st);
    if (cmd === "mic-start") startMic(st);
    else if (cmd === "mic-stop") finishMic(st);
    else if (cmd === "mic-cancel") { st.micChunks = []; st.workletChunks = []; stopMic(st); }
    else if (cmd === "stop-speak") stopPlayback(st);
    else if (cmd === "speak") speak(st, lines);
    else if (cmd === "listen-load") loadListenAudio(st, lines);
    else if (cmd === "listen-toggle") {
      if (audio) {
        if (audio.paused) audio.play().catch(() => {}); else audio.pause();
      }
    }
    else if (cmd === "listen-pause") {
      if (audio && !audio.paused) { try { audio.pause(); } catch {} }
    }
    else if (cmd === "listen-seek") {
      if (audio) {
        const sec = Math.max(0, Number(lines[0] || "0") || 0);
        try { audio.currentTime = sec; } catch {}
      }
    }
    else if (cmd === "listen-skip") {
      if (audio) {
        const delta = Number(lines[0] || "0") || 0;
        const dur = Number.isFinite(audio.duration) ? audio.duration : Infinity;
        try { audio.currentTime = Math.min(dur, Math.max(0, (audio.currentTime || 0) + delta)); } catch {}
      }
    }
    else if (cmd === "listen-rate") {
      if (audio) {
        const r = Number(lines[0] || "1") || 1;
        audio.playbackRate = Math.min(3, Math.max(0.5, r));
        syncMediaPosition(st);
      }
    }
    else if (cmd === "listen-sleep") {
      setSleepTimer(st, parseInt(lines[0] || "0", 10) || 0);
    }
    else if (cmd === "listen-dialog-open") openListenDialog(st);
    else if (cmd === "listen-dialog-close") closeListenDialog(st);
    else if (cmd === "listen-clear") {
      clearSleepTimer(st);
      st.listen.finished = true;
      st.listen.meta = null;
    }
  },
  destroyed(el) {
    const st = states.get(el);
    if (!st) return;
    states.delete(el);
    clearSleepTimer(st);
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
  },
};
