#!/usr/bin/env node
// modelhub/scripts/with-modelhub.mjs —— 通用伴随启动包装器（适用于 codex / dsh / claude / 任意 CLI）
//
// 用法：
//   node scripts/with-modelhub.mjs codex [参数...]
//   node scripts/with-modelhub.mjs dsh [参数...]

import { spawn, spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ENSURE_SCRIPT = resolve(HERE, 'ensure-modelhub.mjs');

const args = process.argv.slice(2);
if (!args.length || args[0] === '-h' || args[0] === '--help') {
  console.log(`用法: node scripts/with-modelhub.mjs <命令> [参数...]
示例:
  node scripts/with-modelhub.mjs codex
  node scripts/with-modelhub.mjs dsh
  node scripts/with-modelhub.mjs claude

作用：先静默确保本机 ModelHub 网关在后台运行，再透传参数启动目标命令。`);
  process.exit(0);
}

// 1. 静默确保 ModelHub 已在后台就绪（非阻塞兜底，失败也不阻断主命令）
try {
  spawnSync(process.execPath, [ENSURE_SCRIPT, '--quiet'], {
    windowsHide: true,
    stdio: 'ignore',
    timeout: 7000,
  });
} catch {
  // ignore
}

// 2. 透传启动目标命令
const [cmd, ...cmdArgs] = args;
const child = spawn(cmd, cmdArgs, {
  stdio: 'inherit',
  shell: process.platform === 'win32',
  env: {
    ...process.env,
    MODELHUB_URL: process.env.MODELHUB_URL || 'http://127.0.0.1:3738/v1',
  },
});

child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exit(code ?? 0);
});
