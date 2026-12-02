#!/usr/bin/env node
// modelhub/bin/modelhub.mjs —— CLI 启动入口

import { resolve } from 'node:path';
import { DEFAULT_HOST, DEFAULT_PORT } from '../src/defaults.mjs';
import { createModelHubServer } from '../src/server.mjs';

function parseArgs(argv) {
  const out = {
    host: process.env.MODELHUB_HOST || DEFAULT_HOST,
    port: process.env.MODELHUB_PORT ? Number(process.env.MODELHUB_PORT) : DEFAULT_PORT,
    dataDir: process.env.MODELHUB_DATA_DIR || undefined,
    allowNonLocal: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '-h' || a === '--help') out.help = true;
    else if (a === '--host' && argv[i + 1]) { out.host = argv[i + 1]; i += 1; }
    else if (a === '--port' && argv[i + 1]) { out.port = Number(argv[i + 1]); i += 1; }
    else if (a === '--data-dir' && argv[i + 1]) { out.dataDir = resolve(argv[i + 1]); i += 1; }
    else if (a === '--allow-non-local') { out.allowNonLocal = true; }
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
  --allow-non-local   显式放开非本机地址绑定（谨慎使用）
  -h, --help          显示帮助信息
`);
  process.exit(0);
}

const app = createModelHubServer(args);

app.start()
  .then((info) => {
    console.log(`[modelhub] 可视化管理台: ${info.url}`);
    console.log(`[modelhub] OpenAI 网关:  ${info.gatewayUrl}`);
    console.log(`[modelhub] 本地数据目录: ${info.dataDir}`);
  })
  .catch((err) => {
    console.error(`[modelhub] 启动失败: ${err?.message || err}`);
    process.exit(1);
  });

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    console.log(`\n[modelhub] 收到 ${sig}，正在优雅退出...`);
    app.stop().then(() => process.exit(0));
  });
}
