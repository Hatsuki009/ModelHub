// modelhub/src/autostart.mjs —— 跨平台开机自启 & 多工具伴随启动管理（DSH / Codex / Claude / Cursor 等）
//
// 安全与通用原则：
//   1. 零硬编码用户绝对路径，所有路径动态取自当前仓库与系统环境变量。
//   2. Shell Profile 与 .bat 挂钩均使用明确的起止标记块，幂等更新、支持一键无痕卸载。
//   3. 修改外部启动脚本前自动保存 `.bak-before-modelhub-companion` 原始备份。

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultQqBridgeDir } from './qq-bridge-sync.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..');

const SHELL_MARKER_BEGIN = '# >>> modelhub-companion >>>';
const SHELL_MARKER_END = '# <<< modelhub-companion <<<';
const BAT_MARKER_BEGIN = 'rem >>> modelhub-companion >>>';
const BAT_MARKER_END = 'rem <<< modelhub-companion <<<';

export const DEFAULT_COMPANION_COMMANDS = ['dsh', 'codex', 'claude'];

function atomicWrite(filePath, content) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  writeFileSync(tmp, content, 'utf8');
  renameSync(tmp, filePath);
}

function sanitizeCommands(commands) {
  if (!Array.isArray(commands)) return DEFAULT_COMPANION_COMMANDS.slice();
  const seen = new Set();
  const out = [];
  for (const raw of commands) {
    const c = String(raw ?? '').trim().toLowerCase().replace(/[^a-z0-9._-]/g, '');
    if (!c || seen.has(c)) continue;
    seen.add(c);
    out.push(c);
  }
  return out;
}

// ==================== 1. 开机自启（Boot Autostart） ====================

export function bootAutostartFilePath(opts = {}) {
  const platform = opts.platform || process.platform;
  const home = opts.homeDir || homedir();
  if (platform === 'win32') {
    const appData = opts.appDataDir || process.env.APPDATA || join(home, 'AppData', 'Roaming');
    return join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'ModelHub-Autostart.vbs');
  }
  if (platform === 'darwin') {
    return join(home, 'Library', 'LaunchAgents', 'com.modelhub.gateway.plist');
  }
  return join(home, '.config', 'systemd', 'user', 'modelhub.service');
}

export function buildBootAutostartContent({
  platform = process.platform,
  nodePath = process.execPath,
  repoRoot = REPO_ROOT,
} = {}) {
  const ensureScript = resolve(repoRoot, 'scripts', 'ensure-modelhub.mjs');
  if (platform === 'win32') {
    const safeNode = nodePath.replace(/"/g, '""');
    const safeScript = ensureScript.replace(/"/g, '""');
    return [
      "' ModelHub 开机静默自启脚本（由 ModelHub 自动生成，无黑框、防重复启动）",
      'Option Explicit',
      'Dim shell, cmd',
      'Set shell = CreateObject("WScript.Shell")',
      `cmd = """${safeNode}"" ""${safeScript}"" --quiet"`,
      'shell.Run cmd, 0, False',
      '',
    ].join('\r\n');
  }
  if (platform === 'darwin') {
    return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.modelhub.gateway</string>
  <key>ProgramArguments</key>
  <array>
    <string>${nodePath}</string>
    <string>${ensureScript}</string>
    <string>--quiet</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>WorkingDirectory</key>
  <string>${repoRoot}</string>
</dict>
</plist>
`;
  }
  return `[Unit]
Description=ModelHub Local OpenAI-Compatible Gateway
After=network.target

[Service]
Type=oneshot
RemainAfterExit=yes
WorkingDirectory=${repoRoot}
ExecStart=${nodePath} ${ensureScript} --quiet

[Install]
WantedBy=default.target
`;
}

export function getBootAutostartStatus(opts = {}) {
  const filePath = bootAutostartFilePath(opts);
  return {
    platform: opts.platform || process.platform,
    enabled: existsSync(filePath),
    filePath,
  };
}

export function enableBootAutostart(opts = {}) {
  const filePath = bootAutostartFilePath(opts);
  const content = buildBootAutostartContent(opts);
  atomicWrite(filePath, content);
  return {
    ok: true,
    enabled: true,
    filePath,
    platform: opts.platform || process.platform,
  };
}

export function disableBootAutostart(opts = {}) {
  const filePath = bootAutostartFilePath(opts);
  if (existsSync(filePath)) {
    unlinkSync(filePath);
  }
  return {
    ok: true,
    enabled: false,
    filePath,
    platform: opts.platform || process.platform,
  };
}

// ==================== 2. Shell 伴随启动（codex / dsh / claude 等） ====================

export function resolveShellProfilePaths(opts = {}) {
  if (Array.isArray(opts.profilePaths) && opts.profilePaths.length) {
    return opts.profilePaths.map((p) => resolve(p));
  }
  const platform = opts.platform || process.platform;
  const home = opts.homeDir || homedir();
  if (platform === 'win32') {
    const docs = join(home, 'Documents');
    const winPs = join(docs, 'WindowsPowerShell', 'Microsoft.PowerShell_profile.ps1');
    const pwsh = join(docs, 'PowerShell', 'Microsoft.PowerShell_profile.ps1');
    const existing = [winPs, pwsh].filter((p) => existsSync(p));
    return existing.length ? existing : [winPs];
  }
  const zshrc = join(home, '.zshrc');
  const bashrc = join(home, '.bashrc');
  const existing = [zshrc, bashrc].filter((p) => existsSync(p));
  return existing.length ? existing : [platform === 'darwin' ? zshrc : bashrc];
}

export function buildCompanionShellBlock({
  platform = process.platform,
  nodePath = process.execPath,
  repoRoot = REPO_ROOT,
  commands = DEFAULT_COMPANION_COMMANDS,
} = {}) {
  const cmds = sanitizeCommands(commands);
  const ensureScript = resolve(repoRoot, 'scripts', 'ensure-modelhub.mjs');

  if (platform === 'win32') {
    const psEsc = (s) => String(s).replace(/'/g, "''");
    const lines = [
      SHELL_MARKER_BEGIN,
      `# ModelHub companion commands: ${cmds.join(',')}`,
      'function Invoke-ModelHubEnsure {',
      `  & '${psEsc(nodePath)}' '${psEsc(ensureScript)}' --quiet 2>$null`,
      '}',
    ];
    for (const cmd of cmds) {
      lines.push(
        `function ${cmd} {`,
        '  Invoke-ModelHubEnsure',
        `  $orig = Get-Command '${psEsc(cmd)}' -CommandType Application,ExternalScript -ErrorAction SilentlyContinue | Select-Object -First 1`,
        `  if ($orig) { & $orig.Source @args } else { Write-Error "未找到命令: ${psEsc(cmd)}" }`,
        '}',
      );
    }
    lines.push(SHELL_MARKER_END);
    return lines.join('\r\n');
  }

  const shEsc = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
  const lines = [
    SHELL_MARKER_BEGIN,
    `# ModelHub companion commands: ${cmds.join(',')}`,
    'modelhub_ensure() {',
    `  ${shEsc(nodePath)} ${shEsc(ensureScript)} --quiet >/dev/null 2>&1 || true`,
    '}',
  ];
  for (const cmd of cmds) {
    lines.push(
      `${cmd}() { modelhub_ensure; command ${cmd} "$@"; }`,
    );
  }
  lines.push(SHELL_MARKER_END);
  return lines.join('\n');
}

function stripMarkedBlock(text, beginMarker, endMarker) {
  const re = new RegExp(
    `(?:\\r?\\n)?${beginMarker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]*?${endMarker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\r?\\n)?`,
    'g',
  );
  return text.replace(re, '\n').replace(/^\n+/, '').replace(/\n{3,}/g, '\n\n');
}

function parseInstalledCommandsFromBlock(text) {
  const m = text.match(/# ModelHub companion commands:\s*([^\r\n]+)/);
  if (!m) return [];
  return sanitizeCommands(m[1].split(','));
}

export function getCompanionShellStatus(opts = {}) {
  const profiles = resolveShellProfilePaths(opts);
  const installedFiles = [];
  let commands = [];
  for (const fp of profiles) {
    if (!existsSync(fp)) continue;
    const text = readFileSync(fp, 'utf8');
    if (text.includes(SHELL_MARKER_BEGIN) && text.includes(SHELL_MARKER_END)) {
      installedFiles.push(fp);
      const parsed = parseInstalledCommandsFromBlock(text);
      if (parsed.length) commands = parsed;
    }
  }
  return {
    enabled: installedFiles.length > 0,
    commands: commands.length ? commands : DEFAULT_COMPANION_COMMANDS.slice(),
    profilePaths: profiles,
    installedFiles,
  };
}

export function installCompanionShell(opts = {}) {
  const cmds = sanitizeCommands(opts.commands);
  if (!cmds.length) throw new Error('至少需要指定一个要伴随启动的命令名（例如 dsh, codex）');
  const profiles = resolveShellProfilePaths(opts);
  const block = buildCompanionShellBlock({ ...opts, commands: cmds });
  const eol = (opts.platform || process.platform) === 'win32' ? '\r\n' : '\n';

  for (const fp of profiles) {
    const existing = existsSync(fp) ? readFileSync(fp, 'utf8') : '';
    const cleaned = stripMarkedBlock(existing, SHELL_MARKER_BEGIN, SHELL_MARKER_END).trimEnd();
    const next = cleaned ? `${cleaned}${eol}${eol}${block}${eol}` : `${block}${eol}`;
    atomicWrite(fp, next);
  }

  return getCompanionShellStatus(opts);
}

export function uninstallCompanionShell(opts = {}) {
  const profiles = resolveShellProfilePaths(opts);
  for (const fp of profiles) {
    if (!existsSync(fp)) continue;
    const existing = readFileSync(fp, 'utf8');
    if (!existing.includes(SHELL_MARKER_BEGIN)) continue;
    const cleaned = stripMarkedBlock(existing, SHELL_MARKER_BEGIN, SHELL_MARKER_END).trimEnd();
    atomicWrite(fp, cleaned ? `${cleaned}\n` : '');
  }
  return getCompanionShellStatus(opts);
}

// ==================== 3. 本机 DSH / QQ-Bridge 启动脚本伴随挂钩 ====================

function findBridgeBatTargets(opts = {}) {
  const dir = resolve(opts.qqBridgeDir || defaultQqBridgeDir());
  if (!existsSync(dir)) return [];
  const names = ['open-dsh.bat', 'open-dsh-merged.bat', 'start.bat'];
  return names
    .map((name) => ({ name, filePath: join(dir, name) }))
    .filter((it) => existsSync(it.filePath));
}

export function getBridgeCompanionStatus(opts = {}) {
  const targets = findBridgeBatTargets(opts);
  const items = targets.map((t) => {
    const text = readFileSync(t.filePath, 'utf8');
    const hooked = text.includes(BAT_MARKER_BEGIN) && text.includes(BAT_MARKER_END);
    return { name: t.name, filePath: t.filePath, hooked };
  });
  return {
    found: items.length > 0,
    enabled: items.length > 0 && items.every((i) => i.hooked),
    partial: items.some((i) => i.hooked) && !items.every((i) => i.hooked),
    scripts: items,
  };
}

export function installBridgeCompanion(opts = {}) {
  const targets = findBridgeBatTargets(opts);
  if (!targets.length) throw new Error('未检测到 qq-bridge 启动脚本（open-dsh.bat / start.bat）');
  const repoRoot = opts.repoRoot || REPO_ROOT;
  const vbsPath = resolve(repoRoot, 'scripts', 'launch-modelhub-silent.vbs');
  const hookLines = [
    BAT_MARKER_BEGIN,
    `if exist "${vbsPath}" start "" /b wscript.exe //nologo "${vbsPath}"`,
    BAT_MARKER_END,
  ];

  for (const t of targets) {
    const raw = readFileSync(t.filePath, 'utf8');
    const eol = raw.includes('\r\n') ? '\r\n' : '\n';
    const bak = `${t.filePath}.bak-before-modelhub-companion`;
    if (!existsSync(bak)) copyFileSync(t.filePath, bak);

    const cleaned = stripMarkedBlock(raw, BAT_MARKER_BEGIN, BAT_MARKER_END);
    const lines = cleaned.split(/\r?\n/);
    // 插在 @echo off / chcp / cd /d 之后的第一行，避免破坏头部编码或工作目录
    let insertAt = 0;
    for (let i = 0; i < Math.min(lines.length, 6); i += 1) {
      if (/^\s*(@echo\s+off|chcp\s+|cd\s+\/d)/i.test(lines[i])) {
        insertAt = i + 1;
      }
    }
    lines.splice(insertAt, 0, ...hookLines);
    atomicWrite(t.filePath, lines.join(eol));
  }

  return getBridgeCompanionStatus(opts);
}

export function uninstallBridgeCompanion(opts = {}) {
  const targets = findBridgeBatTargets(opts);
  for (const t of targets) {
    const raw = readFileSync(t.filePath, 'utf8');
    if (!raw.includes(BAT_MARKER_BEGIN)) continue;
    const eol = raw.includes('\r\n') ? '\r\n' : '\n';
    const cleaned = stripMarkedBlock(raw, BAT_MARKER_BEGIN, BAT_MARKER_END);
    atomicWrite(t.filePath, cleaned.replace(/\r?\n/g, eol));
  }
  return getBridgeCompanionStatus(opts);
}

export function getAllStartupStatus(opts = {}) {
  return {
    boot: getBootAutostartStatus(opts),
    companionShell: getCompanionShellStatus(opts),
    bridgeCompanion: getBridgeCompanionStatus(opts),
    ensureScript: resolve(opts.repoRoot || REPO_ROOT, 'scripts', 'ensure-modelhub.mjs'),
    withScript: resolve(opts.repoRoot || REPO_ROOT, 'scripts', 'with-modelhub.mjs'),
  };
}
