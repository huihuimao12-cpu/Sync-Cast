import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createSyncCastServer, getLanAddresses, queryHostDisplays } from './server.mjs';

function findDesktopBrowser() {
  let candidates = [];
  if (process.platform === 'win32') {
    candidates = [
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    ];
  } else if (process.platform === 'darwin') {
    candidates = [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    ];
  } else {
    candidates = [
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/bin/microsoft-edge',
    ];
  }
  for (const exe of candidates) {
    if (fs.existsSync(exe)) return exe;
  }
  return null;
}

function openBrowserWindow(localUrl) {
  const browserExe = findDesktopBrowser();
  try {
    if (browserExe) {
      const child = spawn(
        browserExe,
        [`--app=${localUrl}`, '--window-size=1280,840'],
        { detached: true, stdio: 'ignore' }
      );
      child.on('error', () => {});
      child.unref();
      return;
    }

    if (process.platform === 'win32') {
      const child = spawn('cmd', ['/c', 'start', '', localUrl], {
        detached: true,
        stdio: 'ignore',
      });
      child.on('error', () => {});
      child.unref();
    } else if (process.platform === 'darwin') {
      const child = spawn('open', [localUrl], { detached: true, stdio: 'ignore' });
      child.on('error', () => {});
      child.unref();
    } else {
      const child = spawn('xdg-open', [localUrl], { detached: true, stdio: 'ignore' });
      child.on('error', () => {});
      child.unref();
    }
  } catch {
    console.log(`  请手动在浏览器打开: ${localUrl}`);
  }
}

async function main() {
  const args = process.argv.slice(2);
  const useHttps = args.includes('--https');

  let instance;
  try {
    instance = await createSyncCastServer({ port: 3980, https: useHttps });
  } catch {
    instance = await createSyncCastServer({ port: 0, https: useHttps });
  }

  const localUrl = `${instance.protocol}://localhost:${instance.port}`;
  const lan = getLanAddresses();
  const displays = await queryHostDisplays();

  console.log('');
  console.log('==================================================');
  console.log('  SyncCast 桌面投屏服务运行中 (按 Ctrl+C 停止服务)');
  console.log('==================================================');
  console.log(`  本机发起地址: ${localUrl}`);
  for (const item of lan.slice(0, 3)) {
    console.log(`  局域网地址 (${item.name}): ${instance.protocol}://${item.address}:${instance.port}`);
  }
  if (displays.displays?.length) {
    for (const d of displays.displays) {
      console.log(
        `  检测到${d.label}: ${d.physicalWidth}x${d.physicalHeight} @ ${d.refreshRate}Hz (缩放 ${d.scalePercent}%)`
      );
    }
  }
  console.log('==================================================');

  openBrowserWindow(localUrl);

  const shutdown = async () => {
    console.log('\n正在关闭 SyncCast 服务...');
    await instance.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('启动失败:', err);
  process.exit(1);
});
