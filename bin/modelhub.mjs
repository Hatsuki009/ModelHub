#!/usr/bin/env node
// modelhub/bin/modelhub.mjs —— CLI 启动入口

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_HOST, DEFAULT_PORT } from '../src/defaults.mjs';
import { createModelHubServer } from '../src/server.mjs';
import { loadSettings } from '../src/store.mjs';

function openInBrowser(url) {
  try {
    if (process.platform === 'win32') {
      spawn('cmd.exe', ['/c', 'start', '', url], { detached: true, windowsHide: true, stdio: 'ignore' }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    }
  } catch {
    // 忽略无图形界面环境下打开浏览器失败
  }
}

function parseArgs(argv) {
  const out = {
    host: process.env.MODELHUB_HOST || DEFAULT_HOST,
    port: process.env.MODELHUB_PORT ? Number(process.env.MODELHUB_PORT) : DEFAULT_PORT,
    dataDir: process.env.MODELHUB_DATA_DIR || undefined,
    allowNonLocal: false,
    openBrowser: null, // null = 首次启动自动打开；true = 强制打开；false = 不打开
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '-h' || a === '--help') out.help = true;
    else if (a === '--host' && argv[i + 1]) { out.host = argv[i + 1]; i += 1; }
    else if (a === '--port' && argv[i + 1]) { out.port = Number(argv[i + 1]); i += 1; }
    else if (a === '--data-dir' && argv[i + 1]) { out.dataDir = resolve(argv[i + 1]); i += 1; }
    else if (a === '--allow-non-local') { out.allowNonLocal = true; }
    else if (a === '--open') { out.openBrowser = true; }
    else if (a === '--no-open') { out.openBrowser = false; }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));

if (args.help) {
  console.log(`ModelHub —— 多端兼容的本地模型 API 管理器

用法:
  node bin/modelhub.mjs [选项]

选项:
  --host <addr>       监听地址（默认 127.0.0.1，安全限制仅允许本机）
  --port <num>        监听端口（默认 3738）
  --data-dir <path>   本地配置与账本落盘目录（默认 ./data）
  --open              启动后强制在浏览器打开管理界面
  --no-open           启动后不自动打开浏览器（后台静默自启默认使用）
  --allow-non-local   显式放开非本机地址绑定（谨慎使用）
  -h, --help          显示帮助信息
`);
  process.exit(0);
}

const app = createModelHubServer({
  ...args,
  onShutdown: () => process.exit(0),
});

app.start()
  .then((info) => {
    console.log(`[modelhub] 可视化管理台: ${info.url}`);
    console.log(`[modelhub] OpenAI 网关:  ${info.gatewayUrl}`);
    console.log(`[modelhub] 本地数据目录: ${info.dataDir}`);

    const settings = loadSettings(info.dataDir);
    const shouldAutoOpen = args.openBrowser === true
      || (args.openBrowser !== false && settings.onboardingDone !== true && existsSync(join(info.dataDir, 'settings.json')));
    if (shouldAutoOpen) {
      console.log('[modelhub] 首次启动，正在自动打开图形化引导界面...');
      openInBrowser(info.url);
    }
  })
  .catch((err) => {
    console.error(`[modelhub] 启动失败: ${err?.message || err}`);
    process.exit(1);
  });

let shuttingDown = false;
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    if (shuttingDown) {
      console.log('\n[modelhub] 再次收到退出信号，立即退出');
      process.exit(1);
    }
    shuttingDown = true;
    const active = app.getInFlightCount();
    if (active > 0) {
      console.log(`\n[modelhub] 收到 ${sig}，检测到仍有 ${active} 个进行中的模型请求，等待完成后再优雅退出（再次 Ctrl+C 可强制退出）...`);
    } else {
      console.log(`\n[modelhub] 收到 ${sig}，当前无在途请求，正在优雅退出...`);
    }
    app.stop({ waitTimeoutMs: 120000 }).then(() => process.exit(0));
  });
}
