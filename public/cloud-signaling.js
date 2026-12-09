/**
 * SyncCast v2 Tunnel-less Serverless Signaling Engine (Zero Dependencies)
 *
 * Connects Host and Viewers directly via domestic-first public WSS MQTT brokers
 * (EMQX China -> EMQX Global -> HiveMQ) with end-to-end AES-256-GCM encryption.
 *
 * Benefits:
 * - Zero reverse tunnels (no cloudflared 429, no pinggy Connection reset, no SSH)
 * - Works on mainland China campus/office Wi-Fi & 5G cellular without VPN
 * - Public broker only sees opaque AES-256-GCM ciphertext; room passwords are verified
 *   end-to-end by the Host browser using SHA-256 hashes before approving viewers.
 * - Exposes the exact same logical event protocol as server.mjs so app.js works
 *   identically on GitHub Pages / EdgeOne Pages (pure static) AND localhost SyncCast.bat.
 */

export const DEFAULT_CLOUD_BROKERS = [
  { name: 'EMQX 国内节点', url: 'wss://broker-cn.emqx.io:8084/mqtt' },
  { name: 'EMQX 全球节点', url: 'wss://broker.emqx.io:8084/mqtt' },
  { name: 'HiveMQ 备用节点', url: 'wss://broker.hivemq.com:8884/mqtt' },
];

const ROOM_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/* ---------------- Minimal RFC-compliant MQTT 3.1.1 over WSS ---------------- */

const te = new TextEncoder();
const td = new TextDecoder();

export function encodeRemainingLength(len) {
  const bytes = [];
  let n = len;
  do {
    let b = n % 128;
    n = Math.floor(n / 128);
    if (n > 0) b |= 0x80;
    bytes.push(b);
  } while (n > 0);
  return new Uint8Array(bytes);
}

function encodeMqttString(str) {
  const bytes = te.encode(str);
  const out = new Uint8Array(2 + bytes.length);
  out[0] = (bytes.length >> 8) & 0xff;
  out[1] = bytes.length & 0xff;
  out.set(bytes, 2);
  return out;
}

function concatBytes(...arrays) {
  let total = 0;
  for (const a of arrays) total += a.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const a of arrays) {
    out.set(a, off);
    off += a.length;
  }
  return out;
}

export function buildMqttConnect(clientId, keepAliveSec = 45) {
  const proto = encodeMqttString('MQTT');
  const flags = new Uint8Array([4, 0x02, (keepAliveSec >> 8) & 0xff, keepAliveSec & 0xff]);
  const cid = encodeMqttString(clientId);
  const body = concatBytes(proto, flags, cid);
  return concatBytes(new Uint8Array([0x10]), encodeRemainingLength(body.length), body);
}

export function buildMqttSubscribe(packetId, topic) {
  const pid = new Uint8Array([(packetId >> 8) & 0xff, packetId & 0xff]);
  const t = encodeMqttString(topic);
  const qos = new Uint8Array([0x00]);
  const body = concatBytes(pid, t, qos);
  return concatBytes(new Uint8Array([0x82]), encodeRemainingLength(body.length), body);
}

export function buildMqttUnsubscribe(packetId, topic) {
  const pid = new Uint8Array([(packetId >> 8) & 0xff, packetId & 0xff]);
  const t = encodeMqttString(topic);
  const body = concatBytes(pid, t);
  return concatBytes(new Uint8Array([0xa2]), encodeRemainingLength(body.length), body);
}

export function buildMqttPublish(topic, payloadBytes) {
  const t = encodeMqttString(topic);
  const p = payloadBytes instanceof Uint8Array ? payloadBytes : te.encode(String(payloadBytes));
  const body = concatBytes(t, p);
  return concatBytes(new Uint8Array([0x30]), encodeRemainingLength(body.length), body);
}

export function buildMqttPingreq() {
  return new Uint8Array([0xc0, 0x00]);
}

export function parseMqttPackets(buf, onPacket) {
  let offset = 0;
  while (offset + 2 <= buf.length) {
    const header = buf[offset];
    const type = header >> 4;
    const qos = (header >> 1) & 0x03;
    let mult = 1;
    let rem = 0;
    let idx = offset + 1;
    let complete = false;
    while (idx < buf.length) {
      const b = buf[idx++];
      rem += (b & 0x7f) * mult;
      if ((b & 0x80) === 0) {
        complete = true;
        break;
      }
      mult *= 128;
      if (mult > 128 * 128 * 128) break;
    }
    if (!complete || idx + rem > buf.length) break;
    const body = buf.subarray(idx, idx + rem);
    onPacket(type, qos, body);
    offset = idx + rem;
  }
  return offset === 0 ? buf : buf.slice(offset);
}

/* ---------------- End-to-End AES-256-GCM Room Encryption ---------------- */

function bytesToBase64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

async function sha256Bytes(text) {
  const hash = await crypto.subtle.digest('SHA-256', te.encode(text));
  return new Uint8Array(hash);
}

export async function deriveRoomCrypto(roomId) {
  const cleanId = String(roomId || '').trim().toUpperCase();
  const topicHash = bytesToHex(await sha256Bytes(`synccast-v2-topic:${cleanId}`)).slice(0, 24);
  const keyBytes = await sha256Bytes(`synccast-v2-aes256:${cleanId}:e2ee`);
  const aesKey = await crypto.subtle.importKey(
    'raw',
    keyBytes,
    { name: 'AES-GCM' },
    false,
    ['encrypt', 'decrypt']
  );
  return {
    roomId: cleanId,
    topicPrefix: `synccast/v2/${topicHash}`,
    aesKey,
  };
}

export async function encryptRoomPayload(aesKey, obj) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plain = te.encode(JSON.stringify(obj));
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, aesKey, plain));
  const packed = concatBytes(iv, cipher);
  return bytesToBase64(packed);
}

export async function decryptRoomPayload(aesKey, b64Text) {
  const packed = base64ToBytes(String(b64Text || '').trim());
  if (packed.length < 13) throw new Error('Invalid encrypted payload');
  const iv = packed.subarray(0, 12);
  const cipher = packed.subarray(12);
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, aesKey, cipher);
  return JSON.parse(td.decode(plain));
}

function generateClientId() {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return `sc_${bytesToHex(bytes)}`;
}

function generateCloudRoomCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  let code = '';
  for (let i = 0; i < 6; i += 1) {
    code += ROOM_ALPHABET[bytes[i] % ROOM_ALPHABET.length];
  }
  return code;
}

async function hashRoomPassword(roomId, password) {
  if (!password) return '';
  return bytesToHex(await sha256Bytes(`synccast-pwd:${roomId}:${password}`));
}

/* ---------------- Low-Level Auto-Failover MQTT Transport ---------------- */

class ResilientMqttClient {
  constructor({ brokers = DEFAULT_CLOUD_BROKERS, onStatus, onMessage } = {}) {
    this.brokers = brokers;
    this.onStatus = onStatus;
    this.onMessage = onMessage;

    this.ws = null;
    this.brokerIndex = 0;
    this.activeBroker = null;
    this.connected = false;
    this.closedManually = false;
    this.rxBuf = new Uint8Array(0);
    this.packetId = 1;
    this.subscribedTopics = new Set();
    this.pendingSubacks = new Map(); // packetId -> { resolve, timer }
    this.pingTimer = null;
    this.reconnectTimer = null;
    this.connectPromise = null;
    this.lastPublishTs = 0;
  }

  async connect() {
    if (this.connected && this.ws?.readyState === WebSocket.OPEN) return this.activeBroker;
    if (this.connectPromise) return this.connectPromise;

    this.closedManually = false;
    this.connectPromise = this.#connectWithFailover();
    try {
      return await this.connectPromise;
    } finally {
      this.connectPromise = null;
    }
  }

  async #connectWithFailover() {
    this.onStatus?.('connecting', '连接云信令节点...');
    let lastErr = null;
    for (let attempt = 0; attempt < this.brokers.length; attempt += 1) {
      const idx = (this.brokerIndex + attempt) % this.brokers.length;
      const broker = this.brokers[idx];
      try {
        await this.#openSingle(broker);
        this.brokerIndex = idx;
        this.activeBroker = broker;
        return broker;
      } catch (err) {
        lastErr = err;
      }
    }
    this.onStatus?.('disconnected', '云信令节点暂不可达，重试中...');
    this.#scheduleReconnect();
    throw lastErr || new Error('所有云信令节点连接失败');
  }

  #openSingle(broker) {
    return new Promise((resolve, reject) => {
      this.#teardownSocket();
      let settled = false;
      const ws = new WebSocket(broker.url, ['mqtt']);
      ws.binaryType = 'arraybuffer';
      this.ws = ws;
      this.rxBuf = new Uint8Array(0);

      const timeout = setTimeout(() => {
        if (!settled) {
          settled = true;
          try { ws.close(); } catch {}
          reject(new Error(`${broker.name} 连接超时`));
        }
      }, 6500);

      ws.addEventListener('open', () => {
        if (this.ws !== ws) return;
        const cid = `sc_${bytesToHex(crypto.getRandomValues(new Uint8Array(6)))}`;
        ws.send(buildMqttConnect(cid, 45));
      });

      ws.addEventListener('message', (ev) => {
        if (this.ws !== ws || !(ev.data instanceof ArrayBuffer)) return;
        const chunk = new Uint8Array(ev.data);
        this.rxBuf = concatBytes(this.rxBuf, chunk);
        this.rxBuf = parseMqttPackets(this.rxBuf, (type, qos, body) => {
          if (type === 2) {
            // CONNACK
            if (!settled) {
              settled = true;
              clearTimeout(timeout);
              this.connected = true;
              this.activeBroker = broker;
              this.#startPing();
              for (const topic of this.subscribedTopics) {
                this.#sendSub(topic);
              }
              this.onStatus?.('connected', `云信令已连接 (${broker.name})`);
              resolve(broker);
            }
          } else if (type === 9) {
            // SUBACK
            if (body.length >= 2) {
              const pid = (body[0] << 8) | body[1];
              const waiter = this.pendingSubacks.get(pid);
              if (waiter) {
                clearTimeout(waiter.timer);
                this.pendingSubacks.delete(pid);
                waiter.resolve(true);
              }
            }
          } else if (type === 3) {
            // PUBLISH
            if (body.length < 2) return;
            const topicLen = (body[0] << 8) | body[1];
            if (body.length < 2 + topicLen) return;
            const topic = td.decode(body.subarray(2, 2 + topicLen));
            const payloadOff = 2 + topicLen + (qos > 0 ? 2 : 0);
            const payload = td.decode(body.subarray(payloadOff));
            this.onMessage?.(topic, payload);
          }
        });
      });

      ws.addEventListener('error', () => {
        if (!settled) {
          settled = true;
          clearTimeout(timeout);
          reject(new Error(`${broker.name} 连接失败`));
        }
      });

      ws.addEventListener('close', () => {
        if (this.ws !== ws) return;
        const wasConnected = this.connected;
        this.connected = false;
        this.#stopPing();
        if (!settled) {
          settled = true;
          clearTimeout(timeout);
          reject(new Error(`${broker.name} 连接关闭`));
          return;
        }
        if (wasConnected && !this.closedManually) {
          this.onStatus?.('connecting', '云信令重连中...');
          this.brokerIndex = (this.brokerIndex + 1) % this.brokers.length;
          this.#scheduleReconnect();
        }
      });
    });
  }

  #startPing() {
    this.#stopPing();
    this.pingTimer = setInterval(() => {
      if (this.connected && this.ws?.readyState === WebSocket.OPEN) {
        try {
          this.ws.send(buildMqttPingreq());
        } catch {}
      }
    }, 25000);
  }

  #stopPing() {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  #scheduleReconnect() {
    if (this.closedManually || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.closedManually) {
        this.connect().catch(() => {});
      }
    }, 2200);
  }

  #sendSub(topic) {
    if (!this.connected || this.ws?.readyState !== WebSocket.OPEN) return 0;
    this.packetId = (this.packetId % 65000) + 1;
    const pid = this.packetId;
    this.ws.send(buildMqttSubscribe(pid, topic));
    return pid;
  }

  subscribe(topic) {
    this.subscribedTopics.add(topic);
    if (this.connected) this.#sendSub(topic);
  }

  subscribeAsync(topic, timeoutMs = 2500) {
    this.subscribedTopics.add(topic);
    if (!this.connected || this.ws?.readyState !== WebSocket.OPEN) {
      return Promise.resolve(false);
    }
    const pid = this.#sendSub(topic);
    if (!pid) return Promise.resolve(false);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingSubacks.delete(pid);
        resolve(false);
      }, timeoutMs);
      this.pendingSubacks.set(pid, { resolve, timer });
    });
  }

  unsubscribe(topic) {
    this.subscribedTopics.delete(topic);
    if (this.connected && this.ws?.readyState === WebSocket.OPEN) {
      this.packetId = (this.packetId % 65000) + 1;
      this.ws.send(buildMqttUnsubscribe(this.packetId, topic));
    }
  }

  publish(topic, payloadText) {
    if (!this.connected || this.ws?.readyState !== WebSocket.OPEN) return false;
    this.ws.send(buildMqttPublish(topic, payloadText));
    return true;
  }

  #teardownSocket() {
    this.#stopPing();
    for (const waiter of this.pendingSubacks.values()) {
      clearTimeout(waiter.timer);
      waiter.resolve(false);
    }
    this.pendingSubacks.clear();
    const ws = this.ws;
    this.ws = null;
    this.connected = false;
    if (ws) {
      try { ws.close(); } catch {}
    }
  }

  close() {
    this.closedManually = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.subscribedTopics.clear();
    this.#teardownSocket();
  }
}

/* ---------------- Virtual Room Engine over E2EE Cloud MQTT ---------------- */

export class CloudSignalingAdapter {
  constructor({ brokers = DEFAULT_CLOUD_BROKERS, onMessage, onStatus } = {}) {
    this.clientId = generateClientId();
    this.onMessage = onMessage;
    this.onStatus = onStatus;

    this.mqtt = new ResilientMqttClient({
      brokers,
      onStatus: (state, text) => this.onStatus?.(state, text),
      onMessage: (topic, rawPayload) => {
        this.inboundQueue = this.inboundQueue
          .then(() => this.#handleMqttMessage(topic, rawPayload))
          .catch(() => {});
      },
    });

    this.inboundQueue = Promise.resolve();
    this.outboundQueue = Promise.resolve();
    this.lastPublishTs = 0;
    this.iceBatches = new Map(); // batchKey -> { subtopic, type, targetId, candidates, timer }
    this.roomCrypto = null; // { roomId, topicPrefix, aesKey }
    this.role = null; // 'host' | 'viewer' | null
    this.room = null; // Host-side virtual room state
    this.viewerJoinTimer = null;
    this.viewerHeartbeatTimer = null;
    this.hostSweepTimer = null;
    this.viewerName = '观众';
  }

  get isConnected() {
    return this.mqtt.connected;
  }

  get activeBrokerName() {
    return this.mqtt.activeBroker?.name || '';
  }

  async connect() {
    await this.mqtt.connect();
    this.#emitLocal({ type: 'ws:welcome', clientId: this.clientId });
  }

  close() {
    this.#clearRoomState();
    this.mqtt.close();
  }

  async #emitLocal(msg) {
    try {
      await this.onMessage?.(msg);
    } catch {}
  }

  #publishEncrypted(subtopic, payloadObj) {
    const cryptoCtx = this.roomCrypto;
    if (!cryptoCtx) return Promise.resolve(false);
    const task = this.outboundQueue.then(async () => {
      if (this.roomCrypto !== cryptoCtx) return false;
      // Gentle publish pacing (~45ms min spacing) avoids public MQTT broker burst drops
      const now = Date.now();
      const waitMs = 45 - (now - this.lastPublishTs);
      if (waitMs > 0) {
        await new Promise((r) => setTimeout(r, waitMs));
      }
      if (this.roomCrypto !== cryptoCtx) return false;
      const enc = await encryptRoomPayload(cryptoCtx.aesKey, {
        ...payloadObj,
        _from: this.clientId,
        _ts: Date.now(),
      });
      this.lastPublishTs = Date.now();
      return this.mqtt.publish(`${cryptoCtx.topicPrefix}/${subtopic}`, enc);
    });
    this.outboundQueue = task.catch(() => false);
    return task;
  }

  #queueIceCandidate(subtopic, sigType, candidate) {
    if (!this.roomCrypto || !candidate) return;
    const key = `${subtopic}|${sigType}`;
    let entry = this.iceBatches.get(key);
    if (!entry) {
      entry = { subtopic, sigType, candidates: [], timer: null };
      this.iceBatches.set(key, entry);
    }
    entry.candidates.push(candidate);
    if (entry.candidates.length >= 12) {
      this.#flushIceBatch(key);
      return;
    }
    if (!entry.timer) {
      entry.timer = setTimeout(() => {
        this.#flushIceBatch(key);
      }, 65);
    }
  }

  #flushIceBatch(key) {
    const entry = this.iceBatches.get(key);
    if (!entry) return;
    this.iceBatches.delete(key);
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    if (!entry.candidates.length || !this.roomCrypto) return;
    this.#publishEncrypted(entry.subtopic, {
      type: entry.sigType,
      fromId: this.clientId,
      data: { kind: 'ice-batch', candidates: entry.candidates },
    }).catch(() => {});
  }

  #clearIceBatches() {
    for (const entry of this.iceBatches.values()) {
      if (entry.timer) clearTimeout(entry.timer);
    }
    this.iceBatches.clear();
  }

  #clearRoomState() {
    this.#clearIceBatches();
    if (this.viewerJoinTimer) {
      clearTimeout(this.viewerJoinTimer);
      this.viewerJoinTimer = null;
    }
    if (this.viewerHeartbeatTimer) {
      clearInterval(this.viewerHeartbeatTimer);
      this.viewerHeartbeatTimer = null;
    }
    if (this.hostSweepTimer) {
      clearInterval(this.hostSweepTimer);
      this.hostSweepTimer = null;
    }
    if (this.roomCrypto) {
      const p = this.roomCrypto.topicPrefix;
      this.mqtt.unsubscribe(`${p}/to-host`);
      this.mqtt.unsubscribe(`${p}/room`);
      this.mqtt.unsubscribe(`${p}/to/${this.clientId}`);
    }
    this.roomCrypto = null;
    this.role = null;
    this.room = null;
  }

  async send(msg) {
    if (!msg || typeof msg.type !== 'string') return;
    if (!this.mqtt.connected) {
      await this.mqtt.connect();
    }

    switch (msg.type) {
      case 'host:create': {
        this.#clearRoomState();
        const roomId = generateCloudRoomCode();
        this.roomCrypto = await deriveRoomCrypto(roomId);
        this.role = 'host';
        const passwordHash = await hashRoomPassword(roomId, msg.password || '');
        this.room = {
          roomId,
          hostId: this.clientId,
          hostName: String(msg.name || '发起者').slice(0, 32),
          hostMicEnabled: false,
          passwordHash,
          requireApproval: Boolean(msg.requireApproval),
          locked: false,
          streamMeta: msg.streamMeta || {},
          turnConfig: msg.turnConfig || null,
          viewers: new Map(), // viewerId -> { viewerId, name, status, micEnabled, stats, lastSeen }
        };

        const p = this.roomCrypto.topicPrefix;
        await Promise.all([
          this.mqtt.subscribeAsync(`${p}/to-host`),
          this.mqtt.subscribeAsync(`${p}/to/${this.clientId}`),
        ]);

        // Sweep stale viewers whose browser closed abruptly without sending viewer:leave
        this.hostSweepTimer = setInterval(() => {
          if (!this.room) return;
          const now = Date.now();
          let changed = false;
          for (const [vid, v] of this.room.viewers.entries()) {
            if (now - v.lastSeen > 22000) {
              this.room.viewers.delete(vid);
              changed = true;
              this.#emitLocal({ type: 'host:viewer-left', viewerId: vid, name: v.name });
            }
          }
          if (changed) {
            this.#hostBroadcastRoster();
          }
        }, 5000);

        await this.#emitLocal({
          type: 'room:created',
          roomId,
          hostId: this.clientId,
          resumeToken: `cloud_${roomId}`,
          hasPassword: Boolean(passwordHash),
          requireApproval: this.room.requireApproval,
          locked: false,
          cloudMode: true,
        });
        await this.#hostBroadcastVoicePeers();
        break;
      }

      case 'host:update-meta': {
        if (this.role !== 'host' || !this.room) return;
        this.room.streamMeta = { ...this.room.streamMeta, ...(msg.streamMeta || {}) };
        await this.#publishEncrypted('room', {
          type: 'room:meta',
          hostName: this.room.hostName,
          streamMeta: this.room.streamMeta,
        });
        break;
      }

      case 'host:update-settings': {
        if (this.role !== 'host' || !this.room) return;
        if (typeof msg.locked === 'boolean') this.room.locked = msg.locked;
        if (typeof msg.requireApproval === 'boolean') this.room.requireApproval = msg.requireApproval;
        if (typeof msg.password === 'string') {
          this.room.passwordHash = await hashRoomPassword(this.room.roomId, msg.password);
        }
        await this.#hostBroadcastRoster();
        break;
      }

      case 'host:approve': {
        if (this.role !== 'host' || !this.room) return;
        const v = this.room.viewers.get(msg.viewerId);
        if (!v || v.status === 'approved') return;
        v.status = 'approved';
        v.lastSeen = Date.now();
        await this.#publishEncrypted(`to/${v.viewerId}`, {
          type: 'viewer:approved',
          roomId: this.room.roomId,
          viewerId: v.viewerId,
          hostId: this.room.hostId,
          hostName: this.room.hostName,
          resumeToken: `cloud_${this.room.roomId}`,
          streamMeta: this.room.streamMeta,
          turnConfig: this.room.turnConfig,
        });
        this.#emitLocal({ type: 'host:viewer-joined', viewerId: v.viewerId, name: v.name });
        await this.#hostBroadcastRoster();
        break;
      }

      case 'host:reject':
      case 'host:kick': {
        if (this.role !== 'host' || !this.room) return;
        const v = this.room.viewers.get(msg.viewerId);
        if (!v) return;
        this.room.viewers.delete(msg.viewerId);
        await this.#publishEncrypted(`to/${v.viewerId}`, {
          type: msg.type === 'host:reject' ? 'viewer:rejected' : 'viewer:kicked',
          message: msg.type === 'host:reject' ? '发起者拒绝了你的加入请求' : '你已被发起者移出房间',
        });
        if (msg.type === 'host:kick') {
          this.#emitLocal({ type: 'host:viewer-left', viewerId: v.viewerId, name: v.name });
        }
        await this.#hostBroadcastRoster();
        break;
      }

      case 'host:close': {
        if (this.role === 'host' && this.room) {
          await this.#publishEncrypted('room', {
            type: 'room:closed',
            reason: '发起者已主动结束投屏',
          });
        }
        this.#clearRoomState();
        break;
      }

      case 'viewer:join': {
        const roomId = String(msg.roomId || '').trim().toUpperCase();
        if (!roomId) return;
        this.#clearRoomState();
        this.roomCrypto = await deriveRoomCrypto(roomId);
        this.role = 'viewer';
        this.viewerName = String(msg.name || '观众').slice(0, 32);

        const p = this.roomCrypto.topicPrefix;
        const [pwdHash] = await Promise.all([
          hashRoomPassword(roomId, msg.password || ''),
          this.mqtt.subscribeAsync(`${p}/room`),
          this.mqtt.subscribeAsync(`${p}/to/${this.clientId}`),
        ]);
        if (this.role !== 'viewer' || !this.roomCrypto) return;
        await this.#publishEncrypted('to-host', {
          type: 'viewer:join',
          roomId,
          name: this.viewerName,
          passwordHash: pwdHash,
        });

        this.viewerJoinTimer = setTimeout(() => {
          if (this.role === 'viewer' && this.viewerJoinTimer) {
            this.viewerJoinTimer = null;
            this.#emitLocal({
              type: 'viewer:error',
              message: '未找到该房间或房主已关闭投屏，请确认 6 位房间口令正确',
            });
            this.#clearRoomState();
          }
        }, 8000);
        break;
      }

      case 'viewer:leave': {
        if (this.role === 'viewer' && this.roomCrypto) {
          await this.#publishEncrypted('to-host', { type: 'viewer:leave' });
        }
        this.#clearRoomState();
        break;
      }

      case 'signal': {
        if (!this.roomCrypto || !msg.targetId || !msg.data) return;
        const subtopic = this.role === 'host' ? `to/${msg.targetId}` : this.role === 'viewer' ? 'to-host' : null;
        if (!subtopic) return;
        if (msg.data.kind === 'ice' && msg.data.candidate) {
          this.#queueIceCandidate(subtopic, 'signal', msg.data.candidate);
          return;
        }
        if (msg.data.kind === 'ice-restart') {
          const batchKey = `${subtopic}|signal`;
          const stale = this.iceBatches.get(batchKey);
          if (stale) {
            if (stale.timer) clearTimeout(stale.timer);
            this.iceBatches.delete(batchKey);
          }
        }
        await this.#publishEncrypted(subtopic, {
          type: 'signal',
          fromId: this.clientId,
          data: msg.data,
        });
        break;
      }

      case 'voice:state': {
        if (!this.roomCrypto) return;
        if (this.role === 'host' && this.room) {
          this.room.hostMicEnabled = Boolean(msg.micEnabled);
          await this.#hostBroadcastVoicePeers();
        } else if (this.role === 'viewer') {
          await this.#publishEncrypted('to-host', {
            type: 'voice:state',
            micEnabled: Boolean(msg.micEnabled),
          });
        }
        break;
      }

      case 'voice:signal': {
        if (!this.roomCrypto || !msg.targetId || !msg.data) return;
        const subtopic = `to/${msg.targetId}`;
        if (msg.data.kind === 'ice' && msg.data.candidate) {
          this.#queueIceCandidate(subtopic, 'voice:signal', msg.data.candidate);
          return;
        }
        await this.#publishEncrypted(subtopic, {
          type: 'voice:signal',
          fromId: this.clientId,
          data: msg.data,
        });
        break;
      }

      case 'viewer:stats': {
        if (this.role !== 'viewer' || !this.roomCrypto) return;
        await this.#publishEncrypted('to-host', {
          type: 'viewer:stats',
          stats: msg.stats || null,
        });
        break;
      }

      case 'chat': {
        if (!this.roomCrypto) return;
        const text = String(msg.text || '').trim().slice(0, 500);
        if (!text) return;
        if (this.role === 'host' && this.room) {
          const packet = {
            type: 'chat',
            fromId: this.clientId,
            name: this.room.hostName,
            role: 'host',
            text,
            ts: Date.now(),
          };
          this.#emitLocal(packet);
          await this.#publishEncrypted('room', packet);
        } else if (this.role === 'viewer') {
          await this.#publishEncrypted('to-host', { type: 'chat', text });
        }
        break;
      }
    }
  }

  async #hostBroadcastRoster() {
    if (!this.room) return;
    const viewers = Array.from(this.room.viewers.values()).map((v) => ({
      viewerId: v.viewerId,
      name: v.name,
      status: v.status,
      micEnabled: Boolean(v.micEnabled),
      stats: v.stats || null,
    }));
    this.#emitLocal({
      type: 'room:roster',
      locked: this.room.locked,
      requireApproval: this.room.requireApproval,
      viewers,
    });
    const approvedCount = viewers.filter((v) => v.status === 'approved').length;
    await this.#publishEncrypted('room', { type: 'room:viewer-count', count: approvedCount });
    await this.#hostBroadcastVoicePeers();
  }

  async #hostBroadcastVoicePeers() {
    if (!this.room) return;
    const peers = [
      {
        peerId: this.room.hostId,
        name: this.room.hostName,
        role: 'host',
        micEnabled: Boolean(this.room.hostMicEnabled),
      },
    ];
    for (const v of this.room.viewers.values()) {
      if (v.status === 'approved') {
        peers.push({
          peerId: v.viewerId,
          name: v.name,
          role: 'viewer',
          micEnabled: Boolean(v.micEnabled),
        });
      }
    }
    const packet = { type: 'room:voice-peers', peers };
    this.#emitLocal(packet);
    await this.#publishEncrypted('room', packet);
  }

  async #handleMqttMessage(topic, rawPayload) {
    if (!this.roomCrypto) return;
    let msg;
    try {
      msg = await decryptRoomPayload(this.roomCrypto.aesKey, rawPayload);
    } catch {
      return; // Ignore undecryptable / tampered frames
    }
    if (!msg || typeof msg.type !== 'string') return;
    if (msg._from === this.clientId) return; // Ignore own echo

    const senderId = msg._from;

    if (this.role === 'host' && this.room) {
      switch (msg.type) {
        case 'viewer:join': {
          if (this.room.locked) {
            await this.#publishEncrypted(`to/${senderId}`, {
              type: 'viewer:error',
              message: '该房间已被发起者锁定，暂不允许新成员加入',
            });
            return;
          }
          if (this.room.passwordHash && msg.passwordHash !== this.room.passwordHash) {
            await this.#publishEncrypted(`to/${senderId}`, {
              type: 'viewer:error',
              message: '房间密码错误，请重新输入',
            });
            return;
          }
          const viewerName = String(msg.name || '观众').slice(0, 32);
          const status = this.room.requireApproval ? 'pending' : 'approved';
          const viewer = {
            viewerId: senderId,
            name: viewerName,
            status,
            micEnabled: false,
            stats: null,
            lastSeen: Date.now(),
          };
          this.room.viewers.set(senderId, viewer);

          if (status === 'pending') {
            await this.#publishEncrypted(`to/${senderId}`, {
              type: 'viewer:pending',
              roomId: this.room.roomId,
              hostName: this.room.hostName,
              resumeToken: `cloud_${this.room.roomId}`,
            });
            this.#emitLocal({ type: 'host:viewer-pending', viewerId: senderId, name: viewerName });
          } else {
            await this.#publishEncrypted(`to/${senderId}`, {
              type: 'viewer:approved',
              roomId: this.room.roomId,
              viewerId: senderId,
              hostId: this.room.hostId,
              hostName: this.room.hostName,
              resumeToken: `cloud_${this.room.roomId}`,
              streamMeta: this.room.streamMeta,
              turnConfig: this.room.turnConfig,
            });
            await this.#emitLocal({ type: 'host:viewer-joined', viewerId: senderId, name: viewerName });
          }
          await this.#hostBroadcastRoster();
          break;
        }
        case 'viewer:heartbeat': {
          const v = this.room.viewers.get(senderId);
          if (v) v.lastSeen = Date.now();
          break;
        }
        case 'viewer:leave': {
          const v = this.room.viewers.get(senderId);
          if (v) {
            this.room.viewers.delete(senderId);
            this.#emitLocal({ type: 'host:viewer-left', viewerId: senderId, name: v.name });
            await this.#hostBroadcastRoster();
          }
          break;
        }
        case 'signal': {
          const v = this.room.viewers.get(senderId);
          if (!v || v.status !== 'approved') return;
          v.lastSeen = Date.now();
          if (msg.data?.kind === 'ice-batch' && Array.isArray(msg.data.candidates)) {
            for (const candidate of msg.data.candidates) {
              await this.#emitLocal({ type: 'signal', fromId: senderId, data: { kind: 'ice', candidate } });
            }
          } else {
            await this.#emitLocal({ type: 'signal', fromId: senderId, data: msg.data });
          }
          break;
        }
        case 'voice:state': {
          const v = this.room.viewers.get(senderId);
          if (!v || v.status !== 'approved') return;
          v.lastSeen = Date.now();
          v.micEnabled = Boolean(msg.micEnabled);
          await this.#hostBroadcastVoicePeers();
          break;
        }
        case 'voice:signal': {
          const v = this.room.viewers.get(senderId);
          if (!v || v.status !== 'approved') return;
          if (msg.data?.kind === 'ice-batch' && Array.isArray(msg.data.candidates)) {
            for (const candidate of msg.data.candidates) {
              await this.#emitLocal({ type: 'voice:signal', fromId: senderId, data: { kind: 'ice', candidate } });
            }
          } else {
            await this.#emitLocal({ type: 'voice:signal', fromId: senderId, data: msg.data });
          }
          break;
        }
        case 'viewer:stats': {
          const v = this.room.viewers.get(senderId);
          if (!v || v.status !== 'approved') return;
          v.lastSeen = Date.now();
          v.stats = msg.stats || null;
          this.#emitLocal({ type: 'host:viewer-stats', viewerId: senderId, stats: v.stats });
          break;
        }
        case 'chat': {
          const v = this.room.viewers.get(senderId);
          if (!v || v.status !== 'approved') return;
          v.lastSeen = Date.now();
          const packet = {
            type: 'chat',
            fromId: senderId,
            name: v.name,
            role: 'viewer',
            text: String(msg.text || '').trim().slice(0, 500),
            ts: Date.now(),
          };
          if (!packet.text) return;
          this.#emitLocal(packet);
          await this.#publishEncrypted('room', packet);
          break;
        }
      }
      return;
    }

    if (this.role === 'viewer') {
      if (
        msg.type === 'viewer:approved'
        || msg.type === 'viewer:pending'
        || msg.type === 'viewer:error'
      ) {
        if (this.viewerJoinTimer) {
          clearTimeout(this.viewerJoinTimer);
          this.viewerJoinTimer = null;
        }
      }
      if (msg.type === 'viewer:approved') {
        if (this.viewerHeartbeatTimer) clearInterval(this.viewerHeartbeatTimer);
        this.viewerHeartbeatTimer = setInterval(() => {
          if (this.role === 'viewer' && this.roomCrypto) {
            this.#publishEncrypted('to-host', { type: 'viewer:heartbeat' }).catch(() => {});
          }
        }, 6000);
      }
      if (msg.type === 'room:closed' || msg.type === 'viewer:kicked' || msg.type === 'viewer:rejected') {
        this.#clearRoomState();
      }
      if ((msg.type === 'signal' || msg.type === 'voice:signal') && msg.data?.kind === 'ice-batch' && Array.isArray(msg.data.candidates)) {
        for (const candidate of msg.data.candidates) {
          await this.#emitLocal({ ...msg, data: { kind: 'ice', candidate } });
        }
      } else {
        await this.#emitLocal(msg);
      }
    }
  }
}
