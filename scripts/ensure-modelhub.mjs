#!/usr/bin/env node
// modelhub/scripts/ensure-modelhub.mjs —— 跨平台防重复后台确保运行器（静默无窗口）
//
// 职责：
//   1. 先探活 http://127.0.0.1:3738/api/health，已运行则毫秒级直接退出 (code 0)
//   2. 未运行则以 detached + windowsHide 方式后台拉起 bin/modelhub.mjs，等待就绪后退出

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, openSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..');
const BIN_ENTRY = resolve(REPO_ROOT, 'bin', 'modelhub.mjs');
const SILENT_VBS = resolve(HERE, 'launch-modelhub-silent.vbs');

const host = process.env.MODELHUB_HOST || '127.0.0.1';
const port = Number(process.env.MODELHUB_PORT || 3738);
const dataDir = process.env.MODELHUB_DATA_DIR ? resolve(process.env.MODELHUB_DATA_DIR) : resolve(REPO_ROOT, 'data');
const healthUrl = `http://${host}:${port}/api/health`;
const quiet = process.argv.includes('--quiet') || process.argv.includes('-q');

async function isReady(timeoutMs = 1200) {
  try {
    const res = await fetch(healthUrl, { signal: AbortSignal.timeout(timeoutMs) });
    return res.ok;
  } catch {
    return false;
  }
}

async function main() {
  if (await isReady(1000)) {
    if (!quiet) console.log(`[modelhub] 已在后台静默运行: http://${host}:${port}`);
    return;
  }

  const childArgs = [BIN_ENTRY, '--host', host, '--port', String(port), '--no-open'];
  if (process.env.MODELHUB_DATA_DIR) {
    childArgs.push('--data-dir', dataDir);
  }

  // Windows 下通过 wscript + SW_HIDE VBS 直启，彻底规避 libuv detached+CREATE_NEW_CONSOLE 弹出黑框窗口
  if (process.platform === 'win32' && existsSync(SILENT_VBS)) {
    const child = spawn('wscript.exe', ['//nologo', SILENT_VBS], {
      cwd: REPO_ROOT,
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
      env: {
        ...process.env,
        MODELHUB_HOST: host,
        MODELHUB_PORT: String(port),
        MODELHUB_DATA_DIR: dataDir,
        MODELHUB_NODE_PATH: process.execPath,
        MODELHUB_GOVERNOR_ENABLED: process.env.MODELHUB_GOVERNOR_ENABLED || '1',
      },
    });
    child.unref();
  } else {
    // 非 Windows 或无 VBS 时，使用 detached + windowsHide 后台常驻
    let stdio = 'ignore';
    try {
      mkdirSync(dataDir, { recursive: true });
      const logFd = openSync(join(dataDir, 'modelhub.log'), 'a');
      stdio = ['ignore', logFd, logFd];
    } catch {
      stdio = 'ignore';
    }

    const child = spawn(process.execPath, childArgs, {
      cwd: REPO_ROOT,
      detached: true,
      windowsHide: true,
      stdio,
      env: {
        ...process.env,
        MODELHUB_GOVERNOR_ENABLED: process.env.MODELHUB_GOVERNOR_ENABLED || '1',
      },
    });
    child.unref();
  }

  for (let i = 0; i < 24; i += 1) {
    await new Promise((r) => setTimeout(r, 250));
    if (await isReady(1000)) {
      if (!quiet) console.log(`[modelhub] 后台启动成功: http://${host}:${port}`);
      return;
    }
  }

  if (!quiet) {
    console.error(`[modelhub] 后台拉起超时，请检查端口 ${port} 是否被占用`);
  }
  process.exitCode = 1;
}

main();
