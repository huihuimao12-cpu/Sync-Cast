/**
 * WebRTC native-resolution & native-framerate engine for SyncCast.
 * Pure helpers are side-effect free so they can be imported in Node tests as well.
 */

export function buildCaptureConstraints({
  width,
  height,
  refreshRate,
  includeAudio = true,
}) {
  const video = {
    cursor: 'always',
    resizeMode: 'none',
  };

  if (Number.isFinite(width) && width > 0) {
    video.width = { ideal: width };
  }
  if (Number.isFinite(height) && height > 0) {
    video.height = { ideal: height };
  }
  if (Number.isFinite(refreshRate) && refreshRate > 0) {
    video.frameRate = { ideal: refreshRate, max: refreshRate };
  }

  return {
    video,
    audio: includeAudio
      ? {
          restrictOwnAudio: true,
          suppressLocalAudioPlayback: false,
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
          channelCount: 2,
          sampleRate: 48000,
        }
      : false,
    surfaceSwitching: 'include',
    monitorTypeSurfaces: 'include',
  };
}

/**
 * Raise WebRTC SDP video bandwidth ceilings and initial bitrate hints
 * so high-resolution / high-FPS screen streams start crisp immediately.
 */
export function tuneSdp(sdp, options = {}) {
  if (!sdp || typeof sdp !== 'string') return sdp;

  const maxBitrateKbps = Math.max(2000, Number(options.maxBitrateKbps || 50000));
  const minBitrateKbps = Math.max(500, Math.min(maxBitrateKbps, Number(options.minBitrateKbps || 6000)));
  const startBitrateKbps = Math.max(
    minBitrateKbps,
    Math.min(maxBitrateKbps, Number(options.startBitrateKbps || Math.round(maxBitrateKbps * 0.5)))
  );

  const lineEnding = sdp.includes('\r\n') ? '\r\n' : '\n';
  const lines = sdp.split(/\r?\n/);
  const result = [];
  let inVideo = false;
  let inAudio = false;
  let insertedBandwidth = false;
  const audioStereo = options.audioStereo !== false;
  const audioMaxBitrateBps = Math.max(64000, Number(options.audioMaxBitrateKbps || 256) * 1000);
  const opusPts = new Set();

  for (const line of lines) {
    const m = /^a=rtpmap:(\d+)\s+opus\/48000/i.exec(line);
    if (m) opusPts.add(m[1]);
  }

  const pushBandwidthLines = () => {
    result.push(`b=AS:${maxBitrateKbps}`);
    result.push(`b=TIAS:${maxBitrateKbps * 1000}`);
    insertedBandwidth = true;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];

    if (line.startsWith('m=')) {
      if (inVideo && !insertedBandwidth) {
        pushBandwidthLines();
      }
      inVideo = line.startsWith('m=video ');
      inAudio = line.startsWith('m=audio ');
      insertedBandwidth = false;
      result.push(line);
      continue;
    }

    if (inVideo) {
      if (line.startsWith('b=AS:') || line.startsWith('b=TIAS:')) {
        continue;
      }
      if (line.startsWith('c=')) {
        result.push(line);
        if (!insertedBandwidth) {
          pushBandwidthLines();
        }
        continue;
      }
      if (line.startsWith('a=') && !insertedBandwidth) {
        pushBandwidthLines();
      }
      if (line.startsWith('a=fmtp:')) {
        let updated = line
          .replace(/;?\s*x-google-min-bitrate=\d+/g, '')
          .replace(/;?\s*x-google-start-bitrate=\d+/g, '')
          .replace(/;?\s*x-google-max-bitrate=\d+/g, '');
        const sep = updated.includes(' ') && !updated.endsWith(' ') ? ';' : '';
        updated = `${updated}${sep}x-google-min-bitrate=${minBitrateKbps};x-google-start-bitrate=${startBitrateKbps};x-google-max-bitrate=${maxBitrateKbps}`;
        result.push(updated);
        continue;
      }
    }

    if (inAudio && audioStereo && line.startsWith('a=fmtp:')) {
      const ptMatch = /^a=fmtp:(\d+)\s*(.*)$/.exec(line);
      if (ptMatch && opusPts.has(ptMatch[1])) {
        let paramsStr = ptMatch[2]
          .replace(/;?\s*stereo=[01]/g, '')
          .replace(/;?\s*sprop-stereo=[01]/g, '')
          .replace(/;?\s*maxaveragebitrate=\d+/g, '')
          .replace(/;?\s*maxplaybackrate=\d+/g, '')
          .replace(/;?\s*useinbandfec=[01]/g, '')
          .replace(/;?\s*usedtx=[01]/g, '')
          .replace(/^;+/, '')
          .trim();
        const extra = `stereo=1;sprop-stereo=1;maxaveragebitrate=${audioMaxBitrateBps};maxplaybackrate=48000;useinbandfec=1;usedtx=0`;
        paramsStr = paramsStr ? `${paramsStr};${extra}` : extra;
        result.push(`a=fmtp:${ptMatch[1]} ${paramsStr}`);
        continue;
      }
    }

    result.push(line);
  }

  if (inVideo && !insertedBandwidth) {
    pushBandwidthLines();
  }

  return result.join(lineEnding);
}

/**
 * Sync video and audio tracks on a host-to-viewer PeerConnection, tracking explicit
 * sender references so audio off->on transitions never lose track of a null sender.
 */
export async function syncPeerTracks(peerState, newStream, lockOptions = {}) {
  const { pc } = peerState;
  const newVideo = newStream.getVideoTracks()[0] || null;
  const newAudio = newStream.getAudioTracks()[0] || null;
  let needsRenegotiation = false;

  if (!newVideo) {
    throw new Error('新投屏流不包含有效视频轨道');
  }

  if (peerState.videoSender) {
    await peerState.videoSender.replaceTrack(newVideo);
    await applySenderLock(peerState.videoSender, lockOptions);
  } else {
    peerState.videoSender = pc.addTrack(newVideo, newStream);
    await applySenderLock(peerState.videoSender, lockOptions);
    needsRenegotiation = true;
  }

  if (newAudio) {
    const audioOpts = lockOptions.audioMaxBitrateKbps
      ? { maxBitrateKbps: lockOptions.audioMaxBitrateKbps }
      : undefined;
    if (peerState.audioSender) {
      await peerState.audioSender.replaceTrack(newAudio);
      await applyAudioSenderLock(peerState.audioSender, audioOpts);
    } else {
      peerState.audioSender = pc.addTrack(newAudio, newStream);
      await applyAudioSenderLock(peerState.audioSender, audioOpts);
      needsRenegotiation = true;
    }
  } else if (peerState.audioSender) {
    await peerState.audioSender.replaceTrack(null);
  }

  return { needsRenegotiation };
}

export function applyCodecPreference(pc, preferredCodec = 'AUTO') {
  if (!preferredCodec || preferredCodec === 'AUTO') return;
  if (typeof RTCRtpSender === 'undefined' || !RTCRtpSender.getCapabilities) return;

  const caps = RTCRtpSender.getCapabilities('video');
  if (!caps?.codecs?.length) return;

  const targetMime = `video/${preferredCodec.toLowerCase()}`;
  const preferred = [];
  const rest = [];
  for (const codec of caps.codecs) {
    if (codec.mimeType.toLowerCase() === targetMime) {
      preferred.push(codec);
    } else {
      rest.push(codec);
    }
  }
  if (!preferred.length) return;

  for (const transceiver of pc.getTransceivers()) {
    if (
      transceiver.sender?.track?.kind === 'video' ||
      transceiver.receiver?.track?.kind === 'video'
    ) {
      if (typeof transceiver.setCodecPreferences === 'function') {
        try {
          transceiver.setCodecPreferences([...preferred, ...rest]);
        } catch {
          // Ignore unsupported codec preference errors
        }
      }
    }
  }
}

/**
 * Compute per-viewer encoding & SDP bitrate profile so 1 viewer enjoys full native
 * resolution & refresh rate while 2-6+ viewers share host uplink and GPU NVENC budget
 * smoothly without dropping to 1-3 FPS or spiking RTT to 300ms+.
 */
export function computeViewerEncodingProfile({
  viewerCount = 1,
  totalBitrateMbps = 60,
  captureWidth = 1920,
  captureHeight = 1080,
  captureFps = 60,
  preferredDegradation = 'maintain-resolution',
  preferredCodec = 'AUTO',
} = {}) {
  const n = Math.max(1, Math.floor(Number(viewerCount) || 1));
  const totalMbps = Math.max(4, Number(totalBitrateMbps) || 60);
  const srcHeight = Math.max(360, Number(captureHeight) || 1080);
  const srcFps = Math.max(15, Math.round(Number(captureFps) || 60));

  if (n === 1) {
    const maxBitrateMbps = totalMbps;
    const minBitrateKbps = Math.min(2500, Math.max(400, Math.round(maxBitrateMbps * 100)));
    const startBitrateKbps = Math.min(
      20000,
      Math.max(minBitrateKbps, Math.round(maxBitrateMbps * 350))
    );
    return {
      viewerCount: 1,
      maxBitrateMbps,
      maxBitrateKbps: Math.round(maxBitrateMbps * 1000),
      minBitrateKbps,
      startBitrateKbps,
      targetFps: srcFps,
      scaleResolutionDownBy: 1.0,
      degradationPreference: preferredDegradation || 'maintain-resolution',
      codec: preferredCodec || 'AUTO',
      audioMaxBitrateKbps: 256,
      modeLabel: '单人原画',
    };
  }

  let maxBitrateMbps;
  let minBitrateKbps;
  let startBitrateKbps;
  let targetFps;
  let targetHeightCap;
  let degradationPreference;
  let audioMaxBitrateKbps;
  let modeLabel;

  if (n === 2) {
    maxBitrateMbps = Math.max(4, Math.min(18, Number(((totalMbps * 0.85) / 2).toFixed(1))));
    minBitrateKbps = 600;
    startBitrateKbps = Math.min(5000, Math.round(maxBitrateMbps * 350));
    targetFps = Math.min(srcFps, 60);
    targetHeightCap = 1440;
    degradationPreference = 'balanced';
    audioMaxBitrateKbps = 192;
    modeLabel = '多人均衡 (2人)';
  } else if (n <= 4) {
    maxBitrateMbps = Math.max(3, Math.min(10, Number(((totalMbps * 0.82) / n).toFixed(1))));
    minBitrateKbps = 450;
    startBitrateKbps = Math.min(3200, Math.round(maxBitrateMbps * 350));
    targetFps = Math.min(srcFps, 60);
    targetHeightCap = 1080;
    degradationPreference = 'balanced';
    audioMaxBitrateKbps = 160;
    modeLabel = `多人均衡 (${n}人)`;
  } else if (n <= 6) {
    maxBitrateMbps = Math.max(2.5, Math.min(6.5, Number(((totalMbps * 0.8) / n).toFixed(1))));
    minBitrateKbps = 350;
    startBitrateKbps = Math.min(2200, Math.round(maxBitrateMbps * 350));
    targetFps = Math.min(srcFps, 60);
    targetHeightCap = 900;
    degradationPreference = 'maintain-framerate';
    audioMaxBitrateKbps = 128;
    modeLabel = `多人流畅 (${n}人)`;
  } else {
    maxBitrateMbps = Math.max(1.8, Math.min(4.5, Number(((totalMbps * 0.78) / n).toFixed(1))));
    minBitrateKbps = 300;
    startBitrateKbps = Math.min(1500, Math.round(maxBitrateMbps * 350));
    targetFps = Math.min(srcFps, 30);
    targetHeightCap = 720;
    degradationPreference = 'maintain-framerate';
    audioMaxBitrateKbps = 128;
    modeLabel = `多人高并发 (${n}人)`;
  }

  const scaleResolutionDownBy =
    srcHeight > targetHeightCap ? Number((srcHeight / targetHeightCap).toFixed(2)) : 1.0;

  return {
    viewerCount: n,
    maxBitrateMbps,
    maxBitrateKbps: Math.round(maxBitrateMbps * 1000),
    minBitrateKbps,
    startBitrateKbps: Math.max(minBitrateKbps, startBitrateKbps),
    targetFps: Math.max(15, targetFps),
    scaleResolutionDownBy,
    degradationPreference,
    // Prefer hardware-accelerated H.264 for multi-viewer encoding when user left codec on AUTO
    codec: !preferredCodec || preferredCodec === 'AUTO' ? 'H264' : preferredCodec,
    audioMaxBitrateKbps,
    modeLabel,
  };
}

export async function applySenderLock(sender, options = {}) {
  if (!sender || typeof sender.getParameters !== 'function') return false;

  const targetFps = Math.max(15, Number(options.targetFps || 60));
  const maxBitrateMbps = Math.max(1.2, Number(options.maxBitrateMbps || 50));
  const scaleResolutionDownBy = Math.max(1.0, Number(options.scaleResolutionDownBy || 1.0));
  const degradationPreference = options.degradationPreference || 'maintain-resolution';

  const params = sender.getParameters();
  if (!params.encodings || params.encodings.length === 0) {
    params.encodings = [{}];
  }

  params.degradationPreference = degradationPreference;
  params.encodings[0].scaleResolutionDownBy = scaleResolutionDownBy;
  params.encodings[0].maxFramerate = targetFps;
  params.encodings[0].maxBitrate = Math.round(maxBitrateMbps * 1_000_000);
  params.encodings[0].priority = 'high';
  params.encodings[0].networkPriority = 'high';

  try {
    await sender.setParameters(params);
    return true;
  } catch {
    // Fallback without optional properties on engines that reject them
    try {
      const fallback = sender.getParameters();
      if (!fallback.encodings || fallback.encodings.length === 0) {
        fallback.encodings = [{}];
      }
      fallback.degradationPreference = degradationPreference;
      fallback.encodings[0].scaleResolutionDownBy = scaleResolutionDownBy;
      fallback.encodings[0].maxFramerate = targetFps;
      fallback.encodings[0].maxBitrate = Math.round(maxBitrateMbps * 1_000_000);
      await sender.setParameters(fallback);
      return true;
    } catch {
      return false;
    }
  }
}

/**
 * Keep shared system audio at high network priority and stereo bitrate
 * so high-bitrate video bursts never starve or chop audio packets.
 */
export async function applyAudioSenderLock(sender, { maxBitrateKbps = 256 } = {}) {
  if (!sender || typeof sender.getParameters !== 'function') return false;
  const params = sender.getParameters();
  if (!params.encodings || params.encodings.length === 0) {
    params.encodings = [{}];
  }
  params.encodings[0].maxBitrate = Math.max(32000, Number(maxBitrateKbps) * 1000);
  params.encodings[0].priority = 'high';
  params.encodings[0].networkPriority = 'high';

  try {
    await sender.setParameters(params);
    return true;
  } catch {
    try {
      const fallback = sender.getParameters();
      if (!fallback.encodings || fallback.encodings.length === 0) {
        fallback.encodings = [{}];
      }
      fallback.encodings[0].maxBitrate = Math.max(32000, Number(maxBitrateKbps) * 1000);
      await sender.setParameters(fallback);
      return true;
    } catch {
      return false;
    }
  }
}

export function computeFidelityStatus({
  targetWidth,
  targetHeight,
  targetFps,
  actualWidth,
  actualHeight,
  actualFps,
}) {
  const hasVideo = Number(actualWidth) > 0 && Number(actualHeight) > 0;
  if (!hasVideo) {
    return {
      resolutionMatch: false,
      resolutionState: 'pending',
      resolutionText: '等待视频流',
      fpsState: 'pending',
      fpsText: '等待帧率同步',
    };
  }

  const resolutionMatch =
    Number(targetWidth) > 0 &&
    Number(targetHeight) > 0 &&
    Number(actualWidth) === Number(targetWidth) &&
    Number(actualHeight) === Number(targetHeight);

  const resolutionState = resolutionMatch ? 'exact' : 'scaled';
  const resolutionText = resolutionMatch
    ? `100% 原生分辨率一致 (${actualWidth}×${actualHeight})`
    : `当前 ${actualWidth}×${actualHeight} (发起端基准 ${targetWidth}×${targetHeight})`;

  const fps = Number(actualFps) || 0;
  const target = Number(targetFps) || 60;
  const ratio = fps / target;

  let fpsState = 'idle';
  let fpsText = `${fps} fps / ${target} Hz`;
  if (ratio >= 0.85) {
    fpsState = 'exact';
    fpsText = `高帧率同步 (${fps} fps / ${target} Hz)`;
  } else if (fps >= 1) {
    fpsState = 'adaptive';
    fpsText = `${fps} fps / ${target} Hz (静态画面自动节能)`;
  }

  return {
    resolutionMatch,
    resolutionState,
    resolutionText,
    fpsState,
    fpsText,
  };
}

export function measureBrowserRefreshRate(sampleCount = 30) {
  return new Promise((resolve) => {
    if (typeof requestAnimationFrame !== 'function') {
      resolve(60);
      return;
    }
    const timestamps = [];
    function step(ts) {
      timestamps.push(ts);
      if (timestamps.length >= sampleCount) {
        const diffs = [];
        for (let i = 1; i < timestamps.length; i += 1) {
          diffs.push(timestamps[i] - timestamps[i - 1]);
        }
        diffs.sort((a, b) => a - b);
        const median = diffs[Math.floor(diffs.length / 2)] || 16.67;
        const rawHz = 1000 / median;
        const standardHz = [60, 75, 90, 100, 120, 144, 165, 180, 240, 360];
        let snapped = Math.round(rawHz);
        for (const hz of standardHz) {
          if (Math.abs(rawHz - hz) <= 4) {
            snapped = hz;
            break;
          }
        }
        resolve(snapped);
        return;
      }
      requestAnimationFrame(step);
    }
    requestAnimationFrame(step);
  });
}

export const DEFAULT_ICE_SERVERS = [
  { urls: 'stun:stun.qq.com:3478' },
  { urls: 'stun:stun.miwifi.com:3478' },
  { urls: 'stun:stun.chat.bilibili.com:3478' },
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: 'stun:stun.nextcloud.com:443' },
  { urls: 'stun:stun.hot-chilli.net:3478' },
];

/**
 * Build RTCIceServer list combining domestic IPv4 + dual-stack IPv6/443 STUN servers
 * and optional host TURN relay.
 */
export function buildIceServers(customTurn) {
  const servers = [...DEFAULT_ICE_SERVERS];
  if (customTurn && customTurn.urls) {
    const rawList = Array.isArray(customTurn.urls)
      ? customTurn.urls.map((u) => String(u || '').trim()).filter(Boolean)
      : typeof customTurn.urls === 'string'
        ? customTurn.urls
            .split(/[\s,;]+/)
            .map((u) => u.trim())
            .filter(Boolean)
        : [];
    if (rawList.length > 0) {
      const entry = {
        urls: rawList.length === 1 ? rawList[0] : rawList,
      };
      if (customTurn.username) entry.username = String(customTurn.username).trim();
      if (customTurn.credential) entry.credential = String(customTurn.credential);
      servers.push(entry);
    }
  }
  return servers;
}

/**
 * Build optimized RTCPeerConnection configuration for fast dual-stack P2P setup.
 */
export function buildRtcConfig(customTurn, { forceRelay = false } = {}) {
  const cfg = {
    iceServers: buildIceServers(customTurn),
    bundlePolicy: 'max-bundle',
    rtcpMuxPolicy: 'require',
    // Keep iceCandidatePoolSize at 0: Chromium pre-pooled candidates can emit invalid
    // component-0 / mismatched-ufrag host candidates when SDP bandwidth lines are tuned.
    iceCandidatePoolSize: 0,
  };
  if (forceRelay) {
    cfg.iceTransportPolicy = 'relay';
  }
  return cfg;
}

/**
 * Lightweight live WebRTC ICE self-check: detects whether the current device can gather
 * global IPv6 (NAT-less direct P2P across Chinese 5G/campus/home networks), IPv4 srflx,
 * or TURN relay candidates, returning a concise diagnostic summary.
 */
export async function probeIceConnectivity(customTurn = null, timeoutMs = 2500) {
  if (typeof RTCPeerConnection !== 'function') {
    return { supported: false, hasPublicIpv6: false, hasPublicIpv4: false, hasRelay: false };
  }
  const pc = new RTCPeerConnection(buildRtcConfig(customTurn));
  const result = {
    supported: true,
    hasPublicIpv6: false,
    hasPublicIpv4: false,
    hasRelay: false,
    ipv4Ports: new Set(),
  };

  try {
    pc.createDataChannel('probe');
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);

    await new Promise((resolve) => {
      const timer = setTimeout(resolve, timeoutMs);
      pc.onicecandidate = (ev) => {
        if (!ev.candidate) {
          clearTimeout(timer);
          resolve();
          return;
        }
        const cand = ev.candidate.candidate || '';
        const addr = ev.candidate.address || '';
        const type = ev.candidate.type || '';
        const port = ev.candidate.port || 0;
        const isV6 = addr.includes(':') || /candidate:\S+\s+\d+\s+\w+\s+\d+\s+[0-9a-f]*:[0-9a-f:]+/i.test(cand);
        const isGlobalV6 =
          isV6
          && !/^fe80:/i.test(addr)
          && !/^fc|^fd/i.test(addr)
          && !/^::1$/i.test(addr)
          && !cand.includes(' fe80:')
          && !cand.includes(' fdfd:');

        if (type === 'relay' || cand.includes(' typ relay')) {
          result.hasRelay = true;
        } else if (isGlobalV6 && (type === 'srflx' || type === 'host' || cand.includes(' typ srflx') || cand.includes(' typ host'))) {
          result.hasPublicIpv6 = true;
        } else if (!isV6 && (type === 'srflx' || cand.includes(' typ srflx'))) {
          result.hasPublicIpv4 = true;
          if (port) result.ipv4Ports.add(port);
        }
      };
    });
  } catch {
    // Ignore probe errors
  } finally {
    try { pc.close(); } catch {}
  }

  return {
    supported: true,
    hasPublicIpv6: result.hasPublicIpv6,
    hasPublicIpv4: result.hasPublicIpv4,
    hasRelay: result.hasRelay,
    likelySymmetricIpv4: result.ipv4Ports.size > 1,
  };
}
