import {
  applyAudioSenderLock,
  applyCodecPreference,
  applySenderLock,
  buildCaptureConstraints,
  buildIceServers,
  buildRtcConfig,
  computeFidelityStatus,
  computeViewerEncodingProfile,
  measureBrowserRefreshRate,
  probeIceConnectivity,
  syncPeerTracks,
  tuneSdp,
} from './webrtc.js';
import {
  HostWsMediaRelay,
  ViewerWsMediaPlayer,
  detectViewerRelayMode,
} from './ws-relay.js';
import { CloudSignalingAdapter } from './cloud-signaling.js';
import { generateQrSvgPure } from './qr-svg.js';

const $ = (id) => document.getElementById(id);
const TURN_STORAGE_KEY = 'synccast_turn_config';
const CF_TURN_STORAGE_KEY = 'synccast_cf_turn_key';
const CPOLAR_TOKEN_STORAGE_KEY = 'synccast_cpolar_token';
const AUDIO_PREFS_KEY = 'synccast_audio_prefs';
const CLOUD_PREFS_KEY = 'synccast_cloud_prefs';
const OFFICIAL_CLOUD_WEB_URL = 'https://huihuimao12-cpu.github.io/Sync-Cast';
const STATIC_HOST_SUFFIXES = ['.github.io', '.pages.dev', '.edgeone.app', '.vercel.app', '.netlify.app'];

const state = {
  ws: null,
  cloudSig: null,
  signalingMode: 'local', // 'cloud' (zero-tunnel E2EE WSS) | 'local' (server.mjs WS)
  isStaticWebMode: false,
  clientId: null,
  mode: 'host',
  role: null, // 'host' | 'viewer' | null (locked while active/pending)
  resumeToken: null,
  tunnelAdminToken: null,
  wsReconnectTimer: null,
  sessionExpireTimer: null,
  switchingSource: false,
  serverInfo: null,
  displays: [],
  selectedDisplayIdx: 0,
  roomId: null,
  hostId: null,
  hostStream: null,
  hostOutboundStream: null,
  streamPaused: false,
  streamMeta: null,
  turnConfig: null,
  tunnelUrl: null,
  hostPeers: new Map(), // viewerId -> { pc, pendingIce, prevBytes, prevTs, videoSender, audioSender }
  viewerRoster: [],
  viewerPc: null,
  viewerForceRelay: false,
  wsRelayActive: false,
  wsRelayMode: null,
  wsRelayRttMs: null,
  wsRelayPingTimer: null,
  wsRelayPrevBytes: { bytes: 0, ts: 0 },
  viewerPendingIce: [],
  viewerRemoteStream: null,
  viewerStatsTimer: null,
  viewerRvfcId: null,
  hostStatsTimer: null,
  motionRafId: null,
  viewerFrameCounter: {
    fps: 0,
    frames: 0,
    lastTs: performance.now(),
    usingRvfc: false,
  },
  viewerPrevBytes: { bytes: 0, ts: 0 },
  viewModeExact: false,
  pseudoFullscreen: false,
  fsIdleTimer: null,
  voice: {
    audioCtx: null,
    micEnabled: false,
    rawMicStream: null,
    processedTrack: null,
    micSource: null,
    micGainNode: null,
    micCompNode: null,
    micAnalyser: null,
    micDest: null,
    hostEchoMode: 'strong',
    hostEchoWorkletLoaded: false,
    hostEchoWorkletNode: null,
    hostEchoRefMixNode: null,
    hostSysSource: null,
    hostEchoGainNode: null,
    hostSysDest: null,
    myMicVol: 100,
    remoteVoiceVol: 85,
    systemAudioVol: 65,
    smartDucking: true,
    lastSpeechTs: 0,
    lastRemoteSpeechTs: 0,
    meterTimer: null,
    peers: [], // [{ peerId, name, role, micEnabled }]
    peerConns: new Map(), // peerId -> { pc, pendingIce, sender, remoteStream, audioEl, sourceNode, compNode, gainNode, analyserNode, usingWebAudio }
    peerVolumes: new Map(), // peerId -> pct (0..150, default 100)
  },
};

function showToast(text) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = text;
  $('toastContainer').appendChild(el);
  setTimeout(() => el.remove(), 3400);
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function setRole(role) {
  state.role = role;
  const locked = role !== null;
  $('tabHost').disabled = locked && role !== 'host';
  $('tabViewer').disabled = locked && role !== 'viewer';
  $('tabHost').classList.toggle('disabled', locked && role !== 'host');
  $('tabViewer').classList.toggle('disabled', locked && role !== 'viewer');
}

function setMode(mode) {
  if (state.role && state.role !== mode) {
    showToast(
      state.role === 'host'
        ? '投屏进行中，请先点击“结束投屏”再切换到观看模式'
        : '正在观看或等待审批中，请先退出房间再切换到发起投屏'
    );
    return;
  }
  state.mode = mode;
  $('tabHost').classList.toggle('active', mode === 'host');
  $('tabViewer').classList.toggle('active', mode === 'viewer');
  $('hostView').classList.toggle('hidden', mode !== 'host');
  $('viewerView').classList.toggle('hidden', mode !== 'viewer');
  updateSecureContextBanner();
}

function updateSecureContextBanner() {
  const isSecure = window.isSecureContext;
  const shouldWarn = !isSecure && state.mode === 'host';
  $('secureContextBanner').classList.toggle('hidden', !shouldWarn);
  if (shouldWarn && state.serverInfo?.localUrl) {
    $('localhostRedirectLink').href = state.serverInfo.localUrl;
    $('localhostRedirectLink').textContent = state.serverInfo.localUrl;
  }
}

/* ---------------- Dual-Mode Signaling (Cloud E2EE WSS + Local WS) ---------------- */

function isSignalingReady() {
  if (state.signalingMode === 'cloud') {
    return Boolean(state.cloudSig && state.cloudSig.isConnected);
  }
  return Boolean(state.ws && state.ws.readyState === WebSocket.OPEN);
}

function closeLocalWs() {
  if (state.wsReconnectTimer) {
    clearTimeout(state.wsReconnectTimer);
    state.wsReconnectTimer = null;
  }
  if (state.ws) {
    const old = state.ws;
    state.ws = null;
    try { old.close(); } catch {}
  }
}

function closeCloudSig() {
  if (state.cloudSig) {
    try { state.cloudSig.close(); } catch {}
    state.cloudSig = null;
  }
}

let serverMsgQueue = Promise.resolve();
function enqueueServerMessage(msg) {
  const next = serverMsgQueue.then(() => handleServerMessage(msg));
  serverMsgQueue = next.catch(() => {});
  return next;
}

function connectCloudSignaling() {
  closeLocalWs();
  state.signalingMode = 'cloud';
  if (state.cloudSig && state.cloudSig.isConnected) {
    setWsStatus('connected', `云信令已连接 (${state.cloudSig.activeBrokerName})`);
    return;
  }
  closeCloudSig();
  const adapter = new CloudSignalingAdapter({
    onStatus: (cls, text) => setWsStatus(cls, text),
    onMessage: (msg) => enqueueServerMessage(msg),
  });
  state.cloudSig = adapter;
  adapter.connect().catch(() => {});
}

function connectWs() {
  if (state.signalingMode === 'cloud') {
    connectCloudSignaling();
    return;
  }
  closeCloudSig();
  if (state.wsReconnectTimer) {
    clearTimeout(state.wsReconnectTimer);
    state.wsReconnectTimer = null;
  }
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = `${proto}//${location.host}`;
  const ws = new WebSocket(wsUrl);
  ws.binaryType = 'arraybuffer';
  state.ws = ws;

  setWsStatus('connecting', '连接本机信令中...');

  ws.addEventListener('open', () => {
    if (state.ws !== ws) return;
    setWsStatus('connected', '本机信令已连接');
    if (state.sessionExpireTimer) {
      clearTimeout(state.sessionExpireTimer);
      state.sessionExpireTimer = null;
    }
    if (state.role && state.roomId && state.resumeToken) {
      wsSend({
        type: 'ws:resume',
        role: state.role,
        roomId: state.roomId,
        resumeToken: state.resumeToken,
      });
    }
  });

  ws.addEventListener('message', (event) => {
    if (state.ws !== ws) return;
    if (event.data instanceof ArrayBuffer) {
      if (state.role === 'viewer' && viewerWsPlayer) {
        viewerWsPlayer.handleBinaryPacket(event.data);
      }
      return;
    }
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }
    enqueueServerMessage(msg);
  });

  ws.addEventListener('close', () => {
    if (state.ws !== ws || state.signalingMode !== 'local') return;
    setWsStatus('disconnected', '连接已断开，重连中...');
    if (state.role && state.roomId && !state.sessionExpireTimer) {
      state.sessionExpireTimer = setTimeout(() => {
        state.sessionExpireTimer = null;
        if (state.signalingMode === 'local' && (!state.ws || state.ws.readyState !== WebSocket.OPEN)) {
          handleSessionRecoveryFailed('信令连接中断超时，请重新建立或加入房间');
        }
      }, 15000);
    }
    state.wsReconnectTimer = setTimeout(connectWs, 2000);
  });

  ws.addEventListener('error', () => {
    if (state.ws !== ws || state.signalingMode !== 'local') return;
    setWsStatus('disconnected', '信令连接异常');
  });
}

function switchSignalingMode(nextMode, { persist = true } = {}) {
  const mode = state.isStaticWebMode ? 'cloud' : nextMode === 'cloud' ? 'cloud' : 'local';
  state.signalingMode = mode;
  if ($('signalingModeSelect')) {
    $('signalingModeSelect').value = mode;
    $('signalingModeSelect').disabled = state.isStaticWebMode;
  }
  updateSignalingModeUi();
  if (persist && !state.isStaticWebMode) {
    saveCloudPrefs();
  }
  if (mode === 'cloud') {
    connectCloudSignaling();
  } else {
    connectWs();
  }
  populateInviteSources();
  syncTunnelUi(state.serverInfo?.tunnel || null);
}

function updateSignalingModeUi() {
  const isCloud = state.signalingMode === 'cloud';
  const urlGroup = $('cloudWebUrlGroup');
  if (urlGroup) {
    urlGroup.classList.toggle('hidden', !isCloud || state.isStaticWebMode);
  }
}

function saveCloudPrefs() {
  const signalingMode = $('signalingModeSelect')?.value || state.signalingMode;
  const cloudWebUrl = ($('cloudWebUrlInput')?.value || '').trim().replace(/\/+$/, '');
  try {
    localStorage.setItem(CLOUD_PREFS_KEY, JSON.stringify({ signalingMode, cloudWebUrl }));
  } catch {}
  saveLocalConfigToServer({ signalingMode, cloudWebUrl }).catch(() => {});
}

function restoreCloudPrefs() {
  try {
    const raw = localStorage.getItem(CLOUD_PREFS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (parsed.cloudWebUrl && $('cloudWebUrlInput')) {
      $('cloudWebUrlInput').value = parsed.cloudWebUrl;
    }
    return parsed || {};
  } catch {
    return {};
  }
}

function wsSend(payload) {
  if (state.signalingMode === 'cloud') {
    if (state.cloudSig) {
      state.cloudSig.send(payload).catch(() => {});
    }
    return;
  }
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify(payload));
  }
}

function handleSessionRecoveryFailed(reason) {
  state.resumeToken = null;
  if (state.role === 'host' || state.mode === 'host') {
    stopHostShare({ notifyServer: false });
  } else {
    leaveViewerRoom({ notifyServer: false });
    $('joinErrorText').textContent = reason;
    $('joinErrorText').classList.remove('hidden');
  }
  showToast(reason);
}

function setWsStatus(cls, text) {
  const pill = $('wsStatusPill');
  pill.classList.remove('connected', 'disconnected');
  if (cls === 'connected' || cls === 'disconnected') {
    pill.classList.add(cls);
  }
  $('wsStatusText').textContent = text;
}

/* ---------------- Display Detection & Invite URL ---------------- */

function updateOfficialWebBanner() {
  const banner = $('officialWebBanner');
  if (!banner) return;
  const alreadyOnPublicHttps =
    state.isStaticWebMode
    && location.protocol === 'https:'
    && location.hostname !== 'localhost'
    && location.hostname !== '127.0.0.1';
  const dismissed = Boolean(state.officialBannerDismissed);
  banner.classList.toggle('hidden', alreadyOnPublicHttps || dismissed);
}

function getEffectiveCloudWebUrl() {
  if (state.isStaticWebMode) {
    return `${location.origin}${location.pathname}`.replace(/\/index\.html$/i, '').replace(/\/+$/, '');
  }
  const typed = ($('cloudWebUrlInput')?.value || '').trim().replace(/\/+$/, '');
  return typed || OFFICIAL_CLOUD_WEB_URL;
}

async function loadServerInfo() {
  const params = new URLSearchParams(location.search);
  const urlForceCloud = params.get('sig') === 'cloud';
  const savedCloudPrefs = restoreCloudPrefs();
  const isKnownStaticHost = STATIC_HOST_SUFFIXES.some((s) => location.hostname.toLowerCase().endsWith(s));

  try {
    if (isKnownStaticHost) {
      throw new Error('STATIC_WEB_MODE');
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2200);
    const res = await fetch('/api/info', { signal: controller.signal });
    clearTimeout(timer);
    const contentType = res.headers.get('content-type') || '';
    if (!res.ok || !contentType.includes('application/json')) {
      throw new Error('STATIC_WEB_MODE');
    }
    const info = await res.json();
    state.isStaticWebMode = false;
    state.serverInfo = info;
    state.tunnelAdminToken = info.tunnelAdminToken || null;
    if (info.hostname && !$('hostNameInput').value) {
      $('hostNameInput').value = info.hostname;
    }

    if (info.displays?.length) {
      state.displays = info.displays;
    } else {
      const fallbackHz = await measureBrowserRefreshRate();
      state.displays = [
        {
          index: 1,
          label: '当前浏览器所在显示器 (推算)',
          gpu: 'Browser Display',
          primary: true,
          physicalWidth: Math.round(window.screen.width * (window.devicePixelRatio || 1)),
          physicalHeight: Math.round(window.screen.height * (window.devicePixelRatio || 1)),
          logicalWidth: window.screen.width,
          logicalHeight: window.screen.height,
          scalePercent: Math.round((window.devicePixelRatio || 1) * 100),
          refreshRate: fallbackHz,
        },
      ];
    }

    if (info.tunnel?.active && info.tunnel.publicUrl) {
      state.tunnelUrl = info.tunnel.publicUrl;
    }

    if (info.tunnelCapabilities) {
      $('tunnelProviderSelect').value = 'auto';
      updateTunnelProviderExtraUi();
    }

    await loadLocalConfigFromServer();

    if ($('cloudWebUrlInput') && !$('cloudWebUrlInput').value.trim()) {
      $('cloudWebUrlInput').value = `${OFFICIAL_CLOUD_WEB_URL}/`;
    }

    const savedMode = savedCloudPrefs.signalingMode || ($('signalingModeSelect')?.dataset.loadedMode || '');
    const preferredMode = urlForceCloud
      ? 'cloud'
      : savedMode === 'local'
        ? 'local'
        : 'cloud';
    switchSignalingMode(preferredMode, { persist: false });

    renderDisplays();
    populateInviteSources();
    syncTunnelUi(info.tunnel);
    updateSecureContextBanner();
    updateOfficialWebBanner();

    if (
      info.isDirectLocal &&
      info.tunWarning?.detected &&
      !($('turnUrlsInput')?.value || '').trim() &&
      !($('cfTurnKeyIdInput')?.value || '').trim()
    ) {
      showToast(
        `检测到代理虚拟网卡 (${info.tunWarning.name}) 开启中：若朋友画面断开，请关闭代理软件的 TUN 模式或在下方配置 Cloudflare 免费 1TB TURN`
      );
    }
  } catch {
    // Pure static web hosting mode (GitHub Pages / EdgeOne Pages / Cloudflare Pages) — zero backend required!
    state.isStaticWebMode = true;
    state.serverInfo = null;
    state.tunnelAdminToken = null;
    const fallbackHz = await measureBrowserRefreshRate();
    state.displays = [
      {
        index: 1,
        label: '当前浏览器所在显示器',
        gpu: 'Browser Display',
        primary: true,
        physicalWidth: Math.round(window.screen.width * (window.devicePixelRatio || 1)),
        physicalHeight: Math.round(window.screen.height * (window.devicePixelRatio || 1)),
        logicalWidth: window.screen.width,
        logicalHeight: window.screen.height,
        scalePercent: Math.round((window.devicePixelRatio || 1) * 100),
        refreshRate: fallbackHz,
      },
    ];
    switchSignalingMode('cloud', { persist: false });
    renderDisplays();
    populateInviteSources();
    syncTunnelUi(null);
    updateSecureContextBanner();
    updateOfficialWebBanner();
  }
}

async function runLiveNetworkProbe() {
  const btn = $('probeNetworkBtn');
  const out = $('networkProbeResult');
  if (!out) return;
  if (btn) btn.disabled = true;
  out.textContent = '正在实测公网 IPv6 / IPv4 直连能力（约 2 秒）...';
  out.style.color = '';
  try {
    const res = await probeIceConnectivity(readTurnConfigFromInputs(), 2600);
    const tun = state.serverInfo?.tunWarning;
    if (tun?.detected && !res.hasRelay) {
      out.textContent = `⚠️ 检测到代理虚拟网卡 (${tun.name})，可能拦截跨网直连；建议关闭 TUN 模式${res.hasPublicIpv6 ? '（已发现公网 IPv6，关 TUN 后可直接高速互联）' : '或配置免费 Cloudflare TURN'}`;
      out.style.color = '#d98a1c';
    } else if (res.hasPublicIpv6) {
      out.textContent = `✅ 网络直连极佳：已检测到公网 IPv6${res.hasPublicIpv4 ? ' + IPv4' : ''}，跨校园网 / 5G 流量可直接免中继高清 P2P！`;
      out.style.color = '#28b490';
    } else if (res.hasRelay) {
      out.textContent = '✅ 已检测到可用 TURN 443 加密中继，任何网络均可稳定连通！';
      out.style.color = '#28b490';
    } else if (res.hasPublicIpv4) {
      out.textContent = res.likelySymmetricIpv4
        ? '🟡 仅检测到对称型 IPv4（无公网 IPv6）：同 Wi-Fi 可直连，跨 5G/严管校网建议开启路由器 IPv6 或配置免费 TURN'
        : '🟢 已检测到公网 IPv4 穿透：普通宽带与手机流量可直接 P2P 互联';
      out.style.color = res.likelySymmetricIpv4 ? '#d98a1c' : '#28b490';
    } else {
      out.textContent = '⚠️ 未检测到公网直连候选（当前网络可能屏蔽了 UDP/STUN），建议关闭代理 TUN 或配置 443 TURN';
      out.style.color = '#e86a92';
    }
  } catch (err) {
    out.textContent = `检测失败: ${err.message}`;
    out.style.color = '#e86a92';
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function refreshDisplays() {
  if (state.isStaticWebMode) {
    const fallbackHz = await measureBrowserRefreshRate();
    state.displays = [
      {
        index: 1,
        label: '当前浏览器所在显示器',
        gpu: 'Browser Display',
        primary: true,
        physicalWidth: Math.round(window.screen.width * (window.devicePixelRatio || 1)),
        physicalHeight: Math.round(window.screen.height * (window.devicePixelRatio || 1)),
        logicalWidth: window.screen.width,
        logicalHeight: window.screen.height,
        scalePercent: Math.round((window.devicePixelRatio || 1) * 100),
        refreshRate: fallbackHz,
      },
    ];
    state.selectedDisplayIdx = 0;
    renderDisplays();
    showToast('已刷新当前浏览器显示器参数');
    return;
  }
  try {
    const res = await fetch('/api/displays');
    const data = await res.json();
    if (data.displays?.length) {
      state.displays = data.displays;
      state.selectedDisplayIdx = 0;
      renderDisplays();
      showToast('已刷新本机显示器硬件参数');
    }
  } catch {
    showToast('刷新显示器失败');
  }
}

function renderDisplays() {
  const container = $('displayList');
  container.innerHTML = '';
  state.displays.forEach((d, idx) => {
    const el = document.createElement('div');
    el.className = `display-item ${idx === state.selectedDisplayIdx ? 'selected' : ''}`;
    el.innerHTML = `
      <div>
        <div class="display-title">${escapeHtml(d.label)} · ${escapeHtml(d.gpu || '')}</div>
        <div class="display-meta">
          物理分辨率 ${d.physicalWidth} × ${d.physicalHeight} · 系统缩放 ${d.scalePercent}% (逻辑 ${d.logicalWidth} × ${d.logicalHeight})
        </div>
      </div>
      <div class="display-spec-pill">${d.physicalWidth}×${d.physicalHeight} @ ${d.refreshRate}Hz</div>
    `;
    el.addEventListener('click', () => {
      state.selectedDisplayIdx = idx;
      renderDisplays();
    });
    container.appendChild(el);
  });
}

function getSelectedDisplay() {
  return (
    state.displays[state.selectedDisplayIdx] ||
    state.displays[0] || {
      label: '默认显示器',
      physicalWidth: Math.round(window.screen.width * (window.devicePixelRatio || 1)),
      physicalHeight: Math.round(window.screen.height * (window.devicePixelRatio || 1)),
      refreshRate: 60,
    }
  );
}

function populateInviteSources() {
  const select = $('inviteBaseSelect');
  const prevValue = select.value;
  select.innerHTML = '';

  if (state.signalingMode === 'cloud') {
    const staticPageBase = getEffectiveCloudWebUrl();
    if (staticPageBase) {
      const opt = document.createElement('option');
      opt.value = staticPageBase;
      opt.textContent = `永久免穿透网页 (${staticPageBase})`;
      select.appendChild(opt);
    }
  }

  if (state.tunnelUrl) {
    const opt = document.createElement('option');
    opt.value = state.tunnelUrl;
    opt.textContent = `公网穿透 (${state.tunnelUrl})`;
    select.appendChild(opt);
  }

  const lanUrls = state.serverInfo?.lanUrls || [];
  lanUrls.forEach((item) => {
    const opt = document.createElement('option');
    opt.value = item.url;
    opt.textContent = `局域网 (${item.name}: ${item.ip})`;
    select.appendChild(opt);
  });

  if (state.serverInfo?.localUrl) {
    const opt = document.createElement('option');
    opt.value = state.serverInfo.localUrl;
    opt.textContent = `仅本机测试 (${state.serverInfo.localUrl})`;
    select.appendChild(opt);
  }

  const customOpt = document.createElement('option');
  customOpt.value = '__custom__';
  customOpt.textContent = '自定义公网 / 静态网页地址...';
  select.appendChild(customOpt);

  if (state.signalingMode === 'cloud' && select.options.length > 0 && select.options[0].value !== '__custom__') {
    select.value = select.options[0].value;
  } else if (state.tunnelUrl) {
    select.value = state.tunnelUrl;
  } else if (prevValue && [...select.options].some((o) => o.value === prevValue)) {
    select.value = prevValue;
  }
}

function updateTunnelProviderExtraUi() {
  const sel = $('tunnelProviderSelect');
  const row = $('cpolarTokenRow');
  if (sel && row) {
    row.classList.toggle('hidden', sel.value !== 'cpolar');
  }
}

function syncTunnelUi(tunnel) {
  const box = $('tunnelControlBox');
  if (box) {
    box.classList.toggle('hidden', !state.tunnelAdminToken || state.signalingMode === 'cloud');
  }
  const statusEl = $('tunnelStatusText');
  const startBtn = $('startTunnelBtn');
  const stopBtn = $('stopTunnelBtn');
  const providerSel = $('tunnelProviderSelect');
  const hintEl = $('tunnelDetailHint');
  updateTunnelProviderExtraUi();

  if (tunnel?.active && tunnel.publicUrl) {
    state.tunnelUrl = tunnel.publicUrl;
    statusEl.textContent = `已连接 (${tunnel.provider})`;
    statusEl.classList.add('active');
    startBtn.classList.add('hidden');
    stopBtn.classList.remove('hidden');
    providerSel.disabled = true;
    hintEl.textContent = `当前公网入口: ${tunnel.publicUrl}`;
    hintEl.classList.remove('error');
  } else {
    state.tunnelUrl = null;
    statusEl.textContent = tunnel?.error ? '启动失败' : '未开启';
    statusEl.classList.remove('active');
    startBtn.classList.remove('hidden');
    startBtn.disabled = !state.tunnelAdminToken;
    startBtn.textContent = '开启公网穿透';
    stopBtn.classList.add('hidden');
    providerSel.disabled = !state.tunnelAdminToken;
    if (tunnel?.error) {
      hintEl.textContent = tunnel.error;
      hintEl.classList.add('error');
    } else if (state.serverInfo?.tunnelCapabilities && !state.serverInfo.tunnelCapabilities.cloudflared) {
      hintEl.textContent = '未检测到 cloudflared：可先试 SSH 443 隧道，或双击「安装Cloudflare穿透工具.bat」获得最稳穿透。';
      hintEl.classList.remove('error');
    } else {
      hintEl.textContent = '';
      hintEl.classList.remove('error');
    }
  }
}

async function startPublicTunnel() {
  if (!state.tunnelAdminToken) {
    showToast('仅允许在本机直连地址控制公网穿透');
    return;
  }
  const provider = $('tunnelProviderSelect').value;
  const authToken = provider === 'cpolar' ? ($('cpolarTokenInput')?.value || '').trim() : '';
  if (provider === 'cpolar') {
    try {
      if (authToken) {
        localStorage.setItem(CPOLAR_TOKEN_STORAGE_KEY, authToken);
      } else {
        localStorage.removeItem(CPOLAR_TOKEN_STORAGE_KEY);
      }
    } catch {
      // Ignore storage errors
    }
    saveLocalConfigToServer({ cpolarToken: authToken }).catch(() => {});
  }
  const startBtn = $('startTunnelBtn');
  const statusEl = $('tunnelStatusText');
  startBtn.disabled = true;
  startBtn.textContent = provider === 'auto' ? '正在自动寻找可用通道...' : '正在打通公网...';
  statusEl.textContent = provider === 'auto' ? '自动尝试多条线路中...' : '正在建立隧道...';

  try {
    const res = await fetch('/api/tunnel/start', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-SyncCast-Token': state.tunnelAdminToken,
      },
      body: JSON.stringify({ provider, authToken }),
    });
    const data = await res.json();
    syncTunnelUi(data);
    populateInviteSources();
    await updateInviteUrlAndQr();
    if (res.ok && data.active && data.publicUrl) {
      showToast(`公网穿透已开启 (${data.provider})，可复制链接发给异地朋友`);
    } else {
      showToast(data.message || data.error || '公网穿透启动失败');
    }
  } catch (err) {
    syncTunnelUi(null);
    showToast(`穿透请求失败: ${err.message}`);
  }
}

async function stopPublicTunnel() {
  if (!state.tunnelAdminToken) return;
  try {
    const res = await fetch('/api/tunnel/stop', {
      method: 'POST',
      headers: {
        'X-SyncCast-Token': state.tunnelAdminToken,
      },
    });
    const data = await res.json();
    syncTunnelUi(data);
    populateInviteSources();
    await updateInviteUrlAndQr();
    showToast('已关闭公网穿透');
  } catch {
    showToast('关闭公网穿透失败');
  }
}

function readTurnConfigFromInputs() {
  const urls = ($('turnUrlsInput').value || '').trim();
  if (!urls) return null;
  const cfg = {
    urls,
    username: ($('turnUserInput').value || '').trim(),
    credential: $('turnCredInput').value || '',
  };
  try {
    localStorage.setItem(TURN_STORAGE_KEY, JSON.stringify(cfg));
  } catch {
    // Ignore storage errors
  }
  return cfg;
}

function hasTurnConfig(cfg) {
  if (!cfg || !cfg.urls) return false;
  if (Array.isArray(cfg.urls)) return cfg.urls.some((u) => String(u || '').trim());
  return Boolean(String(cfg.urls).trim());
}

async function saveLocalConfigToServer(patch) {
  if (!state.tunnelAdminToken || !patch || typeof patch !== 'object') return;
  try {
    await fetch('/api/local-config', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-SyncCast-Token': state.tunnelAdminToken,
      },
      body: JSON.stringify(patch),
    });
  } catch {
    // Ignore local config sync errors
  }
}

async function loadLocalConfigFromServer() {
  if (!state.tunnelAdminToken) return;
  try {
    const res = await fetch('/api/local-config', {
      headers: { 'X-SyncCast-Token': state.tunnelAdminToken },
    });
    if (!res.ok) return;
    const data = await res.json();
    const cfg = data?.config || {};
    const curKey = ($('cfTurnKeyIdInput')?.value || '').trim();
    const curTok = ($('cfTurnApiTokenInput')?.value || '').trim();
    if (!curKey && cfg.cfTurnKeyId && $('cfTurnKeyIdInput')) {
      $('cfTurnKeyIdInput').value = cfg.cfTurnKeyId;
    }
    if (!curTok && cfg.cfTurnApiToken && $('cfTurnApiTokenInput')) {
      $('cfTurnApiTokenInput').value = cfg.cfTurnApiToken;
    }
    if (
      ($('cfTurnKeyIdInput')?.value || '').trim()
      && ($('cfTurnApiTokenInput')?.value || '').trim()
      && $('cfTurnStatusHint')
    ) {
      $('cfTurnStatusHint').textContent = '已自动加载本机保存的 Cloudflare TURN 配置，开房时会自动刷新 24 小时中继通道';
      $('cfTurnStatusHint').style.color = '#28b490';
    }
    if (!($('cpolarTokenInput')?.value || '').trim() && cfg.cpolarToken && $('cpolarTokenInput')) {
      $('cpolarTokenInput').value = cfg.cpolarToken;
    }
    if (!($('turnUrlsInput')?.value || '').trim() && cfg.customTurnUrls) {
      $('turnUrlsInput').value = cfg.customTurnUrls;
      $('turnUserInput').value = cfg.customTurnUser || '';
      $('turnCredInput').value = cfg.customTurnCred || '';
    }
    if (!($('cloudWebUrlInput')?.value || '').trim() && cfg.cloudWebUrl && $('cloudWebUrlInput')) {
      $('cloudWebUrlInput').value = cfg.cloudWebUrl;
    }
    if (cfg.signalingMode && $('signalingModeSelect') && !localStorage.getItem(CLOUD_PREFS_KEY)) {
      $('signalingModeSelect').value = cfg.signalingMode;
      $('signalingModeSelect').dataset.loadedMode = cfg.signalingMode;
    }
    // Backfill server local file if browser localStorage had keys not yet saved to disk
    const toBackfill = {};
    if (curKey && curKey !== cfg.cfTurnKeyId) toBackfill.cfTurnKeyId = curKey;
    if (curTok && curTok !== cfg.cfTurnApiToken) toBackfill.cfTurnApiToken = curTok;
    const curCpolar = ($('cpolarTokenInput')?.value || '').trim();
    if (curCpolar && curCpolar !== cfg.cpolarToken) toBackfill.cpolarToken = curCpolar;
    if (Object.keys(toBackfill).length > 0) {
      await saveLocalConfigToServer(toBackfill);
    }
  } catch {
    // Ignore local config load errors
  }
}

function saveCfTurnInputs() {
  const keyId = ($('cfTurnKeyIdInput')?.value || '').trim();
  const apiToken = ($('cfTurnApiTokenInput')?.value || '').trim();
  try {
    if (keyId || apiToken) {
      localStorage.setItem(CF_TURN_STORAGE_KEY, JSON.stringify({ keyId, apiToken }));
    } else {
      localStorage.removeItem(CF_TURN_STORAGE_KEY);
    }
  } catch {
    // Ignore storage errors
  }
  saveLocalConfigToServer({ cfTurnKeyId: keyId, cfTurnApiToken: apiToken }).catch(() => {});
  return { keyId, apiToken };
}

async function fetchCloudflareTurnFromServer({ silent = false } = {}) {
  const { keyId, apiToken } = saveCfTurnInputs();
  const hintEl = $('cfTurnStatusHint');
  if (!keyId || !apiToken) {
    if (!silent && hintEl) {
      hintEl.textContent = '请先填写 Key ID 和 API Token';
      hintEl.style.color = '#e86a92';
    }
    return null;
  }
  if (!state.tunnelAdminToken) {
    if (!silent) showToast('仅本机房主页面支持获取 Cloudflare TURN 凭证');
    return null;
  }
  if (hintEl) {
    hintEl.textContent = '正在向 Cloudflare 请求 24 小时临时凭证...';
    hintEl.style.color = '';
  }
  try {
    const res = await fetch('/api/turn/cloudflare', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-SyncCast-Token': state.tunnelAdminToken,
      },
      body: JSON.stringify({ keyId, apiToken, ttl: 86400 }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok || !data.turnConfig) {
      throw new Error(data.message || '获取凭证失败');
    }
    const cfg = data.turnConfig;
    const urlText = Array.isArray(cfg.urls) ? cfg.urls.join(', ') : String(cfg.urls || '');
    $('turnUrlsInput').value = urlText;
    $('turnUserInput').value = cfg.username || '';
    $('turnCredInput').value = cfg.credential || '';
    if (hintEl) {
      hintEl.textContent = '已就绪：已获取 24 小时 Cloudflare 1TB 免费 TURN 凭证';
      hintEl.style.color = '#28b490';
    }
    if (!silent) {
      showToast('Cloudflare 1TB 免费 TURN 凭证获取成功！开房后全员自动走中继保障连通');
    }
    return cfg;
  } catch (err) {
    if (hintEl) {
      hintEl.textContent = `获取失败: ${err.message}`;
      hintEl.style.color = '#e86a92';
    }
    if (!silent) {
      showToast(`Cloudflare TURN 获取失败: ${err.message}`);
    }
    return null;
  }
}

function restoreTurnInputs() {
  try {
    const raw = localStorage.getItem(TURN_STORAGE_KEY);
    if (raw) {
      const cfg = JSON.parse(raw);
      if (cfg.urls) $('turnUrlsInput').value = Array.isArray(cfg.urls) ? cfg.urls.join(', ') : cfg.urls;
      if (cfg.username) $('turnUserInput').value = cfg.username;
      if (cfg.credential) $('turnCredInput').value = cfg.credential;
    }
    const cfRaw = localStorage.getItem(CF_TURN_STORAGE_KEY);
    if (cfRaw) {
      const cf = JSON.parse(cfRaw);
      if (cf.keyId && $('cfTurnKeyIdInput')) $('cfTurnKeyIdInput').value = cf.keyId;
      if (cf.apiToken && $('cfTurnApiTokenInput')) $('cfTurnApiTokenInput').value = cf.apiToken;
      if (cf.keyId && cf.apiToken && $('cfTurnStatusHint')) {
        $('cfTurnStatusHint').textContent = '已保存本机凭证，创建房间时将自动换取最新 24 小时通道';
        $('cfTurnStatusHint').style.color = '#28b490';
      }
    }
    const cpolarTok = localStorage.getItem(CPOLAR_TOKEN_STORAGE_KEY);
    if (cpolarTok && $('cpolarTokenInput')) {
      $('cpolarTokenInput').value = cpolarTok;
    }
  } catch {
    // Ignore
  }
}

async function updateInviteUrlAndQr() {
  if (!state.roomId) return;
  const selected = $('inviteBaseSelect').value;
  const isCustom = selected === '__custom__';
  $('customBaseUrlGroup').classList.toggle('hidden', !isCustom);

  let base = selected;
  if (isCustom) {
    base = ($('customBaseUrlInput').value || '').trim().replace(/\/+$/, '');
  }
  if (!base) {
    base = `${location.origin}${location.pathname}`.replace(/\/index\.html$/i, '').replace(/\/+$/, '');
  }

  const sigQuery = state.signalingMode === 'cloud' ? '&sig=cloud' : '';
  const sep = base.includes('?') ? '&' : '/?';
  const normalizedBase = base.endsWith('/') ? base.slice(0, -1) : base;
  const inviteUrl = `${normalizedBase}${sep}room=${state.roomId}${sigQuery}`;
  $('inviteLinkInput').value = inviteUrl;

  const container = $('inviteQrContainer');
  container.textContent = '';
  try {
    let svgText = '';
    if (state.isStaticWebMode || state.signalingMode === 'cloud') {
      svgText = generateQrSvgPure(inviteUrl);
    } else {
      const res = await fetch(`/api/qr?text=${encodeURIComponent(inviteUrl)}`);
      svgText = res.ok ? await res.text() : generateQrSvgPure(inviteUrl);
    }
    const doc = new DOMParser().parseFromString(svgText, 'image/svg+xml');
    const svgEl = doc.querySelector('svg');
    if (svgEl) {
      container.appendChild(document.importNode(svgEl, true));
    } else {
      container.textContent = '二维码暂不可用，请直接复制上方邀请链接';
    }
  } catch {
    try {
      const svgText = generateQrSvgPure(inviteUrl);
      const doc = new DOMParser().parseFromString(svgText, 'image/svg+xml');
      const svgEl = doc.querySelector('svg');
      if (svgEl) container.appendChild(document.importNode(svgEl, true));
    } catch {
      container.textContent = '二维码暂不可用，请直接复制上方邀请链接';
    }
  }
}

/* ---------------- Host Flow ---------------- */

async function startHostShare() {
  if (!navigator.mediaDevices?.getDisplayMedia) {
    showToast('当前环境不支持屏幕采集，请使用 HTTPS 网页或 http://localhost 访问');
    return;
  }
  if (!isSignalingReady()) {
    showToast('信令未连接，请等待右上角变为绿色已连接状态');
    return;
  }

  const ctx = ensureVoiceAudioContext();
  if (ctx && ctx.state === 'suspended') {
    ctx.resume().catch(() => {});
  }

  const display = getSelectedDisplay();
  const includeAudio = $('includeAudioCheck').checked;
  const constraints = buildCaptureConstraints({
    width: display.physicalWidth,
    height: display.physicalHeight,
    refreshRate: display.refreshRate,
    includeAudio,
  });

  let stream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia(constraints);
  } catch (err) {
    if (err.name !== 'NotAllowedError') {
      showToast(`无法采集屏幕: ${err.message}`);
    }
    return;
  }

  setRole('host');
  await applyStreamToHost(stream, display);

  const hostName = ($('hostNameInput').value || '发起者').trim();
  const password = $('roomPasswordInput').value;
  const requireApproval = $('requireApprovalCheck').checked;
  const cfKey = ($('cfTurnKeyIdInput')?.value || '').trim();
  const cfTok = ($('cfTurnApiTokenInput')?.value || '').trim();
  if (cfKey && cfTok) {
    const freshCf = await fetchCloudflareTurnFromServer({ silent: true });
    if (freshCf) {
      state.turnConfig = freshCf;
    } else {
      state.turnConfig = null;
      showToast('注意：Cloudflare 跨网中继凭证刷新失败，当前房间仅尝试直连（若校园网/5G 黑屏，请先在首页测试 TURN 按钮排查）');
    }
  } else {
    state.turnConfig = readTurnConfigFromInputs();
  }

  wsSend({
    type: 'host:create',
    name: hostName,
    password,
    requireApproval,
    streamMeta: state.streamMeta,
    turnConfig: state.turnConfig,
  });
}

async function applyStreamToHost(stream, requestedDisplay) {
  const videoTrack = stream.getVideoTracks()[0];
  const initialSettings = videoTrack?.getSettings?.() || {};

  const reqWidth = requestedDisplay.physicalWidth || initialSettings.width || 1920;
  const reqHeight = requestedDisplay.physicalHeight || initialSettings.height || 1080;
  const reqFps = requestedDisplay.refreshRate || Math.round(initialSettings.frameRate || 60);

  if (videoTrack) {
    videoTrack.contentHint =
      $('syncPolicySelect').value === 'maintain-framerate' ? 'motion' : 'detail';

    const isMonitorSurface =
      !initialSettings.displaySurface || initialSettings.displaySurface === 'monitor';
    const matchesRequestedDims =
      !initialSettings.width ||
      !initialSettings.height ||
      (initialSettings.width === reqWidth && initialSettings.height === reqHeight);

    const constraintTarget = isMonitorSurface && matchesRequestedDims
      ? {
          width: { ideal: reqWidth },
          height: { ideal: reqHeight },
          frameRate: { ideal: reqFps, max: reqFps },
          resizeMode: 'none',
        }
      : {
          frameRate: { ideal: reqFps, max: reqFps },
          resizeMode: 'none',
        };

    try {
      await videoTrack.applyConstraints(constraintTarget);
    } catch {
      showToast('浏览器限制了部分采集约束，已沿用当前实际采集画面参数');
    }

    videoTrack.addEventListener('ended', () => {
      if (state.hostStream === stream && state.roomId) {
        stopHostShare({ notifyServer: true });
      }
    });
  }

  const actualSettings = videoTrack?.getSettings?.() || initialSettings;
  const captureWidth = actualSettings.width || reqWidth;
  const captureHeight = actualSettings.height || reqHeight;
  const captureFps = Math.round(actualSettings.frameRate || reqFps);

  const sameSizeDisplays = state.displays.filter(
    (d) => d.physicalWidth === captureWidth && d.physicalHeight === captureHeight
  );
  let monitorName = requestedDisplay.label || '当前采集画面';
  let effectiveRefreshRate = reqFps;

  if (actualSettings.displaySurface === 'window') {
    monitorName = '应用窗口 (实际采集)';
    effectiveRefreshRate = captureFps;
  } else if (actualSettings.displaySurface === 'browser') {
    monitorName = '浏览器标签页 (实际采集)';
    effectiveRefreshRate = captureFps;
  } else if (captureWidth !== reqWidth || captureHeight !== reqHeight) {
    if (sameSizeDisplays.length === 1) {
      monitorName = `${sameSizeDisplays[0].label} (按实际选择匹配)`;
      effectiveRefreshRate = sameSizeDisplays[0].refreshRate || captureFps;
    } else {
      monitorName = `实际采集画面 (${captureWidth}×${captureHeight})`;
      effectiveRefreshRate = captureFps;
    }
    showToast('浏览器实际采集画面与页面预选目标不同，已按实际采集参数作为同步基准');
  } else if (sameSizeDisplays.length > 1) {
    monitorName = `${requestedDisplay.label} (同分辨率多屏，以实际选择为准)`;
  }

  state.hostStream = stream;
  state.streamPaused = false;
  state.streamMeta = {
    requestedWidth: reqWidth,
    requestedHeight: reqHeight,
    requestedRefreshRate: reqFps,
    physicalWidth: captureWidth,
    physicalHeight: captureHeight,
    refreshRate: effectiveRefreshRate,
    captureWidth,
    captureHeight,
    captureFps,
    displaySurface: actualSettings.displaySurface || 'monitor',
    codec: $('codecSelect').value,
    maxBitrateMbps: Number($('bitrateSlider').value),
    degradationPreference: $('syncPolicySelect').value,
    includeAudio: stream.getAudioTracks().length > 0,
    monitorName,
    paused: false,
  };

  $('hostPreviewVideo').srcObject = stream;
  $('hostPausedOverlay').classList.add('hidden');
  updateHostBadges();
  await setupHostEchoSuppressor(stream);
  hostWsRelay?.syncVideoSource();
  hostWsRelay?.syncAudioSource();
  hostWsRelay?.requestKeyFrame();
  startVoiceMeterLoop();
}

function hasAnyRemoteMicEnabled() {
  return state.voice.peers.some((p) => p.peerId !== state.clientId && Boolean(p.micEnabled));
}

function teardownHostEchoSuppressor() {
  try {
    state.voice.hostSysSource?.disconnect();
    state.voice.hostEchoRefMixNode?.disconnect();
    state.voice.hostEchoWorkletNode?.disconnect();
    state.voice.hostEchoGainNode?.disconnect();
    state.voice.hostSysDest?.disconnect();
  } catch {
    // Ignore
  }
  state.voice.hostSysSource = null;
  state.voice.hostEchoRefMixNode = null;
  state.voice.hostEchoWorkletNode = null;
  state.voice.hostEchoGainNode = null;
  state.voice.hostSysDest = null;
  state.hostOutboundStream = null;
}

function connectRemoteVoiceToEchoRef() {
  const mix = state.voice.hostEchoRefMixNode;
  if (!mix) return;
  for (const peer of state.voice.peerConns.values()) {
    if (peer.sourceNode && !peer.connectedToEchoRef) {
      try {
        peer.sourceNode.connect(mix);
        peer.connectedToEchoRef = true;
      } catch {
        // Ignore cross-context or closed node error
      }
    }
  }
}

async function setupHostEchoSuppressor(stream) {
  teardownHostEchoSuppressor();
  for (const peer of state.voice.peerConns.values()) {
    peer.connectedToEchoRef = false;
  }

  const statusEl = $('hostEchoStatusText');
  const modeSel = $('hostEchoModeSelect');
  if (modeSel) {
    modeSel.value = state.voice.hostEchoMode || 'strong';
  }

  const rawAudioTrack = stream?.getAudioTracks?.()[0];
  if (!rawAudioTrack) {
    state.hostOutboundStream = stream;
    if (statusEl) {
      statusEl.textContent = '防回音隔离: 未共享系统音频';
      statusEl.style.color = '';
    }
    return;
  }

  const mode = state.voice.hostEchoMode || 'strong';
  const remoteMicOn = hasAnyRemoteMicEnabled();

  // Direct lossless pass-through whenever echo mode is off or no remote viewer opened mic
  if (mode === 'off' || !remoteMicOn) {
    state.hostOutboundStream = stream;
    if (statusEl) {
      statusEl.textContent =
        mode === 'off'
          ? '防回音: 原声直通 (已关闭抑制)'
          : '防回音: 原声直通 (对方未开麦·零损耗)';
      statusEl.style.color = '#6ee7b7';
    }
    return;
  }

  const ctx = ensureVoiceAudioContext();
  if (ctx && ctx.state === 'suspended') {
    await ctx.resume().catch(() => {});
  }

  if (ctx) {
    try {
      const sysSrc = ctx.createMediaStreamSource(new MediaStream([rawAudioTrack]));
      const sysDest = ctx.createMediaStreamDestination();

      // Prefer real-time audio-thread AudioWorklet so background Chrome tab throttling never chops audio
      if (ctx.audioWorklet) {
        try {
          if (!state.voice.hostEchoWorkletLoaded) {
            await ctx.audioWorklet.addModule('./echo-gate-worklet.js');
            state.voice.hostEchoWorkletLoaded = true;
          }
          const workletNode = new AudioWorkletNode(ctx, 'echo-gate-processor', {
            numberOfInputs: 2,
            numberOfOutputs: 1,
            outputChannelCount: [2],
          });
          workletNode.port.postMessage({ mode });
          const refMix = ctx.createGain();
          refMix.gain.value = 1.0;

          sysSrc.connect(workletNode, 0, 0);
          refMix.connect(workletNode, 0, 1);
          workletNode.connect(sysDest);

          const processedAudioTrack = sysDest.stream.getAudioTracks()[0];
          if (processedAudioTrack) {
            state.voice.hostSysSource = sysSrc;
            state.voice.hostEchoWorkletNode = workletNode;
            state.voice.hostEchoRefMixNode = refMix;
            state.voice.hostSysDest = sysDest;
            state.hostOutboundStream = new MediaStream([
              ...stream.getVideoTracks(),
              processedAudioTrack,
            ]);
            connectRemoteVoiceToEchoRef();
            if (statusEl) {
              statusEl.textContent =
                mode === 'strong'
                  ? '防回音: 音频线程实时护航 (说话静音回传)'
                  : '防回音: 音频线程实时护航 (-20dB 压低)';
              statusEl.style.color = '#6ee7b7';
            }
            return;
          }
        } catch {
          // Fall back to GainNode if worklet fails
        }
      }

      const sysGain = ctx.createGain();
      sysGain.gain.value = 1.0;
      sysSrc.connect(sysGain);
      sysGain.connect(sysDest);

      const processedAudioTrack = sysDest.stream.getAudioTracks()[0];
      if (processedAudioTrack) {
        state.voice.hostSysSource = sysSrc;
        state.voice.hostEchoGainNode = sysGain;
        state.voice.hostSysDest = sysDest;
        state.hostOutboundStream = new MediaStream([
          ...stream.getVideoTracks(),
          processedAudioTrack,
        ]);
        if (statusEl) {
          statusEl.textContent =
            mode === 'strong'
              ? '防回音: 对方说话时静音系统回传'
              : '防回音: 对方说话时压低 -22dB';
          statusEl.style.color = '#6ee7b7';
        }
        return;
      }
    } catch {
      teardownHostEchoSuppressor();
    }
  }

  state.hostOutboundStream = stream;
  if (statusEl) {
    statusEl.textContent = '防回音: 原声直通';
    statusEl.style.color = '#fcd34d';
  }
}

async function syncHostSystemAudioOutbound() {
  if (state.role !== 'host' || !state.hostStream) return;
  const currentAudioId = state.hostOutboundStream?.getAudioTracks?.()[0]?.id || null;
  const shouldGate = state.voice.hostEchoMode !== 'off' && hasAnyRemoteMicEnabled();
  const hasActiveGate = Boolean(state.voice.hostEchoWorkletNode || state.voice.hostEchoGainNode);

  if (hasActiveGate && shouldGate && state.voice.hostEchoWorkletNode) {
    state.voice.hostEchoWorkletNode.port.postMessage({ mode: state.voice.hostEchoMode });
    connectRemoteVoiceToEchoRef();
    const statusEl = $('hostEchoStatusText');
    if (statusEl) {
      statusEl.textContent =
        state.voice.hostEchoMode === 'strong'
          ? '防回音: 音频线程实时护航 (说话静音回传)'
          : '防回音: 音频线程实时护航 (-20dB 压低)';
      statusEl.style.color = '#6ee7b7';
    }
    return;
  }

  if (hasActiveGate === shouldGate && state.hostOutboundStream) return;

  await setupHostEchoSuppressor(state.hostStream);
  const outboundStream = state.hostOutboundStream || state.hostStream;
  const nextAudioId = outboundStream.getAudioTracks()[0]?.id || null;
  if (nextAudioId === currentAudioId) return;

  const profile = getHostEncodingProfile();
  for (const [viewerId, peer] of state.hostPeers.entries()) {
    try {
      const lockOptions = buildPeerSenderLock(profile, peer);
      const { needsRenegotiation } = await syncPeerTracks(peer, outboundStream, lockOptions);
      if (needsRenegotiation) {
        await sendHostOffer(viewerId, peer);
      }
    } catch {
      // Ignore transient swap error
    }
  }
}

function getHostEncodingProfile(viewerCountOverride) {
  const m = state.streamMeta || {};
  const count = viewerCountOverride ?? Math.max(1, state.hostPeers.size);
  return computeViewerEncodingProfile({
    viewerCount: count,
    totalBitrateMbps: m.maxBitrateMbps || 60,
    captureWidth: m.captureWidth || m.physicalWidth || 1920,
    captureHeight: m.captureHeight || m.physicalHeight || 1080,
    captureFps: m.refreshRate || m.captureFps || 60,
    preferredDegradation: m.degradationPreference || 'maintain-resolution',
    preferredCodec: m.codec || 'AUTO',
  });
}

function buildPeerSenderLock(profile, peerState) {
  const factor = peerState?.bitrateFactor ?? 1.0;
  const extraScale = peerState?.extraScale ?? 1.0;
  const effMbps = Math.max(1.2, Number((profile.maxBitrateMbps * factor).toFixed(2)));
  const effScale = Number(Math.min(3.0, profile.scaleResolutionDownBy * extraScale).toFixed(2));
  const effDeg =
    factor < 0.85 || extraScale > 1.05 ? 'maintain-framerate' : profile.degradationPreference;
  return {
    targetFps: profile.targetFps,
    maxBitrateMbps: effMbps,
    scaleResolutionDownBy: effScale,
    degradationPreference: effDeg,
    audioMaxBitrateKbps: profile.audioMaxBitrateKbps,
  };
}

async function rebalanceAllHostPeers({ resetCongestion = false } = {}) {
  if (!state.hostStream || state.hostPeers.size === 0) return;
  const profile = getHostEncodingProfile(state.hostPeers.size);
  for (const peer of state.hostPeers.values()) {
    if (resetCongestion) {
      peer.bitrateFactor = 1.0;
      peer.extraScale = 1.0;
      peer.congestedTicks = 0;
      peer.healthyTicks = 0;
    }
    const lockOptions = buildPeerSenderLock(profile, peer);
    if (peer.videoSender) {
      await applySenderLock(peer.videoSender, lockOptions);
    }
    if (peer.audioSender) {
      await applyAudioSenderLock(peer.audioSender, {
        maxBitrateKbps: profile.audioMaxBitrateKbps,
      });
    }
  }
}

function updateHostBadges() {
  if (!state.streamMeta) return;
  const m = state.streamMeta;
  $('hostTargetBadge').textContent = `采集基准: ${m.captureWidth}×${m.captureHeight} @ ${m.refreshRate}Hz`;
  $('motionStripHz').textContent = `${m.refreshRate} Hz`;
}

async function sendHostOffer(viewerId, peer, { iceRestart = false } = {}) {
  peer.offerSent = false;
  peer.queuedLocalIce = [];
  const offer = await peer.pc.createOffer({ iceRestart });
  const profile = getHostEncodingProfile(Math.max(1, state.hostPeers.size));
  const sdpTuning = {
    maxBitrateKbps: profile.maxBitrateKbps,
    minBitrateKbps: profile.minBitrateKbps,
    startBitrateKbps: profile.startBitrateKbps,
    audioMaxBitrateKbps: profile.audioMaxBitrateKbps,
  };
  const tunedSdp = tuneSdp(offer.sdp, sdpTuning);
  await peer.pc.setLocalDescription({ type: 'offer', sdp: tunedSdp });

  wsSend({
    type: 'signal',
    targetId: viewerId,
    data: { kind: 'offer', sdp: peer.pc.localDescription, sdpTuning },
  });
  peer.offerSent = true;
  if (peer.queuedLocalIce.length > 0) {
    const queued = peer.queuedLocalIce;
    peer.queuedLocalIce = [];
    for (const candidate of queued) {
      wsSend({
        type: 'signal',
        targetId: viewerId,
        data: { kind: 'ice', candidate },
      });
    }
  }
}

async function switchHostSource() {
  if (!state.roomId || state.switchingSource) return;
  state.switchingSource = true;
  $('switchSourceBtn').disabled = true;

  const ctx = ensureVoiceAudioContext();
  if (ctx && ctx.state === 'suspended') {
    ctx.resume().catch(() => {});
  }

  const display = getSelectedDisplay();
  const includeAudio = $('includeAudioCheck').checked;
  const constraints = buildCaptureConstraints({
    width: display.physicalWidth,
    height: display.physicalHeight,
    refreshRate: display.refreshRate,
    includeAudio,
  });

  let newStream = null;
  try {
    newStream = await navigator.mediaDevices.getDisplayMedia(constraints);
    const oldStream = state.hostStream;
    const prevMeta = state.streamMeta;

    await applyStreamToHost(newStream, display);
    const outboundStream = state.hostOutboundStream || newStream;

    const profile = getHostEncodingProfile();

    try {
      for (const [viewerId, peer] of state.hostPeers.entries()) {
        const lockOptions = buildPeerSenderLock(profile, peer);
        const { needsRenegotiation } = await syncPeerTracks(peer, outboundStream, lockOptions);
        if (needsRenegotiation) {
          await sendHostOffer(viewerId, peer);
        }
      }
    } catch (err) {
      if (oldStream) {
        state.hostStream = oldStream;
        state.streamMeta = prevMeta;
        $('hostPreviewVideo').srcObject = oldStream;
        updateHostBadges();
      }
      newStream.getTracks().forEach((t) => t.stop());
      showToast(`切换画面失败，已保留原画面: ${err.message}`);
      return;
    }

    if (oldStream) {
      oldStream.getTracks().forEach((t) => t.stop());
    }
    wsSend({ type: 'host:update-meta', streamMeta: state.streamMeta });
    showToast('已无缝切换投屏画面');
  } catch (err) {
    if (newStream) {
      newStream.getTracks().forEach((t) => t.stop());
    }
    if (err?.name !== 'NotAllowedError') {
      showToast(`切换画面失败: ${err?.message || '未知错误'}`);
    }
  } finally {
    state.switchingSource = false;
    $('switchSourceBtn').disabled = false;
  }
}

function toggleHostPause() {
  if (!state.hostStream) return;
  state.streamPaused = !state.streamPaused;
  state.hostStream.getVideoTracks().forEach((t) => {
    t.enabled = !state.streamPaused;
  });
  $('hostPausedOverlay').classList.toggle('hidden', !state.streamPaused);
  $('pauseStreamBtn').textContent = state.streamPaused ? '恢复画面' : '暂停画面';
  state.streamMeta.paused = state.streamPaused;
  wsSend({ type: 'host:update-meta', streamMeta: { paused: state.streamPaused } });
}

function stopHostShare({ notifyServer = true } = {}) {
  if (state.hostStatsTimer) {
    clearInterval(state.hostStatsTimer);
    state.hostStatsTimer = null;
  }
  if (state.sessionExpireTimer) {
    clearTimeout(state.sessionExpireTimer);
    state.sessionExpireTimer = null;
  }
  stopMotionTest();
  hostWsRelay?.stop();

  for (const peer of state.hostPeers.values()) {
    peer.pc.close();
  }
  state.hostPeers.clear();

  teardownHostEchoSuppressor();
  if (state.hostStream) {
    state.hostStream.getTracks().forEach((t) => t.stop());
    state.hostStream = null;
  }

  if (notifyServer && state.roomId) {
    wsSend({ type: 'host:close' });
  }
  cleanupVoiceSession();
  state.roomId = null;
  state.hostId = null;
  state.resumeToken = null;
  state.viewerRoster = [];
  setRole(null);

  $('hostPreviewVideo').srcObject = null;
  $('hostActiveSection').classList.add('hidden');
  $('hostSetupSection').classList.remove('hidden');
  $('hostChatMessages').innerHTML = '';
}

async function createHostPeerForViewer(viewerId, iceRestart = false, forceRelay = false) {
  if (!state.hostStream) return;

  const prevCount = state.hostPeers.size;
  const existing = state.hostPeers.get(viewerId);
  if (existing) {
    existing.pc.close();
  }

  const useRelayOnly = Boolean(forceRelay && hasTurnConfig(state.turnConfig));
  const pc = new RTCPeerConnection(buildRtcConfig(state.turnConfig, { forceRelay: useRelayOnly }));
  const peerState = {
    pc,
    pendingIce: [],
    queuedLocalIce: [],
    offerSent: false,
    prevBytes: 0,
    prevTs: 0,
    videoSender: null,
    audioSender: null,
    bitrateFactor: 1.0,
    extraScale: 1.0,
    congestedTicks: 0,
    healthyTicks: 0,
  };
  state.hostPeers.set(viewerId, peerState);

  const profile = getHostEncodingProfile(state.hostPeers.size);
  const outboundStream = state.hostOutboundStream || state.hostStream;
  for (const track of outboundStream.getTracks()) {
    const sender = pc.addTrack(track, outboundStream);
    if (track.kind === 'video') peerState.videoSender = sender;
    if (track.kind === 'audio') peerState.audioSender = sender;
  }

  applyCodecPreference(pc, profile.codec);

  // Rebalance ALL existing peers immediately so Viewer #1 shares uplink & GPU NVENC fairly
  if (state.hostPeers.size !== prevCount) {
    await rebalanceAllHostPeers({ resetCongestion: true });
    if (state.hostPeers.size === 2 && prevCount < 2) {
      showToast('已自动开启多人均衡模式：均分码率并优先硬件编码，保障多人流畅低延迟');
    }
  } else {
    const lockOptions = buildPeerSenderLock(profile, peerState);
    if (peerState.videoSender) {
      await applySenderLock(peerState.videoSender, lockOptions);
    }
    if (peerState.audioSender) {
      await applyAudioSenderLock(peerState.audioSender, {
        maxBitrateKbps: profile.audioMaxBitrateKbps,
      });
    }
  }

  pc.onicecandidate = (event) => {
    if (event.candidate) {
      if (!peerState.offerSent) {
        peerState.queuedLocalIce.push(event.candidate);
        return;
      }
      wsSend({
        type: 'signal',
        targetId: viewerId,
        data: { kind: 'ice', candidate: event.candidate },
      });
    }
  };

  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'connected') {
      const activeProfile = getHostEncodingProfile(state.hostPeers.size);
      const lockOptions = buildPeerSenderLock(activeProfile, peerState);
      if (peerState.videoSender) {
        applySenderLock(peerState.videoSender, lockOptions);
      }
      if (peerState.audioSender) {
        applyAudioSenderLock(peerState.audioSender, {
          maxBitrateKbps: activeProfile.audioMaxBitrateKbps,
        });
      }
    }
  };

  await sendHostOffer(viewerId, peerState, { iceRestart });
}

function startHostStatsLoop() {
  if (state.hostStatsTimer) clearInterval(state.hostStatsTimer);
  let statsTick = 0;
  state.hostStatsTimer = setInterval(async () => {
    statsTick += 1;
    if (statsTick % 8 === 0 && state.tunnelUrl && state.tunnelAdminToken) {
      try {
        const res = await fetch('/api/tunnel/status', {
          headers: { 'X-SyncCast-Token': state.tunnelAdminToken },
        });
        if (res.ok) {
          const st = await res.json();
          if (!st.active) {
            syncTunnelUi(st);
            populateInviteSources();
            await updateInviteUrlAndQr();
            showToast(st.error || '公网穿透已断开，请重新开启');
          }
        }
      } catch {
        // Ignore transient status poll error
      }
    }
    if (!state.hostStream) return;
    const videoTrack = state.hostStream.getVideoTracks()[0];
    const settings = videoTrack?.getSettings?.() || {};
    let captureText = `采集: ${settings.width || '--'}×${settings.height || '--'} @ ${Math.round(settings.frameRate || 0)}fps`;

    // Sample all connected peers for total uplink bitrate and per-peer congestion relief
    const peerCount = state.hostPeers.size;
    const baseProfile = getHostEncodingProfile(Math.max(1, peerCount));
    let totalMbps = 0;
    let activePeerCount = 0;
    let sampleW = 0;
    let sampleH = 0;
    let minFps = Infinity;

    for (const peer of state.hostPeers.values()) {
      try {
        const stats = await peer.pc.getStats();
        let outReport = null;
        let remoteInReport = null;
        stats.forEach((r) => {
          if (r.type === 'outbound-rtp' && r.kind === 'video') outReport = r;
          if (r.type === 'remote-inbound-rtp' && r.kind === 'video') remoteInReport = r;
        });

        if (outReport && outReport.frameWidth) {
          activePeerCount += 1;
          sampleW = outReport.frameWidth;
          sampleH = outReport.frameHeight;
          const fps = Math.round(outReport.framesPerSecond || 0);
          if (fps > 0) minFps = Math.min(minFps, fps);

          const now = performance.now();
          if (peer.prevTs > 0 && outReport.bytesSent >= peer.prevBytes) {
            const dt = (now - peer.prevTs) / 1000;
            if (dt > 0) {
              const bps = ((outReport.bytesSent - peer.prevBytes) * 8) / dt;
              totalMbps += bps / 1_000_000;
            }
          }
          peer.prevBytes = outReport.bytesSent;
          peer.prevTs = now;

          // Per-peer adaptive congestion relief so one slow viewer never collapses to 1-3fps / 300ms+
          const rttMs =
            remoteInReport && typeof remoteInReport.roundTripTime === 'number'
              ? remoteInReport.roundTripTime * 1000
              : null;
          const lim = outReport.qualityLimitationReason || 'none';
          const severelyCongested =
            (rttMs !== null && rttMs > 220) ||
            (fps > 0 && fps < 15 && (lim === 'bandwidth' || lim === 'cpu'));

          if (severelyCongested) {
            peer.congestedTicks = (peer.congestedTicks || 0) + 1;
            peer.healthyTicks = 0;
            if (peer.congestedTicks >= 2 && peer.videoSender) {
              peer.congestedTicks = 0;
              const nextFactor = Math.max(0.4, Number(((peer.bitrateFactor ?? 1.0) * 0.72).toFixed(2)));
              const nextScale = Math.min(2.2, Number(((peer.extraScale ?? 1.0) * 1.2).toFixed(2)));
              if (nextFactor !== peer.bitrateFactor || nextScale !== peer.extraScale) {
                peer.bitrateFactor = nextFactor;
                peer.extraScale = nextScale;
                await applySenderLock(peer.videoSender, buildPeerSenderLock(baseProfile, peer));
              }
            }
          } else if (
            (peer.bitrateFactor < 1.0 || peer.extraScale > 1.0) &&
            (rttMs === null || rttMs < 95) &&
            lim === 'none' &&
            fps >= 24
          ) {
            peer.healthyTicks = (peer.healthyTicks || 0) + 1;
            peer.congestedTicks = 0;
            if (peer.healthyTicks >= 8 && peer.videoSender) {
              peer.healthyTicks = 0;
              peer.bitrateFactor = Math.min(1.0, Number(((peer.bitrateFactor ?? 1.0) + 0.12).toFixed(2)));
              peer.extraScale = Math.max(1.0, Number(((peer.extraScale ?? 1.0) / 1.12).toFixed(2)));
              await applySenderLock(peer.videoSender, buildPeerSenderLock(baseProfile, peer));
            }
          } else {
            peer.congestedTicks = 0;
          }
        }
      } catch {
        // Ignore transient stats errors
      }
    }

    if (activePeerCount > 0) {
      const fpsText = Number.isFinite(minFps) ? minFps : 0;
      const suffix =
        activePeerCount > 1
          ? ` · 共 ${totalMbps.toFixed(1)} Mbps (${activePeerCount}人均衡)`
          : ` · ${totalMbps.toFixed(1)} Mbps`;
      captureText = `推流: ${sampleW}×${sampleH} @ ${fpsText}fps${suffix}`;
    }

    $('hostCaptureBadge').textContent = captureText;
  }, 1000);
}

function renderHostRoster() {
  const pendingContainer = $('pendingList');
  const viewerContainer = $('viewerList');
  pendingContainer.innerHTML = '';
  viewerContainer.innerHTML = '';

  const pending = state.viewerRoster.filter((v) => v.status === 'pending');
  const approved = state.viewerRoster.filter((v) => v.status === 'approved');
  $('hostViewerCountBadge').textContent = `观众: ${approved.length}`;

  pending.forEach((v) => {
    const row = document.createElement('div');
    row.className = 'viewer-row pending';
    row.innerHTML = `
      <div>
        <div class="viewer-name">${escapeHtml(v.name)} (申请加入)</div>
        <div class="viewer-sub">等待你的审批</div>
      </div>
      <div class="stage-actions">
        <button class="btn btn-primary btn-sm" data-act="approve">批准</button>
        <button class="btn btn-danger btn-sm" data-act="reject">拒绝</button>
      </div>
    `;
    row.querySelector('[data-act="approve"]').addEventListener('click', () => {
      wsSend({ type: 'host:approve', viewerId: v.viewerId });
    });
    row.querySelector('[data-act="reject"]').addEventListener('click', () => {
      wsSend({ type: 'host:reject', viewerId: v.viewerId });
    });
    pendingContainer.appendChild(row);
  });

  if (approved.length === 0) {
    viewerContainer.innerHTML = '<div class="empty-tip">暂无观众加入，复制上方链接邀请好友</div>';
    return;
  }

  approved.forEach((v) => {
    const st = v.stats;
    const subText = st
      ? `接收 ${st.width}×${st.height} @ ${st.fps}fps · ${st.rttMs ?? '--'}ms`
      : '正在建立 P2P 连接...';
    const row = document.createElement('div');
    row.className = 'viewer-row';
    row.innerHTML = `
      <div>
        <div class="viewer-name">${escapeHtml(v.name)}</div>
        <div class="viewer-sub">${escapeHtml(subText)}</div>
      </div>
      <button class="btn btn-danger btn-sm">移除</button>
    `;
    row.querySelector('button').addEventListener('click', () => {
      wsSend({ type: 'host:kick', viewerId: v.viewerId });
    });
    viewerContainer.appendChild(row);
  });
}

/* ---------------- Motion Test Strip (for FPS verification) ---------------- */

function toggleMotionTest() {
  const strip = $('motionStrip');
  const willShow = strip.classList.contains('hidden');
  strip.classList.toggle('hidden', !willShow);
  $('toggleMotionTestBtn').textContent = willShow ? '关闭高帧测试条' : '开启高帧测试条';
  if (willShow) {
    startMotionTest();
  } else {
    stopMotionTest();
  }
}

function startMotionTest() {
  stopMotionTest();
  const puck = $('motionPuck');
  const track = puck.parentElement;
  let pos = 0;
  let dir = 1;
  let last = performance.now();

  function frame(now) {
    const dt = (now - last) / 1000;
    last = now;
    const maxW = Math.max(100, track.clientWidth - puck.clientWidth);
    pos += dir * maxW * 0.9 * dt;
    if (pos >= maxW) {
      pos = maxW;
      dir = -1;
    } else if (pos <= 0) {
      pos = 0;
      dir = 1;
    }
    puck.style.transform = `translate3d(${pos}px, 0, 0)`;
    state.motionRafId = requestAnimationFrame(frame);
  }
  state.motionRafId = requestAnimationFrame(frame);
}

function stopMotionTest() {
  if (state.motionRafId) {
    cancelAnimationFrame(state.motionRafId);
    state.motionRafId = null;
  }
}

/* ---------------- Viewer Flow ---------------- */

function submitJoinRoom(e) {
  e.preventDefault();
  const roomId = $('joinRoomCodeInput').value.trim().toUpperCase();
  const name = ($('joinNameInput').value || '观众').trim();
  const password = $('joinPasswordInput').value;

  if (!roomId) return;
  if (!isSignalingReady()) {
    $('joinErrorText').textContent = '正在连接信令，请等待右上角变为绿色已连接状态后再加入';
    $('joinErrorText').classList.remove('hidden');
    return;
  }
  $('joinErrorText').classList.add('hidden');
  setRole('viewer');

  wsSend({
    type: 'viewer:join',
    roomId,
    name,
    password,
  });
}

const hostWsRelay = new HostWsMediaRelay({
  getVideoEl: () => $('hostPreviewVideo'),
  getVideoStream: () => state.hostStream,
  getAudioStream: () => state.hostOutboundStream || state.hostStream,
  getWs: () => state.ws,
  isPaused: () => state.streamPaused,
});

const viewerWsPlayer = new ViewerWsMediaPlayer({
  canvasEl: $('viewerFallbackCanvas'),
  onFrame: () => {
    if (state.wsRelayActive) {
      $('viewerPausedOverlay')?.classList.add('hidden');
    }
  },
  onNeedKeyFrame: () => {
    if (state.wsRelayActive && state.roomId) {
      wsSend({ type: 'relay:keyframe' });
    }
  },
  onFallbackToJpeg: () => {
    if (state.wsRelayActive && state.roomId) {
      state.wsRelayMode = 'jpeg';
      wsSend({ type: 'relay:subscribe', mode: 'jpeg', wantsAudio: true });
    }
  },
  onAudioSuspended: () => {
    if (state.wsRelayActive && state.voice.systemAudioVol > 0) {
      $('unmutePromptBtn')?.classList.remove('hidden');
    }
  },
});

async function activateViewerWsRelay(reasonText = '') {
  if (state.role !== 'viewer' || !state.roomId || state.wsRelayActive) return;
  const mode = await detectViewerRelayMode();
  if (state.role !== 'viewer' || !state.roomId || state.wsRelayActive) return;
  state.wsRelayActive = true;
  state.wsRelayMode = mode;
  state.wsRelayPrevBytes = { bytes: 0, ts: performance.now() };

  const videoEl = $('viewerRemoteVideo');
  if (videoEl) {
    videoEl.muted = true;
    videoEl.classList.add('hidden');
  }
  viewerWsPlayer.start(mode);
  viewerWsPlayer.setVolume(state.voice.systemAudioVol / 100);
  viewerWsPlayer.resumeAudio();

  wsSend({ type: 'relay:subscribe', mode, wantsAudio: true });
  wsSend({ type: 'relay:ping', ts: performance.now() });
  if (state.wsRelayPingTimer) clearInterval(state.wsRelayPingTimer);
  state.wsRelayPingTimer = setInterval(() => {
    if (state.wsRelayActive && state.ws?.readyState === WebSocket.OPEN) {
      wsSend({ type: 'relay:ping', ts: performance.now() });
    }
  }, 2000);

  const chip = $('viewerIceChip');
  if (chip) {
    chip.textContent = '通道: 隧道直通 (免中继)';
    chip.className = 'chip chip-success';
  }
  showToast(reasonText || 'P2P 直连受限，已自动切换至「隧道直通模式」（免配置中继）');
}

function deactivateViewerWsRelay({ notifyServer = true } = {}) {
  if (state.wsRelayPingTimer) {
    clearInterval(state.wsRelayPingTimer);
    state.wsRelayPingTimer = null;
  }
  state.wsRelayRttMs = null;
  if (!state.wsRelayActive && !viewerWsPlayer.active) return;
  state.wsRelayActive = false;
  state.wsRelayMode = null;
  viewerWsPlayer.stop();
  const videoEl = $('viewerRemoteVideo');
  if (videoEl) {
    videoEl.classList.remove('hidden');
  }
  if (notifyServer && state.roomId) {
    wsSend({ type: 'relay:unsubscribe' });
  }
}

function initViewerPeerConnection({ forceRelay = false, retriedIce = false } = {}) {
  if (state.viewerPc) {
    if (state.viewerPc._stallTimer) clearTimeout(state.viewerPc._stallTimer);
    if (state.viewerPc._disconnectHintTimer) clearTimeout(state.viewerPc._disconnectHintTimer);
    state.viewerPc.close();
  }
  const turnAvailable = hasTurnConfig(state.turnConfig);
  const useRelayOnly = Boolean(forceRelay && turnAvailable);
  state.viewerForceRelay = useRelayOnly;

  const pc = new RTCPeerConnection(buildRtcConfig(state.turnConfig, { forceRelay: useRelayOnly }));
  state.viewerPc = pc;
  state.viewerPendingIce = [];
  state.viewerQueuedLocalIce = [];
  state.viewerAnswerSent = false;
  state.viewerRemoteStream = new MediaStream();

  const videoEl = $('viewerRemoteVideo');
  videoEl.srcObject = state.viewerRemoteStream;
  videoEl.onloadedmetadata = () => {
    if (!state.wsRelayActive) attemptViewerPlayback();
  };

  let fallbackTriggered = false;
  const triggerTurnRelayFallback = (reasonText) => {
    if (fallbackTriggered || useRelayOnly || !turnAvailable || state.viewerPc !== pc || !state.hostId) {
      return false;
    }
    fallbackTriggered = true;
    showToast(reasonText || '直连受阻，正在自动切换 443 加密中继通道...');
    initViewerPeerConnection({ forceRelay: true, retriedIce: true });
    wsSend({
      type: 'signal',
      targetId: state.hostId,
      data: { kind: 'ice-restart', forceRelay: true },
    });
    return true;
  };

  const triggerSingleIceRetry = () => {
    if (fallbackTriggered || retriedIce || state.viewerPc !== pc || !state.hostId) return false;
    fallbackTriggered = true;
    showToast('正在通过 IPv6 / 双栈重试直连...');
    initViewerPeerConnection({ forceRelay: useRelayOnly, retriedIce: true });
    wsSend({
      type: 'signal',
      targetId: state.hostId,
      data: { kind: 'ice-restart', forceRelay: useRelayOnly },
    });
    return true;
  };

  const handleP2pExhausted = (reasonText) => {
    if (state.wsRelayActive || state.viewerPc !== pc) return;
    if (triggerTurnRelayFallback('直连受阻，正在自动切换 443 加密中继通道...')) return;
    if (triggerSingleIceRetry()) return;

    if (state.signalingMode === 'local') {
      activateViewerWsRelay(reasonText || '当前网络拦截了直连，已自动开启免中继「隧道直通」观看模式');
    } else {
      const chip = $('viewerIceChip');
      if (chip) {
        chip.textContent = 'P2P: 网络拦截直连';
        chip.className = 'chip chip-warning';
      }
      showToast(
        '双方网络拦截了直连（如无公网 IPv6 或房主开了代理 TUN 虚拟网卡）：请房主关闭代理 TUN 后点“重新连接”，或在房主端配置免费 Cloudflare TURN'
      );
    }
  };

  // Give Dual-Stack IPv6/IPv4 P2P fair time before retrying or falling back
  const stallTimeoutMs = retriedIce ? 7500 : 6500;
  pc._stallTimer = setTimeout(() => {
    if (state.viewerPc !== pc) return;
    const isConnected =
      pc.connectionState !== undefined
        ? pc.connectionState === 'connected'
        : pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed';
    if (isConnected) return;
    handleP2pExhausted('当前网络拦截了直连，已自动开启免中继「隧道直通」观看模式');
  }, stallTimeoutMs);

  const updateIceChip = () => {
    if (state.viewerPc !== pc) return;
    const chip = $('viewerIceChip');
    const s = pc.iceConnectionState;
    const conn = pc.connectionState;
    if (pc._disconnectHintTimer) {
      clearTimeout(pc._disconnectHintTimer);
      pc._disconnectHintTimer = null;
    }
    const fullyConnected =
      conn !== undefined
        ? conn === 'connected'
        : s === 'connected' || s === 'completed';
    if (fullyConnected) {
      if (pc._stallTimer) {
        clearTimeout(pc._stallTimer);
        pc._stallTimer = null;
      }
      if (state.wsRelayActive) {
        deactivateViewerWsRelay({ notifyServer: true });
      }
      attemptViewerPlayback();
      chip.textContent = useRelayOnly ? 'P2P: 443中继已通' : 'P2P: 已连通';
      chip.className = 'chip chip-success';
    } else if (s === 'failed' || conn === 'failed') {
      handleP2pExhausted('当前网络拦截了 P2P 直连，已自动切换至免中继「隧道直通」画面');
    } else if (s === 'disconnected' || conn === 'disconnected') {
      if (state.wsRelayActive) return;
      chip.textContent = 'P2P: 连接中断';
      chip.className = 'chip chip-warning';
      pc._disconnectHintTimer = setTimeout(() => {
        if (
          state.viewerPc === pc
          && (pc.iceConnectionState === 'disconnected' || pc.connectionState === 'disconnected')
          && !state.wsRelayActive
        ) {
          handleP2pExhausted('P2P 连接中断，已自动切换至免中继「隧道直通」继续播放');
        }
      }, 3000);
    } else if (s === 'connected' || s === 'completed') {
      if (state.wsRelayActive) return;
      chip.textContent = useRelayOnly ? 'P2P: 443中继握手中...' : 'P2P: 安全握手中...';
      chip.className = 'chip';
    } else {
      if (state.wsRelayActive) return;
      chip.textContent = useRelayOnly ? 'P2P: 正在连443中继...' : 'P2P: 连接中...';
      chip.className = 'chip';
    }
  };
  pc.oniceconnectionstatechange = updateIceChip;
  pc.onconnectionstatechange = updateIceChip;
  updateIceChip();

  pc.ontrack = (event) => {
    const track = event.track;
    try {
      if (event.receiver) {
        if ('playoutDelayHint' in event.receiver) event.receiver.playoutDelayHint = 0;
        if ('jitterBufferTarget' in event.receiver) event.receiver.jitterBufferTarget = 0;
      }
    } catch {
      // Ignore unsupported receiver delay hints
    }
    for (const existing of state.viewerRemoteStream.getTracks()) {
      if (existing.kind === track.kind && existing.id !== track.id) {
        state.viewerRemoteStream.removeTrack(existing);
      }
    }
    if (!state.viewerRemoteStream.getTracks().some((t) => t.id === track.id)) {
      state.viewerRemoteStream.addTrack(track);
    }
    if (videoEl.srcObject !== state.viewerRemoteStream) {
      videoEl.srcObject = state.viewerRemoteStream;
    }
    $('viewerPausedOverlay').classList.add('hidden');
    attemptViewerPlayback();
  };

  pc.onicecandidate = (event) => {
    if (event.candidate && state.hostId) {
      if (!state.viewerAnswerSent) {
        state.viewerQueuedLocalIce.push(event.candidate);
        return;
      }
      wsSend({
        type: 'signal',
        targetId: state.hostId,
        data: { kind: 'ice', candidate: event.candidate },
      });
    }
  };

  startViewerFpsAndStatsLoop();
}

function requestViewerIceRestart() {
  if (!state.hostId) return;
  if (state.wsRelayActive) {
    wsSend({ type: 'relay:keyframe' });
    viewerWsPlayer.resumeAudio();
    showToast('已刷新隧道直通关键帧与声音');
    return;
  }
  const preferRelay = hasTurnConfig(state.turnConfig);
  initViewerPeerConnection({ forceRelay: preferRelay });
  wsSend({
    type: 'signal',
    targetId: state.hostId,
    data: { kind: 'ice-restart', forceRelay: preferRelay },
  });
  for (const peerId of state.voice.peerConns.keys()) {
    requestVoicePeerRestart(peerId);
  }
  showToast(preferRelay ? '正在通过 443 加密中继重新连接画面与语音...' : '正在重新发起画面与语音连接...');
}

async function attemptViewerPlayback() {
  const videoEl = $('viewerRemoteVideo');
  const targetVol = Math.max(0, Math.min(1, state.voice.systemAudioVol / 100));
  videoEl.volume = targetVol;
  try {
    videoEl.muted = targetVol === 0;
    await videoEl.play();
    $('unmutePromptBtn').classList.add('hidden');
  } catch {
    // Browser blocked unmuted autoplay -> play muted and prompt user to unmute
    videoEl.muted = true;
    try {
      await videoEl.play();
    } catch {
      // Ignore
    }
    $('unmutePromptBtn').classList.remove('hidden');
  }
}

function startViewerFpsAndStatsLoop() {
  const videoEl = $('viewerRemoteVideo');
  if (state.viewerRvfcId !== null) {
    videoEl.cancelVideoFrameCallback?.(state.viewerRvfcId);
    state.viewerRvfcId = null;
  }

  state.viewerFrameCounter = {
    fps: 0,
    frames: 0,
    lastTs: performance.now(),
    usingRvfc: typeof videoEl.requestVideoFrameCallback === 'function',
  };

  if (state.viewerFrameCounter.usingRvfc) {
    const onFrame = (now) => {
      if (!state.viewerPc) {
        state.viewerRvfcId = null;
        return;
      }
      state.viewerFrameCounter.frames += 1;
      const elapsed = now - state.viewerFrameCounter.lastTs;
      if (elapsed >= 1000) {
        state.viewerFrameCounter.fps = Math.round(
          (state.viewerFrameCounter.frames * 1000) / elapsed
        );
        state.viewerFrameCounter.frames = 0;
        state.viewerFrameCounter.lastTs = now;
      }
      state.viewerRvfcId = videoEl.requestVideoFrameCallback(onFrame);
    };
    state.viewerRvfcId = videoEl.requestVideoFrameCallback(onFrame);
  }

  if (state.viewerStatsTimer) clearInterval(state.viewerStatsTimer);
  state.viewerStatsTimer = setInterval(async () => {
    if (!state.viewerPc && !state.wsRelayActive) return;
    let width = state.wsRelayActive ? viewerWsPlayer.width : videoEl.videoWidth || 0;
    let height = state.wsRelayActive ? viewerWsPlayer.height : videoEl.videoHeight || 0;
    let inboundFps = 0;
    let bitrateMbps = 0;
    let rttMs = null;
    let framesDropped = 0;
    let decoderImpl = '--';
    let icePathText = '--';

    if (state.wsRelayActive) {
      inboundFps = viewerWsPlayer.getFps();
      const now = performance.now();
      if (state.wsRelayPrevBytes.ts > 0 && viewerWsPlayer.bytesReceived >= state.wsRelayPrevBytes.bytes) {
        const dt = (now - state.wsRelayPrevBytes.ts) / 1000;
        if (dt > 0) {
          bitrateMbps = (((viewerWsPlayer.bytesReceived - state.wsRelayPrevBytes.bytes) * 8) / dt) / 1_000_000;
        }
      }
      state.wsRelayPrevBytes = { bytes: viewerWsPlayer.bytesReceived, ts: now };
      rttMs = state.wsRelayRttMs;
      decoderImpl = state.wsRelayMode === 'jpeg' ? 'Canvas JPEG' : `WebCodecs (${state.wsRelayMode === 'webcodecs-h264' ? 'H.264' : 'VP8'})`;
      icePathText = '内置 HTTPS 隧道直通 (免第三方中继)';
    } else if (state.viewerPc) {
      try {
        const stats = await state.viewerPc.getStats();
        let activePair = null;
        const localCandidates = new Map();
        const remoteCandidates = new Map();

        stats.forEach((r) => {
          if (r.type === 'local-candidate') localCandidates.set(r.id, r);
          if (r.type === 'remote-candidate') remoteCandidates.set(r.id, r);
          if (r.type === 'inbound-rtp' && r.kind === 'video') {
            width = r.frameWidth || width;
            height = r.frameHeight || height;
            inboundFps = Math.round(r.framesPerSecond || 0);
            framesDropped = r.framesDropped || 0;
            decoderImpl = r.decoderImplementation || 'WebRTC';
            const now = performance.now();
            if (state.viewerPrevBytes.ts > 0 && r.bytesReceived >= state.viewerPrevBytes.bytes) {
              const dt = (now - state.viewerPrevBytes.ts) / 1000;
              if (dt > 0) {
                bitrateMbps = (((r.bytesReceived - state.viewerPrevBytes.bytes) * 8) / dt) / 1_000_000;
              }
            }
            state.viewerPrevBytes = { bytes: r.bytesReceived, ts: now };
          }
          if (r.type === 'candidate-pair' && r.nominated) {
            activePair = r;
            if (r.currentRoundTripTime != null) {
              rttMs = Math.round(r.currentRoundTripTime * 1000);
            }
          }
        });

        if (activePair) {
          const lc = localCandidates.get(activePair.localCandidateId);
          const rc = remoteCandidates.get(activePair.remoteCandidateId);
          const lt = lc?.candidateType || '';
          const rt = rc?.candidateType || '';
          if (lt === 'relay' || rt === 'relay') {
            icePathText = 'TURN 中继传输';
          } else if (lt === 'srflx' || rt === 'srflx' || lt === 'prflx' || rt === 'prflx') {
            icePathText = '跨公网 P2P 直连 (NAT穿透)';
          } else if (lt === 'host' && rt === 'host') {
            icePathText = '局域网 P2P 直连';
          } else if (lt || rt) {
            icePathText = `P2P (${lt || '--'} ↔ ${rt || '--'})`;
          }
        }
      } catch {
        // Ignore stats error
      }
    }

    const actualFps = state.wsRelayActive
      ? inboundFps
      : state.viewerFrameCounter.usingRvfc
        ? state.viewerFrameCounter.fps || inboundFps
        : inboundFps;

    const targetW = state.streamMeta?.captureWidth || state.streamMeta?.physicalWidth || width;
    const targetH = state.streamMeta?.captureHeight || state.streamMeta?.physicalHeight || height;
    const targetHz = state.streamMeta?.refreshRate || state.streamMeta?.captureFps || 60;

    const fidelity = computeFidelityStatus({
      targetWidth: targetW,
      targetHeight: targetH,
      targetFps: targetHz,
      actualWidth: width,
      actualHeight: height,
      actualFps,
    });

    $('viewerTargetChip').textContent = `发起端基准: ${targetW}×${targetH} @ ${targetHz}Hz`;

    const resChip = $('viewerResChip');
    resChip.textContent = width ? `接收: ${width}×${height}` : '接收: 等待画面';
    resChip.className = `chip ${fidelity.resolutionState === 'exact' ? 'chip-success' : 'chip-warning'}`;

    const fpsChip = $('viewerFpsChip');
    fpsChip.textContent = `帧率: ${actualFps} fps`;
    fpsChip.className = `chip ${fidelity.fpsState === 'exact' ? 'chip-success' : ''}`;

    $('viewerNetChip').textContent = `延迟: ${rttMs ?? '--'} ms`;

    $('statResMatch').textContent = fidelity.resolutionText;
    $('statFpsMatch').textContent = fidelity.fpsText;
    $('statBitrate').textContent = `${bitrateMbps.toFixed(1)} Mbps`;
    $('statDecoder').textContent = `${decoderImpl} · 丢帧 ${framesDropped}`;
    $('statIcePath').textContent = icePathText;

    wsSend({
      type: 'viewer:stats',
      stats: { width, height, fps: actualFps, rttMs },
    });
  }, 1000);
}

function leaveViewerRoom({ notifyServer = true } = {}) {
  exitViewerFullscreen();
  if (state.viewerStatsTimer) {
    clearInterval(state.viewerStatsTimer);
    state.viewerStatsTimer = null;
  }
  if (state.sessionExpireTimer) {
    clearTimeout(state.sessionExpireTimer);
    state.sessionExpireTimer = null;
  }
  if (state.viewerRvfcId !== null) {
    $('viewerRemoteVideo').cancelVideoFrameCallback?.(state.viewerRvfcId);
    state.viewerRvfcId = null;
  }
  if (notifyServer && state.roomId) {
    wsSend({ type: 'viewer:leave' });
  }
  deactivateViewerWsRelay({ notifyServer: false });
  cleanupVoiceSession();
  if (state.viewerPc) {
    if (state.viewerPc._stallTimer) clearTimeout(state.viewerPc._stallTimer);
    if (state.viewerPc._disconnectHintTimer) clearTimeout(state.viewerPc._disconnectHintTimer);
    state.viewerPc.close();
    state.viewerPc = null;
  }
  state.roomId = null;
  state.hostId = null;
  state.resumeToken = null;
  setRole(null);
  $('viewerRemoteVideo').srcObject = null;
  $('viewerActiveSection').classList.add('hidden');
  $('viewerPendingSection').classList.add('hidden');
  $('viewerJoinSection').classList.remove('hidden');
  $('viewerChatMessages').innerHTML = '';
}

function toggleViewerScaleMode() {
  state.viewModeExact = !state.viewModeExact;
  const container = $('viewerVideoContainer');
  container.classList.toggle('exact-mode', state.viewModeExact);
  container.classList.toggle('fit-mode', !state.viewModeExact);
  $('viewModeToggleBtn').textContent = state.viewModeExact
    ? '当前: 1:1 原画尺寸'
    : '当前: 适应屏幕';
}

function getNativeFullscreenElement() {
  return (
    document.fullscreenElement ||
    document.webkitFullscreenElement ||
    document.mozFullScreenElement ||
    document.msFullscreenElement ||
    null
  );
}

function isViewerFullscreen() {
  const stage = $('viewerStageCard');
  const nativeEl = getNativeFullscreenElement();
  return Boolean((stage && nativeEl === stage) || state.pseudoFullscreen);
}

function clearFsIdleTimer() {
  if (state.fsIdleTimer) {
    clearTimeout(state.fsIdleTimer);
    state.fsIdleTimer = null;
  }
}

function wakeFsHud() {
  const stage = $('viewerStageCard');
  if (!stage || !isViewerFullscreen()) return;
  stage.classList.remove('fs-idle');
  clearFsIdleTimer();
  state.fsIdleTimer = setTimeout(() => {
    if (!isViewerFullscreen()) return;
    if (stage.querySelector('.stage-toolbar:hover, .audio-bar:hover, .video-fs-corner-btn:hover')) {
      wakeFsHud();
      return;
    }
    stage.classList.add('fs-idle');
  }, 2600);
}

function syncFullscreenUi() {
  const stage = $('viewerStageCard');
  const active = isViewerFullscreen();
  if (stage) {
    stage.classList.toggle('pseudo-fullscreen', state.pseudoFullscreen);
    if (!active) {
      stage.classList.remove('fs-idle');
      clearFsIdleTimer();
    } else {
      wakeFsHud();
    }
  }
  document.body.classList.toggle('pseudo-fs-lock', state.pseudoFullscreen);
  const label = active ? '退出全屏' : '全屏';
  if ($('fullscreenBtn')) $('fullscreenBtn').textContent = label;
  if ($('videoCornerFsBtn')) $('videoCornerFsBtn').textContent = label;
}

async function enterViewerFullscreen() {
  const activeSection = $('viewerActiveSection');
  const stage = $('viewerStageCard');
  const video = $('viewerRemoteVideo');
  if (!stage || !activeSection || activeSection.classList.contains('hidden')) return;

  const req =
    stage.requestFullscreen ||
    stage.webkitRequestFullscreen ||
    stage.mozRequestFullScreen ||
    stage.msRequestFullscreen;

  if (typeof req === 'function') {
    try {
      const ret = req.call(stage);
      if (ret && typeof ret.then === 'function') {
        await ret;
      }
      state.pseudoFullscreen = false;
      syncFullscreenUi();
      return;
    } catch {
      // Fall through to iOS video fullscreen or CSS viewport fullscreen
    }
  }

  // Fallback for iOS Safari / embedded WebViews where container Fullscreen API is unavailable
  if (video && typeof video.webkitEnterFullscreen === 'function' && /iP(hone|ad|od)/i.test(navigator.userAgent)) {
    try {
      video.webkitEnterFullscreen();
      return;
    } catch {
      // Fall through to CSS pseudo-fullscreen
    }
  }

  state.pseudoFullscreen = true;
  syncFullscreenUi();
}

async function exitViewerFullscreen() {
  state.pseudoFullscreen = false;
  if (getNativeFullscreenElement()) {
    const exitFn =
      document.exitFullscreen ||
      document.webkitExitFullscreen ||
      document.mozCancelFullScreen ||
      document.msExitFullscreen;
    if (typeof exitFn === 'function') {
      try {
        const ret = exitFn.call(document);
        if (ret && typeof ret.then === 'function') {
          await ret;
        }
      } catch {
        // Ignore exit rejection
      }
    }
  }
  syncFullscreenUi();
}

async function toggleViewerFullscreen() {
  if (isViewerFullscreen()) {
    await exitViewerFullscreen();
  } else {
    await enterViewerFullscreen();
  }
}

function takeSnapshot() {
  const srcCanvas = $('viewerFallbackCanvas');
  if (state.wsRelayActive && srcCanvas && srcCanvas.width > 0 && srcCanvas.height > 0) {
    const link = document.createElement('a');
    link.download = `SyncCast_${srcCanvas.width}x${srcCanvas.height}_${Date.now()}.png`;
    link.href = srcCanvas.toDataURL('image/png');
    link.click();
    showToast(`已保存 ${srcCanvas.width}×${srcCanvas.height} 截图`);
    return;
  }
  const video = $('viewerRemoteVideo');
  if (!video.videoWidth || !video.videoHeight) {
    showToast('当前暂无有效画面可截图');
    return;
  }
  const canvas = document.createElement('canvas');
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
  const link = document.createElement('a');
  link.download = `SyncCast_${canvas.width}x${canvas.height}_${Date.now()}.png`;
  link.href = canvas.toDataURL('image/png');
  link.click();
  showToast(`已保存 ${canvas.width}×${canvas.height} 原画截图`);
}

/* ---------------- Voice Chat & Audio Balance Engine ---------------- */

function saveAudioPrefs() {
  try {
    localStorage.setItem(
      AUDIO_PREFS_KEY,
      JSON.stringify({
        myMicVol: state.voice.myMicVol,
        remoteVoiceVol: state.voice.remoteVoiceVol,
        systemAudioVol: state.voice.systemAudioVol,
        smartDucking: state.voice.smartDucking,
      })
    );
  } catch {
    // Ignore storage errors
  }
}

function restoreAudioPrefs() {
  try {
    const raw = localStorage.getItem(AUDIO_PREFS_KEY);
    if (raw) {
      const p = JSON.parse(raw);
      if (Number.isFinite(p.myMicVol)) state.voice.myMicVol = Math.max(0, Math.min(200, p.myMicVol));
      if (Number.isFinite(p.remoteVoiceVol)) {
        state.voice.remoteVoiceVol = Math.max(0, Math.min(150, p.remoteVoiceVol));
      }
      if (Number.isFinite(p.systemAudioVol)) {
        state.voice.systemAudioVol = Math.max(0, Math.min(100, p.systemAudioVol));
      }
      if (typeof p.smartDucking === 'boolean') state.voice.smartDucking = p.smartDucking;
    }
  } catch {
    // Ignore
  }
  syncAudioSlidersUi();
}

function syncAudioSlidersUi() {
  const v = state.voice;
  $('hostMyMicVolSlider').value = String(v.myMicVol);
  $('hostMyMicVolLabel').textContent = `${v.myMicVol}%`;
  $('viewerMyMicVolSlider').value = String(v.myMicVol);
  $('viewerMyMicVolLabel').textContent = `${v.myMicVol}%`;

  $('hostRemoteVoiceVolSlider').value = String(v.remoteVoiceVol);
  $('hostRemoteVoiceVolLabel').textContent = `${v.remoteVoiceVol}%`;
  $('viewerRemoteVoiceVolSlider').value = String(v.remoteVoiceVol);
  $('viewerRemoteVoiceVolLabel').textContent = `${v.remoteVoiceVol}%`;

  $('viewerVolumeSlider').value = String(v.systemAudioVol);
  $('viewerSysVolLabel').textContent = `${v.systemAudioVol}%`;
  $('smartDuckingCheck').checked = Boolean(v.smartDucking);
}

function ensureVoiceAudioContext() {
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) return null;
  if (!state.voice.audioCtx) {
    state.voice.audioCtx = new AudioCtx({ latencyHint: 'interactive' });
  }
  if (state.voice.audioCtx.state === 'suspended') {
    state.voice.audioCtx.resume().then(() => {
      refreshAllVoiceGains();
    }).catch(() => {});
  }
  return state.voice.audioCtx;
}

function updateMicButtonUi() {
  const on = state.voice.micEnabled;
  [$('hostMicToggleBtn'), $('viewerMicToggleBtn'), $('fsMicToggleBtn')].forEach((btn) => {
    if (!btn) return;
    btn.textContent = on ? '点击闭麦' : '开启麦克风';
    btn.classList.toggle('btn-primary', !on);
    btn.classList.toggle('btn-danger', on);
  });
  if (!on) {
    $('hostMicLevelBar').style.width = '0%';
    $('viewerMicLevelBar').style.width = '0%';
  }
}

async function toggleMicrophone() {
  [$('hostMicErrorText'), $('viewerMicErrorText')].forEach((el) => {
    if (el) {
      el.textContent = '';
      el.classList.add('hidden');
    }
  });

  if (state.voice.micEnabled) {
    await disableMicrophone();
    return;
  }
  if (!navigator.mediaDevices?.getUserMedia) {
    const msg = '当前环境不支持麦克风采集，请通过 HTTPS 穿透链接或 localhost 打开';
    [$('hostMicErrorText'), $('viewerMicErrorText')].forEach((el) => {
      if (el) {
        el.textContent = msg;
        el.classList.remove('hidden');
      }
    });
    showToast(msg);
    return;
  }
  if (!state.roomId) {
    showToast('请先进入房间再开启连麦');
    return;
  }

  let rawStream = null;
  try {
    const attempts = [
      {
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1,
          sampleRate: 48000,
        },
        video: false,
      },
      {
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
        video: false,
      },
      { audio: true, video: false },
    ];
    let lastErr = null;
    for (const req of attempts) {
      try {
        rawStream = await navigator.mediaDevices.getUserMedia(req);
        break;
      } catch (e) {
        lastErr = e;
        if (e?.name === 'NotAllowedError' || e?.name === 'PermissionDeniedError' || e?.name === 'NotFoundError') {
          throw e;
        }
      }
    }
    if (!rawStream) throw lastErr || new Error('麦克风初始化失败');

    const rawTrack = rawStream.getAudioTracks()[0];
    if (!rawTrack) throw new Error('未检测到可用音频采集轨道');

    rawTrack.enabled = state.voice.myMicVol > 0;
    state.voice.rawMicStream = rawStream;

    try {
      const ctx = ensureVoiceAudioContext();
      if (ctx && ctx.state === 'suspended') {
        await ctx.resume().catch(() => {});
      }
      if (ctx && ctx.state === 'running') {
        const passiveSrc = ctx.createMediaStreamSource(rawStream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 256;
        passiveSrc.connect(analyser);
        state.voice.micSource = passiveSrc;
        state.voice.micAnalyser = analyser;
      }
    } catch {
      // Passive meter failure must never block opening the microphone
      state.voice.micSource = null;
      state.voice.micAnalyser = null;
    }

    state.voice.micEnabled = true;
    await syncOutboundMicTrack();

    updateMicButtonUi();
    startVoiceMeterLoop();
    wsSend({ type: 'voice:state', micEnabled: true });
    showToast('麦克风已开启，可自由调节音量');
  } catch (err) {
    if (rawStream) {
      rawStream.getTracks().forEach((t) => t.stop());
    }
    state.voice.rawMicStream = null;
    state.voice.micEnabled = false;
    state.voice.processedTrack = null;
    updateMicButtonUi();

    let hint = err?.message || '未知错误';
    if (err?.name === 'NotAllowedError' || err?.name === 'PermissionDeniedError') {
      hint = '麦克风权限被拒绝，请点浏览器地址栏左侧权限图标设为“允许”后重试';
    } else if (err?.name === 'NotFoundError' || err?.name === 'DevicesNotFoundError') {
      hint = '未检测到可用麦克风设备，请检查系统录音设置';
    } else if (err?.name === 'NotReadableError') {
      hint = '麦克风正被其他程序占用或驱动异常';
    }
    [$('hostMicErrorText'), $('viewerMicErrorText')].forEach((el) => {
      if (el) {
        el.textContent = `无法开启麦克风: ${hint}`;
        el.classList.remove('hidden');
      }
    });
    showToast(`无法开启麦克风: ${hint}`);
  }
}

async function syncOutboundMicTrack() {
  if (!state.voice.micEnabled || !state.voice.rawMicStream) return;
  const rawTrack = state.voice.rawMicStream.getAudioTracks()[0];
  if (!rawTrack) return;

  rawTrack.enabled = state.voice.myMicVol > 0;
  let outboundTrack = rawTrack;

  const ctx = state.voice.audioCtx;
  if (state.voice.myMicVol !== 100 && state.voice.myMicVol > 0 && ctx && ctx.state === 'running') {
    try {
      if (!state.voice.micDest && state.voice.micSource) {
        const gainNode = ctx.createGain();
        gainNode.gain.value = state.voice.myMicVol / 100;
        const compNode = ctx.createDynamicsCompressor();
        compNode.threshold.value = -18;
        compNode.knee.value = 12;
        compNode.ratio.value = 4;
        compNode.attack.value = 0.005;
        compNode.release.value = 0.15;
        const dest = ctx.createMediaStreamDestination();
        state.voice.micSource.connect(gainNode);
        gainNode.connect(compNode);
        compNode.connect(dest);
        state.voice.micGainNode = gainNode;
        state.voice.micCompNode = compNode;
        state.voice.micDest = dest;
      }
      const processed = state.voice.micDest?.stream?.getAudioTracks?.()[0];
      if (processed && processed.readyState === 'live') {
        outboundTrack = processed;
      }
    } catch {
      outboundTrack = rawTrack;
    }
  }

  if (state.voice.processedTrack !== outboundTrack) {
    state.voice.processedTrack = outboundTrack;
    for (const peer of state.voice.peerConns.values()) {
      if (peer.sender) {
        try {
          await peer.sender.replaceTrack(outboundTrack);
        } catch {
          // Ignore transient sender errors
        }
      }
    }
  }
}

async function disableMicrophone({ notify = true } = {}) {
  state.voice.micEnabled = false;
  state.voice.processedTrack = null;

  for (const peer of state.voice.peerConns.values()) {
    if (peer.sender) {
      try {
        await peer.sender.replaceTrack(null);
      } catch {
        // Ignore closed peer
      }
    }
  }

  try {
    state.voice.micSource?.disconnect();
    state.voice.micGainNode?.disconnect();
    state.voice.micCompNode?.disconnect();
    state.voice.micAnalyser?.disconnect();
    state.voice.micDest?.disconnect();
  } catch {
    // Ignore disconnect errors
  }
  state.voice.micSource = null;
  state.voice.micGainNode = null;
  state.voice.micCompNode = null;
  state.voice.micAnalyser = null;
  state.voice.micDest = null;

  if (state.voice.rawMicStream) {
    state.voice.rawMicStream.getTracks().forEach((t) => t.stop());
    state.voice.rawMicStream = null;
  }

  updateMicButtonUi();
  if (notify && state.roomId) {
    wsSend({ type: 'voice:state', micEnabled: false });
  }
}

function getEffectivePeerGain(peerId) {
  const master = state.voice.remoteVoiceVol / 100;
  const individual = (state.voice.peerVolumes.get(peerId) ?? 100) / 100;
  return Math.max(0, Math.min(2.25, master * individual));
}

function refreshAllVoiceGains() {
  if (state.voice.micGainNode) {
    state.voice.micGainNode.gain.value = state.voice.myMicVol / 100;
  }
  if (state.voice.rawMicStream) {
    const rawTrack = state.voice.rawMicStream.getAudioTracks()[0];
    if (rawTrack) rawTrack.enabled = state.voice.myMicVol > 0;
  }
  for (const [peerId, peer] of state.voice.peerConns.entries()) {
    const g = getEffectivePeerGain(peerId);
    if (peer.audioEl) {
      peer.audioEl.muted = g === 0;
      peer.audioEl.volume = Math.max(0, Math.min(1, g));
    }
  }
}

function setupRemoteVoiceAudio(peerId, peerConnState, stream) {
  peerConnState.remoteStream = stream;

  let audioEl = peerConnState.audioEl;
  if (!audioEl) {
    audioEl = document.createElement('audio');
    audioEl.autoplay = true;
    audioEl.playsInline = true;
    audioEl.style.display = 'none';
    document.body.appendChild(audioEl);
    peerConnState.audioEl = audioEl;
  }
  audioEl.srcObject = stream;

  const ctx = ensureVoiceAudioContext();
  if (ctx && !peerConnState.sourceNode) {
    try {
      const src = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      // Passive analyser only: keep actual audio playback on DOM <audio> element
      // to avoid Chromium WebAudio silence bug on muted/remote MediaStreams.
      src.connect(analyser);
      peerConnState.sourceNode = src;
      peerConnState.analyserNode = analyser;
      peerConnState.connectedToEchoRef = false;
      connectRemoteVoiceToEchoRef();
    } catch {
      // Ignore analyser attach failures
    }
  }

  refreshAllVoiceGains();
  audioEl.play().catch(() => {
    showToast('浏览器拦截了语音自动播放，点击页面任意位置即可听到对方声音');
  });
  startVoiceMeterLoop();
}

function teardownVoicePeer(peerId) {
  const peer = state.voice.peerConns.get(peerId);
  if (!peer) return;
  state.voice.peerConns.delete(peerId);
  if (peer.iceRecoveryTimer) {
    clearTimeout(peer.iceRecoveryTimer);
    peer.iceRecoveryTimer = null;
  }
  try {
    peer.sourceNode?.disconnect();
    peer.compNode?.disconnect();
    peer.gainNode?.disconnect();
    peer.analyserNode?.disconnect();
  } catch {
    // Ignore
  }
  if (peer.audioEl) {
    peer.audioEl.pause();
    peer.audioEl.srcObject = null;
    peer.audioEl.remove();
  }
  try {
    peer.pc.close();
  } catch {
    // Ignore
  }
}

function createVoicePeerConnection(peerId) {
  teardownVoicePeer(peerId);
  const useRelay = Boolean(state.viewerForceRelay && hasTurnConfig(state.turnConfig));
  const pc = new RTCPeerConnection(buildRtcConfig(state.turnConfig, { forceRelay: useRelay }));
  const peerConnState = {
    pc,
    pendingIce: [],
    sender: null,
    remoteStream: null,
    audioEl: null,
    sourceNode: null,
    compNode: null,
    gainNode: null,
    analyserNode: null,
    usingWebAudio: false,
    iceState: 'new',
    iceRecoveryTimer: null,
    autoRestarted: false,
    signalChain: Promise.resolve(),
  };
  state.voice.peerConns.set(peerId, peerConnState);

  pc.oniceconnectionstatechange = () => {
    const s = pc.iceConnectionState;
    peerConnState.iceState = s;
    if (peerConnState.iceRecoveryTimer) {
      clearTimeout(peerConnState.iceRecoveryTimer);
      peerConnState.iceRecoveryTimer = null;
    }
    if (s === 'connected' || s === 'completed') {
      peerConnState.autoRestarted = false;
    } else if ((s === 'failed' || s === 'disconnected') && !peerConnState.autoRestarted) {
      peerConnState.iceRecoveryTimer = setTimeout(() => {
        if (
          state.voice.peerConns.get(peerId) === peerConnState
          && (pc.iceConnectionState === 'failed' || pc.iceConnectionState === 'disconnected')
          && !peerConnState.autoRestarted
        ) {
          peerConnState.autoRestarted = true;
          requestVoicePeerRestart(peerId);
        }
      }, s === 'failed' ? 600 : 3500);
    }
    renderVoicePeerList();
  };

  pc.onicecandidate = (event) => {
    if (event.candidate) {
      wsSend({
        type: 'voice:signal',
        targetId: peerId,
        data: { kind: 'ice', candidate: event.candidate },
      });
    }
  };

  pc.ontrack = (event) => {
    const stream = event.streams?.[0] || new MediaStream([event.track]);
    setupRemoteVoiceAudio(peerId, peerConnState, stream);
  };

  return peerConnState;
}

async function syncVoicePeers(peers) {
  state.voice.peers = Array.isArray(peers) ? peers : [];
  const validRemoteIds = new Set(
    state.voice.peers
      .map((p) => p.peerId)
      .filter((id) => id && id !== state.clientId)
  );

  for (const existingId of [...state.voice.peerConns.keys()]) {
    if (!validRemoteIds.has(existingId)) {
      teardownVoicePeer(existingId);
    }
  }

  for (const remoteId of validRemoteIds) {
    if (!state.voice.peerConns.has(remoteId)) {
      const peerConnState = createVoicePeerConnection(remoteId);
      // Deterministic offerer rule prevents SDP glare in multi-party mesh
      if (state.clientId && state.clientId < remoteId) {
        const transceiver = peerConnState.pc.addTransceiver('audio', { direction: 'sendrecv' });
        peerConnState.sender = transceiver.sender;
        await applyAudioSenderLock(peerConnState.sender, { maxBitrateKbps: 48 });
        if (state.voice.micEnabled && state.voice.processedTrack) {
          await peerConnState.sender.replaceTrack(state.voice.processedTrack);
        }
        const offer = await peerConnState.pc.createOffer();
        await peerConnState.pc.setLocalDescription(offer);
        wsSend({
          type: 'voice:signal',
          targetId: remoteId,
          data: { kind: 'offer', sdp: peerConnState.pc.localDescription },
        });
      }
    }
  }

  renderVoicePeerList();
  startVoiceMeterLoop();
  await syncHostSystemAudioOutbound();
}

function handleVoiceSignal(fromId, data) {
  if (!fromId || !data || !state.roomId) return Promise.resolve();
  let peerConnState = state.voice.peerConns.get(fromId);
  if (!peerConnState) {
    peerConnState = createVoicePeerConnection(fromId);
  }
  const run = peerConnState.signalChain.then(() => applyVoiceSignal(fromId, peerConnState, data));
  peerConnState.signalChain = run.catch(() => {});
  return run;
}

async function requestVoicePeerRestart(peerId) {
  const peerConnState = state.voice.peerConns.get(peerId);
  if (!peerConnState) return;
  if (state.clientId && state.clientId < peerId) {
    let transceiver = peerConnState.pc.getTransceivers()[0];
    if (!transceiver) {
      transceiver = peerConnState.pc.addTransceiver('audio', { direction: 'sendrecv' });
    } else {
      transceiver.direction = 'sendrecv';
    }
    peerConnState.sender = transceiver.sender;
    if (state.voice.micEnabled && state.voice.processedTrack) {
      await peerConnState.sender.replaceTrack(state.voice.processedTrack);
    }
    const offer = await peerConnState.pc.createOffer({ iceRestart: true });
    await peerConnState.pc.setLocalDescription(offer);
    wsSend({
      type: 'voice:signal',
      targetId: peerId,
      data: { kind: 'offer', sdp: peerConnState.pc.localDescription },
    });
  } else {
    wsSend({
      type: 'voice:signal',
      targetId: peerId,
      data: { kind: 'ice-restart' },
    });
  }
}

async function applyVoiceSignal(fromId, peerConnState, data) {
  if (state.voice.peerConns.get(fromId) !== peerConnState) return;

  if (data.kind === 'ice-restart') {
    await requestVoicePeerRestart(fromId);
    return;
  }

  if (data.kind === 'offer') {
    await peerConnState.pc.setRemoteDescription(data.sdp);
    for (const c of peerConnState.pendingIce) {
      await peerConnState.pc.addIceCandidate(c);
    }
    peerConnState.pendingIce = [];

    const transceiver = peerConnState.pc.getTransceivers()[0];
    if (transceiver) {
      transceiver.direction = 'sendrecv';
      peerConnState.sender = transceiver.sender;
      await applyAudioSenderLock(peerConnState.sender, { maxBitrateKbps: 48 });
      if (state.voice.micEnabled && state.voice.processedTrack) {
        await peerConnState.sender.replaceTrack(state.voice.processedTrack);
      }
    }

    const answer = await peerConnState.pc.createAnswer();
    await peerConnState.pc.setLocalDescription(answer);
    wsSend({
      type: 'voice:signal',
      targetId: fromId,
      data: { kind: 'answer', sdp: peerConnState.pc.localDescription },
    });
  } else if (data.kind === 'answer') {
    await peerConnState.pc.setRemoteDescription(data.sdp);
    for (const c of peerConnState.pendingIce) {
      await peerConnState.pc.addIceCandidate(c);
    }
    peerConnState.pendingIce = [];
  } else if (data.kind === 'ice') {
    if (peerConnState.pc.remoteDescription) {
      await peerConnState.pc.addIceCandidate(data.candidate);
    } else {
      peerConnState.pendingIce.push(data.candidate);
    }
  }
}

function measureAnalyserRms(analyser, buf) {
  if (!analyser) return 0;
  analyser.getByteTimeDomainData(buf);
  let sum = 0;
  for (let i = 0; i < buf.length; i += 1) {
    const v = (buf[i] - 128) / 128;
    sum += v * v;
  }
  return Math.sqrt(sum / buf.length);
}

function startVoiceMeterLoop() {
  if (state.voice.meterTimer) return;
  const sampleBuf = new Uint8Array(256);

  state.voice.meterTimer = setInterval(() => {
    const now = performance.now();
    let anySpeech = false;

    if (state.voice.micEnabled && state.voice.micAnalyser) {
      const rms = measureAnalyserRms(state.voice.micAnalyser, sampleBuf);
      const pct = Math.min(100, Math.round(rms * 380));
      $('hostMicLevelBar').style.width = `${pct}%`;
      $('viewerMicLevelBar').style.width = `${pct}%`;
      if (rms > 0.025) anySpeech = true;
    }

    let anyRemoteSpeech = false;
    for (const [peerId, peer] of state.voice.peerConns.entries()) {
      const rms = measureAnalyserRms(peer.analyserNode, sampleBuf);
      const speaking = rms > 0.028;
      const recentlyTalking = now - state.voice.lastRemoteSpeechTs < 340;
      if (rms > 0.032 || (recentlyTalking && rms > 0.016)) {
        anyRemoteSpeech = true;
      }
      if (speaking) anySpeech = true;
      document
        .querySelectorAll(`.voice-peer-row[data-peer-id="${peerId}"]`)
        .forEach((el) => el.classList.toggle('speaking', speaking));
    }

    if (anySpeech) {
      state.voice.lastSpeechTs = now;
    }
    if (anyRemoteSpeech) {
      state.voice.lastRemoteSpeechTs = now;
    }

    // Host system-audio echo gate: duck/mute outgoing loopback while a viewer is talking
    if (state.role === 'host' && state.voice.hostEchoGainNode && state.voice.audioCtx) {
      const mode = state.voice.hostEchoMode || 'strong';
      const remoteTalking = now - state.voice.lastRemoteSpeechTs < 420;
      const target =
        mode === 'off' || !remoteTalking ? 1.0 : mode === 'balanced' ? 0.08 : 0.015;
      const tc = remoteTalking ? 0.005 : 0.09;
      state.voice.hostEchoGainNode.gain.setTargetAtTime(
        target,
        state.voice.audioCtx.currentTime,
        tc
      );
    }

    // Smart audio ducking on viewer shared video audio
    const videoEl = $('viewerRemoteVideo');
    if (state.role === 'viewer') {
      const base = Math.max(0, Math.min(1, state.voice.systemAudioVol / 100));
      const ducked = state.voice.smartDucking && now - state.voice.lastSpeechTs < 450;
      const target = ducked ? base * 0.55 : base;
      if (state.wsRelayActive) {
        viewerWsPlayer.setVolume(target);
      } else if (videoEl && !videoEl.muted) {
        videoEl.volume += (target - videoEl.volume) * 0.35;
      }
    }
  }, 30);
}

function renderVoicePeerList() {
  const activeRole = state.role || state.mode;
  const container = activeRole === 'host' ? $('hostVoicePeerList') : $('viewerVoicePeerList');
  if (!container) return;
  container.innerHTML = '';

  if (!state.voice.peers.length) {
    container.innerHTML = '<div class="empty-tip">暂无语音成员</div>';
    return;
  }

  state.voice.peers.forEach((p) => {
    const isSelf = p.peerId === state.clientId;
    const row = document.createElement('div');
    row.className = 'voice-peer-row';
    row.dataset.peerId = p.peerId;

    const top = document.createElement('div');
    top.className = 'voice-peer-top';

    const title = document.createElement('div');
    title.className = 'voice-peer-title';
    title.innerHTML = `
      <span>${escapeHtml(p.name)}${isSelf ? ' (我)' : ''}</span>
      <span class="voice-role-tag">${p.role === 'host' ? '房主' : '朋友'}</span>
    `;

    const micBadge = document.createElement('span');
    const peerConn = !isSelf ? state.voice.peerConns.get(p.peerId) : null;
    const iceState = peerConn?.iceState || 'new';
    const iceBroken = peerConn && (iceState === 'disconnected' || iceState === 'failed');
    const iceReady = peerConn && (iceState === 'connected' || iceState === 'completed');
    if (iceBroken) {
      micBadge.className = 'voice-mic-badge warn';
      micBadge.textContent = p.micEnabled ? '开麦 · 语音P2P断开' : '语音P2P断开';
    } else if (iceReady) {
      micBadge.className = `voice-mic-badge ${p.micEnabled ? 'on' : ''}`;
      micBadge.textContent = p.micEnabled ? '开麦中 · 语音已通' : '已闭麦 · 语音已通';
    } else if (!isSelf && peerConn) {
      micBadge.className = `voice-mic-badge ${p.micEnabled ? 'on' : ''}`;
      micBadge.textContent = p.micEnabled ? '开麦 · 语音连接中' : '语音连接中...';
    } else {
      micBadge.className = `voice-mic-badge ${p.micEnabled ? 'on' : ''}`;
      micBadge.textContent = p.micEnabled ? '开麦中' : '已闭麦';
    }

    top.appendChild(title);
    top.appendChild(micBadge);
    row.appendChild(top);

    if (!isSelf) {
      const volPct = state.voice.peerVolumes.get(p.peerId) ?? 100;
      const volRow = document.createElement('div');
      volRow.className = 'voice-peer-vol';

      const lbl = document.createElement('span');
      lbl.textContent = 'Ta的音量';
      const slider = document.createElement('input');
      slider.type = 'range';
      slider.min = '0';
      slider.max = '150';
      slider.step = '5';
      slider.value = String(volPct);
      const valText = document.createElement('strong');
      valText.textContent = `${volPct}%`;

      slider.addEventListener('input', (e) => {
        const next = Number(e.target.value);
        state.voice.peerVolumes.set(p.peerId, next);
        valText.textContent = `${next}%`;
        refreshAllVoiceGains();
      });

      volRow.appendChild(lbl);
      volRow.appendChild(slider);
      volRow.appendChild(valText);
      row.appendChild(volRow);
    }

    container.appendChild(row);
  });
}

function cleanupVoiceSession() {
  if (state.voice.meterTimer) {
    clearInterval(state.voice.meterTimer);
    state.voice.meterTimer = null;
  }
  disableMicrophone({ notify: false });
  for (const peerId of [...state.voice.peerConns.keys()]) {
    teardownVoicePeer(peerId);
  }
  state.voice.peers = [];
  state.voice.peerVolumes.clear();
  renderVoicePeerList();
}

/* ---------------- Signaling Dispatch ---------------- */

async function handleServerMessage(msg) {
  switch (msg.type) {
    case 'ws:welcome':
      state.clientId = msg.clientId;
      break;

    case 'ws:resumed':
      state.resumeToken = msg.resumeToken || null;
      if (msg.role === 'host') {
        state.clientId = msg.hostId;
        state.hostId = msg.hostId;
        showToast('信令连接已恢复');
      } else if (msg.role === 'viewer') {
        state.clientId = msg.viewerId;
        state.hostId = msg.hostId;
        state.streamMeta = msg.streamMeta || state.streamMeta;
        state.turnConfig = msg.turnConfig || state.turnConfig;
        if (msg.status === 'approved') {
          initViewerPeerConnection();
          if (state.wsRelayActive && state.wsRelayMode) {
            wsSend({ type: 'relay:subscribe', mode: state.wsRelayMode, wantsAudio: true });
          }
        }
        showToast('已自动恢复房间连接');
      }
      if (state.voice.micEnabled) {
        wsSend({ type: 'voice:state', micEnabled: true });
      }
      break;

    case 'ws:resume-failed':
      handleSessionRecoveryFailed(msg.reason || '会话已过期，请重新进入房间');
      break;

    case 'room:host-resumed':
      state.hostId = msg.hostId;
      break;

    case 'room:created':
      state.roomId = msg.roomId;
      state.hostId = msg.hostId;
      state.resumeToken = msg.resumeToken || null;
      setRole('host');
      $('hostRoomCode').textContent = msg.roomId;
      $('lockRoomToggle').checked = Boolean(msg.locked);
      $('approvalRoomToggle').checked = Boolean(msg.requireApproval);
      $('hostSetupSection').classList.add('hidden');
      $('hostActiveSection').classList.remove('hidden');
      await updateInviteUrlAndQr();
      renderHostRoster();
      startHostStatsLoop();
      showToast(`投屏房间 ${msg.roomId} 已创建，可复制链接邀请他人`);
      break;

    case 'room:roster':
      state.viewerRoster = msg.viewers || [];
      $('lockRoomToggle').checked = Boolean(msg.locked);
      $('approvalRoomToggle').checked = Boolean(msg.requireApproval);
      renderHostRoster();
      break;

    case 'host:viewer-pending':
      showToast(`${msg.name} 请求加入投屏房间`);
      break;

    case 'host:viewer-joined':
      if (state.role !== 'host') return;
      showToast(`${msg.name} 已加入投屏`);
      await createHostPeerForViewer(msg.viewerId);
      break;

    case 'host:viewer-left': {
      const peer = state.hostPeers.get(msg.viewerId);
      if (peer) {
        peer.pc.close();
        state.hostPeers.delete(msg.viewerId);
      }
      await rebalanceAllHostPeers({ resetCongestion: true });
      showToast(`${msg.name || '观众'} 已离开`);
      break;
    }

    case 'host:viewer-stats': {
      const target = state.viewerRoster.find((v) => v.viewerId === msg.viewerId);
      if (target) {
        target.stats = msg.stats;
        renderHostRoster();
      }
      if (hostWsRelay.active && msg.stats && typeof msg.stats.rttMs === 'number' && msg.stats.rttMs > 360) {
        hostWsRelay.noteCongestion();
      }
      break;
    }

    case 'host:relay-subscribers':
      if (state.role === 'host') {
        hostWsRelay.updateSubscribers(msg);
      }
      break;

    case 'host:relay-keyframe':
      if (state.role === 'host') {
        hostWsRelay.requestKeyFrame();
      }
      break;

    case 'host:relay-congestion':
      if (state.role === 'host') {
        hostWsRelay.noteCongestion();
      }
      break;

    case 'relay:pong':
      if (typeof msg.ts === 'number') {
        state.wsRelayRttMs = Math.max(1, Math.round(performance.now() - msg.ts));
      }
      break;

    case 'viewer:pending':
      state.roomId = msg.roomId;
      state.resumeToken = msg.resumeToken || null;
      setRole('viewer');
      $('viewerJoinSection').classList.add('hidden');
      $('viewerPendingSection').classList.remove('hidden');
      $('pendingRoomDesc').textContent = `已向 ${msg.hostName} 的房间 (${msg.roomId}) 发送加入请求`;
      break;

    case 'viewer:approved':
      state.roomId = msg.roomId;
      state.hostId = msg.hostId;
      state.resumeToken = msg.resumeToken || null;
      state.streamMeta = msg.streamMeta || {};
      state.turnConfig = msg.turnConfig || null;
      setRole('viewer');
      $('viewerHostInfo').textContent = `正在观看 ${msg.hostName} 的投屏 (${msg.streamMeta?.monitorName || '桌面'})`;
      $('viewerJoinSection').classList.add('hidden');
      $('viewerPendingSection').classList.add('hidden');
      $('viewerActiveSection').classList.remove('hidden');
      $('viewerPausedOverlay').classList.toggle('hidden', !state.streamMeta?.paused);
      initViewerPeerConnection();
      break;

    case 'viewer:error':
      setRole(null);
      $('joinErrorText').textContent = msg.message;
      $('joinErrorText').classList.remove('hidden');
      break;

    case 'viewer:rejected':
    case 'viewer:kicked':
    case 'room:closed':
      if (state.role === 'viewer' || state.mode === 'viewer') {
        leaveViewerRoom({ notifyServer: false });
        $('joinErrorText').textContent = msg.reason || '房间已关闭';
        $('joinErrorText').classList.remove('hidden');
      } else if (state.roomId) {
        stopHostShare({ notifyServer: false });
      }
      showToast(msg.reason || '连接已结束');
      break;

    case 'room:meta':
      state.streamMeta = { ...(state.streamMeta || {}), ...(msg.streamMeta || {}) };
      $('viewerPausedOverlay').classList.toggle('hidden', !state.streamMeta.paused);
      break;

    case 'room:viewer-count':
      $('viewerCountLabel').textContent = `${msg.count} 人观看中`;
      break;

    case 'signal':
      await handleWebRtcSignal(msg.fromId, msg.data);
      break;

    case 'room:voice-peers':
      await syncVoicePeers(msg.peers);
      break;

    case 'voice:signal':
      await handleVoiceSignal(msg.fromId, msg.data);
      break;

    case 'chat':
      appendChatMessage(msg);
      break;
  }
}

async function handleWebRtcSignal(fromId, data) {
  if (state.role === 'host') {
    const peer = state.hostPeers.get(fromId);
    if (!peer) return;
    if (data.kind === 'answer') {
      if (peer.pc.signalingState !== 'have-local-offer') return;
      await peer.pc.setRemoteDescription(data.sdp);
      for (const c of peer.pendingIce) {
        try {
          await peer.pc.addIceCandidate(c);
        } catch {
          // Ignore stale ICE candidate from previous PC generation
        }
      }
      peer.pendingIce = [];
    } else if (data.kind === 'ice') {
      if (peer.pc.remoteDescription) {
        try {
          await peer.pc.addIceCandidate(data.candidate);
        } catch {
          // Ignore stale ICE candidate
        }
      } else {
        peer.pendingIce.push(data.candidate);
      }
    } else if (data.kind === 'ice-restart') {
      await createHostPeerForViewer(fromId, true, Boolean(data.forceRelay));
    }
  } else if (state.role === 'viewer') {
    if (!state.viewerPc) return;
    if (data.kind === 'offer') {
      const pc = state.viewerPc;
      state.viewerAnswerSent = false;
      state.viewerQueuedLocalIce = [];
      await pc.setRemoteDescription(data.sdp);
      if (state.viewerPc !== pc) return;
      for (const c of state.viewerPendingIce) {
        try {
          await pc.addIceCandidate(c);
        } catch {
          // Ignore stale ICE candidate from previous offer
        }
      }
      state.viewerPendingIce = [];

      const answer = await pc.createAnswer();
      if (state.viewerPc !== pc) return;
      const fallbackMaxKbps = (state.streamMeta?.maxBitrateMbps || 20) * 1000;
      const tuning = data.sdpTuning || {
        maxBitrateKbps: fallbackMaxKbps,
        minBitrateKbps: Math.min(1500, Math.round(fallbackMaxKbps * 0.1)),
        startBitrateKbps: Math.min(8000, Math.round(fallbackMaxKbps * 0.35)),
      };
      const tunedAnswer = tuneSdp(answer.sdp, tuning);
      await pc.setLocalDescription({ type: 'answer', sdp: tunedAnswer });
      if (state.viewerPc !== pc) return;

      wsSend({
        type: 'signal',
        targetId: fromId,
        data: { kind: 'answer', sdp: pc.localDescription },
      });
      state.viewerAnswerSent = true;
      if (state.viewerQueuedLocalIce.length > 0) {
        const queued = state.viewerQueuedLocalIce;
        state.viewerQueuedLocalIce = [];
        for (const candidate of queued) {
          wsSend({
            type: 'signal',
            targetId: fromId,
            data: { kind: 'ice', candidate },
          });
        }
      }
    } else if (data.kind === 'ice') {
      if (state.viewerPc.remoteDescription) {
        try {
          await state.viewerPc.addIceCandidate(data.candidate);
        } catch {
          // Ignore stale ICE candidate
        }
      } else {
        state.viewerPendingIce.push(data.candidate);
      }
    }
  }
}

function appendChatMessage(msg) {
  const box = (state.role || state.mode) === 'host' ? $('hostChatMessages') : $('viewerChatMessages');
  const div = document.createElement('div');
  div.className = `chat-bubble ${msg.role === 'host' ? 'host' : ''}`;
  div.innerHTML = `<span class="sender">${escapeHtml(msg.name)}:</span><span>${escapeHtml(msg.text)}</span>`;
  box.appendChild(div);
  box.scrollTop = box.scrollHeight;
}

/* ---------------- Init & Event Bindings ---------------- */

function bindEvents() {
  $('tabHost').addEventListener('click', () => setMode('host'));
  $('tabViewer').addEventListener('click', () => setMode('viewer'));

  $('refreshDisplaysBtn').addEventListener('click', refreshDisplays);
  $('bitrateSlider').addEventListener('input', (e) => {
    $('bitrateValueLabel').textContent = `${e.target.value} Mbps`;
  });

  $('startShareBtn').addEventListener('click', startHostShare);
  $('stopShareBtn').addEventListener('click', () => stopHostShare({ notifyServer: true }));
  $('switchSourceBtn').addEventListener('click', switchHostSource);
  $('pauseStreamBtn').addEventListener('click', toggleHostPause);
  $('toggleMotionTestBtn').addEventListener('click', toggleMotionTest);

  $('inviteBaseSelect').addEventListener('change', updateInviteUrlAndQr);
  $('customBaseUrlInput').addEventListener('input', updateInviteUrlAndQr);
  $('tunnelProviderSelect').addEventListener('change', updateTunnelProviderExtraUi);
  $('startTunnelBtn').addEventListener('click', startPublicTunnel);
  $('stopTunnelBtn').addEventListener('click', stopPublicTunnel);
  if ($('clearCfTurnBtn')) {
    $('clearCfTurnBtn').addEventListener('click', () => {
      if ($('cfTurnKeyIdInput')) $('cfTurnKeyIdInput').value = '';
      if ($('cfTurnApiTokenInput')) $('cfTurnApiTokenInput').value = '';
      $('turnUrlsInput').value = '';
      $('turnUserInput').value = '';
      $('turnCredInput').value = '';
      try {
        localStorage.removeItem(CF_TURN_STORAGE_KEY);
        localStorage.removeItem(TURN_STORAGE_KEY);
      } catch {
        // Ignore
      }
      saveLocalConfigToServer({
        cfTurnKeyId: '',
        cfTurnApiToken: '',
        customTurnUrls: '',
        customTurnUser: '',
        customTurnCred: '',
      }).catch(() => {});
      if ($('cfTurnStatusHint')) {
        $('cfTurnStatusHint').textContent = '已清空本机保存的 TURN 凭证';
        $('cfTurnStatusHint').style.color = '';
      }
      showToast('已清空本机保存的 TURN 凭证');
    });
  }

  $('copyCodeBtn').addEventListener('click', async () => {
    if (!state.roomId) return;
    await navigator.clipboard.writeText(state.roomId);
    showToast(`已复制房间口令: ${state.roomId}`);
  });

  $('copyLinkBtn').addEventListener('click', async () => {
    const val = $('inviteLinkInput').value;
    if (!val) return;
    await navigator.clipboard.writeText(val);
    showToast('已复制邀请链接，发送给他人即可加入观看');
  });

  $('lockRoomToggle').addEventListener('change', (e) => {
    wsSend({ type: 'host:update-settings', locked: e.target.checked });
  });
  $('approvalRoomToggle').addEventListener('change', (e) => {
    wsSend({ type: 'host:update-settings', requireApproval: e.target.checked });
  });

  $('hostChatForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const text = $('hostChatInput').value.trim();
    if (!text) return;
    wsSend({ type: 'chat', text });
    $('hostChatInput').value = '';
  });

  $('joinRoomForm').addEventListener('submit', submitJoinRoom);
  $('cancelPendingBtn').addEventListener('click', () => {
    leaveViewerRoom({ notifyServer: true });
  });

  $('leaveRoomBtn').addEventListener('click', () => {
    leaveViewerRoom({ notifyServer: true });
  });

  $('viewModeToggleBtn').addEventListener('click', toggleViewerScaleMode);
  $('reconnectIceBtn').addEventListener('click', requestViewerIceRestart);
  $('snapshotBtn').addEventListener('click', takeSnapshot);
  $('fullscreenBtn').addEventListener('click', toggleViewerFullscreen);
  $('videoCornerFsBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    toggleViewerFullscreen();
  });
  $('fsMicToggleBtn').addEventListener('click', toggleMicrophone);
  $('viewerRemoteVideo').addEventListener('dblclick', toggleViewerFullscreen);
  $('viewerFallbackCanvas').addEventListener('dblclick', toggleViewerFullscreen);

  document.addEventListener('fullscreenchange', syncFullscreenUi);
  document.addEventListener('webkitfullscreenchange', syncFullscreenUi);
  const viewerStage = $('viewerStageCard');
  viewerStage.addEventListener('pointermove', wakeFsHud);
  viewerStage.addEventListener('pointerdown', wakeFsHud);
  viewerStage.addEventListener('touchstart', wakeFsHud, { passive: true });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && state.pseudoFullscreen) {
      exitViewerFullscreen();
      return;
    }
    if (
      (e.key === 'f' || e.key === 'F') &&
      !e.ctrlKey &&
      !e.altKey &&
      !e.metaKey &&
      state.role === 'viewer' &&
      !$('viewerActiveSection').classList.contains('hidden')
    ) {
      const tag = document.activeElement?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || document.activeElement?.isContentEditable) {
        return;
      }
      e.preventDefault();
      toggleViewerFullscreen();
    }
  });

  $('unmutePromptBtn').addEventListener('click', () => {
    const vol = Math.max(0, Math.min(1, state.voice.systemAudioVol / 100));
    if (state.wsRelayActive) {
      viewerWsPlayer.setVolume(vol);
      viewerWsPlayer.resumeAudio();
    } else {
      const v = $('viewerRemoteVideo');
      v.volume = vol;
      v.muted = vol === 0;
      v.play().catch(() => {});
    }
    $('unmutePromptBtn').classList.add('hidden');
  });

  $('viewerVolumeSlider').addEventListener('input', (e) => {
    const val = Number(e.target.value);
    state.voice.systemAudioVol = val;
    $('viewerSysVolLabel').textContent = `${val}%`;
    if (state.wsRelayActive) {
      viewerWsPlayer.setVolume(val / 100);
    } else {
      const v = $('viewerRemoteVideo');
      v.volume = val / 100;
      v.muted = val === 0;
    }
    saveAudioPrefs();
  });

  $('smartDuckingCheck').addEventListener('change', (e) => {
    state.voice.smartDucking = e.target.checked;
    saveAudioPrefs();
  });

  $('hostMicToggleBtn').addEventListener('click', toggleMicrophone);
  $('viewerMicToggleBtn').addEventListener('click', toggleMicrophone);
  $('testCfTurnBtn')?.addEventListener('click', () => fetchCloudflareTurnFromServer({ silent: false }));
  $('probeNetworkBtn')?.addEventListener('click', runLiveNetworkProbe);
  $('dismissOfficialBannerBtn')?.addEventListener('click', () => {
    state.officialBannerDismissed = true;
    updateOfficialWebBanner();
  });
  $('signalingModeSelect')?.addEventListener('change', (e) => {
    if (state.roomId) {
      showToast('请先退出或结束当前房间再切换连接架构');
      e.target.value = state.signalingMode;
      return;
    }
    switchSignalingMode(e.target.value, { persist: true });
  });
  $('cloudWebUrlInput')?.addEventListener('input', () => {
    saveCloudPrefs();
    populateInviteSources();
    updateInviteUrlAndQr();
  });

  $('hostEchoModeSelect').addEventListener('change', async (e) => {
    state.voice.hostEchoMode = e.target.value;
    if (!state.hostStream) return;
    await syncHostSystemAudioOutbound();
    showToast(
      state.voice.hostEchoMode === 'off'
        ? '已切换为系统原声直通'
        : '已更新系统防回音抑制模式'
    );
  });

  const onMyMicVol = (e) => {
    state.voice.myMicVol = Number(e.target.value);
    syncAudioSlidersUi();
    syncOutboundMicTrack();
    refreshAllVoiceGains();
    saveAudioPrefs();
  };
  $('hostMyMicVolSlider').addEventListener('input', onMyMicVol);
  $('viewerMyMicVolSlider').addEventListener('input', onMyMicVol);

  const onRemoteVoiceVol = (e) => {
    state.voice.remoteVoiceVol = Number(e.target.value);
    syncAudioSlidersUi();
    refreshAllVoiceGains();
    saveAudioPrefs();
  };
  $('hostRemoteVoiceVolSlider').addEventListener('input', onRemoteVoiceVol);
  $('viewerRemoteVoiceVolSlider').addEventListener('input', onRemoteVoiceVol);

  // Resume suspended AudioContext & play any autoplay-blocked voice audio elements
  const unlockAudio = () => {
    if (state.voice.audioCtx && state.voice.audioCtx.state === 'suspended') {
      state.voice.audioCtx.resume().then(() => refreshAllVoiceGains()).catch(() => {});
    }
    for (const peer of state.voice.peerConns.values()) {
      if (peer.audioEl && peer.audioEl.paused && peer.remoteStream) {
        peer.audioEl.play().catch(() => {});
      }
    }
  };
  document.addEventListener('pointerdown', unlockAudio);
  document.addEventListener('keydown', unlockAudio);

  $('viewerChatForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const text = $('viewerChatInput').value.trim();
    if (!text) return;
    wsSend({ type: 'chat', text });
    $('viewerChatInput').value = '';
  });
}

function bootstrap() {
  bindEvents();
  restoreTurnInputs();
  restoreAudioPrefs();
  loadServerInfo();

  const params = new URLSearchParams(location.search);
  const roomParam = params.get('room');
  if (roomParam) {
    setMode('viewer');
    $('joinRoomCodeInput').value = roomParam.trim().toUpperCase();
  } else {
    setMode('host');
  }
}

bootstrap();
