/**
 * Zero-config built-in WebSocket tunnel media relay for SyncCast.
 * Automatically kicks in when WebRTC P2P is blocked by strict campus/5G NAT
 * and no third-party TURN server is configured, streaming adaptive HD video
 * + system audio directly over the already-connected HTTPS/WSS tunnel.
 *
 * Key optimizations:
 * - Uses MediaStreamTrackProcessor when available so capture is driven directly
 *   by the media pipeline (immune to Chromium background-window setInterval throttling).
 * - Uses async init mutex per encoder to eliminate cold-start keyframe loss.
 * - Adaptive 4-tier resolution/FPS/bitrate ladder (up to 1920x1080 @ 45fps on good links,
 *   smoothly stepping down to 1280x720 @ 25fps on congested tunnels).
 * - Audio silence gate avoids wasting tunnel bandwidth on dead silence.
 *
 * Binary packet layout:
 * - 0x01 WebCodecs Video: [1B type=1][1B flags (b0=key, b1=h264)][4B tsMs][2B w][2B h][...encoded]
 * - 0x02 Image Fallback:  [1B type=2][1B fmt (0=jpeg,1=webp)][4B tsMs][2B w][2B h][...image]
 * - 0x03 System Audio:    [1B type=3][1B channels][2B sampleRate][4B seq][...Int16LE PCM]
 */

export const PKT_VIDEO_WEBCODECS = 0x01;
export const PKT_VIDEO_IMAGE = 0x02;
export const PKT_AUDIO_PCM = 0x03;

// Level 4.2 supports up to 1920x1080 @ 60fps; fallback to Level 4.0 (1080p30) and 3.1 (720p30)
const H264_CODEC_CANDIDATES = ['avc1.42002A', 'avc1.420028', 'avc1.42001F'];
const VP8_CODEC = 'vp8';

// Adaptive tiers: start at Tier 1 (1080p30) for crisp fast start, ramp up to Tier 0 or down to Tier 3
const RELAY_TIERS = [
  { name: '1080p45', maxW: 1920, maxH: 1080, fps: 45, bitrate: 4_800_000 },
  { name: '1080p30', maxW: 1920, maxH: 1080, fps: 30, bitrate: 3_000_000 },
  { name: '900p30', maxW: 1600, maxH: 900, fps: 30, bitrate: 1_800_000 },
  { name: '720p25', maxW: 1280, maxH: 720, fps: 25, bitrate: 1_050_000 },
  { name: '540p20', maxW: 960, maxH: 540, fps: 20, bitrate: 650_000 },
];

function calcScaledDimensions(srcW, srcH, maxW, maxH) {
  const w = Math.max(16, Number(srcW) || 1280);
  const h = Math.max(16, Number(srcH) || 720);
  const scale = Math.min(1, maxW / w, maxH / h);
  // Keep even dimensions required by H.264 / VP8 encoders
  const outW = Math.max(16, Math.floor((w * scale) / 2) * 2);
  const outH = Math.max(16, Math.floor((h * scale) / 2) * 2);
  return { width: outW, height: outH };
}

export async function detectViewerRelayMode() {
  if (typeof VideoDecoder === 'function' && typeof EncodedVideoChunk === 'function') {
    for (const codec of H264_CODEC_CANDIDATES) {
      try {
        const sup = await VideoDecoder.isConfigSupported({ codec });
        if (sup?.supported) return 'webcodecs-h264';
      } catch {
        // Try next
      }
    }
    try {
      const vp8Support = await VideoDecoder.isConfigSupported({ codec: VP8_CODEC });
      if (vp8Support?.supported) return 'webcodecs-vp8';
    } catch {
      // Fallback to JPEG
    }
  }
  return 'jpeg';
}

export class HostWsMediaRelay {
  constructor({ getVideoEl, getVideoStream, getAudioStream, getWs, isPaused }) {
    this.getVideoEl = getVideoEl;
    this.getVideoStream = getVideoStream;
    this.getAudioStream = getAudioStream;
    this.getWs = getWs;
    this.isPaused = isPaused;

    this.modes = new Set();
    this.wantsAudio = false;
    this.active = false;

    this.tierIndex = 3; // Start conservatively at 720p25 (1.05 Mbps) so free tunnels never bufferbloat/reset; ramp up when healthy!
    this.healthyTicks = 0;
    this.lastDownshiftTs = 0;
    this.lastCongestionTs = 0;
    this.tierMonitorTimer = null;

    this.encoders = new Map(); // mode -> { encoder, codec, width, height, bitrate, frameCount, needKey }
    this.encoderInitPromises = new Map(); // mode -> Promise (mutex preventing cold-start race!)
    this.unsupportedModes = new Set();

    // MediaStreamTrackProcessor (immune to Chromium background-tab timer throttling)
    this.trackReader = null;
    this.trackId = null;
    this.trackLoopRunning = false;
    this.lastEncodedTs = 0;
    this.lastFrameReceivedTs = 0;

    // Fallback canvas + timers
    this.videoCanvas = null;
    this.videoCtx = null;
    this.jpegCanvas = null;
    this.jpegCtx = null;
    this.videoTimer = null;
    this.videoTickInFlight = false;
    this.keepaliveTimer = null;
    this.jpegTimer = null;
    this.jpegInFlight = false;

    // System audio capture
    this.audioCtx = null;
    this.audioSource = null;
    this.audioProc = null;
    this.audioSilentGain = null;
    this.audioTrackId = null;
    this.audioSeq = 0;
    this.lastAudibleTs = 0;
  }

  getCurrentTier() {
    return RELAY_TIERS[Math.max(0, Math.min(RELAY_TIERS.length - 1, this.tierIndex))];
  }

  noteCongestion() {
    if (!this.active) return;
    const now = performance.now();
    this.lastCongestionTs = now;
    this.healthyTicks = 0;
    if (now - this.lastDownshiftTs < 1500) return;
    if (this.tierIndex < RELAY_TIERS.length - 1) {
      this.tierIndex += 1;
      this.lastDownshiftTs = now;
      this.requestKeyFrame();
    }
  }

  async updateSubscribers({ count = 0, modes = [], wantsAudio = false, needKeyFrame = false } = {}) {
    if (!count || modes.length === 0) {
      this.stop();
      return;
    }

    const wasActive = this.active;
    const nextModes = new Set(modes);
    this.modes = nextModes;
    this.wantsAudio = Boolean(wantsAudio);
    this.active = true;
    if (!wasActive) {
      this.tierIndex = 3; // Start gently at 720p25 so overseas tunnels never freeze/reset, then auto-ramp up to 1080p!
      this.healthyTicks = 0;
    }

    // Close encoders no longer needed
    for (const [m, entry] of this.encoders.entries()) {
      if (!nextModes.has(m)) {
        try {
          entry.encoder.close();
        } catch {}
        this.encoders.delete(m);
      }
    }

    if (needKeyFrame) {
      this.requestKeyFrame();
    }

    const needsWebCodecs = nextModes.has('webcodecs-h264') || nextModes.has('webcodecs-vp8');
    if (needsWebCodecs && typeof VideoEncoder === 'function' && typeof VideoFrame === 'function') {
      this.#startTierMonitor();
      this.syncVideoSource();
    } else {
      this.#stopWebCodecsCapture();
    }

    const needsJpeg = nextModes.has('jpeg') || (needsWebCodecs && typeof VideoEncoder !== 'function');
    if (needsJpeg) {
      if (!this.jpegTimer) {
        this.jpegTimer = setInterval(() => {
          this.#tickJpeg();
        }, 75);
      }
    } else if (this.jpegTimer) {
      clearInterval(this.jpegTimer);
      this.jpegTimer = null;
    }

    if (this.wantsAudio) {
      this.syncAudioSource();
    } else {
      this.#stopAudio();
    }
  }

  requestKeyFrame() {
    for (const entry of this.encoders.values()) {
      entry.needKey = true;
    }
  }

  syncVideoSource() {
    if (!this.active) return;
    const needsWebCodecs = this.modes.has('webcodecs-h264') || this.modes.has('webcodecs-vp8');
    if (!needsWebCodecs || typeof VideoEncoder !== 'function') return;

    const stream = this.getVideoStream?.();
    const track = stream?.getVideoTracks?.().find((t) => t.readyState === 'live') || null;

    if (track && typeof MediaStreamTrackProcessor === 'function') {
      if (this.trackId !== track.id || !this.trackLoopRunning) {
        this.#stopTrackReader();
        this.#startTrackProcessor(track);
      }
      // Keepalive: if desktop is 100% frozen and a new viewer needs a keyframe, push 1 frame from preview
      if (!this.keepaliveTimer) {
        this.keepaliveTimer = setInterval(() => {
          if (!this.active || this.isPaused?.()) return;
          const anyNeedKey = [...this.encoders.values()].some((e) => e.needKey) || this.encoders.size === 0;
          const staleMs = performance.now() - this.lastFrameReceivedTs;
          if ((anyNeedKey && staleMs > 180) || staleMs > 1200) {
            this.#encodeFromVideoEl().catch(() => {});
          }
        }, 200);
      }
      if (this.videoTimer) {
        clearInterval(this.videoTimer);
        this.videoTimer = null;
      }
    } else {
      // Fallback for browsers without MediaStreamTrackProcessor
      this.#stopTrackReader();
      if (!this.videoTimer) {
        this.videoTimer = setInterval(() => {
          this.#encodeFromVideoEl().catch(() => {});
        }, 22);
      }
    }
  }

  #startTierMonitor() {
    if (this.tierMonitorTimer) return;
    this.tierMonitorTimer = setInterval(() => {
      if (!this.active) return;
      const ws = this.getWs?.();
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      if (ws.bufferedAmount > 420 * 1024) {
        this.noteCongestion();
        return;
      }
      if (ws.bufferedAmount < 128 * 1024 && performance.now() - this.lastCongestionTs > 4500) {
        this.healthyTicks += 1;
        // Ramp up to 1080p45 after 5 healthy seconds, or recover after 8 healthy seconds
        const needed = this.tierIndex === 1 ? 5 : 8;
        if (this.healthyTicks >= needed && this.tierIndex > 0) {
          this.tierIndex -= 1;
          this.healthyTicks = 0;
          this.requestKeyFrame();
        }
      } else {
        this.healthyTicks = Math.max(0, this.healthyTicks - 1);
      }
    }, 1000);
  }

  #startTrackProcessor(track) {
    try {
      const processor = new MediaStreamTrackProcessor({ track });
      const reader = processor.readable.getReader();
      this.trackReader = reader;
      this.trackId = track.id;
      this.trackLoopRunning = true;

      const loop = async () => {
        try {
          while (this.active && this.trackReader === reader) {
            const { value: frame, done } = await reader.read();
            if (done || !frame) break;
            try {
              if (!this.active || this.isPaused?.()) continue;
              const now = performance.now();
              const tier = this.getCurrentTier();
              const minGap = 1000 / tier.fps;
              const anyNeedKey = [...this.encoders.values()].some((e) => e.needKey) || this.encoders.size === 0;
              if (!anyNeedKey && now - this.lastEncodedTs < minGap * 0.88) {
                continue;
              }
              this.lastFrameReceivedTs = now;
              this.lastEncodedTs = now;
              await this.#encodeVideoFrame(frame);
            } finally {
              try {
                frame.close();
              } catch {}
            }
          }
        } catch {
          // Track ended or replaced
        } finally {
          if (this.trackReader === reader) {
            this.trackLoopRunning = false;
            this.trackReader = null;
          }
        }
      };
      loop();
    } catch {
      this.trackLoopRunning = false;
      this.trackReader = null;
      if (!this.videoTimer) {
        this.videoTimer = setInterval(() => {
          this.#encodeFromVideoEl().catch(() => {});
        }, 22);
      }
    }
  }

  #stopTrackReader() {
    const r = this.trackReader;
    this.trackReader = null;
    this.trackId = null;
    this.trackLoopRunning = false;
    if (r) {
      try {
        r.cancel().catch(() => {});
      } catch {}
    }
  }

  syncAudioSource() {
    if (!this.active || !this.wantsAudio) return;
    const stream = this.getAudioStream?.();
    const audioTrack = stream?.getAudioTracks?.().find((t) => t.readyState === 'live') || null;
    if (!audioTrack) {
      this.#stopAudio();
      return;
    }
    if (this.audioTrackId === audioTrack.id && this.audioCtx) {
      return;
    }
    this.#stopAudio();
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      let ctx;
      try {
        ctx = new AudioCtx({ sampleRate: 24000 });
      } catch {
        ctx = new AudioCtx();
      }
      const singleStream = new MediaStream([audioTrack]);
      const source = ctx.createMediaStreamSource(singleStream);
      const proc = ctx.createScriptProcessor(1024, 1, 1);
      const silentGain = ctx.createGain();
      silentGain.gain.value = 0;

      const sampleRate = Math.min(65535, Math.round(ctx.sampleRate || 24000));
      proc.onaudioprocess = (ev) => {
        if (!this.active || !this.wantsAudio || this.isPaused?.()) return;
        const ws = this.getWs?.();
        if (!ws || ws.readyState !== WebSocket.OPEN || ws.bufferedAmount > 512 * 1024) return;
        const input = ev.inputBuffer.getChannelData(0);
        const len = input.length;

        // Silence gate: avoid wasting 48 KB/s on silent desktops
        let peak = 0;
        for (let i = 0; i < len; i += 4) {
          const a = Math.abs(input[i]);
          if (a > peak) peak = a;
        }
        const now = performance.now();
        if (peak >= 0.0006) {
          this.lastAudibleTs = now;
        } else if (now - this.lastAudibleTs > 600) {
          return;
        }

        const packet = new ArrayBuffer(8 + len * 2);
        const view = new DataView(packet);
        view.setUint8(0, PKT_AUDIO_PCM);
        view.setUint8(1, 1);
        view.setUint16(2, sampleRate, false);
        view.setUint32(4, (this.audioSeq = (this.audioSeq + 1) >>> 0), false);
        const pcm = new Int16Array(packet, 8, len);
        for (let i = 0; i < len; i += 1) {
          const s = Math.max(-1, Math.min(1, input[i]));
          pcm[i] = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
        }
        try {
          ws.send(packet);
        } catch {}
      };

      source.connect(proc);
      proc.connect(silentGain);
      silentGain.connect(ctx.destination);
      if (ctx.state === 'suspended') {
        ctx.resume().catch(() => {});
      }

      this.audioCtx = ctx;
      this.audioSource = source;
      this.audioProc = proc;
      this.audioSilentGain = silentGain;
      this.audioTrackId = audioTrack.id;
    } catch {
      this.#stopAudio();
    }
  }

  async #ensureEncoder(mode, width, height, tier) {
    const existing = this.encoders.get(mode);
    if (
      existing &&
      existing.width === width &&
      existing.height === height &&
      existing.bitrate === tier.bitrate &&
      existing.fps === tier.fps &&
      existing.encoder.state === 'configured'
    ) {
      return existing;
    }

    // Serialize encoder initialization per mode to prevent cold-start race condition
    const pendingKey = `${mode}:${width}x${height}:${tier.bitrate}:${tier.fps}`;
    if (this.encoderInitPromises.has(pendingKey)) {
      return this.encoderInitPromises.get(pendingKey);
    }

    const initPromise = (async () => {
      try {
        const cur = this.encoders.get(mode);
        if (
          cur &&
          cur.width === width &&
          cur.height === height &&
          cur.bitrate === tier.bitrate &&
          cur.fps === tier.fps &&
          cur.encoder.state === 'configured'
        ) {
          return cur;
        }

        const isH264 = mode === 'webcodecs-h264';
        let chosenConfig = null;
        if (isH264) {
          for (const codec of H264_CODEC_CANDIDATES) {
            const candidate = {
              codec,
              avc: { format: 'annexb' },
              width,
              height,
              bitrate: tier.bitrate,
              framerate: tier.fps,
              latencyMode: 'realtime',
              bitrateMode: 'variable',
            };
            const sup = await VideoEncoder.isConfigSupported(candidate).catch(() => null);
            if (sup?.supported) {
              chosenConfig = candidate;
              break;
            }
          }
        } else {
          const candidate = {
            codec: VP8_CODEC,
            width,
            height,
            bitrate: tier.bitrate,
            framerate: tier.fps,
            latencyMode: 'realtime',
          };
          const sup = await VideoEncoder.isConfigSupported(candidate).catch(() => null);
          if (sup?.supported) chosenConfig = candidate;
        }

        if (!chosenConfig) {
          this.unsupportedModes.add(mode);
          if (!this.jpegTimer && this.active) {
            this.jpegTimer = setInterval(() => {
              this.#tickJpeg();
            }, 75);
          }
          return null;
        }

        // Reuse same VideoEncoder via reconfigure() if codec matches, avoiding pipeline tear-down
        if (cur && cur.codec === chosenConfig.codec && cur.encoder.state === 'configured') {
          try {
            cur.width = width;
            cur.height = height;
            cur.bitrate = tier.bitrate;
            cur.fps = tier.fps;
            cur.needKey = true;
            cur.encoder.configure(chosenConfig);
            return cur;
          } catch {
            try { cur.encoder.close(); } catch {}
            this.encoders.delete(mode);
          }
        } else if (cur) {
          try { cur.encoder.close(); } catch {}
          this.encoders.delete(mode);
        }

        const entry = {
          encoder: null,
          codec: chosenConfig.codec,
          width,
          height,
          bitrate: tier.bitrate,
          fps: tier.fps,
          frameCount: 0,
          needKey: true,
        };

        const encoder = new VideoEncoder({
          output: (chunk) => {
            const ws = this.getWs?.();
            if (!ws || ws.readyState !== WebSocket.OPEN) return;
            const isKey = chunk.type === 'key';
            if (!isKey && ws.bufferedAmount > 768 * 1024) {
              this.noteCongestion();
              return;
            }
            const pkt = new Uint8Array(10 + chunk.byteLength);
            const view = new DataView(pkt.buffer);
            view.setUint8(0, PKT_VIDEO_WEBCODECS);
            view.setUint8(1, (isKey ? 0x01 : 0x00) | (isH264 ? 0x02 : 0x00));
            view.setUint32(2, Math.floor((chunk.timestamp || 0) / 1000) >>> 0, false);
            view.setUint16(6, entry.width, false);
            view.setUint16(8, entry.height, false);
            chunk.copyTo(pkt.subarray(10));
            try {
              ws.send(pkt.buffer);
            } catch {}
          },
          error: () => {
            try { encoder.close(); } catch {}
            if (this.encoders.get(mode) === entry) {
              this.encoders.delete(mode);
            }
          },
        });
        encoder.configure(chosenConfig);
        entry.encoder = encoder;
        this.encoders.set(mode, entry);
        return entry;
      } finally {
        this.encoderInitPromises.delete(pendingKey);
      }
    })();

    this.encoderInitPromises.set(pendingKey, initPromise);
    return initPromise;
  }

  async #encodeVideoFrame(sourceFrame) {
    const ws = this.getWs?.();
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    if (ws.bufferedAmount > 900 * 1024) {
      this.noteCongestion();
      return;
    }

    const srcW = sourceFrame.displayWidth || sourceFrame.codedWidth || 1280;
    const srcH = sourceFrame.displayHeight || sourceFrame.codedHeight || 720;
    const tier = this.getCurrentTier();
    const { width, height } = calcScaledDimensions(srcW, srcH, tier.maxW, tier.maxH);
    const tsUs = Math.round(performance.now() * 1000);

    for (const mode of ['webcodecs-h264', 'webcodecs-vp8']) {
      if (!this.modes.has(mode) || this.unsupportedModes.has(mode)) continue;
      const entry = await this.#ensureEncoder(mode, width, height, tier);
      if (!entry || entry.encoder.state !== 'configured' || entry.encoder.encodeQueueSize >= 3) {
        continue;
      }
      // Clone GPU VideoFrame directly — zero canvas GPU->CPU readback!
      let frameToEncode = null;
      try {
        frameToEncode = new VideoFrame(sourceFrame, { timestamp: tsUs });
        const keyFrame = entry.needKey || entry.frameCount === 15 || entry.frameCount % (tier.fps * 2) === 0;
        entry.needKey = false;
        entry.frameCount += 1;
        entry.encoder.encode(frameToEncode, { keyFrame });
      } catch {
        entry.needKey = true;
      } finally {
        try { frameToEncode?.close(); } catch {}
      }
    }
  }

  async #encodeFromVideoEl() {
    if (!this.active || this.videoTickInFlight || this.isPaused?.()) return;
    const ws = this.getWs?.();
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    if (ws.bufferedAmount > 900 * 1024) {
      this.noteCongestion();
      return;
    }
    const videoEl = this.getVideoEl?.();
    if (!videoEl || videoEl.readyState < 2 || !videoEl.videoWidth || !videoEl.videoHeight) return;

    const now = performance.now();
    const tier = this.getCurrentTier();
    const anyNeedKey = [...this.encoders.values()].some((e) => e.needKey) || this.encoders.size === 0;
    if (!anyNeedKey && now - this.lastEncodedTs < (1000 / tier.fps) * 0.88) {
      return;
    }

    this.videoTickInFlight = true;
    try {
      this.lastEncodedTs = now;
      this.lastFrameReceivedTs = now;
      const { width, height } = calcScaledDimensions(videoEl.videoWidth, videoEl.videoHeight, tier.maxW, tier.maxH);
      const tsUs = Math.round(now * 1000);

      for (const mode of ['webcodecs-h264', 'webcodecs-vp8']) {
        if (!this.modes.has(mode) || this.unsupportedModes.has(mode)) continue;
        const entry = await this.#ensureEncoder(mode, width, height, tier);
        if (!entry || entry.encoder.state !== 'configured' || entry.encoder.encodeQueueSize >= 3) {
          continue;
        }
        let vf = null;
        try {
          vf = new VideoFrame(videoEl, { timestamp: tsUs });
          const keyFrame = entry.needKey || entry.frameCount % (tier.fps * 2) === 0;
          entry.needKey = false;
          entry.frameCount += 1;
          entry.encoder.encode(vf, { keyFrame });
        } catch {
          entry.needKey = true;
        } finally {
          try { vf?.close(); } catch {}
        }
      }
    } finally {
      this.videoTickInFlight = false;
    }
  }

  #tickJpeg() {
    if (!this.active || this.jpegInFlight || this.isPaused?.()) return;
    const ws = this.getWs?.();
    if (!ws || ws.readyState !== WebSocket.OPEN || ws.bufferedAmount > 512 * 1024) return;
    const videoEl = this.getVideoEl?.();
    if (!videoEl || videoEl.readyState < 2 || !videoEl.videoWidth || !videoEl.videoHeight) return;

    const { width, height } = calcScaledDimensions(videoEl.videoWidth, videoEl.videoHeight, 1280, 720);
    if (!this.jpegCanvas) {
      this.jpegCanvas = document.createElement('canvas');
      this.jpegCtx = this.jpegCanvas.getContext('2d', { alpha: false });
    }
    if (this.jpegCanvas.width !== width || this.jpegCanvas.height !== height) {
      this.jpegCanvas.width = width;
      this.jpegCanvas.height = height;
    }
    this.jpegCtx.drawImage(videoEl, 0, 0, width, height);
    this.jpegInFlight = true;
    const tsMs = Math.floor(performance.now()) >>> 0;

    this.jpegCanvas.toBlob(
      async (blob) => {
        try {
          if (!blob || !this.active) return;
          const sock = this.getWs?.();
          if (!sock || sock.readyState !== WebSocket.OPEN || sock.bufferedAmount > 512 * 1024) return;
          const imgBuf = await blob.arrayBuffer();
          const pkt = new Uint8Array(10 + imgBuf.byteLength);
          const view = new DataView(pkt.buffer);
          view.setUint8(0, PKT_VIDEO_IMAGE);
          view.setUint8(1, 0); // jpeg
          view.setUint32(2, tsMs, false);
          view.setUint16(6, width, false);
          view.setUint16(8, height, false);
          pkt.set(new Uint8Array(imgBuf), 10);
          sock.send(pkt.buffer);
        } catch {
          // Ignore frame errors
        } finally {
          this.jpegInFlight = false;
        }
      },
      'image/jpeg',
      0.74
    );
  }

  #stopWebCodecsCapture() {
    this.#stopTrackReader();
    if (this.videoTimer) {
      clearInterval(this.videoTimer);
      this.videoTimer = null;
    }
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
    if (this.tierMonitorTimer) {
      clearInterval(this.tierMonitorTimer);
      this.tierMonitorTimer = null;
    }
    this.videoTickInFlight = false;
    for (const entry of this.encoders.values()) {
      try { entry.encoder.close(); } catch {}
    }
    this.encoders.clear();
    this.encoderInitPromises.clear();
  }

  #stopAudio() {
    try { this.audioProc?.disconnect(); } catch {}
    try { this.audioSource?.disconnect(); } catch {}
    try { this.audioSilentGain?.disconnect(); } catch {}
    try { this.audioCtx?.close(); } catch {}
    this.audioProc = null;
    this.audioSource = null;
    this.audioSilentGain = null;
    this.audioCtx = null;
    this.audioTrackId = null;
  }

  stop() {
    this.active = false;
    this.modes.clear();
    this.wantsAudio = false;
    this.#stopWebCodecsCapture();
    if (this.jpegTimer) {
      clearInterval(this.jpegTimer);
      this.jpegTimer = null;
    }
    this.jpegInFlight = false;
    this.#stopAudio();
  }
}

export class ViewerWsMediaPlayer {
  constructor({ canvasEl, onFrame, onNeedKeyFrame, onFallbackToJpeg, onAudioSuspended }) {
    this.canvasEl = canvasEl;
    this.ctx = canvasEl ? canvasEl.getContext('2d', { alpha: false }) : null;
    this.onFrame = onFrame;
    this.onNeedKeyFrame = onNeedKeyFrame;
    this.onFallbackToJpeg = onFallbackToJpeg;
    this.onAudioSuspended = onAudioSuspended;

    this.active = false;
    this.mode = null;
    this.decoder = null;
    this.decoderCodec = null;
    this.decoderWidth = 0;
    this.decoderHeight = 0;
    this.waitingKeyFrame = true;
    this.decoderErrorCount = 0;
    this.firstFrameTimer = null;
    this.jpegPainting = false;

    this.width = 0;
    this.height = 0;
    this.frameTimestamps = [];
    this.bytesReceived = 0;

    this.audioCtx = null;
    this.audioGain = null;
    this.nextAudioTime = 0;
    this.volume = 0.65;
  }

  start(mode) {
    this.stop();
    this.active = true;
    this.mode = mode;
    this.waitingKeyFrame = mode !== 'jpeg';
    this.decoderErrorCount = 0;
    this.frameTimestamps = [];
    this.bytesReceived = 0;
    if (this.canvasEl) {
      this.canvasEl.classList.remove('hidden');
    }
    if (mode !== 'jpeg') {
      this.firstFrameTimer = setTimeout(() => {
        if (this.active && this.mode !== 'jpeg' && this.width === 0) {
          this.mode = 'jpeg';
          this.onFallbackToJpeg?.();
        }
      }, 4500);
    }
  }

  setVolume(vol01) {
    this.volume = Math.max(0, Math.min(1, Number(vol01) || 0));
    if (this.audioGain && this.audioCtx) {
      this.audioGain.gain.setTargetAtTime(this.volume, this.audioCtx.currentTime, 0.03);
    }
  }

  resumeAudio() {
    this.#ensureAudio();
    if (this.audioCtx && this.audioCtx.state === 'suspended') {
      return this.audioCtx.resume().catch(() => {});
    }
    return Promise.resolve();
  }

  getFps() {
    const now = performance.now();
    while (this.frameTimestamps.length && now - this.frameTimestamps[0] > 1000) {
      this.frameTimestamps.shift();
    }
    return this.frameTimestamps.length;
  }

  handleBinaryPacket(buf) {
    if (!this.active || !(buf instanceof ArrayBuffer) || buf.byteLength < 8) return;
    this.bytesReceived += buf.byteLength;
    const view = new DataView(buf);
    const pktType = view.getUint8(0);

    if (pktType === PKT_VIDEO_WEBCODECS) {
      this.#handleWebCodecsPacket(buf, view);
    } else if (pktType === PKT_VIDEO_IMAGE) {
      this.#handleImagePacket(buf, view);
    } else if (pktType === PKT_AUDIO_PCM) {
      this.#handleAudioPacket(buf, view);
    }
  }

  #ensureDecoder(isH264, width, height) {
    const targetCodec = isH264 ? H264_CODEC_CANDIDATES[0] : VP8_CODEC;
    if (
      this.decoder &&
      this.decoderCodec === targetCodec &&
      this.decoderWidth === width &&
      this.decoderHeight === height &&
      this.decoder.state === 'configured'
    ) {
      return this.decoder;
    }
    if (this.decoder) {
      try { this.decoder.close(); } catch {}
      this.decoder = null;
    }
    if (typeof VideoDecoder !== 'function') return null;

    const dec = new VideoDecoder({
      output: (frame) => {
        try {
          if (!this.active || !this.canvasEl || !this.ctx) return;
          if (this.firstFrameTimer) {
            clearTimeout(this.firstFrameTimer);
            this.firstFrameTimer = null;
          }
          const w = frame.displayWidth || frame.codedWidth || width || 1280;
          const h = frame.displayHeight || frame.codedHeight || height || 720;
          if (this.canvasEl.width !== w || this.canvasEl.height !== h) {
            this.canvasEl.width = w;
            this.canvasEl.height = h;
          }
          this.ctx.drawImage(frame, 0, 0, w, h);
          this.width = w;
          this.height = h;
          this.frameTimestamps.push(performance.now());
          this.onFrame?.({ width: w, height: h });
        } finally {
          frame.close();
        }
      },
      error: () => {
        this.decoderErrorCount += 1;
        this.waitingKeyFrame = true;
        try { dec.close(); } catch {}
        if (this.decoder === dec) this.decoder = null;
        if (this.decoderErrorCount >= 2 && this.mode !== 'jpeg') {
          this.mode = 'jpeg';
          this.onFallbackToJpeg?.();
        } else {
          this.onNeedKeyFrame?.();
        }
      },
    });
    const cfg = { codec: targetCodec, optimizeForLatency: true };
    if (width > 0 && height > 0) {
      cfg.codedWidth = width;
      cfg.codedHeight = height;
    }
    dec.configure(cfg);
    this.decoder = dec;
    this.decoderCodec = targetCodec;
    this.decoderWidth = width;
    this.decoderHeight = height;
    this.waitingKeyFrame = true;
    return dec;
  }

  #handleWebCodecsPacket(buf, view) {
    if (buf.byteLength <= 10) return;
    const flags = view.getUint8(1);
    const isKey = (flags & 0x01) !== 0;
    const isH264 = (flags & 0x02) !== 0;
    const tsMs = view.getUint32(2, false);
    const width = view.getUint16(6, false);
    const height = view.getUint16(8, false);

    const dec = this.#ensureDecoder(isH264, width, height);
    if (!dec) return;
    if (this.waitingKeyFrame) {
      if (!isKey) return;
      this.waitingKeyFrame = false;
    }
    if (!isKey && dec.decodeQueueSize > 5) {
      this.waitingKeyFrame = true;
      this.onNeedKeyFrame?.();
      return;
    }

    try {
      const chunk = new EncodedVideoChunk({
        type: isKey ? 'key' : 'delta',
        timestamp: tsMs * 1000,
        data: new Uint8Array(buf, 10),
      });
      dec.decode(chunk);
    } catch {
      this.waitingKeyFrame = true;
      this.onNeedKeyFrame?.();
    }
  }

  #handleImagePacket(buf, view) {
    if (buf.byteLength <= 10 || this.jpegPainting || !this.canvasEl || !this.ctx) return;
    const fmt = view.getUint8(1);
    const mime = fmt === 1 ? 'image/webp' : 'image/jpeg';
    const blob = new Blob([new Uint8Array(buf, 10)], { type: mime });
    this.jpegPainting = true;

    const paint = (imgSource, w, h) => {
      if (!this.active || !this.canvasEl || !this.ctx) return;
      if (this.canvasEl.width !== w || this.canvasEl.height !== h) {
        this.canvasEl.width = w;
        this.canvasEl.height = h;
      }
      this.ctx.drawImage(imgSource, 0, 0, w, h);
      this.width = w;
      this.height = h;
      this.frameTimestamps.push(performance.now());
      this.onFrame?.({ width: w, height: h });
    };

    if (typeof createImageBitmap === 'function') {
      createImageBitmap(blob)
        .then((bmp) => {
          try {
            paint(bmp, bmp.width, bmp.height);
          } finally {
            bmp.close();
          }
        })
        .catch(() => {})
        .finally(() => {
          this.jpegPainting = false;
        });
    } else {
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => {
        paint(img, img.naturalWidth, img.naturalHeight);
        URL.revokeObjectURL(url);
        this.jpegPainting = false;
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        this.jpegPainting = false;
      };
      img.src = url;
    }
  }

  #ensureAudio() {
    if (this.audioCtx) return this.audioCtx;
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return null;
    try {
      const ctx = new AudioCtx();
      const gain = ctx.createGain();
      gain.gain.value = this.volume;
      gain.connect(ctx.destination);
      this.audioCtx = ctx;
      this.audioGain = gain;
      this.nextAudioTime = 0;
      return ctx;
    } catch {
      return null;
    }
  }

  #handleAudioPacket(buf, view) {
    if (buf.byteLength <= 8) return;
    const ctx = this.#ensureAudio();
    if (!ctx || !this.audioGain) return;
    if (ctx.state === 'suspended') {
      this.onAudioSuspended?.();
      return;
    }
    const sampleRate = view.getUint16(2, false) || 24000;
    const sampleCount = Math.floor((buf.byteLength - 8) / 2);
    if (sampleCount <= 0) return;

    const audioBuf = ctx.createBuffer(1, sampleCount, sampleRate);
    const ch = audioBuf.getChannelData(0);
    const pcm = new Int16Array(buf, 8, sampleCount);
    for (let i = 0; i < sampleCount; i += 1) {
      ch[i] = pcm[i] / 32768;
    }

    const now = ctx.currentTime;
    if (this.nextAudioTime < now || this.nextAudioTime > now + 0.35) {
      this.nextAudioTime = now + 0.05;
    }
    const src = ctx.createBufferSource();
    src.buffer = audioBuf;
    src.connect(this.audioGain);
    src.start(this.nextAudioTime);
    this.nextAudioTime += audioBuf.duration;
  }

  stop() {
    this.active = false;
    this.mode = null;
    this.waitingKeyFrame = true;
    this.jpegPainting = false;
    this.width = 0;
    this.height = 0;
    this.frameTimestamps = [];
    if (this.firstFrameTimer) {
      clearTimeout(this.firstFrameTimer);
      this.firstFrameTimer = null;
    }
    if (this.decoder) {
      try { this.decoder.close(); } catch {}
      this.decoder = null;
      this.decoderCodec = null;
      this.decoderWidth = 0;
      this.decoderHeight = 0;
    }
    if (this.audioCtx) {
      try { this.audioCtx.close(); } catch {}
      this.audioCtx = null;
      this.audioGain = null;
      this.nextAudioTime = 0;
    }
    if (this.canvasEl) {
      this.canvasEl.classList.add('hidden');
    }
  }
}
