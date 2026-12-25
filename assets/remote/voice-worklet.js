/* Lark Virtual VoCat AudioWorklet — off-main-thread 16 kHz mono s16le resampler + adaptive RMS VAD. */
class LarkVoiceCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.targetRate = 16000;
    this.ratio = sampleRate / this.targetRate;
    this.phase = 0;
    this.prevSample = 0;
    this.outBuf = new Int16Array(320); // 20 ms @ 16 kHz
    this.outPos = 0;
    this.noiseFloor = 0.008;
    this.speechMs = 0;
    this.silenceMs = 0;
    this.totalMs = 0;
    this.triggeredEnd = false;
  }

  process(inputs) {
    var input = inputs && inputs[0] && inputs[0][0];
    if (!input || input.length === 0) return true;

    // Resample mono Float32 -> 16 kHz Int16 in 20 ms frames.
    var len = input.length;
    var sumSq = 0;
    for (var i = 0; i < len; i++) {
      var s = input[i];
      sumSq += s * s;
    }
    var rms = Math.sqrt(sumSq / len);

    // Linear interpolation stepping at exact input/16000 ratio.
    var pos = this.phase;
    while (pos < len) {
      var i0 = Math.floor(pos);
      var i1 = i0 + 1 < len ? i0 + 1 : len - 1;
      var frac = pos - i0;
      var v0 = i0 < 0 ? this.prevSample : input[i0];
      var v1 = input[i1];
      var val = v0 + (v1 - v0) * frac;
      if (val > 1) val = 1;
      else if (val < -1) val = -1;
      this.outBuf[this.outPos++] = val < 0 ? Math.round(val * 32768) : Math.round(val * 32767);
      if (this.outPos >= this.outBuf.length) {
        var copy = new Int16Array(this.outBuf);
        this.port.postMessage({ type: "pcm", samples: copy.buffer }, [copy.buffer]);
        this.outPos = 0;
      }
      pos += this.ratio;
    }
    this.phase = pos - len;
    this.prevSample = input[len - 1];

    // Adaptive room floor + post-speech silence auto-endpointing (850 ms silence after >= 260 ms speech).
    var frameMs = (len * 1000) / sampleRate;
    this.totalMs += frameMs;
    var thresh = Math.max(0.018, this.noiseFloor * 2.6);
    if (rms > thresh) {
      this.speechMs += frameMs;
      this.silenceMs = 0;
    } else {
      this.noiseFloor = this.noiseFloor * 0.96 + rms * 0.04;
      if (this.speechMs >= 260) {
        this.silenceMs += frameMs;
      }
    }

    if (!this.triggeredEnd && ((this.speechMs >= 260 && this.silenceMs >= 850) || this.totalMs >= 20000)) {
      this.triggeredEnd = true;
      if (this.outPos > 0) {
        var tail = this.outBuf.slice(0, this.outPos);
        this.port.postMessage({ type: "pcm", samples: tail.buffer }, [tail.buffer]);
        this.outPos = 0;
      }
      this.port.postMessage({ type: "speech_end", speechMs: Math.round(this.speechMs) });
    }
    return true;
  }
}

registerProcessor("lark-voice-capture", LarkVoiceCaptureProcessor);
