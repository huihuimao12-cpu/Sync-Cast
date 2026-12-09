/**
 * Real-time audio-thread echo gate for SyncCast host system audio.
 * Runs directly on the Web Audio rendering thread so background tab timer throttling
 * never causes choppy dropouts while Host plays games or watches videos.
 */
class EchoGateProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.mode = 'strong';
    this.gain = 1.0;
    this.holdRemaining = 0;
    this.isGated = false;

    this.port.onmessage = (event) => {
      const m = event.data?.mode;
      if (m === 'strong' || m === 'balanced' || m === 'off') {
        this.mode = m;
      }
    };
  }

  process(inputs, outputs) {
    const sysIn = inputs[0];
    const refIn = inputs[1];
    const out = outputs[0];
    if (!out || out.length === 0) return true;

    const blockLen = out[0].length;
    let refSqSum = 0;
    let refSamples = 0;

    if (refIn && refIn.length > 0) {
      for (let ch = 0; ch < refIn.length; ch += 1) {
        const buf = refIn[ch];
        if (!buf) continue;
        for (let i = 0; i < buf.length; i += 1) {
          refSqSum += buf[i] * buf[i];
        }
        refSamples += buf.length;
      }
    }

    const refRms = refSamples > 0 ? Math.sqrt(refSqSum / refSamples) : 0;

    // Speech detector with hysteresis so ambient mic hiss never cuts shared audio
    if (this.mode === 'off') {
      this.isGated = false;
      this.holdRemaining = 0;
    } else if (refRms > 0.032) {
      this.isGated = true;
      this.holdRemaining = Math.round(sampleRate * 0.34);
    } else if (this.isGated && refRms > 0.016) {
      this.holdRemaining = Math.round(sampleRate * 0.28);
    } else if (this.holdRemaining > 0) {
      this.holdRemaining -= blockLen;
      if (this.holdRemaining <= 0) {
        this.holdRemaining = 0;
        this.isGated = false;
      }
    }

    const targetGain =
      this.mode === 'off' || !this.isGated
        ? 1.0
        : this.mode === 'balanced'
          ? 0.1
          : 0.02;

    // Smooth per-sample exponential envelope (~4ms attack, ~110ms release)
    const tau = targetGain < this.gain ? 0.004 : 0.11;
    const alpha = 1 - Math.exp(-1 / Math.max(1, sampleRate * tau));

    if (!sysIn || sysIn.length === 0) {
      for (let ch = 0; ch < out.length; ch += 1) {
        out[ch].fill(0);
      }
      return true;
    }

    let g = this.gain;
    for (let i = 0; i < blockLen; i += 1) {
      g += (targetGain - g) * alpha;
      for (let ch = 0; ch < out.length; ch += 1) {
        const srcCh = sysIn[ch] || sysIn[0];
        out[ch][i] = srcCh ? srcCh[i] * g : 0;
      }
    }
    this.gain = g;

    return true;
  }
}

registerProcessor('echo-gate-processor', EchoGateProcessor);
