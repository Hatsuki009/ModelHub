import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  disableBootAutostart,
  enableBootAutostart,
  getBootAutostartStatus,
  getBridgeCompanionStatus,
  getCompanionShellStatus,
  installBridgeCompanion,
  installCompanionShell,
  uninstallBridgeCompanion,
  uninstallCompanionShell,
} from '../src/autostart.mjs';

test('开机自启：Windows VBS / macOS plist / Linux systemd 启用与卸载', () => {
  const root = mkdtempSync(join(tmpdir(), 'modelhub-auto-'));
  try {
    // Windows
    const winOpts = { platform: 'win32', appDataDir: join(root, 'AppData'), homeDir: root, nodePath: 'C:\\node\\node.exe', repoRoot: 'C:\\ModelHub' };
    assert.equal(getBootAutostartStatus(winOpts).enabled, false);
    const wEn = enableBootAutostart(winOpts);
    assert.equal(wEn.enabled, true);
    assert.ok(existsSync(wEn.filePath));
    const vbs = readFileSync(wEn.filePath, 'utf8');
    assert.ok(vbs.includes('ensure-modelhub.mjs'));
    assert.ok(vbs.includes('shell.Run cmd, 0, False'));
    disableBootAutostart(winOpts);
    assert.equal(getBootAutostartStatus(winOpts).enabled, false);

    // macOS
    const macOpts = { platform: 'darwin', homeDir: join(root, 'mac'), nodePath: '/usr/local/bin/node', repoRoot: '/opt/ModelHub' };
    const mEn = enableBootAutostart(macOpts);
    assert.ok(readFileSync(mEn.filePath, 'utf8').includes('com.modelhub.gateway'));
    disableBootAutostart(macOpts);
    assert.equal(getBootAutostartStatus(macOpts).enabled, false);

    // Linux
    const linOpts = { platform: 'linux', homeDir: join(root, 'lin'), nodePath: '/usr/bin/node', repoRoot: '/opt/ModelHub' };
    const lEn = enableBootAutostart(linOpts);
    assert.ok(readFileSync(lEn.filePath, 'utf8').includes('WantedBy=default.target'));
    disableBootAutostart(linOpts);
    assert.equal(getBootAutostartStatus(linOpts).enabled, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Shell 伴随启动钩子（dsh / codex / claude）：幂等更新、保留原有内容与无痕卸载', () => {
  const root = mkdtempSync(join(tmpdir(), 'modelhub-comp-'));
  try {
    const psProfile = join(root, 'Microsoft.PowerShell_profile.ps1');
    writeFileSync(psProfile, '# user existing config\n$env:MY_VAR = "keep-me"\n', 'utf8');

    const st1 = installCompanionShell({
      platform: 'win32',
      profilePaths: [psProfile],
      commands: ['dsh', 'codex', 'claude'],
      nodePath: 'C:\\node\\node.exe',
      repoRoot: 'C:\\ModelHub',
    });
    assert.equal(st1.enabled, true);
    assert.deepEqual(st1.commands, ['dsh', 'codex', 'claude']);

    const content1 = readFileSync(psProfile, 'utf8');
    assert.ok(content1.includes('$env:MY_VAR = "keep-me"'));
    assert.ok(content1.includes('function codex {'));
    assert.ok(content1.includes('function dsh {'));

    // 二次更新命令列表，不能出现重复标记块
    const st2 = installCompanionShell({
      platform: 'win32',
      profilePaths: [psProfile],
      commands: ['dsh', 'codex'],
      nodePath: 'C:\\node\\node.exe',
      repoRoot: 'C:\\ModelHub',
    });
    assert.deepEqual(st2.commands, ['dsh', 'codex']);
    const content2 = readFileSync(psProfile, 'utf8');
    assert.equal(content2.split('# >>> modelhub-companion >>>').length - 1, 1);

    // 卸载后原有内容 100% 完好
    const st3 = uninstallCompanionShell({ platform: 'win32', profilePaths: [psProfile] });
    assert.equal(st3.enabled, false);
    const content3 = readFileSync(psProfile, 'utf8');
    assert.ok(content3.includes('$env:MY_VAR = "keep-me"'));
    assert.equal(content3.includes('modelhub-companion'), false);
    assert.equal(getCompanionShellStatus({ platform: 'win32', profilePaths: [psProfile] }).enabled, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('DSH / QQ-Bridge 启动脚本 (.bat) 伴随挂钩：自动备份、幂等插入与无痕卸载', () => {
  const root = mkdtempSync(join(tmpdir(), 'modelhub-bat-'));
  try {
    const qqDir = join(root, 'qq-bridge');
    mkdirSync(qqDir, { recursive: true });
    const batPath = join(qqDir, 'open-dsh.bat');
    const orig = '@echo off\r\nchcp 65001 >nul\r\ncd /d "%~dp0"\r\nnode scripts\\open-dsh.mjs\r\n';
    writeFileSync(batPath, orig, 'utf8');

    assert.equal(getBridgeCompanionStatus({ qqBridgeDir: qqDir }).enabled, false);
    const st1 = installBridgeCompanion({ qqBridgeDir: qqDir, repoRoot: 'C:\\ModelHub' });
    assert.equal(st1.enabled, true);
    assert.ok(existsSync(`${batPath}.bak-before-modelhub-companion`));
    const afterInstall = readFileSync(batPath, 'utf8');
    assert.ok(afterInstall.includes('launch-modelhub-silent.vbs'));
    assert.ok(afterInstall.includes('node scripts\\open-dsh.mjs'));

    const st2 = uninstallBridgeCompanion({ qqBridgeDir: qqDir });
    assert.equal(st2.enabled, false);
    const afterUninstall = readFileSync(batPath, 'utf8');
    assert.equal(afterUninstall.includes('launch-modelhub-silent.vbs'), false);
    assert.ok(afterUninstall.includes('node scripts\\open-dsh.mjs'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
