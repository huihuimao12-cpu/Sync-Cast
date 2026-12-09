/**
 * Minimal zero-dependency HTTP CONNECT proxy bridge for OpenSSH ProxyCommand.
 * Usage: node proxy-connect.mjs <proxyHost> <proxyPort> <targetHost> <targetPort>
 */
import net from 'node:net';

const [, , proxyHost, proxyPortStr, targetHost, targetPortStr] = process.argv;
const proxyPort = Number(proxyPortStr);
const targetPort = Number(targetPortStr);

if (!proxyHost || !proxyPort || !targetHost || !targetPort) {
  process.stderr.write('Usage: node proxy-connect.mjs <proxyHost> <proxyPort> <targetHost> <targetPort>\n');
  process.exit(2);
}

const socket = net.connect(proxyPort, proxyHost, () => {
  socket.write(
    `CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\nProxy-Connection: keep-alive\r\n\r\n`
  );
});

let established = false;
let headerBuf = Buffer.alloc(0);

socket.on('data', (chunk) => {
  if (established) {
    process.stdout.write(chunk);
    return;
  }
  headerBuf = Buffer.concat([headerBuf, chunk]);
  const sepIdx = headerBuf.indexOf('\r\n\r\n');
  if (sepIdx === -1) {
    if (headerBuf.length > 16384) {
      process.stderr.write('Proxy response header too large\n');
      process.exit(1);
    }
    return;
  }
  const statusLine = headerBuf.subarray(0, sepIdx).toString('utf8').split('\r\n')[0] || '';
  if (!/^HTTP\/1\.[01]\s+200\b/.test(statusLine)) {
    process.stderr.write(`Proxy CONNECT failed: ${statusLine}\n`);
    process.exit(1);
  }
  established = true;
  const rest = headerBuf.subarray(sepIdx + 4);
  headerBuf = Buffer.alloc(0);
  if (rest.length > 0) {
    process.stdout.write(rest);
  }
  process.stdin.pipe(socket);
});

socket.on('end', () => process.exit(0));
socket.on('close', () => process.exit(0));
socket.on('error', (err) => {
  process.stderr.write(`Proxy socket error: ${err.message}\n`);
  process.exit(1);
});

process.stdin.on('end', () => socket.end());
process.stdin.on('error', () => socket.destroy());
