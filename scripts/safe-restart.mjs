#!/usr/bin/env node
// modelhub/scripts/safe-restart.mjs —— 等待所有进行中模型请求完成后安全退出/重启（绝不强杀打断任务）
//
// 用法：
//   node scripts/safe-restart.mjs               # 等空闲后优雅重启
//   node scripts/safe-restart.mjs --stop-only   # 等空闲后仅安全停止
//   node scripts/safe-restart.mjs --wait-sec 60 # 自定义最长等待空闲秒数（默认 120）

import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ENSURE_SCRIPT = resolve(HERE, 'ensure-modelhub.mjs');

const host = process.env.MODELHUB_HOST || '127.0.0.1';
const port = Number(process.env.MODELHUB_PORT || 3738);
const baseUrl = `http://${host}:${port}`;

const argv = process.argv.slice(2);
const stopOnly = argv.includes('--stop-only');
const waitIdx = argv.indexOf('--wait-sec');
const maxWaitSec = waitIdx >= 0 && Number(argv[waitIdx + 1]) > 0 ? Number(argv[waitIdx + 1]) : 120;

async function fetchHealth() {
  try {
    const r = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(1500) });
    if (!r.ok) return null;
    return await r.json();
  } catch {
    return null;
  }
}

async function main() {
  const initial = await fetchHealth();
  if (!initial) {
    if (stopOnly) {
      console.log('[modelhub] 当前未在运行，无需停止。');
      return;
    }
    console.log('[modelhub] 当前未在运行，直接后台启动...');
    spawnSync(process.execPath, [ENSURE_SCRIPT], { stdio: 'inherit', windowsHide: true });
    return;
  }

  // 1. 持续等待直到没有任何在途模型请求（inFlightCount === 0）
  const deadline = Date.now() + maxWaitSec * 1000;
  while (true) {
    const h = await fetchHealth();
    if (!h) break;
    const count = Number(h.inFlightCount || 0);
    if (count === 0) break;
    if (Date.now() >= deadline) {
      console.error(`[modelhub] 等待 ${maxWaitSec}s 后仍有 ${count} 个模型请求正在运行，已取消本次${stopOnly ? '停止' : '重启'}以避免打断任务。`);
      process.exit(2);
    }
    const brief = (h.inFlight || []).map((x) => `${x.source}:${x.model}(${Math.round((x.elapsedMs || 0) / 1000)}s)`).join(', ');
    console.log(`[modelhub] 检测到 ${count} 个进行中的模型请求 [${brief}]，等待自然完成...`);
    await new Promise((r) => setTimeout(r, 1500));
  }

  // 2. 发起安全优雅退出（仅当空闲时接受退出；若期间刚好新进请求则返回 409 重试）
  const sdRes = await fetch(`${baseUrl}/api/admin/shutdown`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mode: 'check' }),
    signal: AbortSignal.timeout(3000),
  }).catch(() => null);

  if (!sdRes) {
    console.error('[modelhub] 无法联系旧进程优雅退出接口（可能是旧版进程），为避免打断在途任务已放弃强制终止。');
    process.exit(3);
  }
  if (sdRes.status === 409) {
    const errJson = await sdRes.json().catch(() => ({}));
    console.error(`[modelhub] 退出被网关拒绝：${errJson.error || '当前有新进入的模型请求，请稍后重试'}`);
    process.exit(2);
  }
  if (!sdRes.ok) {
    console.error(`[modelhub] 优雅退出接口返回 HTTP ${sdRes.status}（旧版本进程尚不支持 /api/admin/shutdown），为避免打断任务不执行强杀。`);
    process.exit(3);
  }

  // 等待端口完全释放
  for (let i = 0; i < 30; i += 1) {
    await new Promise((r) => setTimeout(r, 200));
    if (!(await fetchHealth())) break;
  }
  console.log('[modelhub] 旧服务已确认空闲并优雅退出。');

  if (stopOnly) return;

  // 3. 静默拉起新进程
  const r = spawnSync(process.execPath, [ENSURE_SCRIPT], { stdio: 'inherit', windowsHide: true });
  process.exit(r.status ?? 0);
}

main();
