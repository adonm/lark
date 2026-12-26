/* Lark Household Instrument — HTMX 4 SSE guard, WASM Virtual VoCat dial, WebAudio voice turn & wall-calendar bulk paste. */
(function () {
  "use strict";
  var supportsAccent = typeof CSS !== "undefined" && CSS.supports && CSS.supports("accent-color", "auto");
  function syncRangeEl(el) {
    var out = document.getElementById(el.getAttribute("data-readout"));
    if (out) out.textContent = el.value + "%";
    if (!supportsAccent) el.style.setProperty("--progress", el.value + "%");
  }
  document.querySelectorAll('input[type="range"][data-readout]').forEach(syncRangeEl);
  document.addEventListener("input", function (ev) {
    if (ev.target && ev.target.matches && ev.target.matches('input[type="range"][data-readout]')) {
      syncRangeEl(ev.target);
    }
  });

  // Accessible :user-invalid <-> aria-invalid + aria-describedby bridge with single polite live announcer
  var announcer = document.createElement("div");
  announcer.setAttribute("aria-live", "polite");
  announcer.className = "visually-hidden";
  document.body.appendChild(announcer);
  var announceTimer = 0;
  function announce(text) {
    window.clearTimeout(announceTimer);
    announcer.textContent = "";
    announceTimer = window.setTimeout(function () { announcer.textContent = text; }, 250);
  }
  function linkError(el, shown) {
    var errorId = el.getAttribute("data-error");
    if (!errorId) return;
    var ids = (el.getAttribute("aria-describedby") || "").split(/\s+/).filter(function (id) { return id && id !== errorId; });
    if (shown) ids.push(errorId);
    if (ids.length) el.setAttribute("aria-describedby", ids.join(" "));
    else el.removeAttribute("aria-describedby");
  }
  var supportsUserInvalid = typeof CSS !== "undefined" && CSS.supports && CSS.supports("selector(:user-invalid)");
  var dirty = new WeakSet();
  function syncFieldAria(el, shouldAnnounce) {
    if (!el || !el.matches || !el.matches("input, select, textarea")) return;
    var invalid = supportsUserInvalid ? el.matches(":user-invalid") : (dirty.has(el) && el.validity && !el.validity.valid);
    if (!supportsUserInvalid) el.classList.toggle("user-invalid-fallback", invalid);
    el.setAttribute("aria-invalid", invalid ? "true" : "false");
    linkError(el, invalid);
    if (invalid && shouldAnnounce) {
      var errEl = el.getAttribute("data-error") ? document.getElementById(el.getAttribute("data-error")) : null;
      if (errEl) announce(errEl.textContent.trim());
    }
  }
  document.querySelectorAll("input, select, textarea").forEach(function (el) {
    if (el.type !== "hidden") el.setAttribute("aria-invalid", "false");
  });
  document.addEventListener("blur", function (e) {
    dirty.add(e.target);
    syncFieldAria(e.target, true);
  }, true);
  document.addEventListener("change", function (e) {
    dirty.add(e.target);
    syncFieldAria(e.target, true);
  }, true);
  document.addEventListener("input", function (e) {
    if (e.target && e.target.getAttribute && e.target.getAttribute("aria-invalid") === "true") {
      syncFieldAria(e.target, false);
    }
  });
  document.addEventListener("invalid", function (e) {
    dirty.add(e.target);
    syncFieldAria(e.target, false);
  }, true);

  // Wall-calendar bulk paste parser & editable preview table (re-bound after HTMX 4 tab morphs)
  function initCalPaste() {
    var pasteForm = document.getElementById("cal-paste-form");
    var pasteText = document.getElementById("cal-paste-text");
    var btnQuick = document.getElementById("cal-btn-quick");
    var btnLlm = document.getElementById("cal-btn-llm");
    var btnSave = document.getElementById("cal-btn-save");
    var btnClear = document.getElementById("cal-btn-clear");
    var statusEl = document.getElementById("cal-parse-status");
    var previewWrap = document.getElementById("cal-preview-wrap");
    var previewBody = document.getElementById("cal-preview-body");

    if (!pasteForm || pasteForm.dataset.calBound === "1" || !pasteText || !btnQuick || !btnLlm || !btnSave || !previewWrap || !previewBody) {
      return;
    }
    pasteForm.dataset.calBound = "1";
    var csrfInput = pasteForm.querySelector('input[name="csrf_token"]');
    var getToken = function () { return csrfInput ? csrfInput.value : ""; };
    var setStatus = function (msg) {
      if (statusEl) statusEl.textContent = msg;
      announce(msg);
    };
    var recurOpts = [
      ["", "None"],
      ["weekly", "Weekly"],
      ["daily", "Daily"],
      ["weekdays", "Weekdays"],
      ["weekends", "Weekends"],
      ["monthly", "Monthly"],
      ["yearly", "Yearly"]
    ];

    function buildPreviewRows(events) {
      while (previewBody.firstChild) previewBody.removeChild(previewBody.firstChild);
      var dupCount = 0;
      events.forEach(function (ev, idx) {
        if (ev.duplicate) dupCount += 1;
        var tr = document.createElement("tr");

        var tdChk = document.createElement("td");
        var chk = document.createElement("input");
        chk.type = "checkbox";
        chk.className = "check-native";
        chk.checked = !ev.duplicate;
        chk.setAttribute("aria-label", "Import " + (ev.title || "event " + (idx + 1)));
        chk.dataset.field = "keep";
        tdChk.appendChild(chk);
        tr.appendChild(tdChk);

        var tdDate = document.createElement("td");
        var inDate = document.createElement("input");
        inDate.type = "date";
        inDate.value = ev.start_date || "";
        inDate.setAttribute("aria-label", "Date");
        inDate.dataset.field = "start_date";
        tdDate.appendChild(inDate);
        tr.appendChild(tdDate);

        var tdTime = document.createElement("td");
        var inTime = document.createElement("input");
        inTime.type = "time";
        inTime.value = ev.start_time || "";
        inTime.setAttribute("aria-label", "Time");
        inTime.dataset.field = "start_time";
        tdTime.appendChild(inTime);
        tr.appendChild(tdTime);

        var tdTitle = document.createElement("td");
        var inTitle = document.createElement("input");
        inTitle.type = "text";
        inTitle.value = ev.title || "";
        inTitle.setAttribute("aria-label", "Title");
        inTitle.dataset.field = "title";
        tdTitle.appendChild(inTitle);
        tr.appendChild(tdTitle);

        var tdRecur = document.createElement("td");
        var sel = document.createElement("select");
        sel.setAttribute("aria-label", "Repeat");
        sel.dataset.field = "recur";
        recurOpts.forEach(function (pair) {
          var opt = document.createElement("option");
          opt.value = pair[0];
          opt.textContent = pair[1];
          if ((ev.recur || "") === pair[0]) opt.selected = true;
          sel.appendChild(opt);
        });
        tdRecur.appendChild(sel);
        tr.appendChild(tdRecur);

        var tdWho = document.createElement("td");
        var inWho = document.createElement("input");
        inWho.type = "text";
        inWho.value = ev.who || "";
        inWho.setAttribute("aria-label", "Who");
        inWho.dataset.field = "who";
        tdWho.appendChild(inWho);
        tr.appendChild(tdWho);

        var tdStat = document.createElement("td");
        var badge = document.createElement("span");
        badge.className = "badge";
        badge.setAttribute("data-state", ev.duplicate ? "signal" : "online");
        badge.textContent = ev.duplicate ? "Duplicate" : "New";
        tdStat.appendChild(badge);
        tr.appendChild(tdStat);

        tr.dataset.endTime = ev.end_time || "";
        tr.dataset.recurDays = ev.recur_days || "";
        tr.dataset.untilDate = ev.until_date || "";
        tr.dataset.location = ev.location || "";
        tr.dataset.notes = ev.notes || "";
        previewBody.appendChild(tr);
      });
      previewWrap.hidden = events.length === 0;
      return dupCount;
    }

    function runParse(useLlm) {
      var raw = pasteText.value.trim();
      if (!raw) {
        pasteText.focus();
        setStatus("Paste some calendar text first.");
        return;
      }
      btnQuick.disabled = true;
      btnLlm.disabled = true;
      setStatus(useLlm ? "Parsing with Lark..." : "Parsing lines...");
      fetch("/remote/api/calendar/parse", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Lark-Remote-Token": getToken()
        },
        body: JSON.stringify({ text: raw, use_llm: useLlm })
      })
        .then(function (r) {
          return r.text().then(function (txt) {
            var d = null;
            try { d = JSON.parse(txt); } catch (e) { d = null; }
            return { ok: r.ok, status: r.status, data: d };
          });
        })
        .then(function (res) {
          btnQuick.disabled = false;
          btnLlm.disabled = false;
          if (!res.ok) {
            setStatus((res.data && res.data.error) || ("Could not parse text (HTTP " + res.status + ")."));
            return;
          }
          var evs = (res.data && res.data.events) || [];
          var warn = (res.data && res.data.warning) || "";
          var dups = buildPreviewRows(evs);
          if (evs.length === 0) {
            if (warn) {
              setStatus(warn);
            } else if (useLlm) {
              setStatus("Lark found no dated events in that text.");
            } else {
              setStatus("No dated events found. Try 'Parse with Lark' for freeform text.");
            }
          } else {
            var mode = res.data.used_llm ? "Lark LLM" : "Quick parser";
            var msg = mode + " found " + evs.length + " event" + (evs.length === 1 ? "" : "s") + (dups > 0 ? " (" + dups + " already on calendar)." : ".");
            if (warn) msg += " (" + warn + ")";
            setStatus(msg);
          }
        })
        .catch(function () {
          btnQuick.disabled = false;
          btnLlm.disabled = false;
          setStatus("Network error while parsing.");
        });
    }

    btnQuick.addEventListener("click", function () { runParse(false); });
    btnLlm.addEventListener("click", function () { runParse(true); });
    if (btnClear) {
      btnClear.addEventListener("click", function () {
        previewWrap.hidden = true;
        while (previewBody.firstChild) previewBody.removeChild(previewBody.firstChild);
        setStatus("Preview cleared.");
      });
    }
    btnSave.addEventListener("click", function () {
      var rows = previewBody.querySelectorAll("tr");
      var selected = [];
      rows.forEach(function (tr) {
        var keep = tr.querySelector('[data-field="keep"]');
        if (!keep || !keep.checked) return;
        var title = (tr.querySelector('[data-field="title"]').value || "").trim();
        var startDate = (tr.querySelector('[data-field="start_date"]').value || "").trim();
        if (!title || !startDate) return;
        selected.push({
          title: title,
          start_date: startDate,
          start_time: (tr.querySelector('[data-field="start_time"]').value || "").trim(),
          end_time: tr.dataset.endTime || "",
          recur: (tr.querySelector('[data-field="recur"]').value || "").trim(),
          recur_days: tr.dataset.recurDays || "",
          until_date: tr.dataset.untilDate || "",
          who: (tr.querySelector('[data-field="who"]').value || "").trim(),
          location: tr.dataset.location || "",
          notes: tr.dataset.notes || ""
        });
      });
      if (selected.length === 0) {
        setStatus("Select at least one event with a title and date.");
        return;
      }
      btnSave.disabled = true;
      setStatus("Saving " + selected.length + " events...");
      fetch("/remote/api/calendar/import", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Lark-Remote-Token": getToken()
        },
        body: JSON.stringify({ events: selected })
      })
        .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, data: d }; }); })
        .then(function (res) {
          if (!res.ok) {
            btnSave.disabled = false;
            setStatus((res.data && res.data.error) || "Import failed.");
            return;
          }
          var msg = (res.data && res.data.message) || "Events saved.";
          window.location.assign("/remote?tab=calendar&flash=ok&msg=" + encodeURIComponent(msg));
        })
        .catch(function () {
          btnSave.disabled = false;
          setStatus("Network error while saving.");
        });
    });
  }
  initCalPaste();
  document.addEventListener("htmx:after:swap", function () {
    document.querySelectorAll('input[type="range"][data-readout]').forEach(syncRangeEl);
    initCalPaste();
  });

  // Preserve user typing/preview during background HTMX 4 SSE HTML morphs (always allow ui_state).
  document.addEventListener("htmx:sse:before:message", function (ev) {
    var msg = ev.detail && ev.detail.message;
    if (!msg || msg.event) return;
    var activePreview = document.getElementById("cal-preview-wrap");
    if (activePreview && !activePreview.hidden) {
      ev.detail.cancelled = true;
      return;
    }
    var active = document.activeElement;
    if (active && (active.tagName === "INPUT" || active.tagName === "TEXTAREA" || active.tagName === "SELECT")) {
      if (!active.closest || !active.closest("#vocat-dock")) {
        ev.detail.cancelled = true;
      }
    }
  });

  // ---- Pure-Blood WASM Virtual VoCat Dial + Phase 3 WebAudio Voice Station ----
  var dock = document.getElementById("vocat-dock");
  var canvas = document.getElementById("vocat-canvas");
  if (!dock || !canvas || typeof WebAssembly === "undefined") return;

  var targetSel = document.getElementById("vocat-target");
  var talkBtn = document.getElementById("vocat-talk-btn");
  var stopBtn = document.getElementById("vocat-stop-btn");
  var badgeEl = document.getElementById("vocat-state-badge");
  var captionEl = document.getElementById("vocat-caption");
  var ctx2d = canvas.getContext("2d");
  if (!ctx2d) return;

  var uiMap = {};
  try {
    var initParsed = JSON.parse(dock.getAttribute("data-init-ui") || "{}");
    if (initParsed && initParsed.stations) uiMap = initParsed.stations;
  } catch (_) {}

  var wasm = null;
  var handle = 0n;
  var rgbaPtr = 0;
  var dirtyPtr = 0;
  var hitPtr = 0;
  var vuPtr = 0;
  var scratchPtr = 0;
  var scratchCap = 0;
  var pressedIdx = -1;
  var rafId = 0;
  var localPhase = "idle"; // idle | recording | thinking | speaking
  var audioCtx = null;
  var micStream = null;
  var micSource = null;
  var micProc = null;
  var micAnalyser = null;
  var micChunks = [];
  var micSampleRate = 48000;
  var speakerSource = null;
  var speakerGain = null;
  var speakerAnalyser = null;
  var vuFreqBuf = new Uint8Array(64);
  var vuBars = new Uint8Array(12);
  var textEnc = new TextEncoder();
  var textDec = new TextDecoder();

  function currentVocatVolumeGain() {
    if (wasm && handle && typeof wasm.vocat_volume === "function") {
      var vol = wasm.vocat_volume(handle) >>> 0;
      return Math.max(0, Math.min(1, vol / 100));
    }
    return 1.0;
  }

  document.addEventListener("click", function (ev) {
    var link = ev.target && ev.target.closest && ev.target.closest("#log-jump-latest");
    if (!link) return;
    var latest = document.getElementById("log-latest");
    if (latest) {
      ev.preventDefault();
      latest.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  });

  function remoteToken() {
    var hidden = document.getElementById("vocat-csrf");
    if (hidden && hidden.value) return hidden.value;
    var inp = document.querySelector('input[name="csrf_token"]');
    return inp ? inp.value : "";
  }

  function currentTarget() {
    return (targetSel && targetSel.value) || "virtual";
  }

  function b64ToBytes(b64) {
    var bin = atob(b64);
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function bytesToB64(bytes) {
    var parts = [];
    var step = 0x8000;
    for (var i = 0; i < bytes.length; i += step) {
      parts.push(String.fromCharCode.apply(null, bytes.subarray(i, i + step)));
    }
    return btoa(parts.join(""));
  }

  function ensureScratch(len) {
    if (!wasm || len <= scratchCap) return scratchPtr;
    if (scratchPtr) wasm.blood_free(scratchPtr, scratchCap);
    var next = Math.max(4096, len);
    scratchPtr = wasm.blood_alloc(next, 8) >>> 0;
    scratchCap = next;
    return scratchPtr;
  }

  function setPhaseUi(phase, text) {
    localPhase = phase;
    if (badgeEl) {
      badgeEl.setAttribute("data-state", phase === "idle" ? "online" : phase);
      badgeEl.textContent = phase === "idle" ? "LIVE" : phase.toUpperCase();
    }
    if (talkBtn) {
      talkBtn.setAttribute("data-active", phase);
      if (phase === "recording") {
        talkBtn.textContent = "Tap to Send";
        talkBtn.disabled = false;
      } else if (phase === "thinking") {
        talkBtn.textContent = "Thinking...";
        talkBtn.disabled = true;
      } else if (phase === "speaking") {
        talkBtn.textContent = "Speaking...";
        talkBtn.disabled = false;
      } else {
        talkBtn.textContent = "Tap to Talk";
        talkBtn.disabled = false;
      }
    }
    if (stopBtn) stopBtn.hidden = (phase === "idle");
    if (captionEl && typeof text === "string") captionEl.textContent = text;
  }

  function applyB64State(b64) {
    if (!wasm || !handle || !b64) return;
    var raw = b64ToBytes(b64);
    var ptr = ensureScratch(raw.length);
    new Uint8Array(wasm.memory.buffer, ptr, raw.length).set(raw);
    wasm.vocat_apply_state(handle, BigInt(Date.now()), ptr, raw.length);
    if (speakerGain) speakerGain.gain.value = currentVocatVolumeGain();
    scheduleTick(true);
  }

  function setWasmLocalStatus(code, caption) {
    if (!wasm || !handle) return;
    var capBytes = caption ? textEnc.encode(caption) : new Uint8Array(0);
    var ptr = capBytes.length ? ensureScratch(capBytes.length) : 0;
    if (capBytes.length) new Uint8Array(wasm.memory.buffer, ptr, capBytes.length).set(capBytes);
    wasm.vocat_set_local_status(handle, BigInt(Date.now()), code, ptr, capBytes.length);
    scheduleTick(true);
  }

  function pumpAnalyserVu(analyser) {
    if (!wasm || !handle || !analyser) return;
    analyser.getByteFrequencyData(vuFreqBuf);
    for (var b = 0; b < 12; b++) {
      var idx = 1 + b * 2;
      var v = Math.max(vuFreqBuf[idx] || 0, vuFreqBuf[idx + 1] || 0);
      vuBars[b] = Math.min(255, Math.round(v * 1.15));
    }
    new Uint8Array(wasm.memory.buffer, vuPtr, 12).set(vuBars);
    wasm.vocat_set_vu_bars(handle, vuPtr, 12);
  }

  function tickFrame(forceFull) {
    rafId = 0;
    if (!wasm || !handle) return;
    if (localPhase === "recording" && micAnalyser) pumpAnalyserVu(micAnalyser);
    else if (localPhase === "speaking" && speakerAnalyser) pumpAnalyserVu(speakerAnalyser);

    var flags = wasm.vocat_tick(
      handle,
      BigInt(Date.now()),
      pressedIdx,
      1,
      forceFull ? 1 : 0,
      rgbaPtr,
      360 * 360 * 4,
      dirtyPtr,
      4
    ) >>> 0;

    if (flags & 1) {
      var dirty = new Uint16Array(wasm.memory.buffer, dirtyPtr, 4);
      var x0 = dirty[0], y0 = dirty[1], x1 = dirty[2], y1 = dirty[3];
      if (x1 > x0 && y1 > y0) {
        var view = new Uint8ClampedArray(wasm.memory.buffer, rgbaPtr, 360 * 360 * 4);
        var img = new ImageData(view, 360, 360);
        ctx2d.putImageData(img, 0, 0, x0, y0, x1 - x0, y1 - y0);
      }
    }
    if ((flags & 2) || localPhase !== "idle") {
      rafId = requestAnimationFrame(function () { tickFrame(false); });
    }
  }

  function scheduleTick(forceFull) {
    if (rafId) {
      if (forceFull) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      } else {
        return;
      }
    }
    rafId = requestAnimationFrame(function () { tickFrame(!!forceFull); });
  }

  function stopAudioResources() {
    if (speakerSource) {
      try { speakerSource.stop(); } catch (_) {}
      speakerSource = null;
    }
    if (speakerGain) {
      try { speakerGain.disconnect(); } catch (_) {}
      speakerGain = null;
    }
    speakerAnalyser = null;
    if (micProc) {
      try { micProc.disconnect(); } catch (_) {}
      micProc = null;
    }
    if (micSource) {
      try { micSource.disconnect(); } catch (_) {}
      micSource = null;
    }
    micAnalyser = null;
    if (micStream) {
      micStream.getTracks().forEach(function (t) { t.stop(); });
      micStream = null;
    }
  }

  function cancelLocalVoice() {
    stopAudioResources();
    micChunks = [];
    setPhaseUi("idle", "Ready.");
    var cur = uiMap[currentTarget()];
    if (cur) applyB64State(cur);
    else setWasmLocalStatus(0, "");
  }

  function resampleTo16kS16(chunks, srcRate) {
    var total = 0;
    for (var i = 0; i < chunks.length; i++) total += chunks[i].length;
    var mono = new Float32Array(total);
    var off = 0;
    for (var j = 0; j < chunks.length; j++) {
      mono.set(chunks[j], off);
      off += chunks[j].length;
    }
    // 1-pole ~75 Hz high-pass filter + exact boxcar anti-aliasing decimation to 16 kHz.
    var alpha = Math.exp((-2 * Math.PI * 75) / srcRate);
    var prevX = 0, prevY = 0;
    for (var n = 0; n < mono.length; n++) {
      var x = mono[n];
      var y = alpha * (prevY + x - prevX);
      prevX = x;
      prevY = y;
      mono[n] = y;
    }
    var ratio = srcRate / 16000;
    var outLen = Math.max(1, Math.floor(mono.length / ratio));
    var out = new Int16Array(outLen);
    for (var k = 0; k < outLen; k++) {
      var start = k * ratio;
      var end = Math.min(mono.length, (k + 1) * ratio);
      var i0 = Math.floor(start);
      var i1 = Math.min(mono.length - 1, Math.floor(end));
      var sum = 0;
      var wSum = 0;
      for (var m = i0; m <= i1; m++) {
        var lo = Math.max(start, m);
        var hi = Math.min(end, m + 1);
        var w = hi - lo;
        if (w > 0) {
          sum += mono[m] * w;
          wSum += w;
        }
      }
      var s = wSum > 0 ? (sum / wSum) : 0;
      s = Math.max(-1, Math.min(1, s));
      out[k] = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
    }
    return new Uint8Array(out.buffer);
  }

  var workletLoaded = false;
  var workletPcmChunks = [];
  var useWorkletCapture = false;

  function concatByteChunks(chunks) {
    var total = 0;
    for (var i = 0; i < chunks.length; i++) total += chunks[i].length;
    var out = new Uint8Array(total);
    var off = 0;
    for (var j = 0; j < chunks.length; j++) {
      out.set(chunks[j], off);
      off += chunks[j].length;
    }
    return out;
  }

  function startBrowserVoiceCapture() {
    if (localPhase === "thinking") return;
    if (localPhase === "recording") {
      finishBrowserVoiceCapture();
      return;
    }
    if (localPhase === "speaking") {
      cancelLocalVoice();
      return;
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setPhaseUi("idle", "Microphone capture requires HTTPS or localhost.");
      return;
    }
    var AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!audioCtx) audioCtx = new AudioCtx();
    if (audioCtx.state === "suspended") audioCtx.resume();

    setPhaseUi("recording", "Listening... pause when done or tap SEND.");
    setWasmLocalStatus(1, "");
    micChunks = [];
    workletPcmChunks = [];
    useWorkletCapture = false;
    var workletUrl = dock.getAttribute("data-worklet-url") || "/remote/voice-worklet.js";
    var workletReady = (audioCtx.audioWorklet && !workletLoaded)
      ? audioCtx.audioWorklet.addModule(workletUrl).then(function () { workletLoaded = true; return true; }).catch(function () { return false; })
      : Promise.resolve(!!workletLoaded);

    Promise.all([
      workletReady,
      // Half-duplex capture: disable telephony echoCancellation/noiseSuppression (which duck gain & clip consonants)
      // while enabling autoGainControl for consistent wideband capture across laptop & phone mics.
      navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: true, channelCount: 1 } })
    ])
      .then(function (pair) {
        var hasWorklet = pair[0];
        var stream = pair[1];
        if (localPhase !== "recording") {
          stream.getTracks().forEach(function (t) { t.stop(); });
          return;
        }
        micStream = stream;
        micSampleRate = audioCtx.sampleRate || 48000;
        micSource = audioCtx.createMediaStreamSource(stream);
        micAnalyser = audioCtx.createAnalyser();
        micAnalyser.fftSize = 128;
        if (hasWorklet && typeof AudioWorkletNode !== "undefined") {
          useWorkletCapture = true;
          micProc = new AudioWorkletNode(audioCtx, "lark-voice-capture");
          micProc.port.onmessage = function (ev) {
            if (localPhase !== "recording" || !ev.data) return;
            if (ev.data.type === "pcm" && ev.data.samples) {
              workletPcmChunks.push(new Uint8Array(ev.data.samples));
            } else if (ev.data.type === "speech_end") {
              finishBrowserVoiceCapture();
            }
          };
          micSource.connect(micAnalyser);
          micAnalyser.connect(micProc);
        } else {
          micProc = audioCtx.createScriptProcessor(4096, 1, 1);
          micProc.onaudioprocess = function (e) {
            if (localPhase !== "recording") return;
            var ch = e.inputBuffer.getChannelData(0);
            micChunks.push(new Float32Array(ch));
            if (micChunks.length * 4096 / micSampleRate >= 20) {
              finishBrowserVoiceCapture();
            }
          };
          micSource.connect(micAnalyser);
          micAnalyser.connect(micProc);
          micProc.connect(audioCtx.destination);
        }
        scheduleTick(true);
      })
      .catch(function () {
        cancelLocalVoice();
        setPhaseUi("idle", "Microphone permission denied or unavailable.");
      });
  }

  function playSentenceQueue(b64List, summary) {
    if (!b64List || !b64List.length || !audioCtx) {
      setPhaseUi("idle", summary);
      setWasmLocalStatus(0, "");
      return;
    }
    setPhaseUi("speaking", summary);
    var idx = 0;
    function nextChunk() {
      if (localPhase !== "speaking" || idx >= b64List.length) {
        speakerSource = null;
        speakerAnalyser = null;
        if (localPhase === "speaking") {
          setPhaseUi("idle", summary);
          setWasmLocalStatus(0, "");
        }
        return;
      }
      var wavBytes = b64ToBytes(b64List[idx++]);
      var copyBuf = wavBytes.buffer.slice(wavBytes.byteOffset, wavBytes.byteOffset + wavBytes.byteLength);
      audioCtx.decodeAudioData(copyBuf).then(function (decoded) {
        if (localPhase !== "speaking") return;
        speakerGain = audioCtx.createGain();
        speakerGain.gain.value = currentVocatVolumeGain();
        speakerAnalyser = audioCtx.createAnalyser();
        speakerAnalyser.fftSize = 128;
        speakerSource = audioCtx.createBufferSource();
        speakerSource.buffer = decoded;
        speakerSource.connect(speakerGain);
        speakerGain.connect(speakerAnalyser);
        speakerAnalyser.connect(audioCtx.destination);
        speakerSource.onended = nextChunk;
        speakerSource.start(0);
        scheduleTick(true);
      }).catch(nextChunk);
    }
    nextChunk();
  }

  function finishBrowserVoiceCapture() {
    if (localPhase !== "recording") return;
    var pcmBytes = useWorkletCapture
      ? concatByteChunks(workletPcmChunks)
      : (micChunks.length ? resampleTo16kS16(micChunks, micSampleRate) : new Uint8Array(0));
    stopAudioResources();
    micChunks = [];
    workletPcmChunks = [];
    if (!pcmBytes.length) {
      cancelLocalVoice();
      return;
    }
    setPhaseUi("thinking", "Transcribing with Parakeet...");
    setWasmLocalStatus(2, "");

    fetch("/remote/api/vocat/voice", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Lark-Remote-Token": remoteToken()
      },
      body: JSON.stringify({
        station: currentTarget(),
        pcm16_b64: bytesToB64(pcmBytes)
      })
    })
      .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, data: d }; }); })
      .then(function (res) {
        if (!res.ok || !res.data) {
          cancelLocalVoice();
          setPhaseUi("idle", (res.data && res.data.error) || "Voice turn failed.");
          return;
        }
        var d = res.data;
        var summary = d.transcript ? ('"' + d.transcript + '" -> ' + (d.reply || "")) : (d.reply || "Done.");
        if (d.ui_state_b64) {
          uiMap[currentTarget()] = d.ui_state_b64;
          applyB64State(d.ui_state_b64);
        }
        var chunks = (d.audio_chunks_b64 && d.audio_chunks_b64.length)
          ? d.audio_chunks_b64
          : (d.audio_wav_b64 ? [d.audio_wav_b64] : []);
        playSentenceQueue(chunks, summary);
      })
      .catch(function () {
        cancelLocalVoice();
        setPhaseUi("idle", "Network error during voice turn.");
      });
  }

  function dispatchDialTap(action, arg) {
    if (localPhase === "recording") {
      if (action === "rec-send") { finishBrowserVoiceCapture(); return; }
      if (action === "rec-cancel") { cancelLocalVoice(); return; }
    }
    if (action === "listen" && currentTarget() === "virtual") {
      startBrowserVoiceCapture();
      return;
    }
    fetch("/remote/api/vocat/tap", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Lark-Remote-Token": remoteToken()
      },
      body: JSON.stringify({
        station: currentTarget(),
        action: action,
        arg: arg || ""
      })
    })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (d && d.ui_state_b64) {
          uiMap[currentTarget()] = d.ui_state_b64;
          applyB64State(d.ui_state_b64);
        }
      })
      .catch(function () {});
  }

  function canvasCoords(ev) {
    var rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return { x: -1, y: -1 };
    return {
      x: Math.round((ev.clientX - rect.left) * 360 / rect.width),
      y: Math.round((ev.clientY - rect.top) * 360 / rect.height)
    };
  }

  canvas.addEventListener("pointerdown", function (ev) {
    if (!wasm || !handle) return;
    var pt = canvasCoords(ev);
    pressedIdx = wasm.vocat_hit_index(handle, pt.x, pt.y);
    if (pressedIdx >= 0) scheduleTick(true);
  });

  canvas.addEventListener("pointerup", function (ev) {
    if (!wasm || !handle) return;
    var pt = canvasCoords(ev);
    pressedIdx = -1;
    var n = wasm.vocat_hit_test(handle, pt.x, pt.y, hitPtr, 512) >>> 0;
    scheduleTick(true);
    if (n > 0) {
      var line = textDec.decode(new Uint8Array(wasm.memory.buffer, hitPtr, n));
      var parts = line.split("\t");
      if (parts.length >= 3) {
        dispatchDialTap(parts[2], parts[3] || "");
      }
    }
  });

  canvas.addEventListener("pointercancel", function () {
    if (pressedIdx !== -1) {
      pressedIdx = -1;
      scheduleTick(true);
    }
  });

  if (targetSel) {
    targetSel.addEventListener("change", function () {
      if (localPhase !== "idle") cancelLocalVoice();
      var b64 = uiMap[currentTarget()];
      if (b64) applyB64State(b64);
    });
  }
  if (talkBtn) talkBtn.addEventListener("click", startBrowserVoiceCapture);
  if (stopBtn) stopBtn.addEventListener("click", cancelLocalVoice);

  // Listen for live `ui_state` SSE events emitted by HTMX 4's hx-sse extension.
  document.addEventListener("ui_state", function (ev) {
    var raw = ev.detail && ev.detail.data;
    if (!raw) return;
    try {
      var parsed = JSON.parse(raw);
      if (parsed && parsed.stations) {
        uiMap = parsed.stations;
        if (localPhase === "idle") {
          var b64 = uiMap[currentTarget()];
          if (b64) applyB64State(b64);
        }
      }
    } catch (_) {}
  });

  // Boot freestanding Blood `vocat.wasm` (zero imports).
  function bootWasm(inst) {
    wasm = inst.exports;
    if (typeof wasm.__wasm_call_ctors === "function") wasm.__wasm_call_ctors();
    handle = wasm.vocat_open();
    rgbaPtr = wasm.blood_alloc(360 * 360 * 4, 16) >>> 0;
    dirtyPtr = wasm.blood_alloc(8, 2) >>> 0;
    hitPtr = wasm.blood_alloc(512, 1) >>> 0;
    vuPtr = wasm.blood_alloc(12, 1) >>> 0;
    setPhaseUi("idle", "Virtual VoCat ready — tap the dial or Talk.");
    var initB64 = uiMap[currentTarget()];
    if (initB64) applyB64State(initB64);
    else scheduleTick(true);
  }

  var wasmUrl = dock.getAttribute("data-wasm-url") || "/remote/vocat.wasm";
  fetch(wasmUrl)
    .then(function (r) {
      if (!r.ok) throw new Error("vocat.wasm HTTP " + r.status);
      if (WebAssembly.instantiateStreaming) {
        return WebAssembly.instantiateStreaming(r, {}).catch(function () {
          return fetch(wasmUrl).then(function (r2) { return r2.arrayBuffer(); }).then(function (buf) {
            return WebAssembly.instantiate(buf, {});
          });
        });
      }
      return r.arrayBuffer().then(function (buf) { return WebAssembly.instantiate(buf, {}); });
    })
    .then(function (res) { bootWasm(res.instance); })
    .catch(function () {
      if (captionEl) captionEl.textContent = "Virtual VoCat WASM unavailable.";
    });
})();
