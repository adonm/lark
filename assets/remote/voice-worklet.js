/* Lark Virtual VoCat AudioWorklet — DC-blocked, anti-aliased 16 kHz mono s16le resampler + adaptive RMS VAD. */
class LarkVoiceCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.targetRate = 16000;
    this.ratio = sampleRate / this.targetRate;
    this.hpfAlpha = Math.exp((-2 * Math.PI * 75) / sampleRate);
    this.hpfPrevX = 0;
    this.hpfPrevY = 0;
    // Fractional boxcar accumulator for anti-aliased decimation (zero high-frequency fold-back).
    this.accSum = 0;
    this.accWeight = 0;
    this.outBuf = new Int16Array(320); // 20 ms @ 16 kHz
    this.outPos = 0;
    this.noiseFloor = 0.0025;
    this.speechMs = 0;
    this.silenceMs = 0;
    this.totalMs = 0;
    this.triggeredEnd = false;
  }

  process(inputs) {
    var input = inputs && inputs[0] && inputs[0][0];
    if (!input || input.length === 0) return true;

    var len = input.length;
    var sumSq = 0;
    var ratio = this.ratio;
    var alpha = this.hpfAlpha;
    var prevX = this.hpfPrevX;
    var prevY = this.hpfPrevY;
    var accSum = this.accSum;
    var accWeight = this.accWeight;

    for (var i = 0; i < len; i++) {
      // 1-pole ~75 Hz high-pass filter removes DC offset and desk/fan rumble before VAD & resampling.
      var x = input[i];
      var y = alpha * (prevY + x - prevX);
      prevX = x;
      prevY = y;
      sumSq += y * y;

      // Exact fractional-window boxcar averaging down to 16 kHz (eliminates decimation aliasing).
      var rem = 1.0;
      while (rem > 0) {
        var need = ratio - accWeight;
        var take = rem < need ? rem : need;
        accSum += y * take;
        accWeight += take;
        rem -= take;
        if (accWeight >= ratio - 1e-6) {
          var val = accSum / ratio;
          if (val > 1) val = 1;
          else if (val < -1) val = -1;
          this.outBuf[this.outPos++] = val < 0 ? Math.round(val * 32768) : Math.round(val * 32767);
          if (this.outPos >= this.outBuf.length) {
            var copy = new Int16Array(this.outBuf);
            this.port.postMessage({ type: "pcm", samples: copy.buffer }, [copy.buffer]);
            this.outPos = 0;
          }
          accSum = 0;
          accWeight = 0;
        }
      }
    }

    this.hpfPrevX = prevX;
    this.hpfPrevY = prevY;
    this.accSum = accSum;
    this.accWeight = accWeight;

    // Adaptive room floor + post-speech silence auto-endpointing (1100 ms silence after >= 240 ms speech).
    var rms = Math.sqrt(sumSq / len);
    var frameMs = (len * 1000) / sampleRate;
    this.totalMs += frameMs;
    var thresh = Math.max(0.007, this.noiseFloor * 2.4);
    if (rms > thresh) {
      this.speechMs += frameMs;
      this.silenceMs = 0;
    } else {
      // Only adapt noiseFloor on clear non-speech frames so soft syllables never raise the threshold.
      if (this.speechMs === 0 || rms < thresh * 0.7) {
        this.noiseFloor = Math.max(0.001, Math.min(0.020, this.noiseFloor * 0.96 + rms * 0.04));
      }
      if (this.speechMs >= 240) {
        this.silenceMs += frameMs;
      }
    }

    if (!this.triggeredEnd && ((this.speechMs >= 240 && this.silenceMs >= 1100) || this.totalMs >= 20000)) {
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
