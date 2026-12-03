#!/usr/bin/env node
// modelhub/scripts/ensure-modelhub.mjs —— 跨平台防重复后台确保运行器（静默无窗口）
//
// 职责：
//   1. 先探活 http://127.0.0.1:3738/api/health，已运行则毫秒级直接退出 (code 0)
//   2. 未运行则以 detached + windowsHide 方式后台拉起 bin/modelhub.mjs，等待就绪后退出

import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..');
const BIN_ENTRY = resolve(REPO_ROOT, 'bin', 'modelhub.mjs');

const host = process.env.MODELHUB_HOST || '127.0.0.1';
const port = Number(process.env.MODELHUB_PORT || 3738);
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
    if (!quiet) console.log(`[modelhub] 已在运行: http://${host}:${port}`);
    return;
  }

  const childArgs = [BIN_ENTRY, '--host', host, '--port', String(port), '--no-open'];
  if (process.env.MODELHUB_DATA_DIR) {
    childArgs.push('--data-dir', process.env.MODELHUB_DATA_DIR);
  }

  const child = spawn(process.execPath, childArgs, {
    cwd: REPO_ROOT,
    detached: true,
    windowsHide: true,
    stdio: 'ignore',
    env: process.env,
  });
  child.unref();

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
