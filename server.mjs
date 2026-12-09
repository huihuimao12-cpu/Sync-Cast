import crypto from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { generateQrSvgPure } from './qr-svg.mjs';

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.join(__dirname, 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const ROOM_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function generateRoomCode(existingRooms) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    let code = '';
    const bytes = crypto.randomBytes(6);
    for (let i = 0; i < 6; i += 1) {
      code += ROOM_ALPHABET[bytes[i] % ROOM_ALPHABET.length];
    }
    if (!existingRooms.has(code)) return code;
  }
  return crypto.randomBytes(4).toString('hex').toUpperCase();
}

const scryptAsync = promisify(crypto.scrypt);

async function hashPassword(password) {
  if (!password) return null;
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = await scryptAsync(String(password), salt, 32);
  return `${salt}:${Buffer.from(derived).toString('hex')}`;
}

async function verifyPassword(password, stored) {
  if (!stored) return true;
  if (!password) return false;
  const [salt, expectedHex] = String(stored).split(':');
  if (!salt || !expectedHex) return false;
  const actual = Buffer.from(await scryptAsync(String(password), salt, 32));
  const expected = Buffer.from(expectedHex, 'hex');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

export function getLanAddresses() {
  const interfaces = os.networkInterfaces();
  const candidates = [];

  for (const [name, addrs] of Object.entries(interfaces)) {
    if (!addrs) continue;
    for (const addr of addrs) {
      if (addr.family !== 'IPv4' || addr.internal) continue;
      // Deprioritize common virtual adapters (WSL, Hyper-V, VirtualBox, VMware, link-local)
      const lowerName = name.toLowerCase();
      const isVirtual =
        addr.address.startsWith('169.254.') ||
        lowerName.includes('vethernet') ||
        lowerName.includes('wsl') ||
        lowerName.includes('vmware') ||
        lowerName.includes('virtualbox') ||
        lowerName.includes('hyper-v') ||
        lowerName.includes('loopback');
      candidates.push({
        name,
        address: addr.address,
        priority: isVirtual ? 1 : 0,
      });
    }
  }

  candidates.sort((a, b) => a.priority - b.priority);
  return candidates;
}

let cachedPythonSpec = undefined;
async function resolvePythonSpec() {
  if (cachedPythonSpec !== undefined) return cachedPythonSpec;
  const candidates =
    process.platform === 'win32'
      ? [
          { cmd: 'python', prefixArgs: [] },
          { cmd: 'py', prefixArgs: ['-3'] },
          { cmd: 'python3', prefixArgs: [] },
        ]
      : [
          { cmd: 'python3', prefixArgs: [] },
          { cmd: 'python', prefixArgs: [] },
        ];
  for (const cand of candidates) {
    try {
      await execFileAsync(cand.cmd, [...cand.prefixArgs, '--version'], {
        timeout: 2500,
        windowsHide: true,
      });
      cachedPythonSpec = cand;
      return cand;
    } catch {
      // Try next Python executable name
    }
  }
  cachedPythonSpec = null;
  return null;
}

export async function queryHostDisplays() {
  try {
    const py = await resolvePythonSpec();
    if (!py) {
      return { supported: false, displays: [], error: 'Python runtime not found' };
    }
    const scriptPath = path.join(__dirname, 'display_info.py');
    const { stdout } = await execFileAsync(
      py.cmd,
      [...py.prefixArgs, scriptPath, '--mode', 'displays'],
      {
        timeout: 5000,
        windowsHide: true,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
      }
    );
    return JSON.parse(stdout);
  } catch (err) {
    return { supported: false, displays: [], error: err.message };
  }
}

async function generateQrSvg(text) {
  return generateQrSvgPure(text);
}

function isExistingCertValid(certPath, keyPath, lanIps) {
  try {
    if (!fs.existsSync(certPath) || !fs.existsSync(keyPath)) return false;
    const certPem = fs.readFileSync(certPath);
    const keyPem = fs.readFileSync(keyPath);
    if (!certPem.length || !keyPem.length) return false;
    crypto.createPrivateKey(keyPem);
    const x509 = new crypto.X509Certificate(certPem);
    const validTo = Date.parse(x509.validTo);
    if (Number.isNaN(validTo) || validTo < Date.now() + 86400_000) return false;
    const san = x509.subjectAltName || '';
    if (!san.includes('DNS:localhost') || !san.includes('IP Address:127.0.0.1')) return false;
    for (const ip of lanIps) {
      if (ip && !san.includes(`IP Address:${ip}`)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function ensureSelfSignedCert(certDir, lanIps) {
  const certPath = path.join(certDir, 'cert.pem');
  const keyPath = path.join(certDir, 'key.pem');
  if (isExistingCertValid(certPath, keyPath, lanIps)) {
    return {
      cert: fs.readFileSync(certPath),
      key: fs.readFileSync(keyPath),
    };
  }
  const py = await resolvePythonSpec();
  if (!py) {
    throw new Error(
      "启用 --https 失败：未检测到 Python，请先安装 Python 3 并运行 pip install -r requirements.txt"
    );
  }
  const scriptPath = path.join(__dirname, 'display_info.py');
  try {
    await execFileAsync(
      py.cmd,
      [...py.prefixArgs, scriptPath, '--mode', 'cert', '--cert-dir', certDir, '--ips', lanIps.join(',')],
      { timeout: 10000, windowsHide: true }
    );
  } catch (err) {
    const stderr = String(err.stderr || err.message || '').trim();
    if (stderr.includes('cryptography') || stderr.includes('No module named')) {
      throw new Error(
        "启用 --https 失败：缺少 Python 'cryptography' 模块，请运行: pip install -r requirements.txt"
      );
    }
    throw new Error(`生成 HTTPS 自签名证书失败: ${stderr}`);
  }
  return {
    cert: fs.readFileSync(certPath),
    key: fs.readFileSync(keyPath),
  };
}

const DEFAULT_MAX_WS_MESSAGE_BYTES = 256 * 1024;
const DEFAULT_MAX_WS_BINARY_BYTES = 2 * 1024 * 1024;
const MAX_WS_MESSAGES_PER_WINDOW = 300;
const WS_RATE_WINDOW_MS = 1000;
const WS_BINARY_BACKPRESSURE_BYTES = 160 * 1024;
const WS_BINARY_CONGESTION_WARN_BYTES = 64 * 1024;

/**
 * Minimal RFC 6455 WebSocket wrapper over Node.js net.Socket.
 */
class WsConnection {
  #cleanupDone = false;

  constructor(socket, onMessage, onClose, options = {}) {
    this.socket = socket;
    this.onMessage = onMessage;
    this.onBinary = options.onBinary || null;
    this.onClose = onClose;
    this.maxMessageBytes = options.maxMessageBytes ?? DEFAULT_MAX_WS_MESSAGE_BYTES;
    this.maxBinaryBytes = options.maxBinaryBytes ?? DEFAULT_MAX_WS_BINARY_BYTES;
    this.buffer = Buffer.alloc(0);
    this.closed = false;
    this.receivedCloseFrame = false;
    this.fragmentOpcode = null;
    this.fragments = [];
    this.fragmentBytes = 0;
    this.msgWindowStart = Date.now();
    this.msgCountInWindow = 0;
    this.id = crypto.randomUUID();

    socket.setNoDelay(true);
    socket.on('data', (chunk) => this.#handleData(chunk));
    socket.on('close', () => this.#handleClose());
    socket.on('error', () => this.#handleClose());
  }

  sendJson(payload) {
    this.sendText(JSON.stringify(payload));
  }

  sendText(text) {
    if (this.closed || this.socket.destroyed) return;
    const payload = Buffer.from(text, 'utf8');
    this.#sendFrame(0x1, payload);
  }

  sendBinary(buf, { dropIfCongested = true } = {}) {
    if (this.closed || this.socket.destroyed) return false;
    if (dropIfCongested && this.socket.writableLength > WS_BINARY_BACKPRESSURE_BYTES) {
      return false;
    }
    const payload = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
    this.#sendFrame(0x2, payload);
    return true;
  }

  ping() {
    if (this.closed || this.socket.destroyed) return;
    this.#sendFrame(0x9, Buffer.alloc(0));
  }

  close(code = 1000, reason = '') {
    if (!this.closed && !this.socket.destroyed) {
      const reasonBuf = Buffer.from(reason, 'utf8').subarray(0, 123);
      const body = Buffer.alloc(2 + reasonBuf.length);
      body.writeUInt16BE(code, 0);
      reasonBuf.copy(body, 2);
      this.#sendFrame(0x8, body);
      this.closed = true;
      this.socket.end();
    } else {
      this.closed = true;
    }
    this.#handleClose();
  }

  #protocolError(code, reason) {
    this.fragments = [];
    this.fragmentBytes = 0;
    this.fragmentOpcode = null;
    this.buffer = Buffer.alloc(0);
    this.close(code, reason);
  }

  #checkMessageRate() {
    const now = Date.now();
    if (now - this.msgWindowStart >= WS_RATE_WINDOW_MS) {
      this.msgWindowStart = now;
      this.msgCountInWindow = 0;
    }
    this.msgCountInWindow += 1;
    if (this.msgCountInWindow > MAX_WS_MESSAGES_PER_WINDOW) {
      this.#protocolError(1008, 'Message rate limit exceeded');
      return false;
    }
    return true;
  }

  #sendFrame(opcode, payload) {
    const len = payload.length;
    let header;
    if (len < 126) {
      header = Buffer.alloc(2);
      header[0] = 0x80 | opcode;
      header[1] = len;
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    this.socket.write(Buffer.concat([header, payload]));
  }

  #handleData(chunk) {
    if (this.closed) return;
    const maxBufferBytes = Math.max(this.maxMessageBytes, this.maxBinaryBytes) + 64;
    if (this.buffer.length + chunk.length > maxBufferBytes) {
      this.#protocolError(1009, 'Frame buffer exceeded maximum size');
      return;
    }
    this.buffer = Buffer.concat([this.buffer, chunk]);

    while (this.buffer.length >= 2 && !this.closed) {
      const firstByte = this.buffer[0];
      const secondByte = this.buffer[1];
      const fin = (firstByte & 0x80) !== 0;
      const rsv = firstByte & 0x70;
      const opcode = firstByte & 0x0f;
      const masked = (secondByte & 0x80) !== 0;
      let payloadLen = secondByte & 0x7f;
      let offset = 2;

      if (rsv !== 0) {
        this.#protocolError(1002, 'RSV bits must be 0');
        return;
      }
      if (!masked) {
        this.#protocolError(1002, 'Client frames must be masked');
        return;
      }

      const isControl = (opcode & 0x08) !== 0;
      if (isControl) {
        if (!fin || payloadLen > 125) {
          this.#protocolError(1002, 'Invalid control frame');
          return;
        }
        if (opcode !== 0x8 && opcode !== 0x9 && opcode !== 0xa) {
          this.#protocolError(1002, 'Unsupported control opcode');
          return;
        }
      } else if (opcode !== 0x0 && opcode !== 0x1 && opcode !== 0x2) {
        this.#protocolError(1002, 'Unsupported data opcode');
        return;
      }

      const effectiveOp = opcode === 0x0 ? this.fragmentOpcode : opcode;
      const frameLimit = effectiveOp === 0x2 ? this.maxBinaryBytes : this.maxMessageBytes;

      if (payloadLen === 126) {
        if (this.buffer.length < 4) return;
        payloadLen = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.buffer.length < 10) return;
        const bigLen = this.buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(frameLimit)) {
          this.#protocolError(1009, 'Frame too large');
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > frameLimit) {
        this.#protocolError(1009, 'Frame too large');
        return;
      }

      const maskBytes = 4;
      if (this.buffer.length < offset + maskBytes + payloadLen) return;

      const mask = this.buffer.subarray(offset, offset + 4);
      const rawPayload = this.buffer.subarray(offset + 4, offset + 4 + payloadLen);
      const payload = Buffer.allocUnsafe(payloadLen);
      for (let i = 0; i < payloadLen; i += 1) {
        payload[i] = rawPayload[i] ^ mask[i % 4];
      }

      this.buffer = this.buffer.subarray(offset + 4 + payloadLen);

      if (opcode === 0x8) {
        this.receivedCloseFrame = true;
        this.close(1000);
        return;
      }
      if (opcode === 0x9) {
        this.#sendFrame(0xa, payload);
        continue;
      }
      if (opcode === 0xa) {
        continue;
      }

      if (opcode === 0x0) {
        if (this.fragmentOpcode === null) {
          this.#protocolError(1002, 'Unexpected continuation frame');
          return;
        }
        const fragLimit = this.fragmentOpcode === 0x2 ? this.maxBinaryBytes : this.maxMessageBytes;
        if (this.fragmentBytes + payload.length > fragLimit) {
          this.#protocolError(1009, 'Fragmented message too large');
          return;
        }
        this.fragments.push(payload);
        this.fragmentBytes += payload.length;
        if (fin) {
          const full = Buffer.concat(this.fragments);
          const op = this.fragmentOpcode;
          this.fragmentOpcode = null;
          this.fragments = [];
          this.fragmentBytes = 0;
          if (op === 0x1) {
            if (!this.#checkMessageRate()) return;
            this.onMessage(full.toString('utf8'));
          } else if (op === 0x2 && this.onBinary) {
            this.onBinary(full);
          }
        }
      } else if (!fin) {
        if (this.fragmentOpcode !== null) {
          this.#protocolError(1002, 'Cannot start new fragment before finishing previous');
          return;
        }
        this.fragmentOpcode = opcode;
        this.fragments = [payload];
        this.fragmentBytes = payload.length;
      } else if (opcode === 0x1) {
        if (this.fragmentOpcode !== null) {
          this.#protocolError(1002, 'Interleaved data frame during fragmentation');
          return;
        }
        if (!this.#checkMessageRate()) return;
        this.onMessage(payload.toString('utf8'));
      } else if (opcode === 0x2) {
        if (this.fragmentOpcode !== null) {
          this.#protocolError(1002, 'Interleaved data frame during fragmentation');
          return;
        }
        if (this.onBinary) {
          this.onBinary(payload);
        }
      }
    }
  }

  #handleClose() {
    this.closed = true;
    if (this.#cleanupDone) return;
    this.#cleanupDone = true;
    try {
      this.onClose();
    } catch {
      // Prevent uncaught exceptions during cleanup
    }
  }
}

export function detectActiveTunAdapter() {
  const ifaces = os.networkInterfaces();
  for (const [name, addrs] of Object.entries(ifaces)) {
    for (const addr of addrs || []) {
      if (addr.family !== 'IPv4' || addr.internal) continue;
      if (
        addr.address.startsWith('198.18.') ||
        /^(meta|clash|mihomo|sing-tun|wintun|utun)/i.test(name)
      ) {
        return { detected: true, name, address: addr.address };
      }
    }
  }
  return null;
}

function sanitizeTurnConfig(raw) {
  if (!raw || typeof raw !== 'object') return null;
  let urls;
  if (Array.isArray(raw.urls)) {
    const clean = raw.urls
      .map((u) => String(u || '').trim().slice(0, 160))
      .filter(Boolean)
      .slice(0, 8);
    if (clean.length === 0) return null;
    urls = clean.length === 1 ? clean[0] : clean;
  } else {
    const str = String(raw.urls || '').trim().slice(0, 1024);
    if (!str) return null;
    urls = str;
  }
  return {
    urls,
    username: String(raw.username || '').trim().slice(0, 256),
    credential: String(raw.credential || '').slice(0, 256),
  };
}

function httpsPostJsonDirect(targetUrl, headers, payloadStr, timeoutMs = 12000) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      targetUrl,
      {
        method: 'POST',
        headers: {
          ...headers,
          'Content-Length': Buffer.byteLength(payloadStr),
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode || 0,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error('请求超时'));
    });
    req.on('error', reject);
    req.write(payloadStr);
    req.end();
  });
}

function httpsPostJsonViaHttpProxy(proxyUrlStr, targetUrl, headers, payloadStr, timeoutMs = 12000) {
  return new Promise((resolve, reject) => {
    let proxyParsed;
    try {
      proxyParsed = new URL(proxyUrlStr);
    } catch {
      return reject(new Error('无效的代理地址'));
    }
    const proxyHost = proxyParsed.hostname;
    const proxyPort = Number(proxyParsed.port || 80);
    const targetHost = targetUrl.hostname;
    const targetPort = Number(targetUrl.port || 443);

    const sock = net.connect(proxyPort, proxyHost);
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      try {
        sock.destroy();
      } catch {
        // Ignore
      }
      reject(err);
    };
    const timer = setTimeout(() => fail(new Error('代理连接超时')), timeoutMs);

    sock.on('error', fail);
    sock.on('connect', () => {
      sock.write(
        `CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\nProxy-Connection: keep-alive\r\n\r\n`
      );
    });

    let buf = Buffer.alloc(0);
    const onProxyData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const sep = buf.indexOf('\r\n\r\n');
      if (sep === -1) return;
      sock.removeListener('data', onProxyData);
      const statusLine = buf.subarray(0, sep).toString('utf8').split('\r\n')[0] || '';
      if (!/^HTTP\/1\.[01]\s+200\b/.test(statusLine)) {
        clearTimeout(timer);
        return fail(new Error(`代理握手失败: ${statusLine}`));
      }

      const tlsSock = tls.connect({
        socket: sock,
        servername: targetHost,
      });
      const req = https.request(
        {
          host: targetHost,
          port: targetPort,
          path: targetUrl.pathname + targetUrl.search,
          method: 'POST',
          headers: {
            ...headers,
            Host: targetHost,
            'Content-Length': Buffer.byteLength(payloadStr),
          },
          createConnection: () => tlsSock,
          timeout: timeoutMs,
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            clearTimeout(timer);
            if (!settled) {
              settled = true;
              resolve({
                status: res.statusCode || 0,
                body: Buffer.concat(chunks).toString('utf8'),
              });
            }
          });
        }
      );
      req.on('error', (err) => {
        clearTimeout(timer);
        fail(err);
      });
      req.write(payloadStr);
      req.end();
    };
    sock.on('data', onProxyData);
  });
}

export async function fetchCloudflareTurnCredentials({ keyId, apiToken, ttl = 86400 }) {
  const cleanKey = String(keyId || '').trim();
  const cleanToken = String(apiToken || '').trim();
  if (!cleanKey || !cleanToken) {
    throw new Error('请填写完整的 Cloudflare TURN Key ID 和 API Token');
  }

  const targetUrl = new URL(
    `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(cleanKey)}/credentials/generate-ice-servers`
  );
  const headers = {
    Authorization: `Bearer ${cleanToken}`,
    'Content-Type': 'application/json',
  };
  const payloadStr = JSON.stringify({ ttl: Math.max(300, Math.min(86400, Number(ttl) || 86400)) });

  let resp;
  const sysProxy = await detectWindowsSystemProxy();
  if (sysProxy) {
    try {
      resp = await httpsPostJsonViaHttpProxy(sysProxy, targetUrl, headers, payloadStr);
    } catch {
      resp = await httpsPostJsonDirect(targetUrl, headers, payloadStr);
    }
  } else {
    resp = await httpsPostJsonDirect(targetUrl, headers, payloadStr);
  }

  let parsed = null;
  try {
    parsed = JSON.parse(resp.body);
  } catch {
    throw new Error(`Cloudflare 返回非 JSON 响应 (HTTP ${resp.status})`);
  }

  if (resp.status < 200 || resp.status >= 300) {
    const errMsg = parsed?.error || parsed?.errors?.[0]?.message || `HTTP ${resp.status}`;
    throw new Error(`Cloudflare 拒绝请求: ${errMsg}`);
  }

  const iceRaw = parsed?.iceServers;
  const list = Array.isArray(iceRaw) ? iceRaw : iceRaw ? [iceRaw] : [];
  const turnEntry = list.find((item) => {
    const u = Array.isArray(item?.urls) ? item.urls.join(',') : String(item?.urls || '');
    return /\bturns?:/i.test(u);
  });

  if (!turnEntry || !turnEntry.username || !turnEntry.credential) {
    throw new Error('Cloudflare 未返回有效的 TURN 凭证');
  }

  const allUrls = Array.isArray(turnEntry.urls) ? turnEntry.urls : [String(turnEntry.urls)];
  // Keep turn/turns URLs prioritizing 443/80/3478
  const turnUrls = allUrls.filter((u) => /^turns?:/i.test(String(u)));
  return {
    turnConfig: sanitizeTurnConfig({
      urls: turnUrls.length > 0 ? turnUrls : allUrls,
      username: turnEntry.username,
      credential: turnEntry.credential,
    }),
    expiresInSec: Number(ttl) || 86400,
  };
}

async function resolveBinary(names, extraPaths = []) {
  for (const p of extraPaths) {
    if (p && fs.existsSync(p)) return p;
  }
  for (const name of names) {
    try {
      const cmd = process.platform === 'win32' ? 'where.exe' : 'which';
      const { stdout } = await execFileAsync(cmd, [name], { timeout: 2500, windowsHide: true });
      const firstLine = stdout.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
      if (firstLine && fs.existsSync(firstLine)) return firstLine;
    } catch {
      // Try next
    }
  }
  return null;
}

export async function detectTunnelCapabilities() {
  const localAppData = process.env.LOCALAPPDATA || '';
  const cloudflared = await resolveBinary(
    ['cloudflared', 'cloudflared.exe'],
    [
      path.join(__dirname, 'bin', 'cloudflared.exe'),
      localAppData ? path.join(localAppData, 'Microsoft', 'WinGet', 'Links', 'cloudflared.exe') : '',
      'C:\\Program Files (x86)\\cloudflared\\cloudflared.exe',
      'C:\\Program Files\\cloudflared\\cloudflared.exe',
    ]
  );
  const ssh = await resolveBinary(
    ['ssh', 'ssh.exe'],
    ['C:\\Windows\\System32\\OpenSSH\\ssh.exe']
  );
  const cpolar = await resolveBinary(
    ['cpolar', 'cpolar.exe'],
    [
      path.join(__dirname, 'bin', 'cpolar.exe'),
      path.join(__dirname, 'bin', 'cpolar'),
      'C:\\Program Files\\cpolar\\cpolar.exe',
      'C:\\Program Files (x86)\\cpolar\\cpolar.exe',
      localAppData ? path.join(localAppData, 'Programs', 'cpolar', 'cpolar.exe') : '',
    ]
  );
  return {
    cloudflared: Boolean(cloudflared),
    cloudflaredPath: cloudflared,
    ssh: Boolean(ssh),
    sshPath: ssh,
    cpolar: Boolean(cpolar),
    cpolarPath: cpolar,
  };
}

export function extractTunnelUrl(text, provider) {
  const clean = String(text || '').replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '');
  if (provider === 'cloudflared') {
    const m = clean.match(/https:\/\/[a-zA-Z0-9-]+\.trycloudflare\.com/);
    return m ? m[0] : null;
  }
  if (provider === 'cpolar') {
    const m = clean.match(/https:\/\/[a-zA-Z0-9.-]+\.(?:cpolar\.top|cpolar\.cn|cpolar\.io)/);
    return m ? m[0] : null;
  }
  if (provider === 'pinggy') {
    const m = clean.match(
      /https:\/\/(?!dashboard\.|www\.|docs\.|api\.|app\.|status\.)[a-zA-Z0-9.-]+\.(?:pinggy-free\.link|pinggy\.link|pinggy\.net|pinggy\.online|pinggy\.io)/
    );
    return m ? m[0] : null;
  }
  if (provider === 'serveo') {
    const m = clean.match(/https:\/\/[a-zA-Z0-9.-]+\.(?:serveo\.net|serveousercontent\.com)/);
    return m ? m[0] : null;
  }
  if (provider === 'localhost.run') {
    const m = clean.match(
      /https:\/\/(?!admin\.|www\.|docs\.|api\.|status\.)[a-zA-Z0-9.-]+\.(?:lhr\.life|lhr\.rocks|localhost\.run)/
    );
    return m ? m[0] : null;
  }
  return null;
}

const LOCAL_CONFIG_PATH = path.join(__dirname, '.synccast-local.json');

function readLocalConfig() {
  try {
    if (!fs.existsSync(LOCAL_CONFIG_PATH)) return {};
    const parsed = JSON.parse(fs.readFileSync(LOCAL_CONFIG_PATH, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return {};
    return {
      cfTurnKeyId: typeof parsed.cfTurnKeyId === 'string' ? parsed.cfTurnKeyId.trim() : '',
      cfTurnApiToken: typeof parsed.cfTurnApiToken === 'string' ? parsed.cfTurnApiToken.trim() : '',
      cpolarToken: typeof parsed.cpolarToken === 'string' ? parsed.cpolarToken.trim() : '',
      customTurnUrls: typeof parsed.customTurnUrls === 'string' ? parsed.customTurnUrls.trim() : '',
      customTurnUser: typeof parsed.customTurnUser === 'string' ? parsed.customTurnUser.trim() : '',
      customTurnCred: typeof parsed.customTurnCred === 'string' ? parsed.customTurnCred : '',
      cloudWebUrl: typeof parsed.cloudWebUrl === 'string' ? parsed.cloudWebUrl.trim() : '',
      signalingMode: parsed.signalingMode === 'cloud' || parsed.signalingMode === 'local' ? parsed.signalingMode : '',
    };
  } catch {
    return {};
  }
}

function writeLocalConfig(patch) {
  const prev = readLocalConfig();
  const next = { ...prev };
  const allowed = [
    'cfTurnKeyId',
    'cfTurnApiToken',
    'cpolarToken',
    'customTurnUrls',
    'customTurnUser',
    'customTurnCred',
    'cloudWebUrl',
    'signalingMode',
  ];
  for (const key of allowed) {
    if (patch && Object.prototype.hasOwnProperty.call(patch, key)) {
      const val = patch[key];
      next[key] = typeof val === 'string' ? (key === 'customTurnCred' ? val : val.trim()) : '';
    }
  }
  const tmpPath = `${LOCAL_CONFIG_PATH}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(next, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmpPath, LOCAL_CONFIG_PATH);
  return next;
}

function hasExistingCpolarConfig() {
  const home = os.homedir();
  if (!home) return false;
  const candidates = [
    path.join(home, '.cpolar', 'cpolar.yml'),
    path.join(home, '.cpolar', 'cpolar.yaml'),
  ];
  return candidates.some((p) => {
    try {
      return fs.existsSync(p) && fs.readFileSync(p, 'utf8').includes('authtoken');
    } catch {
      return false;
    }
  });
}

async function ensureTunnelSshKey(sshPath) {
  const keyDir = path.join(__dirname, '.certs');
  const keyPath = path.join(keyDir, 'tunnel_ed25519');
  if (fs.existsSync(keyPath)) {
    return keyPath;
  }
  try {
    fs.mkdirSync(keyDir, { recursive: true });
    const siblingName = process.platform === 'win32' ? 'ssh-keygen.exe' : 'ssh-keygen';
    const siblingPath = sshPath ? path.join(path.dirname(sshPath), siblingName) : '';
    const keygenBin =
      (siblingPath && fs.existsSync(siblingPath) ? siblingPath : null)
      || (await resolveBinary(['ssh-keygen', 'ssh-keygen.exe'], ['C:\\Windows\\System32\\OpenSSH\\ssh-keygen.exe']));
    if (!keygenBin) return null;
    await execFileAsync(keygenBin, ['-t', 'ed25519', '-N', '', '-f', keyPath, '-q'], {
      timeout: 6000,
      windowsHide: true,
    });
    if (process.platform !== 'win32' && fs.existsSync(keyPath)) {
      fs.chmodSync(keyPath, 0o600);
    }
    return fs.existsSync(keyPath) ? keyPath : null;
  } catch {
    return null;
  }
}

export function formatFriendlyTunnelError(provider, rawDetail) {
  const detail = String(rawDetail || '').trim();
  const lower = detail.toLowerCase();
  if (lower.includes('status 429') || lower.includes('too many requests')) {
    return '当前网络（如学校/公司共用出口）触发了 Cloudflare 临时限流 (429)，建议改用「智能自动选路」或国内 cpolar 隧道';
  }
  if (lower.includes('permission denied')) {
    return `${provider} 握手被拒绝（Permission denied），建议改用「智能自动选路」或切换其他穿透通道`;
  }
  if (lower.includes('timed out') || lower.includes('connection reset') || lower.includes('unreachable')) {
    return `${provider} 连接超时或被当前网络防火墙拦截，建议换用 443 端口隧道或国内 cpolar`;
  }
  return detail || `${provider} 穿透启动失败`;
}

export function parseWindowsProxyServer(raw) {
  const str = String(raw || '').trim();
  if (!str) return null;
  if (str.includes('=')) {
    const map = {};
    for (const part of str.split(';')) {
      const idx = part.indexOf('=');
      if (idx > 0) {
        map[part.slice(0, idx).trim().toLowerCase()] = part.slice(idx + 1).trim();
      }
    }
    const picked = map.https || map.http;
    if (!picked) return null;
    return /^https?:\/\//i.test(picked) ? picked : `http://${picked}`;
  }
  return /^https?:\/\//i.test(str) ? str : `http://${str}`;
}

async function detectWindowsSystemProxy() {
  if (process.env.HTTPS_PROXY || process.env.https_proxy) {
    return process.env.HTTPS_PROXY || process.env.https_proxy;
  }
  if (process.platform !== 'win32') return null;
  try {
    const { stdout } = await execFileAsync(
      'reg',
      [
        'query',
        'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
        '/v',
        'ProxyEnable',
      ],
      { timeout: 2000, windowsHide: true }
    );
    if (!/ProxyEnable\s+REG_DWORD\s+0x1/i.test(stdout)) return null;
    const srvRes = await execFileAsync(
      'reg',
      [
        'query',
        'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
        '/v',
        'ProxyServer',
      ],
      { timeout: 2000, windowsHide: true }
    );
    const match = srvRes.stdout.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/i);
    return match ? parseWindowsProxyServer(match[1]) : null;
  } catch {
    return null;
  }
}

function summarizeTunnelLog(logs) {
  const clean = String(logs || '')
    .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('Warning: Permanently added'));
  if (!clean.length) return '';
  return clean.slice(-2).join(' | ').slice(0, 180);
}

function createTunnelController(getLocalPort, getProtocol) {
  let active = null; // { provider, proc, publicUrl, status, error, logs }
  let lastError = null;
  let inFlightStart = null;

  function getStatus() {
    if (!active) {
      return {
        active: false,
        provider: null,
        status: lastError ? 'error' : 'idle',
        publicUrl: null,
        error: lastError,
      };
    }
    return {
      active: active.status === 'running' || active.status === 'starting',
      provider: active.provider,
      status: active.status,
      publicUrl: active.publicUrl,
      error: active.error,
    };
  }

  async function stop({ preserveError = false } = {}) {
    if (!preserveError) lastError = null;
    if (!active) return getStatus();
    const proc = active.proc;
    active = null;
    if (proc && !proc.killed) {
      try {
        proc.kill();
      } catch {
        // Ignore
      }
    }
    return getStatus();
  }

  async function start(provider = 'auto', startOptions = {}) {
    if (inFlightStart) return inFlightStart;
    inFlightStart =
      provider === 'auto'
        ? startAuto(startOptions)
        : startSingle(provider, startOptions, 22000);
    try {
      return await inFlightStart;
    } finally {
      inFlightStart = null;
    }
  }

  async function startAuto(startOptions = {}) {
    lastError = null;
    await stop();
    const caps = await detectTunnelCapabilities();
    const localCfg = readLocalConfig();
    const effectiveCpolarToken = String(startOptions?.authToken || localCfg.cpolarToken || '').trim();

    const candidates = [];
    if (caps.cpolarPath && (effectiveCpolarToken || hasExistingCpolarConfig())) {
      candidates.push('cpolar');
    }
    if (caps.sshPath) {
      candidates.push('pinggy');
    }
    if (caps.cloudflaredPath) {
      candidates.push('cloudflared');
    }
    if (caps.sshPath) {
      candidates.push('localhost.run');
    }

    if (candidates.length === 0) {
      lastError = '未检测到可用的公网穿透工具（需要系统自带 ssh，或安装 cloudflared / cpolar）';
      return getStatus();
    }

    const failures = [];
    for (const candidate of candidates) {
      const result = await startSingle(
        candidate,
        {
          ...startOptions,
          authToken: candidate === 'cpolar' ? effectiveCpolarToken : '',
        },
        15000
      );
      if (result.active && result.publicUrl) {
        return { ...result, autoMode: true, triedProviders: [...failures.map((f) => f.provider), candidate] };
      }
      failures.push({ provider: candidate, error: result.error || '连接失败' });
    }

    const summary = failures.map((f) => `${f.provider}: ${f.error}`).join('；');
    lastError = `自动尝试了 ${candidates.join(' → ')} 均未连通（当前学校/公司防火墙可能拦截了海外免费隧道，建议安装国内免梯子 cpolar）。详情：${summary}`.slice(0, 320);
    return { ...getStatus(), autoMode: true, triedProviders: candidates };
  }

  async function startSingle(provider = 'cloudflared', startOptions = {}, timeoutMs = 22000) {
    lastError = null;
    await stop();
    const caps = await detectTunnelCapabilities();
    const localPort = getLocalPort();
    const proto = getProtocol();

    if (proto === 'https') {
      lastError = '隧道工具需以 HTTP 本地模式启动后再自动转为公网 HTTPS';
      return getStatus();
    }

    let cmd;
    let args;
    const knownHostsFile = process.platform === 'win32' ? 'NUL' : '/dev/null';
    const needsSshKey = provider === 'pinggy' || provider === 'serveo' || provider === 'localhost.run';
    const sshKeyPath = needsSshKey && caps.sshPath ? await ensureTunnelSshKey(caps.sshPath) : null;
    const sshKeyArgs = sshKeyPath ? ['-i', sshKeyPath, '-o', 'IdentitiesOnly=yes'] : [];

    if (provider === 'cloudflared') {
      if (!caps.cloudflaredPath) {
        lastError =
          '本机尚未安装 cloudflared，请双击项目目录下的「安装Cloudflare穿透工具.bat」安装，或切换其他隧道模式';
        return getStatus();
      }
      cmd = caps.cloudflaredPath;
      args = [
        'tunnel',
        '--protocol',
        'http2',
        '--url',
        `http://127.0.0.1:${localPort}`,
        '--no-autoupdate',
      ];
    } else if (provider === 'pinggy') {
      if (!caps.sshPath) {
        lastError = '未找到系统 OpenSSH (ssh.exe)';
        return getStatus();
      }
      cmd = caps.sshPath;
      args = [
        '-p', '443',
        ...sshKeyArgs,
        '-o', 'StrictHostKeyChecking=no',
        '-o', `UserKnownHostsFile=${knownHostsFile}`,
        '-o', 'BatchMode=yes',
        '-o', 'ConnectTimeout=10',
        '-o', 'ExitOnForwardFailure=yes',
        '-o', 'ServerAliveInterval=30',
        '-T',
        '-R', `0:127.0.0.1:${localPort}`,
        'free@a.pinggy.io',
      ];
    } else if (provider === 'serveo') {
      if (!caps.sshPath) {
        lastError = '未找到系统 OpenSSH (ssh.exe)';
        return getStatus();
      }
      cmd = caps.sshPath;
      args = [
        ...sshKeyArgs,
        '-o', 'StrictHostKeyChecking=no',
        '-o', `UserKnownHostsFile=${knownHostsFile}`,
        '-o', 'BatchMode=yes',
        '-o', 'ConnectTimeout=10',
        '-o', 'ExitOnForwardFailure=yes',
        '-o', 'ServerAliveInterval=30',
        '-T',
        '-R', `80:127.0.0.1:${localPort}`,
        'serveo.net',
      ];
    } else if (provider === 'localhost.run') {
      if (!caps.sshPath) {
        lastError = '未找到系统 OpenSSH (ssh.exe)';
        return getStatus();
      }
      cmd = caps.sshPath;
      args = [
        ...sshKeyArgs,
        '-o', 'StrictHostKeyChecking=no',
        '-o', `UserKnownHostsFile=${knownHostsFile}`,
        '-o', 'BatchMode=yes',
        '-o', 'ConnectTimeout=10',
        '-o', 'ExitOnForwardFailure=yes',
        '-o', 'ServerAliveInterval=30',
        '-T',
        '-R', `80:127.0.0.1:${localPort}`,
        'nokey@localhost.run',
      ];
    } else if (provider === 'cpolar') {
      if (!caps.cpolarPath) {
        lastError =
          '未检测到 cpolar 客户端：请先前往 cpolar.com 安装客户端（或将 cpolar.exe 放入项目 bin 目录），再回来点击开启';
        return getStatus();
      }
      const rawToken = String(startOptions?.authToken || '').trim();
      if (rawToken) {
        if (/\s/.test(rawToken) || rawToken.length > 256) {
          lastError = 'cpolar Authtoken 格式无效，请检查是否粘贴了多余空格或换行';
          return getStatus();
        }
        try {
          await execFileAsync(caps.cpolarPath, ['authtoken', rawToken], {
            timeout: 8000,
            windowsHide: true,
          });
        } catch (err) {
          lastError = `写入 cpolar Authtoken 失败: ${err.message}`;
          return getStatus();
        }
      }
      cmd = caps.cpolarPath;
      args = ['http', String(localPort), '-log=stdout'];
    } else {
      lastError = `不支持的穿透模式: ${provider}`;
      return getStatus();
    }

    let spawnEnv = process.env;
    const sysProxy = await detectWindowsSystemProxy();
    if (provider === 'cloudflared') {
      if (sysProxy) {
        spawnEnv = {
          ...process.env,
          HTTPS_PROXY: sysProxy,
          HTTP_PROXY: sysProxy,
          NO_PROXY: '127.0.0.1,localhost,::1',
          no_proxy: '127.0.0.1,localhost,::1',
        };
      }
    } else if (sysProxy && (provider === 'pinggy' || provider === 'serveo' || provider === 'localhost.run')) {
      try {
        const pUrl = new URL(sysProxy);
        const pHost = pUrl.hostname;
        const pPort = pUrl.port || (pUrl.protocol === 'https:' ? '443' : '80');
        const bridgeScript = path.join(__dirname, 'proxy-connect.mjs');
        if (pHost && pPort && fs.existsSync(bridgeScript)) {
          const proxyCmd = `"${process.execPath.replace(/\\/g, '/')}" "${bridgeScript.replace(/\\/g, '/')}" ${pHost} ${pPort} %h %p`;
          args.unshift('-o', `ProxyCommand=${proxyCmd}`);
        }
      } catch {
        // Ignore malformed system proxy URL
      }
    }

    const proc = spawn(cmd, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: spawnEnv,
    });
    active = {
      provider,
      proc,
      publicUrl: null,
      status: 'starting',
      error: null,
      logs: '',
    };

    return new Promise((resolve) => {
      let settled = false;
      let regGraceTimer = null;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (regGraceTimer) {
          clearTimeout(regGraceTimer);
          regGraceTimer = null;
        }
        resolve(getStatus());
      };

      const timer = setTimeout(() => {
        if (active && !active.publicUrl) {
          const hint = summarizeTunnelLog(active.logs);
          lastError = formatFriendlyTunnelError(
            provider,
            hint
              ? `穿透超时 (${provider}): ${hint}`
              : `穿透连接超时 (${provider})，请换用其他隧道或国内 cpolar`
          );
          stop({ preserveError: true }).finally(finish);
        } else {
          if (active && active.publicUrl) {
            active.status = 'running';
          }
          finish();
        }
      }, timeoutMs);

      const onOutput = (chunk) => {
        if (!active) return;
        const text = chunk.toString('utf8');
        active.logs = (active.logs + text).slice(-4000);
        const foundUrl = extractTunnelUrl(active.logs, provider);
        if (foundUrl && !active.publicUrl) {
          active.publicUrl = foundUrl;
          lastError = null;
          if (provider !== 'cloudflared') {
            active.status = 'running';
            finish();
            return;
          }
          regGraceTimer = setTimeout(() => {
            if (active && active.proc === proc && active.publicUrl) {
              active.status = 'running';
            }
            finish();
          }, 5000);
        }
        if (
          provider === 'cloudflared'
          && active.publicUrl
          && /Registered tunnel connection/i.test(active.logs)
        ) {
          active.status = 'running';
          finish();
        }
      };

      proc.stdout.on('data', onOutput);
      proc.stderr.on('data', onOutput);
      proc.on('error', (err) => {
        if (active && active.proc === proc) {
          lastError = `穿透启动失败: ${err.message}`;
          stop({ preserveError: true }).finally(finish);
        } else {
          finish();
        }
      });
      proc.on('exit', (code) => {
        if (active && active.proc === proc && !active.publicUrl) {
          const hint = summarizeTunnelLog(active.logs);
          lastError = formatFriendlyTunnelError(
            provider,
            hint
              ? `穿透退出 (code=${code ?? 'unknown'}): ${hint}`
              : `穿透进程退出 (code=${code ?? 'unknown'})`
          );
          stop({ preserveError: true }).finally(finish);
        } else if (active && active.proc === proc) {
          const hint = summarizeTunnelLog(active.logs);
          lastError = hint
            ? `公网穿透连接已意外断开: ${hint}`
            : '公网穿透连接已意外断开，请重新开启穿透';
          active = null;
          finish();
        }
      });
    });
  }

  return { getStatus, start, stop };
}

const PROXY_FORWARD_HEADERS = [
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-real-ip',
  'cf-connecting-ip',
  'cf-ray',
  'true-client-ip',
  'forwarded',
  'via',
];

function isLoopbackAddress(addr = '') {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function isLoopbackHostHeader(hostHeader = '', actualPort) {
  if (!hostHeader) return false;
  const lower = hostHeader.trim().toLowerCase();
  const allowed = new Set([
    'localhost',
    '127.0.0.1',
    '[::1]',
    `localhost:${actualPort}`,
    `127.0.0.1:${actualPort}`,
    `[::1]:${actualPort}`,
  ]);
  return allowed.has(lower);
}

function tokensEqual(a, b) {
  if (!a || !b || typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

export async function createSyncCastServer(options = {}) {
  const port = options.port ?? Number(process.env.PORT || 3980);
  const host = options.host ?? '0.0.0.0';
  const useHttps = Boolean(options.https);
  const displayProvider = options.displayProvider ?? queryHostDisplays;
  const qrProvider = options.qrProvider ?? generateQrSvg;
  const maxPasswordAttempts = options.maxPasswordAttempts ?? 5;
  const passwordWindowMs = options.passwordWindowMs ?? 60_000;
  const resumeGraceMs = options.resumeGraceMs ?? 30_000;
  const maxWsMessageBytes = options.maxWsMessageBytes ?? DEFAULT_MAX_WS_MESSAGE_BYTES;
  const tunnelAdminToken = crypto.randomBytes(32).toString('hex');

  const tunnelController =
    options.tunnelController ??
    createTunnelController(
      () => server.address()?.port ?? port,
      () => (useHttps ? 'https' : 'http')
    );

  const rooms = new Map();
  const clients = new Map(); // clientId -> { ws, role, roomId, name, remoteAddress, msgQueue, joinInFlight, replacedBy }
  const recoverableRooms = new Map(); // roomId -> { ...snapshot, timer }
  const recoverableViewers = new Map(); // resumeToken -> { viewerId, roomId, name, status, resumeToken, timer }
  const joinAttemptsByKey = new Map(); // key -> { count, resetAt }

  function isDirectLocalRequest(req) {
    const actualPort = server.address()?.port ?? port;
    if (!isLoopbackAddress(req.socket?.remoteAddress || '')) return false;
    if (!isLoopbackHostHeader(req.headers.host || '', actualPort)) return false;

    for (const h of PROXY_FORWARD_HEADERS) {
      if (req.headers[h] !== undefined) return false;
    }

    const secFetchSite = (req.headers['sec-fetch-site'] || '').toLowerCase();
    if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
      return false;
    }

    const origin = req.headers.origin;
    if (origin) {
      try {
        const originUrl = new URL(origin);
        if (!isLoopbackHostHeader(originUrl.host, actualPort)) return false;
      } catch {
        return false;
      }
    }
    return true;
  }

  function hasValidAdminToken(req) {
    const provided = String(req.headers['x-synccast-token'] || '');
    return tokensEqual(provided, tunnelAdminToken);
  }

  function safeSend(ws, msg) {
    if (ws && !ws.closed) {
      ws.sendJson(msg);
    }
  }

  function revokeRecoverableViewer(resumeToken) {
    if (!resumeToken) return;
    const entry = recoverableViewers.get(resumeToken);
    if (entry) {
      clearTimeout(entry.timer);
      recoverableViewers.delete(resumeToken);
    }
  }

  function revokeRecoverableRoom(roomId) {
    const entry = recoverableRooms.get(roomId);
    if (entry) {
      clearTimeout(entry.timer);
      recoverableRooms.delete(roomId);
    }
  }

  function isRateLimited(keys) {
    const now = Date.now();
    for (const key of keys) {
      const rec = joinAttemptsByKey.get(key);
      if (rec && rec.resetAt > now && rec.count >= maxPasswordAttempts) {
        return true;
      }
    }
    return false;
  }

  function recordJoinFailure(keys) {
    const now = Date.now();
    for (const key of keys) {
      const rec = joinAttemptsByKey.get(key);
      if (!rec || rec.resetAt <= now) {
        joinAttemptsByKey.set(key, { count: 1, resetAt: now + passwordWindowMs });
      } else {
        rec.count += 1;
      }
    }
  }

  function clearJoinFailures(keys) {
    for (const key of keys) {
      joinAttemptsByKey.delete(key);
    }
  }

  function broadcastVoicePeers(room) {
    const peers = [
      {
        peerId: room.hostId,
        name: room.hostName,
        role: 'host',
        micEnabled: Boolean(room.hostMicEnabled),
      },
    ];
    for (const [id, v] of room.viewers.entries()) {
      if (v.status === 'approved') {
        peers.push({
          peerId: id,
          name: v.name,
          role: 'viewer',
          micEnabled: Boolean(v.micEnabled),
        });
      }
    }
    const packet = { type: 'room:voice-peers', peers };
    safeSend(room.hostWs, packet);
    for (const v of room.viewers.values()) {
      if (v.status === 'approved') {
        safeSend(v.ws, packet);
      }
    }
  }

  function getApprovedVoicePeerWs(room, peerId) {
    if (!room || !peerId) return null;
    if (peerId === room.hostId) return room.hostWs;
    const viewer = room.viewers.get(peerId);
    if (viewer && viewer.status === 'approved') return viewer.ws;
    return null;
  }

  function broadcastRoomRoster(room) {
    const viewers = [];
    for (const [id, v] of room.viewers.entries()) {
      viewers.push({
        viewerId: id,
        name: v.name,
        status: v.status,
        micEnabled: Boolean(v.micEnabled),
        joinedAt: v.joinedAt,
        stats: v.stats || null,
      });
    }
    safeSend(room.hostWs, {
      type: 'room:roster',
      roomId: room.roomId,
      locked: room.locked,
      requireApproval: room.requireApproval,
      viewers,
    });
    const approvedCount = viewers.filter((v) => v.status === 'approved').length;
    for (const v of room.viewers.values()) {
      if (v.status === 'approved') {
        safeSend(v.ws, {
          type: 'room:viewer-count',
          count: approvedCount,
        });
      }
    }
    broadcastVoicePeers(room);
  }

  function notifyHostRelaySubscribers(room, { needKeyFrame = false } = {}) {
    if (!room || !room.wsRelayViewers) return;
    const modes = new Set();
    let wantsAudio = false;
    for (const sub of room.wsRelayViewers.values()) {
      if (sub.mode) modes.add(sub.mode);
      if (sub.wantsAudio) wantsAudio = true;
    }
    safeSend(room.hostWs, {
      type: 'host:relay-subscribers',
      count: room.wsRelayViewers.size,
      modes: [...modes],
      wantsAudio,
      needKeyFrame: Boolean(needKeyFrame),
    });
  }

  function handleWsBinary(clientId, buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 2) return;
    const client = clients.get(clientId);
    if (!client || client.replacedBy || !client.roomId) return;
    const room = rooms.get(client.roomId);
    if (!room) return;

    const pktType = buf[0];
    // 0x01: WebCodecs video chunk, 0x02: JPEG/WebP frame, 0x03: System audio PCM chunk (Host -> relay subscribers)
    if (pktType === 0x01 || pktType === 0x02 || pktType === 0x03) {
      if (client.role !== 'host' || room.hostId !== clientId) return;
      if (!room.wsRelayViewers || room.wsRelayViewers.size === 0) return;

      const isKey = pktType === 0x01 ? (buf[1] & 0x01) !== 0 : false;
      const isH264 = pktType === 0x01 ? (buf[1] & 0x02) !== 0 : false;
      const targetCodecMode = isH264 ? 'webcodecs-h264' : 'webcodecs-vp8';

      for (const [viewerId, sub] of room.wsRelayViewers.entries()) {
        const viewer = room.viewers.get(viewerId);
        if (!viewer || viewer.status !== 'approved' || viewer.ws.closed) {
          room.wsRelayViewers.delete(viewerId);
          continue;
        }
        if (pktType === 0x01) {
          if (sub.mode !== targetCodecMode) continue;
          if (sub.waitingKeyFrame && !isKey) continue;
          const queuedBefore = viewer.ws.socket.writableLength || 0;
          const sent = viewer.ws.sendBinary(buf, { dropIfCongested: !isKey });
          if (sent) {
            if (isKey) sub.waitingKeyFrame = false;
            if (queuedBefore > WS_BINARY_CONGESTION_WARN_BYTES) {
              const now = Date.now();
              if (!room.lastRelayCongestionTs || now - room.lastRelayCongestionTs >= 1200) {
                room.lastRelayCongestionTs = now;
                safeSend(room.hostWs, { type: 'host:relay-congestion', level: 'congested' });
              }
            }
          } else {
            sub.waitingKeyFrame = true;
            const now = Date.now();
            if (!room.lastRelayCongestionTs || now - room.lastRelayCongestionTs >= 1000) {
              room.lastRelayCongestionTs = now;
              safeSend(room.hostWs, { type: 'host:relay-congestion', level: 'congested' });
            }
          }
        } else if (pktType === 0x02) {
          if (sub.mode !== 'jpeg' && !sub.waitingKeyFrame) continue;
          viewer.ws.sendBinary(buf, { dropIfCongested: true });
        } else if (pktType === 0x03) {
          if (!sub.wantsAudio) continue;
          viewer.ws.sendBinary(buf, { dropIfCongested: true });
        }
      }
      return;
    }

    // 0x04: Voice PCM relay chunk (any approved room participant -> other participants)
    if (pktType === 0x04) {
      if (!getApprovedVoicePeerWs(room, clientId)) return;
      if (clientId !== room.hostId && room.hostWs && !room.hostWs.closed) {
        room.hostWs.sendBinary(buf, { dropIfCongested: true });
      }
      for (const [vid, viewer] of room.viewers.entries()) {
        if (vid !== clientId && viewer.status === 'approved' && !viewer.ws.closed) {
          viewer.ws.sendBinary(buf, { dropIfCongested: true });
        }
      }
    }
  }

  function detachClientFromRoom(clientId, { reason = '房间已关闭', allowRecovery = false } = {}) {
    const client = clients.get(clientId);
    if (!client || !client.roomId) return;

    const roomId = client.roomId;
    const role = client.role;
    client.roomId = null;
    client.role = null;

    const room = rooms.get(roomId);
    if (!room) return;

    if (role === 'host' && room.hostId === clientId) {
      if (allowRecovery && resumeGraceMs > 0) {
        revokeRecoverableRoom(roomId);
        const timer = setTimeout(() => {
          recoverableRooms.delete(roomId);
        }, resumeGraceMs);
        timer.unref();
        recoverableRooms.set(roomId, {
          roomId: room.roomId,
          hostName: room.hostName,
          passwordHash: room.passwordHash,
          requireApproval: room.requireApproval,
          locked: room.locked,
          streamMeta: room.streamMeta,
          turnConfig: room.turnConfig,
          hostResumeToken: room.hostResumeToken,
          createdAt: room.createdAt,
          timer,
        });
      } else {
        revokeRecoverableRoom(roomId);
      }

      for (const v of room.viewers.values()) {
        safeSend(v.ws, {
          type: 'room:closed',
          reason,
        });
        const vClient = clients.get(v.viewerId);
        if (vClient) {
          vClient.roomId = null;
          vClient.role = null;
        }
        if (!allowRecovery) {
          revokeRecoverableViewer(v.resumeToken);
        }
      }
      rooms.delete(roomId);
    } else if (role === 'viewer') {
      const viewer = room.viewers.get(clientId);
      if (viewer) {
        room.viewers.delete(clientId);
        if (room.wsRelayViewers?.delete(clientId)) {
          notifyHostRelaySubscribers(room);
        }
        if (allowRecovery && resumeGraceMs > 0 && viewer.resumeToken) {
          revokeRecoverableViewer(viewer.resumeToken);
          const timer = setTimeout(() => {
            recoverableViewers.delete(viewer.resumeToken);
          }, resumeGraceMs);
          timer.unref();
          recoverableViewers.set(viewer.resumeToken, {
            viewerId: viewer.viewerId,
            roomId,
            name: viewer.name,
            status: viewer.status,
            resumeToken: viewer.resumeToken,
            timer,
          });
        } else {
          revokeRecoverableViewer(viewer.resumeToken);
        }

        safeSend(room.hostWs, {
          type: 'host:viewer-left',
          viewerId: clientId,
          name: client.name,
        });
        broadcastRoomRoster(room);
      }
    }
  }

  function cleanupClient(clientId) {
    const client = clients.get(clientId);
    if (!client) return;

    if (!client.replacedBy) {
      detachClientFromRoom(clientId, {
        reason: '发起者已结束投屏并关闭房间',
        allowRecovery: true,
      });
    }
    clients.delete(clientId);
  }

  async function handleWsMessage(clientId, raw) {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    const client = clients.get(clientId);
    if (!client || client.replacedBy || !msg || typeof msg.type !== 'string') return;

    switch (msg.type) {
      case 'host:create': {
        detachClientFromRoom(clientId, { reason: '发起者重新创建了房间', allowRecovery: false });
        const roomId = generateRoomCode(rooms);
        const hostName = String(msg.name || '发起者').slice(0, 32);
        const passwordHash = await hashPassword(msg.password ? String(msg.password) : '');
        if (clients.get(clientId) !== client || client.ws.closed || client.replacedBy) return;

        const hostResumeToken = crypto.randomBytes(24).toString('hex');
        const room = {
          roomId,
          hostId: clientId,
          hostName,
          hostWs: client.ws,
          hostMicEnabled: false,
          hostResumeToken,
          passwordHash,
          requireApproval: Boolean(msg.requireApproval),
          locked: false,
          streamMeta: msg.streamMeta || {},
          turnConfig: sanitizeTurnConfig(msg.turnConfig),
          viewers: new Map(),
          wsRelayViewers: new Map(),
          createdAt: Date.now(),
        };
        rooms.set(roomId, room);
        client.role = 'host';
        client.roomId = roomId;
        client.name = hostName;

        safeSend(client.ws, {
          type: 'room:created',
          roomId,
          hostId: clientId,
          resumeToken: hostResumeToken,
          hasPassword: Boolean(room.passwordHash),
          requireApproval: room.requireApproval,
          locked: room.locked,
        });
        broadcastVoicePeers(room);
        break;
      }

      case 'host:update-meta': {
        const room = rooms.get(client.roomId);
        if (!room || room.hostId !== clientId) return;
        room.streamMeta = { ...room.streamMeta, ...(msg.streamMeta || {}) };
        for (const v of room.viewers.values()) {
          if (v.status === 'approved') {
            safeSend(v.ws, {
              type: 'room:meta',
              hostName: room.hostName,
              streamMeta: room.streamMeta,
            });
          }
        }
        break;
      }

      case 'host:update-settings': {
        const room = rooms.get(client.roomId);
        if (!room || room.hostId !== clientId) return;
        if (typeof msg.locked === 'boolean') room.locked = msg.locked;
        if (typeof msg.requireApproval === 'boolean') room.requireApproval = msg.requireApproval;
        if (typeof msg.password === 'string') {
          const nextHash = await hashPassword(msg.password);
          if (rooms.get(room.roomId) !== room || room.hostId !== clientId) return;
          room.passwordHash = nextHash;
        }
        broadcastRoomRoster(room);
        break;
      }

      case 'host:approve': {
        const room = rooms.get(client.roomId);
        if (!room || room.hostId !== clientId) return;
        const viewer = room.viewers.get(msg.viewerId);
        if (!viewer || viewer.status === 'approved') return;
        viewer.status = 'approved';
        safeSend(viewer.ws, {
          type: 'viewer:approved',
          roomId: room.roomId,
          viewerId: viewer.viewerId,
          hostId: room.hostId,
          hostName: room.hostName,
          resumeToken: viewer.resumeToken,
          streamMeta: room.streamMeta,
          turnConfig: room.turnConfig || null,
        });
        safeSend(room.hostWs, {
          type: 'host:viewer-joined',
          viewerId: viewer.viewerId,
          name: viewer.name,
        });
        broadcastRoomRoster(room);
        break;
      }

      case 'host:reject':
      case 'host:kick': {
        const room = rooms.get(client.roomId);
        if (!room || room.hostId !== clientId) return;
        const viewer = room.viewers.get(msg.viewerId);
        if (!viewer) return;
        room.viewers.delete(msg.viewerId);
        if (room.wsRelayViewers?.delete(msg.viewerId)) {
          notifyHostRelaySubscribers(room);
        }
        revokeRecoverableViewer(viewer.resumeToken);
        const vClient = clients.get(msg.viewerId);
        if (vClient) {
          vClient.roomId = null;
          vClient.role = null;
        }
        safeSend(viewer.ws, {
          type: msg.type === 'host:reject' ? 'viewer:rejected' : 'viewer:kicked',
          reason:
            msg.reason ||
            (msg.type === 'host:reject' ? '发起者拒绝了加入请求' : '您已被发起者移出房间'),
        });
        broadcastRoomRoster(room);
        break;
      }

      case 'host:close': {
        const room = rooms.get(client.roomId);
        if (!room || room.hostId !== clientId) return;
        detachClientFromRoom(clientId, { reason: '发起者已结束投屏', allowRecovery: false });
        safeSend(client.ws, { type: 'room:closed', reason: '已关闭房间' });
        break;
      }

      case 'viewer:join': {
        if (client.joinInFlight) return;
        detachClientFromRoom(clientId, { reason: '成员切换房间', allowRecovery: false });

        const roomId = String(msg.roomId || '').trim().toUpperCase();
        if (!/^[A-Z0-9]{6,8}$/.test(roomId)) {
          safeSend(client.ws, {
            type: 'viewer:error',
            code: 'ROOM_NOT_FOUND',
            message: `房间口令格式无效，请检查后重试`,
          });
          return;
        }

        const attemptKeys = [`cid:${clientId}`, `ip:${client.remoteAddress || 'unknown'}`];
        if (isRateLimited(attemptKeys)) {
          safeSend(client.ws, {
            type: 'viewer:error',
            code: 'RATE_LIMITED',
            message: '密码尝试过于频繁，请稍后再试',
          });
          return;
        }

        const room = rooms.get(roomId);
        if (!room) {
          safeSend(client.ws, {
            type: 'viewer:error',
            code: 'ROOM_NOT_FOUND',
            message: `未找到房间 ${roomId}，请确认口令是否正确或投屏是否已开启`,
          });
          return;
        }
        if (room.locked) {
          safeSend(client.ws, {
            type: 'viewer:error',
            code: 'ROOM_LOCKED',
            message: '该投屏房间已被发起者锁定，暂不允许新成员加入',
          });
          return;
        }

        client.joinInFlight = true;
        let passwordValid = false;
        try {
          passwordValid = await verifyPassword(
            msg.password ? String(msg.password) : '',
            room.passwordHash
          );
        } finally {
          client.joinInFlight = false;
        }

        if (clients.get(clientId) !== client || client.ws.closed || client.replacedBy) return;
        if (rooms.get(roomId) !== room || room.locked) {
          safeSend(client.ws, {
            type: 'viewer:error',
            code: 'ROOM_LOCKED',
            message: '房间状态已变更或已关闭，请重试',
          });
          return;
        }

        if (!passwordValid) {
          recordJoinFailure(attemptKeys);
          safeSend(client.ws, {
            type: 'viewer:error',
            code: 'WRONG_PASSWORD',
            message: '房间密码不正确，请重新输入',
          });
          return;
        }
        clearJoinFailures(attemptKeys);

        const viewerName = String(msg.name || `观众-${clientId.slice(0, 4)}`).slice(0, 32);
        const resumeToken = crypto.randomBytes(24).toString('hex');
        client.role = 'viewer';
        client.roomId = roomId;
        client.name = viewerName;

        const status = room.requireApproval ? 'pending' : 'approved';
        const viewerEntry = {
          viewerId: clientId,
          name: viewerName,
          ws: client.ws,
          status,
          micEnabled: false,
          resumeToken,
          joinedAt: Date.now(),
          stats: null,
        };
        room.viewers.set(clientId, viewerEntry);

        if (status === 'pending') {
          safeSend(client.ws, {
            type: 'viewer:pending',
            roomId,
            viewerId: clientId,
            hostName: room.hostName,
            resumeToken,
          });
          safeSend(room.hostWs, {
            type: 'host:viewer-pending',
            viewerId: clientId,
            name: viewerName,
          });
        } else {
          safeSend(client.ws, {
            type: 'viewer:approved',
            roomId,
            viewerId: clientId,
            hostId: room.hostId,
            hostName: room.hostName,
            resumeToken,
            streamMeta: room.streamMeta,
            turnConfig: room.turnConfig || null,
          });
          safeSend(room.hostWs, {
            type: 'host:viewer-joined',
            viewerId: clientId,
            name: viewerName,
          });
        }
        broadcastRoomRoster(room);
        break;
      }

      case 'viewer:leave': {
        const room = rooms.get(client.roomId);
        if (!room || client.role !== 'viewer') return;
        detachClientFromRoom(clientId, { allowRecovery: false });
        break;
      }

      case 'ws:resume': {
        const role = msg.role;
        const roomId = String(msg.roomId || '').trim().toUpperCase();
        const providedToken = String(msg.resumeToken || '');

        if (role === 'host') {
          const liveRoom = rooms.get(roomId);
          if (liveRoom && tokensEqual(providedToken, liveRoom.hostResumeToken)) {
            const oldHostId = liveRoom.hostId;
            if (oldHostId !== clientId) {
              const oldClient = clients.get(oldHostId);
              if (oldClient) oldClient.replacedBy = clientId;
            }
            const nextToken = crypto.randomBytes(24).toString('hex');
            liveRoom.hostId = clientId;
            liveRoom.hostWs = client.ws;
            liveRoom.hostResumeToken = nextToken;
            client.role = 'host';
            client.roomId = roomId;
            client.name = liveRoom.hostName;

            safeSend(client.ws, {
              type: 'ws:resumed',
              role: 'host',
              roomId,
              hostId: clientId,
              resumeToken: nextToken,
              locked: liveRoom.locked,
              requireApproval: liveRoom.requireApproval,
            });
            for (const v of liveRoom.viewers.values()) {
              if (v.status === 'approved') {
                safeSend(v.ws, { type: 'room:host-resumed', hostId: clientId });
              }
            }
            broadcastRoomRoster(liveRoom);
            return;
          }

          const saved = recoverableRooms.get(roomId);
          if (saved && tokensEqual(providedToken, saved.hostResumeToken)) {
            revokeRecoverableRoom(roomId);
            const nextToken = crypto.randomBytes(24).toString('hex');
            const restored = {
              roomId: saved.roomId,
              hostId: clientId,
              hostName: saved.hostName,
              hostWs: client.ws,
              hostMicEnabled: false,
              hostResumeToken: nextToken,
              passwordHash: saved.passwordHash,
              requireApproval: saved.requireApproval,
              locked: saved.locked,
              streamMeta: saved.streamMeta,
              turnConfig: saved.turnConfig,
              viewers: new Map(),
              wsRelayViewers: new Map(),
              createdAt: saved.createdAt,
            };
            rooms.set(roomId, restored);
            client.role = 'host';
            client.roomId = roomId;
            client.name = restored.hostName;

            safeSend(client.ws, {
              type: 'ws:resumed',
              role: 'host',
              roomId,
              hostId: clientId,
              resumeToken: nextToken,
              locked: restored.locked,
              requireApproval: restored.requireApproval,
            });
            broadcastRoomRoster(restored);
            return;
          }

          safeSend(client.ws, {
            type: 'ws:resume-failed',
            reason: '发起会话已过期或房间已关闭',
          });
          return;
        }

        if (role === 'viewer') {
          const room = rooms.get(roomId);
          if (!room) {
            safeSend(client.ws, {
              type: 'ws:resume-failed',
              reason: '房间已关闭或会话已过期',
            });
            return;
          }

          // Case 1: Overlapping reconnect while old viewer entry is still in room.viewers
          let existingViewer = null;
          for (const v of room.viewers.values()) {
            if (tokensEqual(providedToken, v.resumeToken)) {
              existingViewer = v;
              break;
            }
          }
          if (existingViewer) {
            const oldId = existingViewer.viewerId;
            if (oldId !== clientId) {
              const oldClient = clients.get(oldId);
              if (oldClient) oldClient.replacedBy = clientId;
              room.viewers.delete(oldId);
            }
            const nextToken = crypto.randomBytes(24).toString('hex');
            const updated = {
              viewerId: clientId,
              name: existingViewer.name,
              ws: client.ws,
              status: existingViewer.status,
              resumeToken: nextToken,
              joinedAt: existingViewer.joinedAt,
              stats: existingViewer.stats,
            };
            room.viewers.set(clientId, updated);
            client.role = 'viewer';
            client.roomId = roomId;
            client.name = updated.name;

            safeSend(client.ws, {
              type: 'ws:resumed',
              role: 'viewer',
              roomId,
              viewerId: clientId,
              hostId: room.hostId,
              hostName: room.hostName,
              status: updated.status,
              resumeToken: nextToken,
              streamMeta: room.streamMeta,
              turnConfig: room.turnConfig || null,
            });
            if (updated.status === 'approved') {
              if (oldId !== clientId) {
                safeSend(room.hostWs, { type: 'host:viewer-left', viewerId: oldId, name: updated.name });
              }
              safeSend(room.hostWs, { type: 'host:viewer-joined', viewerId: clientId, name: updated.name });
            }
            broadcastRoomRoster(room);
            return;
          }

          // Case 2: Reconnect after brief socket drop
          const savedViewer = recoverableViewers.get(providedToken);
          if (savedViewer && savedViewer.roomId === roomId) {
            revokeRecoverableViewer(providedToken);
            const nextToken = crypto.randomBytes(24).toString('hex');
            const restoredViewer = {
              viewerId: clientId,
              name: savedViewer.name,
              ws: client.ws,
              status: savedViewer.status,
              resumeToken: nextToken,
              joinedAt: Date.now(),
              stats: null,
            };
            room.viewers.set(clientId, restoredViewer);
            client.role = 'viewer';
            client.roomId = roomId;
            client.name = restoredViewer.name;

            safeSend(client.ws, {
              type: 'ws:resumed',
              role: 'viewer',
              roomId,
              viewerId: clientId,
              hostId: room.hostId,
              hostName: room.hostName,
              status: restoredViewer.status,
              resumeToken: nextToken,
              streamMeta: room.streamMeta,
              turnConfig: room.turnConfig || null,
            });
            if (restoredViewer.status === 'approved') {
              safeSend(room.hostWs, {
                type: 'host:viewer-joined',
                viewerId: clientId,
                name: restoredViewer.name,
              });
            } else {
              safeSend(room.hostWs, {
                type: 'host:viewer-pending',
                viewerId: clientId,
                name: restoredViewer.name,
              });
            }
            broadcastRoomRoster(room);
            return;
          }

          safeSend(client.ws, {
            type: 'ws:resume-failed',
            reason: '观看会话已过期或被移除',
          });
        }
        break;
      }

      case 'signal': {
        const room = rooms.get(client.roomId);
        if (!room || !msg.targetId || !msg.data) return;
        if (client.role === 'host') {
          const viewer = room.viewers.get(msg.targetId);
          if (!viewer || viewer.status !== 'approved') return;
          safeSend(viewer.ws, {
            type: 'signal',
            fromId: clientId,
            data: msg.data,
          });
        } else if (client.role === 'viewer' && msg.targetId === room.hostId) {
          const viewer = room.viewers.get(clientId);
          if (!viewer || viewer.status !== 'approved') return;
          safeSend(room.hostWs, {
            type: 'signal',
            fromId: clientId,
            data: msg.data,
          });
        }
        break;
      }

      case 'voice:state': {
        const room = rooms.get(client.roomId);
        if (!room) return;
        const micEnabled = Boolean(msg.micEnabled);
        if (client.role === 'host' && room.hostId === clientId) {
          room.hostMicEnabled = micEnabled;
          broadcastVoicePeers(room);
        } else if (client.role === 'viewer') {
          const viewer = room.viewers.get(clientId);
          if (!viewer || viewer.status !== 'approved') return;
          viewer.micEnabled = micEnabled;
          broadcastVoicePeers(room);
        }
        break;
      }

      case 'voice:signal': {
        const room = rooms.get(client.roomId);
        if (!room || !msg.targetId || !msg.data) return;
        if (msg.targetId === clientId) return;
        if (!getApprovedVoicePeerWs(room, clientId)) return;
        const targetWs = getApprovedVoicePeerWs(room, msg.targetId);
        if (!targetWs) return;
        safeSend(targetWs, {
          type: 'voice:signal',
          fromId: clientId,
          data: msg.data,
        });
        break;
      }

      case 'relay:subscribe': {
        const room = rooms.get(client.roomId);
        if (!room || client.role !== 'viewer') return;
        const viewer = room.viewers.get(clientId);
        if (!viewer || viewer.status !== 'approved') return;
        const allowedModes = new Set(['webcodecs-h264', 'webcodecs-vp8', 'jpeg']);
        const mode = allowedModes.has(msg.mode) ? msg.mode : 'jpeg';
        if (!room.wsRelayViewers) room.wsRelayViewers = new Map();
        room.wsRelayViewers.set(clientId, {
          mode,
          wantsAudio: msg.wantsAudio !== false,
          waitingKeyFrame: mode !== 'jpeg',
        });
        notifyHostRelaySubscribers(room, { needKeyFrame: true });
        break;
      }

      case 'relay:unsubscribe': {
        const room = rooms.get(client.roomId);
        if (!room || client.role !== 'viewer') return;
        if (room.wsRelayViewers?.delete(clientId)) {
          notifyHostRelaySubscribers(room);
        }
        break;
      }

      case 'relay:keyframe': {
        const room = rooms.get(client.roomId);
        if (!room || client.role !== 'viewer') return;
        const sub = room.wsRelayViewers?.get(clientId);
        if (!sub) return;
        sub.waitingKeyFrame = true;
        safeSend(room.hostWs, { type: 'host:relay-keyframe' });
        break;
      }

      case 'relay:ping': {
        safeSend(client.ws, { type: 'relay:pong', ts: msg.ts });
        break;
      }

      case 'viewer:stats': {
        const room = rooms.get(client.roomId);
        if (!room || client.role !== 'viewer') return;
        const viewer = room.viewers.get(clientId);
        if (!viewer || viewer.status !== 'approved') return;
        viewer.stats = msg.stats || null;
        safeSend(room.hostWs, {
          type: 'host:viewer-stats',
          viewerId: clientId,
          stats: viewer.stats,
        });
        break;
      }

      case 'chat': {
        const room = rooms.get(client.roomId);
        if (!room) return;
        if (client.role === 'viewer') {
          const viewer = room.viewers.get(clientId);
          if (!viewer || viewer.status !== 'approved') return;
        }
        const text = String(msg.text || '').trim().slice(0, 500);
        if (!text) return;
        const chatPacket = {
          type: 'chat',
          fromId: clientId,
          name: client.name || '成员',
          role: client.role,
          text,
          ts: Date.now(),
        };
        safeSend(room.hostWs, chatPacket);
        for (const v of room.viewers.values()) {
          if (v.status === 'approved') safeSend(v.ws, chatPacket);
        }
        break;
      }
    }
  }

  async function requestHandler(req, res) {
    const rawPathOnly = String(req.url || '/').split('?')[0];
    let decodedRawPath = rawPathOnly;
    try {
      decodedRawPath = decodeURIComponent(rawPathOnly);
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad Request');
      return;
    }
    if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(decodedRawPath) || decodedRawPath.includes('\0')) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }

    const reqUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = reqUrl.pathname;

    if (pathname === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, rooms: rooms.size, clients: clients.size }));
      return;
    }

    if (pathname === '/api/displays') {
      const displayData = await displayProvider();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(displayData));
      return;
    }

    if (pathname === '/api/info') {
      const actualPort = server.address()?.port ?? port;
      const protocol = useHttps ? 'https' : 'http';
      const directLocal = isDirectLocalRequest(req);
      const tunnelStatus = tunnelController.getStatus();

      if (!directLocal) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            protocol,
            port: actualPort,
            isDirectLocal: false,
            tunnelAdminToken: null,
            hostname: null,
            localUrl: null,
            lanUrls: [],
            displays: [],
            displayDetectionSupported: false,
            tunnelCapabilities: null,
            tunnel: {
              active: Boolean(tunnelStatus.active),
              status: tunnelStatus.status,
              publicUrl: tunnelStatus.publicUrl || null,
            },
          })
        );
        return;
      }

      const lanAddrs = getLanAddresses();
      const lanUrls = lanAddrs.map((item) => ({
        name: item.name,
        ip: item.address,
        url: `${protocol}://${item.address}:${actualPort}`,
        priority: item.priority,
      }));
      const [displayData, tunnelCapabilities] = await Promise.all([
        displayProvider(),
        detectTunnelCapabilities(),
      ]);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          protocol,
          port: actualPort,
          isDirectLocal: true,
          tunnelAdminToken,
          hostname: os.hostname(),
          localUrl: `${protocol}://localhost:${actualPort}`,
          lanUrls,
          displays: displayData.displays || [],
          displayDetectionSupported: Boolean(displayData.supported),
          tunnelCapabilities,
          tunnel: tunnelStatus,
          tunWarning: detectActiveTunAdapter(),
        })
      );
      return;
    }

    if (pathname === '/api/local-config') {
      if (!isDirectLocalRequest(req) || !hasValidAdminToken(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            error: 'FORBIDDEN_LOCAL_CONFIG',
            message: '仅允许本机管理页面读写本地配置',
          })
        );
        return;
      }
      if (req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, config: readLocalConfig() }));
        return;
      }
      if (req.method === 'POST') {
        const chunks = [];
        let totalBytes = 0;
        for await (const chunk of req) {
          totalBytes += chunk.length;
          if (totalBytes > 8192) {
            res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ error: 'PAYLOAD_TOO_LARGE' }));
            return;
          }
          chunks.push(chunk);
        }
        let body = {};
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        } catch {
          body = {};
        }
        const saved = writeLocalConfig(body);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, config: saved }));
        return;
      }
      res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'METHOD_NOT_ALLOWED' }));
      return;
    }

    if (pathname === '/api/turn/cloudflare') {
      if (!isDirectLocalRequest(req) || !hasValidAdminToken(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            error: 'FORBIDDEN_TURN_CONTROL',
            message: '仅允许本机管理页面获取 TURN 凭证',
          })
        );
        return;
      }
      if (req.method !== 'POST') {
        res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'METHOD_NOT_ALLOWED' }));
        return;
      }
      const chunks = [];
      let totalBytes = 0;
      for await (const chunk of req) {
        totalBytes += chunk.length;
        if (totalBytes > 4096) {
          res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'PAYLOAD_TOO_LARGE' }));
          return;
        }
        chunks.push(chunk);
      }
      let body = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      } catch {
        body = {};
      }
      try {
        const result = await fetchCloudflareTurnCredentials({
          keyId: body.keyId,
          apiToken: body.apiToken,
          ttl: body.ttl || 86400,
        });
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, ...result }));
      } catch (err) {
        res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'CF_TURN_FAILED', message: err.message }));
      }
      return;
    }

    if (pathname.startsWith('/api/tunnel/')) {
      if (!isDirectLocalRequest(req) || !hasValidAdminToken(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            error: 'FORBIDDEN_TUNNEL_CONTROL',
            message: '仅允许本机管理页面控制公网穿透',
          })
        );
        return;
      }

      if (pathname === '/api/tunnel/status') {
        if (req.method !== 'GET') {
          res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'METHOD_NOT_ALLOWED' }));
          return;
        }
        const capabilities = await detectTunnelCapabilities();
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ...tunnelController.getStatus(), capabilities }));
        return;
      }

      if (pathname === '/api/tunnel/start') {
        if (req.method !== 'POST') {
          res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'METHOD_NOT_ALLOWED' }));
          return;
        }
        const chunks = [];
        let totalBytes = 0;
        let payloadTooLarge = false;
        for await (const chunk of req) {
          totalBytes += chunk.length;
          if (totalBytes > 4096) {
            payloadTooLarge = true;
            break;
          }
          chunks.push(chunk);
        }
        if (payloadTooLarge) {
          res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'PAYLOAD_TOO_LARGE' }));
          return;
        }
        let body = {};
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        } catch {
          body = {};
        }
        const status = await tunnelController.start(body.provider || 'auto', {
          authToken: body.authToken || '',
        });
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(status));
        return;
      }

      if (pathname === '/api/tunnel/stop') {
        if (req.method !== 'POST') {
          res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'METHOD_NOT_ALLOWED' }));
          return;
        }
        const status = await tunnelController.stop();
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(status));
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'NOT_FOUND' }));
      return;
    }

    if (pathname === '/api/qr') {
      const text = reqUrl.searchParams.get('text') || '';
      if (!text) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'MISSING_TEXT', message: 'Missing text parameter' }));
        return;
      }
      try {
        const svg = await qrProvider(text);
        res.writeHead(200, {
          'Content-Type': 'image/svg+xml; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(svg);
      } catch (err) {
        res.writeHead(503, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(JSON.stringify({ error: 'QR_UNAVAILABLE', message: err.message }));
      }
      return;
    }

    // Serve static files from public/
    const relPath = pathname === '/' ? '/index.html' : pathname;
    const resolved = path.resolve(PUBLIC_DIR, `.${relPath}`);
    const relativeToPublic = path.relative(PUBLIC_DIR, resolved);
    if (relativeToPublic.startsWith('..') || path.isAbsolute(relativeToPublic)) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }

    fs.readFile(resolved, (err, content) => {
      if (err) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }
      const ext = path.extname(resolved).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
        'Cache-Control': 'no-cache',
      });
      res.end(content);
    });
  }

  let server;
  if (useHttps) {
    const lanIps = getLanAddresses().map((a) => a.address);
    const creds = await ensureSelfSignedCert(path.join(__dirname, '.certs'), lanIps);
    server = https.createServer(creds, requestHandler);
  } else {
    server = http.createServer(requestHandler);
  }

  server.on('upgrade', (req, socket) => {
    const upgradeHeader = (req.headers.upgrade || '').toLowerCase();
    if (upgradeHeader !== 'websocket') {
      socket.destroy();
      return;
    }
    const key = req.headers['sec-websocket-key'];
    if (!key) {
      socket.destroy();
      return;
    }
    const accept = crypto
      .createHash('sha1')
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');

    socket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '',
        '',
      ].join('\r\n')
    );

    const ws = new WsConnection(
      socket,
      (raw) => {
        const c = clients.get(ws.id);
        if (!c) return;
        c.msgQueue = c.msgQueue
          .then(() => handleWsMessage(ws.id, raw))
          .catch(() => {});
      },
      () => cleanupClient(ws.id),
      {
        maxMessageBytes: maxWsMessageBytes,
        onBinary: (buf) => handleWsBinary(ws.id, buf),
      }
    );
    clients.set(ws.id, {
      ws,
      role: null,
      roomId: null,
      name: null,
      remoteAddress: req.socket?.remoteAddress || '',
      msgQueue: Promise.resolve(),
      joinInFlight: false,
      replacedBy: null,
    });
    safeSend(ws, { type: 'ws:welcome', clientId: ws.id });
  });

  const heartbeat = setInterval(() => {
    for (const c of clients.values()) {
      c.ws.ping();
    }
  }, 25000);
  heartbeat.unref();

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });

  return {
    server,
    rooms,
    clients,
    port: server.address().port,
    protocol: useHttps ? 'https' : 'http',
    close: async () => {
      clearInterval(heartbeat);
      for (const r of recoverableRooms.values()) clearTimeout(r.timer);
      for (const v of recoverableViewers.values()) clearTimeout(v.timer);
      recoverableRooms.clear();
      recoverableViewers.clear();
      await tunnelController.stop();
      for (const c of clients.values()) {
        c.ws.close(1001, 'Server shutting down');
        c.ws.socket.destroy();
      }
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isEntrypoint) {
  const args = process.argv.slice(2);
  const useHttps = args.includes('--https');
  const portArgIndex = args.indexOf('--port');
  const port = portArgIndex >= 0 ? Number(args[portArgIndex + 1]) : undefined;

  createSyncCastServer({ https: useHttps, port })
    .then(async (instance) => {
      const lan = getLanAddresses();
      const displays = await queryHostDisplays();
      console.log('');
      console.log('==================================================');
      console.log('  SyncCast 原生分辨率/帧率同步投屏服务已启动');
      console.log('==================================================');
      console.log(`  本机发起地址: ${instance.protocol}://localhost:${instance.port}`);
      for (const item of lan.slice(0, 3)) {
        console.log(
          `  局域网地址 (${item.name}): ${instance.protocol}://${item.address}:${instance.port}`
        );
      }
      if (displays.displays?.length) {
        for (const d of displays.displays) {
          console.log(
            `  检测到${d.label}: ${d.physicalWidth}x${d.physicalHeight} @ ${d.refreshRate}Hz (缩放 ${d.scalePercent}%)`
          );
        }
      }
      console.log('==================================================');
    })
    .catch((err) => {
      console.error('Failed to start SyncCast server:', err);
      process.exit(1);
    });
}
