import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import test from 'node:test';
import {
  createSyncCastServer,
  extractTunnelUrl,
  formatFriendlyTunnelError,
  parseWindowsProxyServer,
} from '../server.mjs';
import { generateQrSvgPure } from '../qr-svg.mjs';
import {
  buildCaptureConstraints,
  buildIceServers,
  buildRtcConfig,
  computeFidelityStatus,
  computeViewerEncodingProfile,
  syncPeerTracks,
  tuneSdp,
} from '../public/webrtc.js';
import {
  buildMqttConnect,
  buildMqttPublish,
  buildMqttSubscribe,
  decryptRoomPayload,
  deriveRoomCrypto,
  encryptRoomPayload,
  parseMqttPackets,
} from '../public/cloud-signaling.js';
import { generateQrSvgPure as generateBrowserQrSvg } from '../public/qr-svg.js';

function connectWsClient(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const queue = [];
    const waiters = [];

    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data);
      if (waiters.length > 0) {
        const next = waiters.shift();
        next(msg);
      } else {
        queue.push(msg);
      }
    });

    ws.nextMessage = (predicate, timeoutMs = 3000) => {
      return new Promise((res, rej) => {
        const timer = setTimeout(() => {
          rej(new Error('Timed out waiting for WebSocket message'));
        }, timeoutMs);

        function tryMatch(msg) {
          if (!predicate || predicate(msg)) {
            clearTimeout(timer);
            res(msg);
            return true;
          }
          return false;
        }

        while (queue.length > 0) {
          const item = queue.shift();
          if (tryMatch(item)) return;
        }

        const listener = (msg) => {
          if (!tryMatch(msg)) {
            waiters.push(listener);
          }
        };
        waiters.push(listener);
      });
    };

    ws.addEventListener('open', () => resolve(ws));
    ws.addEventListener('error', (err) => reject(err));
  });
}

test('WebRTC constraints, SDP tuning, and fidelity helpers', () => {
  const constraints = buildCaptureConstraints({
    width: 2560,
    height: 1440,
    refreshRate: 165,
    includeAudio: true,
  });

  assert.equal(constraints.video.resizeMode, 'none');
  assert.deepEqual(constraints.video.width, { ideal: 2560 });
  assert.deepEqual(constraints.video.height, { ideal: 1440 });
  assert.deepEqual(constraints.video.frameRate, { ideal: 165, max: 165 });
  assert.equal(constraints.audio.echoCancellation, false);
  assert.equal(constraints.audio.restrictOwnAudio, true);
  assert.equal(constraints.audio.suppressLocalAudioPlayback, false);

  const sampleSdp = [
    'v=0',
    'o=- 123 2 IN IP4 127.0.0.1',
    's=-',
    't=0 0',
    'm=video 9 UDP/TLS/RTP/SAVPF 96',
    'c=IN IP4 0.0.0.0',
    'b=AS:1500',
    'a=rtpmap:96 H264/90000',
    'a=fmtp:96 level-asymmetry-allowed=1;packetization-mode=1',
    'm=audio 9 UDP/TLS/RTP/SAVPF 111',
    'c=IN IP4 0.0.0.0',
    'a=rtpmap:111 opus/48000/2',
    'a=fmtp:111 minptime=10;useinbandfec=1',
  ].join('\r\n');

  const tuned = tuneSdp(sampleSdp, {
    maxBitrateKbps: 60000,
    minBitrateKbps: 10000,
    startBitrateKbps: 35000,
  });

  assert.match(tuned, /b=AS:60000/);
  assert.match(tuned, /b=TIAS:60000000/);
  assert.doesNotMatch(tuned, /b=AS:1500/);
  assert.match(
    tuned,
    /a=fmtp:96 level-asymmetry-allowed=1;packetization-mode=1;x-google-min-bitrate=10000;x-google-start-bitrate=35000;x-google-max-bitrate=60000/
  );
  assert.match(
    tuned,
    /a=fmtp:111 minptime=10;stereo=1;sprop-stereo=1;maxaveragebitrate=256000;maxplaybackrate=48000;useinbandfec=1;usedtx=0/
  );

  const exact = computeFidelityStatus({
    targetWidth: 2560,
    targetHeight: 1440,
    targetFps: 165,
    actualWidth: 2560,
    actualHeight: 1440,
    actualFps: 160,
  });
  assert.equal(exact.resolutionMatch, true);
  assert.equal(exact.resolutionState, 'exact');
  assert.equal(exact.fpsState, 'exact');

  const scaled = computeFidelityStatus({
    targetWidth: 2560,
    targetHeight: 1440,
    targetFps: 165,
    actualWidth: 1920,
    actualHeight: 1080,
    actualFps: 30,
  });
  assert.equal(scaled.resolutionMatch, false);
  assert.equal(scaled.resolutionState, 'scaled');
  assert.equal(scaled.fpsState, 'adaptive');

  const defaultIce = buildIceServers(null);
  assert.ok(defaultIce.length >= 3);
  assert.ok(defaultIce.some((s) => s.urls.includes('stun.qq.com')));

  const withTurn = buildIceServers({
    urls: 'turn:relay.example.com:3478',
    username: 'u1',
    credential: 'p1',
  });
  assert.equal(withTurn.length, defaultIce.length + 1);
  assert.deepEqual(withTurn[withTurn.length - 1], {
    urls: 'turn:relay.example.com:3478',
    username: 'u1',
    credential: 'p1',
  });

  const withMultiTurn = buildIceServers({
    urls: 'turn:relay.metered.ca:80, turn:relay.metered.ca:443?transport=tcp',
    username: 'u2',
    credential: 'p2',
  });
  assert.deepEqual(withMultiTurn[withMultiTurn.length - 1], {
    urls: ['turn:relay.metered.ca:80', 'turn:relay.metered.ca:443?transport=tcp'],
    username: 'u2',
    credential: 'p2',
  });

  const withArrayTurn = buildIceServers({
    urls: ['turn:turn.cloudflare.com:3478?transport=udp', 'turns:turn.cloudflare.com:443?transport=tcp'],
    username: 'cf-user',
    credential: 'cf-cred',
  });
  assert.deepEqual(withArrayTurn[withArrayTurn.length - 1], {
    urls: ['turn:turn.cloudflare.com:3478?transport=udp', 'turns:turn.cloudflare.com:443?transport=tcp'],
    username: 'cf-user',
    credential: 'cf-cred',
  });

  // Multi-viewer encoding scaling prevents 1-3 FPS / 300ms+ congestion for 2-6+ viewers
  const p1 = computeViewerEncodingProfile({
    viewerCount: 1,
    totalBitrateMbps: 60,
    captureWidth: 2560,
    captureHeight: 1440,
    captureFps: 165,
  });
  assert.equal(p1.targetFps, 165);
  assert.equal(p1.scaleResolutionDownBy, 1.0);
  assert.equal(p1.maxBitrateMbps, 60);
  assert.ok(p1.minBitrateKbps <= 2500);

  const p2 = computeViewerEncodingProfile({
    viewerCount: 2,
    totalBitrateMbps: 60,
    captureWidth: 2560,
    captureHeight: 1440,
    captureFps: 165,
  });
  assert.equal(p2.targetFps, 60);
  assert.equal(p2.scaleResolutionDownBy, 1.0);
  assert.equal(p2.codec, 'H264');
  assert.equal(p2.degradationPreference, 'balanced');
  assert.ok(p2.maxBitrateMbps <= 18);

  const p6 = computeViewerEncodingProfile({
    viewerCount: 6,
    totalBitrateMbps: 60,
    captureWidth: 2560,
    captureHeight: 1440,
    captureFps: 165,
  });
  assert.equal(p6.targetFps, 60);
  assert.ok(p6.scaleResolutionDownBy > 1.4 && p6.scaleResolutionDownBy < 1.7);
  assert.ok(p6.maxBitrateMbps <= 6.5);
  assert.equal(p6.codec, 'H264');
  assert.equal(p6.degradationPreference, 'maintain-framerate');
});

test('HTTP endpoints and full invite room WebSocket signaling flow', async (t) => {
  const mockDisplays = {
    supported: true,
    displays: [
      {
        index: 1,
        label: '显示器 1 (主显示器)',
        physicalWidth: 2560,
        physicalHeight: 1440,
        logicalWidth: 1707,
        logicalHeight: 960,
        scalePercent: 150,
        refreshRate: 165,
      },
    ],
  };

  let mockTunnel = { active: false, provider: null, status: 'idle', publicUrl: null, error: null };
  const mockTunnelController = {
    getStatus: () => mockTunnel,
    start: async (provider) => {
      mockTunnel = {
        active: true,
        provider,
        status: 'running',
        publicUrl: 'https://demo-room.lhr.life',
        error: null,
      };
      return mockTunnel;
    },
    stop: async () => {
      mockTunnel = { active: false, provider: null, status: 'idle', publicUrl: null, error: null };
      return mockTunnel;
    },
  };

  const server = await createSyncCastServer({
    port: 0,
    displayProvider: async () => mockDisplays,
    tunnelController: mockTunnelController,
  });
  t.after(async () => {
    await server.close();
  });

  const baseUrl = `http://127.0.0.1:${server.port}`;
  const wsUrl = `ws://127.0.0.1:${server.port}`;

  // 1. Check /api/info, /api/tunnel/* and /api/health
  const infoRes = await fetch(`${baseUrl}/api/info`);
  assert.equal(infoRes.status, 200);
  const info = await infoRes.json();
  assert.equal(info.displays[0].physicalWidth, 2560);
  assert.equal(info.displays[0].refreshRate, 165);
  assert.ok(info.tunnelAdminToken);

  const tunStartRes = await fetch(`${baseUrl}/api/tunnel/start`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-SyncCast-Token': info.tunnelAdminToken,
    },
    body: JSON.stringify({ provider: 'localhost.run' }),
  });
  assert.equal(tunStartRes.status, 200);
  const tunStart = await tunStartRes.json();
  assert.equal(tunStart.active, true);
  assert.equal(tunStart.publicUrl, 'https://demo-room.lhr.life');

  const tunStopRes = await fetch(`${baseUrl}/api/tunnel/stop`, {
    method: 'POST',
    headers: { 'X-SyncCast-Token': info.tunnelAdminToken },
  });
  assert.equal(tunStopRes.status, 200);
  const tunStop = await tunStopRes.json();
  assert.equal(tunStop.active, false);

  const qrRes = await fetch(`${baseUrl}/api/qr?text=${encodeURIComponent(`${baseUrl}/?room=TEST99`)}`);
  assert.equal(qrRes.status, 200);
  const qrSvg = await qrRes.text();
  assert.match(qrSvg, /<svg/);

  const homeRes = await fetch(`${baseUrl}/`);
  assert.equal(homeRes.status, 200);

  // 2. Host & Viewer signaling flow
  const hostWs = await connectWsClient(wsUrl);
  const viewerWs = await connectWsClient(wsUrl);
  const intrudeWs = await connectWsClient(wsUrl);
  t.after(() => {
    hostWs.close();
    viewerWs.close();
    intrudeWs.close();
  });

  await hostWs.nextMessage((m) => m.type === 'ws:welcome');
  await viewerWs.nextMessage((m) => m.type === 'ws:welcome');
  await intrudeWs.nextMessage((m) => m.type === 'ws:welcome');

  hostWs.send(
    JSON.stringify({
      type: 'host:create',
      name: 'PC-Host',
      password: 'secret',
      requireApproval: true,
      streamMeta: {
        physicalWidth: 2560,
        physicalHeight: 1440,
        refreshRate: 165,
      },
      turnConfig: {
        urls: 'turn:relay.example.com:3478',
        username: 'u1',
        credential: 'p1',
      },
    })
  );

  const created = await hostWs.nextMessage((m) => m.type === 'room:created');
  assert.equal(created.roomId.length, 6);
  assert.equal(created.requireApproval, true);

  // Wrong password rejected
  viewerWs.send(
    JSON.stringify({
      type: 'viewer:join',
      roomId: created.roomId,
      name: 'Guest-1',
      password: 'wrong',
    })
  );
  const errMsg = await viewerWs.nextMessage((m) => m.type === 'viewer:error');
  assert.equal(errMsg.code, 'WRONG_PASSWORD');

  // Correct password enters pending approval
  viewerWs.send(
    JSON.stringify({
      type: 'viewer:join',
      roomId: created.roomId,
      name: 'Guest-1',
      password: 'secret',
    })
  );
  const pending = await viewerWs.nextMessage((m) => m.type === 'viewer:pending');
  assert.equal(pending.roomId, created.roomId);
  const hostPending = await hostWs.nextMessage((m) => m.type === 'host:viewer-pending');
  assert.equal(hostPending.name, 'Guest-1');

  // Host approves Guest-1
  hostWs.send(
    JSON.stringify({
      type: 'host:approve',
      viewerId: hostPending.viewerId,
    })
  );
  const approved = await viewerWs.nextMessage((m) => m.type === 'viewer:approved');
  assert.equal(approved.streamMeta.physicalWidth, 2560);
  assert.equal(approved.streamMeta.refreshRate, 165);
  assert.deepEqual(approved.turnConfig, {
    urls: 'turn:relay.example.com:3478',
    username: 'u1',
    credential: 'p1',
  });

  // Bidirectional signal relay
  hostWs.send(
    JSON.stringify({
      type: 'signal',
      targetId: hostPending.viewerId,
      data: { kind: 'offer', sdp: { type: 'offer', sdp: 'v=0...' } },
    })
  );
  const relayedOffer = await viewerWs.nextMessage((m) => m.type === 'signal');
  assert.equal(relayedOffer.data.kind, 'offer');

  viewerWs.send(
    JSON.stringify({
      type: 'signal',
      targetId: approved.hostId,
      data: { kind: 'answer', sdp: { type: 'answer', sdp: 'v=0...' } },
    })
  );
  const relayedAnswer = await hostWs.nextMessage((m) => m.type === 'signal');
  assert.equal(relayedAnswer.data.kind, 'answer');

  // Lock room blocks intruder
  hostWs.send(JSON.stringify({ type: 'host:update-settings', locked: true }));
  await hostWs.nextMessage((m) => m.type === 'room:roster' && m.locked === true);

  intrudeWs.send(
    JSON.stringify({
      type: 'viewer:join',
      roomId: created.roomId,
      name: 'Guest-2',
      password: 'secret',
    })
  );
  const lockErr = await intrudeWs.nextMessage((m) => m.type === 'viewer:error');
  assert.equal(lockErr.code, 'ROOM_LOCKED');

  // Chat broadcast
  viewerWs.send(JSON.stringify({ type: 'chat', text: '画面很清晰！' }));
  const hostChat = await hostWs.nextMessage((m) => m.type === 'chat');
  assert.equal(hostChat.text, '画面很清晰！');

  // Host kicks viewer
  hostWs.send(JSON.stringify({ type: 'host:kick', viewerId: hostPending.viewerId }));
  const kicked = await viewerWs.nextMessage((m) => m.type === 'viewer:kicked');
  assert.ok(kicked.reason);
});

test('SC-001: Tunnel access control and /api/info redaction for forwarded/cross-origin requests', async (t) => {
  const server = await createSyncCastServer({
    port: 0,
    displayProvider: async () => ({ supported: false, displays: [] }),
  });
  t.after(async () => {
    await server.close();
  });

  const infoRes = await fetch(`http://127.0.0.1:${server.port}/api/info`);
  const localInfo = await infoRes.json();
  assert.equal(localInfo.isDirectLocal, true);
  assert.ok(localInfo.tunnelAdminToken);

  // Forwarded request via tunnel (X-Forwarded-For / CF-Connecting-IP / external Host)
  const proxiedInfoRes = await new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: server.port,
        path: '/api/info',
        method: 'GET',
        headers: {
          Host: 'demo.trycloudflare.com',
          'CF-Connecting-IP': '203.0.113.5',
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () =>
          resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString()) })
        );
      }
    );
    req.on('error', reject);
    req.end();
  });
  assert.equal(proxiedInfoRes.status, 200);
  assert.equal(proxiedInfoRes.body.isDirectLocal, false);
  assert.equal(proxiedInfoRes.body.tunnelAdminToken, null);
  assert.deepEqual(proxiedInfoRes.body.lanUrls, []);
  assert.equal(proxiedInfoRes.body.tunnelCapabilities, null);

  // Missing token -> 403
  const noTokRes = await fetch(`http://127.0.0.1:${server.port}/api/tunnel/status`);
  assert.equal(noTokRes.status, 403);

  // Proxied header even with valid token -> 403
  const proxiedTunnelRes = await new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: server.port,
        path: '/api/tunnel/start',
        method: 'POST',
        headers: {
          'X-Forwarded-For': '203.0.113.5',
          'X-SyncCast-Token': localInfo.tunnelAdminToken,
        },
      },
      (res) => resolve({ status: res.statusCode })
    );
    req.on('error', reject);
    req.end();
  });
  assert.equal(proxiedTunnelRes.status, 403);

  // Wrong Origin -> 403
  const evilOriginRes = await fetch(`http://127.0.0.1:${server.port}/api/tunnel/stop`, {
    method: 'POST',
    headers: {
      Origin: 'https://evil.example',
      'X-SyncCast-Token': localInfo.tunnelAdminToken,
    },
  });
  assert.equal(evilOriginRes.status, 403);

  // Wrong HTTP method -> 405
  const badMethodRes = await fetch(`http://127.0.0.1:${server.port}/api/tunnel/start`, {
    method: 'GET',
    headers: { 'X-SyncCast-Token': localInfo.tunnelAdminToken },
  });
  assert.equal(badMethodRes.status, 405);
});

test('SC-002 & SC-012: Immediate cleanup on normal ws.close() and clean room switch', async (t) => {
  const server = await createSyncCastServer({
    port: 0,
    displayProvider: async () => ({ supported: false, displays: [] }),
  });
  t.after(async () => {
    await server.close();
  });

  const wsUrl = `ws://127.0.0.1:${server.port}`;
  const hostWs = await connectWsClient(wsUrl);
  const viewerWs = await connectWsClient(wsUrl);
  t.after(() => {
    hostWs.close();
    viewerWs.close();
  });

  await hostWs.nextMessage((m) => m.type === 'ws:welcome');
  await viewerWs.nextMessage((m) => m.type === 'ws:welcome');

  hostWs.send(JSON.stringify({ type: 'host:create', name: 'HostA' }));
  const created = await hostWs.nextMessage((m) => m.type === 'room:created');

  viewerWs.send(JSON.stringify({ type: 'viewer:join', roomId: created.roomId, name: 'ViewerA' }));
  await viewerWs.nextMessage((m) => m.type === 'viewer:approved');
  await hostWs.nextMessage((m) => m.type === 'host:viewer-joined');
  assert.equal(server.rooms.get(created.roomId).viewers.size, 1);

  // Viewer normal ws.close() must trigger immediate cleanup
  viewerWs.close();
  const leftMsg = await hostWs.nextMessage((m) => m.type === 'host:viewer-left');
  assert.equal(leftMsg.name, 'ViewerA');
  assert.equal(server.rooms.get(created.roomId).viewers.size, 0);

  // Host normal ws.close() must remove room immediately
  const viewer2 = await connectWsClient(wsUrl);
  t.after(() => viewer2.close());
  await viewer2.nextMessage((m) => m.type === 'ws:welcome');
  viewer2.send(JSON.stringify({ type: 'viewer:join', roomId: created.roomId, name: 'ViewerB' }));
  await viewer2.nextMessage((m) => m.type === 'viewer:approved');

  hostWs.close();
  const closedMsg = await viewer2.nextMessage((m) => m.type === 'room:closed');
  assert.ok(closedMsg.reason);
  assert.equal(server.rooms.size, 0);
});

test('SC-003: Async scrypt password check and rate limiting without blocking /api/health', async (t) => {
  const server = await createSyncCastServer({
    port: 0,
    maxPasswordAttempts: 3,
    passwordWindowMs: 10000,
    displayProvider: async () => ({ supported: false, displays: [] }),
  });
  t.after(async () => {
    await server.close();
  });

  const baseUrl = `http://127.0.0.1:${server.port}`;
  const wsUrl = `ws://127.0.0.1:${server.port}`;
  const hostWs = await connectWsClient(wsUrl);
  const attackerWs = await connectWsClient(wsUrl);
  t.after(() => {
    hostWs.close();
    attackerWs.close();
  });

  await hostWs.nextMessage((m) => m.type === 'ws:welcome');
  await attackerWs.nextMessage((m) => m.type === 'ws:welcome');

  hostWs.send(JSON.stringify({ type: 'host:create', name: 'Host', password: 'correct-password' }));
  const created = await hostWs.nextMessage((m) => m.type === 'room:created');

  for (let i = 0; i < 3; i += 1) {
    attackerWs.send(
      JSON.stringify({ type: 'viewer:join', roomId: created.roomId, name: 'Bad', password: 'nope' })
    );
    const err = await attackerWs.nextMessage((m) => m.type === 'viewer:error');
    assert.equal(err.code, 'WRONG_PASSWORD');
  }

  attackerWs.send(
    JSON.stringify({ type: 'viewer:join', roomId: created.roomId, name: 'Bad', password: 'nope' })
  );
  const limited = await attackerWs.nextMessage((m) => m.type === 'viewer:error');
  assert.equal(limited.code, 'RATE_LIMITED');

  const healthRes = await fetch(`${baseUrl}/api/health`);
  assert.equal(healthRes.status, 200);
});

test('SC-004: Session recovery (ws:resume), token rotation, overlap takeover, and host:close revocation', async (t) => {
  const server = await createSyncCastServer({
    port: 0,
    resumeGraceMs: 5000,
    displayProvider: async () => ({ supported: false, displays: [] }),
  });
  t.after(async () => {
    await server.close();
  });

  const wsUrl = `ws://127.0.0.1:${server.port}`;
  const hostWs1 = await connectWsClient(wsUrl);
  const viewerWs1 = await connectWsClient(wsUrl);
  t.after(() => {
    hostWs1.close();
    viewerWs1.close();
  });

  await hostWs1.nextMessage((m) => m.type === 'ws:welcome');
  await viewerWs1.nextMessage((m) => m.type === 'ws:welcome');

  hostWs1.send(JSON.stringify({ type: 'host:create', name: 'HostR' }));
  const created = await hostWs1.nextMessage((m) => m.type === 'room:created');
  assert.ok(created.resumeToken);

  viewerWs1.send(JSON.stringify({ type: 'viewer:join', roomId: created.roomId, name: 'ViewerR' }));
  const approved = await viewerWs1.nextMessage((m) => m.type === 'viewer:approved');
  assert.ok(approved.resumeToken);

  // Overlapping host takeover via ws:resume
  const hostWs2 = await connectWsClient(wsUrl);
  t.after(() => hostWs2.close());
  await hostWs2.nextMessage((m) => m.type === 'ws:welcome');
  hostWs2.send(
    JSON.stringify({
      type: 'ws:resume',
      role: 'host',
      roomId: created.roomId,
      resumeToken: created.resumeToken,
    })
  );
  const hostResumed = await hostWs2.nextMessage((m) => m.type === 'ws:resumed');
  assert.equal(hostResumed.roomId, created.roomId);
  assert.notEqual(hostResumed.resumeToken, created.resumeToken);

  // Closing old hostWs1 must NOT tear down the room taken over by hostWs2
  hostWs1.close();
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(server.rooms.has(created.roomId), true);

  // Replay of old host token must fail
  const hostReplay = await connectWsClient(wsUrl);
  t.after(() => hostReplay.close());
  await hostReplay.nextMessage((m) => m.type === 'ws:welcome');
  hostReplay.send(
    JSON.stringify({
      type: 'ws:resume',
      role: 'host',
      roomId: created.roomId,
      resumeToken: created.resumeToken,
    })
  );
  const replayFailed = await hostReplay.nextMessage((m) => m.type === 'ws:resume-failed');
  assert.ok(replayFailed.reason);

  // Viewer drop & reconnect recovery
  viewerWs1.close();
  await hostWs2.nextMessage((m) => m.type === 'host:viewer-left');
  const viewerWs2 = await connectWsClient(wsUrl);
  t.after(() => viewerWs2.close());
  await viewerWs2.nextMessage((m) => m.type === 'ws:welcome');
  viewerWs2.send(
    JSON.stringify({
      type: 'ws:resume',
      role: 'viewer',
      roomId: created.roomId,
      resumeToken: approved.resumeToken,
    })
  );
  const viewerResumed = await viewerWs2.nextMessage((m) => m.type === 'ws:resumed');
  assert.equal(viewerResumed.status, 'approved');
  assert.notEqual(viewerResumed.resumeToken, approved.resumeToken);
  await hostWs2.nextMessage((m) => m.type === 'host:viewer-joined');

  // Explicit host:close revokes resumeToken
  hostWs2.send(JSON.stringify({ type: 'host:close' }));
  await hostWs2.nextMessage((m) => m.type === 'room:closed');
  const hostAfterClose = await connectWsClient(wsUrl);
  t.after(() => hostAfterClose.close());
  await hostAfterClose.nextMessage((m) => m.type === 'ws:welcome');
  hostAfterClose.send(
    JSON.stringify({
      type: 'ws:resume',
      role: 'host',
      roomId: created.roomId,
      resumeToken: hostResumed.resumeToken,
    })
  );
  const afterCloseFailed = await hostAfterClose.nextMessage((m) => m.type === 'ws:resume-failed');
  assert.ok(afterCloseFailed.reason);
});

test('SC-007 & SC-013: syncPeerTracks transitions and RFC 4566 tuneSdp ordering without c=', async () => {
  const sdpNoC = [
    'v=0',
    'o=- 1 2 IN IP4 127.0.0.1',
    's=-',
    'c=IN IP4 0.0.0.0',
    't=0 0',
    'm=video 9 UDP/TLS/RTP/SAVPF 96',
    'a=rtpmap:96 VP9/90000',
    'a=fmtp:96 profile-id=0',
  ].join('\r\n');

  const tunedNoC = tuneSdp(sdpNoC, { maxBitrateKbps: 45000 });
  const lines = tunedNoC.split('\r\n');
  const mIdx = lines.findIndex((l) => l.startsWith('m=video'));
  const bIdx = lines.findIndex((l) => l.startsWith('b=AS:45000'));
  const aIdx = lines.findIndex((l) => l.startsWith('a=rtpmap:96'));
  assert.ok(mIdx >= 0 && bIdx > mIdx && bIdx < aIdx);

  // Mock PeerState & MediaStream for syncPeerTracks
  const makeTrack = (kind, id) => ({ kind, id });
  const calls = [];
  const makeSender = (track) => ({
    track,
    getParameters: () => ({ encodings: [{}] }),
    setParameters: async () => {},
    replaceTrack: async (next) => {
      calls.push(['replace', track.kind, next ? next.id : null]);
    },
  });

  const peerState = {
    videoSender: makeSender(makeTrack('video', 'v1')),
    audioSender: makeSender(makeTrack('audio', 'a1')),
    pc: {
      addTrack: (track) => {
        calls.push(['add', track.kind, track.id]);
        return makeSender(track);
      },
    },
  };

  // Audio ON -> OFF (calls replaceTrack(null), keeps audioSender)
  const res1 = await syncPeerTracks(peerState, {
    getVideoTracks: () => [makeTrack('video', 'v2')],
    getAudioTracks: () => [],
  });
  assert.equal(res1.needsRenegotiation, false);
  assert.deepEqual(calls, [
    ['replace', 'video', 'v2'],
    ['replace', 'audio', null],
  ]);

  // Audio OFF -> ON when audioSender was previously null-replaced (reuses audioSender)
  calls.length = 0;
  const res2 = await syncPeerTracks(peerState, {
    getVideoTracks: () => [makeTrack('video', 'v3')],
    getAudioTracks: () => [makeTrack('audio', 'a2')],
  });
  assert.equal(res2.needsRenegotiation, false);
  assert.deepEqual(calls, [
    ['replace', 'video', 'v3'],
    ['replace', 'audio', 'a2'],
  ]);

  // Audio NEVER existed -> ON (calls addTrack and sets needsRenegotiation = true)
  calls.length = 0;
  peerState.audioSender = null;
  const res3 = await syncPeerTracks(peerState, {
    getVideoTracks: () => [makeTrack('video', 'v4')],
    getAudioTracks: () => [makeTrack('audio', 'a3')],
  });
  assert.equal(res3.needsRenegotiation, true);
  assert.deepEqual(calls, [
    ['replace', 'video', 'v4'],
    ['add', 'audio', 'a3'],
  ]);
});

test('SC-008, SC-009 & SC-015: WS fragment limit/protocol checks, QR 503 error, and path traversal 403', async (t) => {
  const server = await createSyncCastServer({
    port: 0,
    maxWsMessageBytes: 128,
    displayProvider: async () => ({ supported: false, displays: [] }),
    qrProvider: async () => {
      throw new Error("缺少 Python 'qrcode' 依赖模块");
    },
  });
  t.after(async () => {
    await server.close();
  });

  // SC-009: /api/qr returns 503 JSON when qrProvider fails
  const qrErrRes = await fetch(`http://127.0.0.1:${server.port}/api/qr?text=hello`);
  assert.equal(qrErrRes.status, 503);
  const qrErrBody = await qrErrRes.json();
  assert.equal(qrErrBody.error, 'QR_UNAVAILABLE');

  // SC-015: Path traversal returns 403
  const travRes = await new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: server.port,
        path: '/../package.json',
        method: 'GET',
      },
      (res) => resolve({ status: res.statusCode })
    );
    req.on('error', reject);
    req.end();
  });
  assert.equal(travRes.status, 403);

  // SC-008: Raw TCP WebSocket framing tests (fragment limit -> 1009, unmasked -> 1002)
  function sendMaskedFrame(socket, fin, opcode, payloadBuf) {
    const mask = crypto.randomBytes(4);
    const len = payloadBuf.length;
    const header = Buffer.from([
      (fin ? 0x80 : 0x00) | opcode,
      0x80 | len,
      mask[0],
      mask[1],
      mask[2],
      mask[3],
    ]);
    const masked = Buffer.allocUnsafe(len);
    for (let i = 0; i < len; i += 1) masked[i] = payloadBuf[i] ^ mask[i % 4];
    socket.write(Buffer.concat([header, masked]));
  }

  async function openRawWs() {
    return new Promise((resolve, reject) => {
      const sock = net.connect(server.port, '127.0.0.1', () => {
        const key = crypto.randomBytes(16).toString('base64');
        sock.write(
          [
            'GET / HTTP/1.1',
            `Host: 127.0.0.1:${server.port}`,
            'Upgrade: websocket',
            'Connection: Upgrade',
            `Sec-WebSocket-Key: ${key}`,
            'Sec-WebSocket-Version: 13',
            '',
            '',
          ].join('\r\n')
        );
      });
      let handshakeDone = false;
      sock.on('data', (d) => {
        if (!handshakeDone && d.toString('utf8').includes('101 Switching Protocols')) {
          handshakeDone = true;
          resolve(sock);
        }
      });
      sock.on('error', reject);
    });
  }

  // Test 1: Fragmented message exceeding maxWsMessageBytes (128) -> Close 1009
  const s1 = await openRawWs();
  t.after(() => s1.destroy());
  const closeCode1 = await new Promise((resolve) => {
    s1.on('data', (chunk) => {
      if ((chunk[0] & 0x0f) === 0x08 && chunk.length >= 4) {
        resolve(chunk.readUInt16BE(2));
      }
    });
    sendMaskedFrame(s1, false, 0x1, Buffer.alloc(80, 0x61));
    sendMaskedFrame(s1, true, 0x0, Buffer.alloc(80, 0x62));
  });
  assert.equal(closeCode1, 1009);

  // Test 2: Unmasked client frame -> Close 1002
  const s2 = await openRawWs();
  t.after(() => s2.destroy());
  const closeCode2 = await new Promise((resolve) => {
    s2.on('data', (chunk) => {
      if ((chunk[0] & 0x0f) === 0x08 && chunk.length >= 4) {
        resolve(chunk.readUInt16BE(2));
      }
    });
    s2.write(Buffer.from([0x81, 0x02, 0x68, 0x69]));
  });
  assert.equal(closeCode2, 1002);
});

test('Voice chat mesh signaling: free mic toggle, host<->viewer and viewer<->viewer relay', async (t) => {
  const server = await createSyncCastServer({
    port: 0,
    displayProvider: async () => ({ supported: false, displays: [] }),
  });
  t.after(async () => {
    await server.close();
  });

  const wsUrl = `ws://127.0.0.1:${server.port}`;
  const hostWs = await connectWsClient(wsUrl);
  const v1Ws = await connectWsClient(wsUrl);
  const v2Ws = await connectWsClient(wsUrl);
  t.after(() => {
    hostWs.close();
    v1Ws.close();
    v2Ws.close();
  });

  const wHost = await hostWs.nextMessage((m) => m.type === 'ws:welcome');
  const wV1 = await v1Ws.nextMessage((m) => m.type === 'ws:welcome');
  const wV2 = await v2Ws.nextMessage((m) => m.type === 'ws:welcome');

  hostWs.send(JSON.stringify({ type: 'host:create', name: 'HostV' }));
  const created = await hostWs.nextMessage((m) => m.type === 'room:created');
  await hostWs.nextMessage((m) => m.type === 'room:voice-peers' && m.peers.length === 1);

  v1Ws.send(JSON.stringify({ type: 'viewer:join', roomId: created.roomId, name: 'Friend1' }));
  await v1Ws.nextMessage((m) => m.type === 'viewer:approved');
  await v1Ws.nextMessage((m) => m.type === 'room:voice-peers' && m.peers.length === 2);

  v2Ws.send(JSON.stringify({ type: 'viewer:join', roomId: created.roomId, name: 'Friend2' }));
  await v2Ws.nextMessage((m) => m.type === 'viewer:approved');
  const v2Peers = await v2Ws.nextMessage((m) => m.type === 'room:voice-peers' && m.peers.length === 3);
  assert.equal(v2Peers.peers.length, 3);

  // Viewer toggles mic freely without host approval
  v1Ws.send(JSON.stringify({ type: 'voice:state', micEnabled: true }));
  const hostPeerUpdate = await hostWs.nextMessage(
    (m) => m.type === 'room:voice-peers' && m.peers.some((p) => p.peerId === wV1.clientId && p.micEnabled)
  );
  assert.ok(hostPeerUpdate);

  // Viewer1 -> Viewer2 direct voice signal relay
  v1Ws.send(
    JSON.stringify({
      type: 'voice:signal',
      targetId: wV2.clientId,
      data: { kind: 'offer', sdp: { type: 'offer', sdp: 'v=0 voice' } },
    })
  );
  const v2VoiceOffer = await v2Ws.nextMessage((m) => m.type === 'voice:signal');
  assert.equal(v2VoiceOffer.fromId, wV1.clientId);
  assert.equal(v2VoiceOffer.data.kind, 'offer');

  // Viewer2 -> Host voice signal relay
  v2Ws.send(
    JSON.stringify({
      type: 'voice:signal',
      targetId: wHost.clientId,
      data: { kind: 'ice', candidate: { candidate: 'candidate:1' } },
    })
  );
  const hostVoiceIce = await hostWs.nextMessage((m) => m.type === 'voice:signal');
  assert.equal(hostVoiceIce.fromId, wV2.clientId);
});

test('extractTunnelUrl skips admin/docs domains and picks real tunnel URL', () => {
  const banner = [
    'Welcome! Create an account at https://admin.localhost.run for custom domains.',
    'Docs: https://localhost.run/docs/',
    'a1b2c3d4e5f6.lhr.life tunneled with tls termination, https://a1b2c3d4e5f6.lhr.life',
  ].join('\n');

  assert.equal(extractTunnelUrl(banner, 'localhost.run'), 'https://a1b2c3d4e5f6.lhr.life');
  assert.equal(extractTunnelUrl('https://admin.localhost.run', 'localhost.run'), null);
  assert.equal(
    extractTunnelUrl('INF Your quick Tunnel: https://demo-cast-99.trycloudflare.com', 'cloudflared'),
    'https://demo-cast-99.trycloudflare.com'
  );
  assert.equal(
    extractTunnelUrl('https://rnxyz-1-2-3-4.a.free.pinggy.link', 'pinggy'),
    'https://rnxyz-1-2-3-4.a.free.pinggy.link'
  );
  // Real pinggy banner prints dashboard.pinggy.io before pinggy-free.link / pinggy.net
  const pinggyBanner = [
    'Upgrade to Pinggy Pro: https://dashboard.pinggy.io',
    'https://artkf-1-2-3-4.run.pinggy-free.link',
    'https://mlutt-1-2-3-4.free.pinggy.net',
  ].join('\n');
  assert.equal(extractTunnelUrl(pinggyBanner, 'pinggy'), 'https://artkf-1-2-3-4.run.pinggy-free.link');
  assert.equal(extractTunnelUrl('https://dashboard.pinggy.io', 'pinggy'), null);
  assert.equal(
    extractTunnelUrl('https://mlutt-1-2-3-4.free.pinggy.net', 'pinggy'),
    'https://mlutt-1-2-3-4.free.pinggy.net'
  );
  // Real localhost.run banner includes multi-label subdomain *.app.lhr.life
  assert.equal(
    extractTunnelUrl('d691c147b7226b.app.lhr.life tunneled, https://d691c147b7226b.app.lhr.life', 'localhost.run'),
    'https://d691c147b7226b.app.lhr.life'
  );
  assert.equal(
    extractTunnelUrl('Forwarding HTTP traffic from https://myhost.serveo.net', 'serveo'),
    'https://myhost.serveo.net'
  );
  assert.equal(
    extractTunnelUrl('t=2026-12-09 lvl=info msg="started tunnel" url=https://1a2b3c.r22.cpolar.top', 'cpolar'),
    'https://1a2b3c.r22.cpolar.top'
  );
});

test('Pure-JS QR generator produces valid SVG without Python dependency', async (t) => {
  const svg = generateQrSvgPure('https://demo.cpolar.top/?room=ABCDEF');
  assert.ok(svg.startsWith('<svg '));
  assert.ok(svg.includes('<path '));
  assert.ok(svg.endsWith('</svg>'));

  const server = await createSyncCastServer({
    port: 0,
    displayProvider: async () => ({ supported: false, displays: [] }),
  });
  t.after(async () => {
    await server.close();
  });

  const res = await fetch(`http://127.0.0.1:${server.port}/api/qr?text=${encodeURIComponent('https://demo.cpolar.top/?room=ABCDEF')}`);
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.ok(body.includes('<svg') && body.includes('<path'));
});

test('parseWindowsProxyServer normalizes Windows registry proxy strings', () => {
  assert.equal(parseWindowsProxyServer('127.0.0.1:7897'), 'http://127.0.0.1:7897');
  assert.equal(
    parseWindowsProxyServer('http=127.0.0.1:7897;https=127.0.0.1:7898'),
    'http://127.0.0.1:7898'
  );
  assert.equal(parseWindowsProxyServer('http://127.0.0.1:7897'), 'http://127.0.0.1:7897');
  assert.equal(parseWindowsProxyServer(''), null);
});

test('formatFriendlyTunnelError translates 429 and SSH permission errors into plain Chinese', () => {
  const err429 = formatFriendlyTunnelError('cloudflared', 'quick tunnel provisioning failed with status 429');
  assert.ok(err429.includes('429') && err429.includes('限流'));
  const errPerm = formatFriendlyTunnelError('pinggy', 'Permission denied (publickey,password).');
  assert.ok(errPerm.includes('握手被拒绝'));
});

test('/api/local-config enforces local admin token boundary', async (t) => {
  const server = await createSyncCastServer({
    port: 0,
    displayProvider: async () => ({ supported: false, displays: [] }),
  });
  t.after(async () => {
    await server.close();
  });

  const unauthRes = await fetch(`http://127.0.0.1:${server.port}/api/local-config`);
  assert.equal(unauthRes.status, 403);

  const infoRes = await fetch(`http://127.0.0.1:${server.port}/api/info`);
  const info = await infoRes.json();
  assert.ok(info.tunnelAdminToken);

  const authRes = await fetch(`http://127.0.0.1:${server.port}/api/local-config`, {
    headers: { 'X-SyncCast-Token': info.tunnelAdminToken },
  });
  assert.equal(authRes.status, 200);
  const data = await authRes.json();
  assert.equal(data.ok, true);
  assert.equal(typeof data.config, 'object');
});

test('Zero-config WebSocket binary media relay: keyframe gating, fan-out, audio, and unsubscribe', async (t) => {
  const server = await createSyncCastServer({
    port: 0,
    displayProvider: async () => ({ supported: false, displays: [] }),
  });
  t.after(async () => {
    await server.close();
  });

  const wsUrl = `ws://127.0.0.1:${server.port}`;

  function connectDualWs(url) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      ws.binaryType = 'arraybuffer';
      const jsonQ = [];
      const jsonWaiters = [];
      const binQ = [];
      const binWaiters = [];

      ws.addEventListener('message', (ev) => {
        if (ev.data instanceof ArrayBuffer) {
          const u8 = new Uint8Array(ev.data);
          if (binWaiters.length > 0) {
            binWaiters.shift()(u8);
          } else {
            binQ.push(u8);
          }
          return;
        }
        const msg = JSON.parse(ev.data);
        if (jsonWaiters.length > 0) {
          const idx = jsonWaiters.findIndex((w) => !w.predicate || w.predicate(msg));
          if (idx >= 0) {
            const w = jsonWaiters.splice(idx, 1)[0];
            w.resolve(msg);
            return;
          }
        }
        jsonQ.push(msg);
      });

      ws.addEventListener('open', () => {
        resolve({
          ws,
          send: (d) => ws.send(d),
          close: () => ws.close(),
          nextJson: (predicate, timeoutMs = 4000) => {
            const idx = jsonQ.findIndex((m) => !predicate || predicate(m));
            if (idx >= 0) return Promise.resolve(jsonQ.splice(idx, 1)[0]);
            return new Promise((res, rej) => {
              const timer = setTimeout(() => rej(new Error('JSON WS timeout')), timeoutMs);
              jsonWaiters.push({
                predicate,
                resolve: (m) => {
                  clearTimeout(timer);
                  res(m);
                },
              });
            });
          },
          nextBinary: (timeoutMs = 4000) => {
            if (binQ.length > 0) return Promise.resolve(binQ.shift());
            return new Promise((res, rej) => {
              const timer = setTimeout(() => rej(new Error('Binary WS timeout')), timeoutMs);
              binWaiters.push((b) => {
                clearTimeout(timer);
                res(b);
              });
            });
          },
        });
      });
      ws.addEventListener('error', reject);
    });
  }

  const host = await connectDualWs(wsUrl);
  const viewer = await connectDualWs(wsUrl);
  t.after(() => {
    host.close();
    viewer.close();
  });

  await host.nextJson((m) => m.type === 'ws:welcome');
  await viewer.nextJson((m) => m.type === 'ws:welcome');

  host.send(JSON.stringify({ type: 'host:create', name: 'RelayHost' }));
  const created = await host.nextJson((m) => m.type === 'room:created');

  viewer.send(JSON.stringify({ type: 'viewer:join', roomId: created.roomId, name: 'Phone5G' }));
  await viewer.nextJson((m) => m.type === 'viewer:approved');

  // Viewer falls back to built-in WS relay without any TURN server
  viewer.send(JSON.stringify({ type: 'relay:subscribe', mode: 'webcodecs-h264', wantsAudio: true }));
  const subMsg = await host.nextJson((m) => m.type === 'host:relay-subscribers');
  assert.equal(subMsg.count, 1);
  assert.deepEqual(subMsg.modes, ['webcodecs-h264']);
  assert.equal(subMsg.needKeyFrame, true);

  // Delta frame sent BEFORE first keyframe must be gated (dropped until keyframe arrives)
  const deltaBeforeKey = new Uint8Array([0x01, 0x02, 0, 0, 0, 1, 5, 0, 2, 208, 0xaa, 0xbb]);
  host.send(deltaBeforeKey);

  // Keyframe (bit0=1, bit1=1 => 0x03) unlocks stream
  const keyFrame = new Uint8Array([0x01, 0x03, 0, 0, 0, 2, 5, 0, 2, 208, 0xde, 0xad, 0xbe, 0xef]);
  host.send(keyFrame);
  const gotKey = await viewer.nextBinary();
  assert.deepEqual(gotKey, keyFrame);

  // Delta frame AFTER keyframe is forwarded intact
  const deltaAfterKey = new Uint8Array([0x01, 0x02, 0, 0, 0, 3, 5, 0, 2, 208, 0x11, 0x22]);
  host.send(deltaAfterKey);
  const gotDelta = await viewer.nextBinary();
  assert.deepEqual(gotDelta, deltaAfterKey);

  // System audio PCM frame (0x03) is forwarded intact
  const audioChunk = new Uint8Array([0x03, 0x01, 0x5d, 0xc0, 0, 0, 0, 1, 0x00, 0x10, 0xff, 0x7f]);
  host.send(audioChunk);
  const gotAudio = await viewer.nextBinary();
  assert.deepEqual(gotAudio, audioChunk);

  // Relay RTT ping/pong echo works for accurate tunnel latency display
  viewer.send(JSON.stringify({ type: 'relay:ping', ts: 12345 }));
  const pong = await viewer.nextJson((m) => m.type === 'relay:pong');
  assert.equal(pong.ts, 12345);

  // Viewer unsubscribes -> host gets count=0 so encoder shuts down
  viewer.send(JSON.stringify({ type: 'relay:unsubscribe' }));
  const unsubMsg = await host.nextJson((m) => m.type === 'host:relay-subscribers' && m.count === 0);
  assert.equal(unsubMsg.count, 0);
});

test('Cloud E2EE signaling: MQTT 3.1.1 packet framing, AES-256-GCM isolation, and browser QR', async () => {
  // 1. MQTT framing round-trip
  const conn = buildMqttConnect('sc_test_1', 45);
  const sub = buildMqttSubscribe(7, 'synccast/v2/demo/room');
  const pub = buildMqttPublish('synccast/v2/demo/room', 'cipher-payload');
  const stream = new Uint8Array(conn.length + sub.length + pub.length);
  stream.set(conn, 0);
  stream.set(sub, conn.length);
  stream.set(pub, conn.length + sub.length);

  const parsedTypes = [];
  const rest = parseMqttPackets(stream, (type) => parsedTypes.push(type));
  assert.deepEqual(parsedTypes, [1, 8, 3]);
  assert.equal(rest.length, 0);

  // 2. End-to-end AES-256-GCM encryption & cross-room key isolation
  const roomA = await deriveRoomCrypto('J9MM3U');
  const roomB = await deriveRoomCrypto('ABCDEF');
  assert.notEqual(roomA.topicPrefix, roomB.topicPrefix);

  const secretMsg = { type: 'signal', sdp: 'v=0 secret offer', ts: 123456 };
  const cipherText = await encryptRoomPayload(roomA.aesKey, secretMsg);
  assert.ok(!cipherText.includes('secret offer'));

  const decrypted = await decryptRoomPayload(roomA.aesKey, cipherText);
  assert.deepEqual(decrypted, secretMsg);
  await assert.rejects(() => decryptRoomPayload(roomB.aesKey, cipherText));

  // 3. Dual-stack IPv6/IPv4 RTC config + browser-universal pure-JS QR SVG
  const rtcCfg = buildRtcConfig(null);
  assert.equal(rtcCfg.bundlePolicy, 'max-bundle');
  assert.equal(rtcCfg.iceCandidatePoolSize, 0);
  assert.ok(rtcCfg.iceServers.some((s) => String(s.urls).includes('stun.nextcloud.com:443')));
  assert.ok(rtcCfg.iceServers.some((s) => String(s.urls).includes('stun.cloudflare.com:3478')));
  const browserSvg = generateBrowserQrSvg('https://example.github.io/synccast/?room=J9MM3U&sig=cloud');
  assert.ok(browserSvg.startsWith('<svg ') && browserSvg.includes('<path '));
});
