#!/usr/bin/env node
// modelhub/scripts/setup-autostart.mjs —— 命令行一键管理开机自启与伴随启动
//
// 用法：
//   node scripts/setup-autostart.mjs status
//   node scripts/setup-autostart.mjs enable-boot
//   node scripts/setup-autostart.mjs disable-boot
//   node scripts/setup-autostart.mjs enable-companion dsh,codex,claude
//   node scripts/setup-autostart.mjs disable-companion
//   node scripts/setup-autostart.mjs enable-bridge
//   node scripts/setup-autostart.mjs disable-bridge

import {
  disableBootAutostart,
  enableBootAutostart,
  getAllStartupStatus,
  installBridgeCompanion,
  installCompanionShell,
  uninstallBridgeCompanion,
  uninstallCompanionShell,
} from '../src/autostart.mjs';

const [cmd = 'status', arg = ''] = process.argv.slice(2);

switch (cmd) {
  case 'status':
    console.log(JSON.stringify(getAllStartupStatus(), null, 2));
    break;
  case 'enable-boot':
    console.log(JSON.stringify(enableBootAutostart(), null, 2));
    break;
  case 'disable-boot':
    console.log(JSON.stringify(disableBootAutostart(), null, 2));
    break;
  case 'enable-companion': {
    const commands = arg ? arg.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
    console.log(JSON.stringify(installCompanionShell({ commands }), null, 2));
    break;
  }
  case 'disable-companion':
    console.log(JSON.stringify(uninstallCompanionShell(), null, 2));
    break;
  case 'enable-bridge':
    console.log(JSON.stringify(installBridgeCompanion(), null, 2));
    break;
  case 'disable-bridge':
    console.log(JSON.stringify(uninstallBridgeCompanion(), null, 2));
    break;
  default:
    console.log(`用法: node scripts/setup-autostart.mjs <子命令>
子命令:
  status                         查看当前开机自启与伴随启动状态
  enable-boot / disable-boot     开启 / 关闭开机静默自启
  enable-companion [dsh,codex]   为指定 CLI 命令安装 Shell 伴随启动钩子
  disable-companion              卸载 Shell 伴随启动钩子
  enable-bridge / disable-bridge 接入 / 卸载本机 DSH & QQ-Bridge 启动脚本伴随挂钩`);
    process.exit(1);
}
