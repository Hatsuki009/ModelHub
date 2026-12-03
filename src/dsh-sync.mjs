// modelhub/src/dsh-sync.mjs —— DSH 路线 B 同步引擎：
//   1. 一键在 DSH 的 cordis.patch.yml 与 .credentials.yaml 中幂等注册 `modelhub` 统一供应商（写前自动备份）
//   2. 一键将 DSH 单个会话或整个工作区切换为 `modelhub` 托管（ws:<工作区> / sess:<会话>）或指定模型（写前自动备份 + 原子写）

import {
  copyFileSync,
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import * as zlib from 'node:zlib';

import { defaultDshDir, parseCredentialsRefs } from './dsh-importer.mjs';
import { buildBindingsView, loadBindings, saveBindings } from './bindings.mjs';
import { loadAliases, loadProviders, localIsoNow } from './store.mjs';

function backupStamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function atomicWriteText(filePath, text) {
  const tmp = `${filePath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  writeFileSync(tmp, text, 'utf8');
  renameSync(tmp, filePath);
}

function atomicWriteBuffer(filePath, buf) {
  const tmp = `${filePath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  writeFileSync(tmp, buf);
  renameSync(tmp, filePath);
}

function yamlScalar(s) {
  const str = String(s ?? '');
  if (!str) return '""';
  if (/[:#[\]{}&*!|>'"%@`,?]|^\s|\s$/.test(str)) {
    return JSON.stringify(str);
  }
  return str;
}

function listDshProfilesWithLlm(dshDir) {
  const profRoot = join(dshDir, 'profiles');
  if (!existsSync(profRoot)) return [];
  const out = [];
  for (const name of readdirSync(profRoot)) {
    const dir = join(profRoot, name);
    try {
      if (!statSync(dir).isDirectory()) continue;
    } catch {
      continue;
    }
    const patchPath = join(dir, 'cordis.patch.yml');
    if (!existsSync(patchPath)) continue;
    const text = readFileSync(patchPath, 'utf8');
    const hasLlm = /^- id:\s*llm-pi-ai\b/m.test(text);
    const hasModelHub = /^ {6}modelhub:\s*$/m.test(text);
    out.push({ name, patchPath, hasLlm, hasModelHub });
  }
  const order = { desktop: 0, 'tobs-merged': 1, tobs: 2 };
  out.sort((a, b) => (order[a.name] ?? 99) - (order[b.name] ?? 99) || a.name.localeCompare(b.name));
  return out;
}

/**
 * 查看本机 DSH 各 Profile 接入 ModelHub 供应商的当前状态。
 */
export function getDshSyncStatus({ dshDir } = {}) {
  const rootDir = resolve(dshDir || defaultDshDir());
  const credPath = join(rootDir, '.credentials.yaml');
  const credExists = existsSync(credPath);
  const refs = credExists ? parseCredentialsRefs(readFileSync(credPath, 'utf8')) : {};
  const profiles = listDshProfilesWithLlm(rootDir).map((p) => ({
    name: p.name,
    hasLlm: p.hasLlm,
    hasModelHub: p.hasModelHub,
  }));

  return {
    dshDir: rootDir,
    dshFound: existsSync(rootDir),
    credentialsExists: credExists,
    hasModelHubKey: Boolean(refs.MODELHUB_API_KEY),
    zstdSupported: typeof zlib.zstdCompressSync === 'function' && typeof zlib.zstdDecompressSync === 'function',
    profiles,
  };
}

/**
 * 在 `.credentials.yaml` 的 `refs:` 中幂等写入 `MODELHUB_API_KEY: mh-dsh`（写前备份）。
 */
function ensureModelHubCredential(dshDir, tokenValue = 'mh-dsh') {
  const credPath = join(dshDir, '.credentials.yaml');
  if (!existsSync(credPath)) {
    const content = `version: 1\nrefs:\n  MODELHUB_API_KEY: ${tokenValue}\n`;
    atomicWriteText(credPath, content);
    return { changed: true, backupPath: '' };
  }

  const raw = readFileSync(credPath, 'utf8');
  const refs = parseCredentialsRefs(raw);
  if (refs.MODELHUB_API_KEY === tokenValue) {
    return { changed: false, backupPath: '' };
  }

  const backupPath = `${credPath}.bak-modelhub-${backupStamp()}`;
  copyFileSync(credPath, backupPath);

  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const lines = raw.split(/\r?\n/);

  // 如果已有 MODELHUB_API_KEY 行，原位替换
  let replaced = false;
  for (let i = 0; i < lines.length; i += 1) {
    if (/^  MODELHUB_API_KEY\s*:/.test(lines[i])) {
      lines[i] = `  MODELHUB_API_KEY: ${tokenValue}`;
      replaced = true;
      break;
    }
  }

  if (!replaced) {
    const refsIdx = lines.findIndex((l) => /^refs:\s*(?:#.*)?$/.test(l));
    if (refsIdx >= 0) {
      lines.splice(refsIdx + 1, 0, `  MODELHUB_API_KEY: ${tokenValue}`);
    } else {
      lines.push('refs:', `  MODELHUB_API_KEY: ${tokenValue}`);
    }
  }

  atomicWriteText(credPath, lines.join(eol));
  return { changed: true, backupPath };
}

/**
 * 构建 `cordis.patch.yml` 中 6 空格缩进的 `modelhub:` 供应商 YAML 片段：
 *   1. `auto` + 所有已启用的逻辑别名（如 qq-chat / chat-fast / chat-pro / extract-cheap）
 *   2. 所有已启用供应商的具体模型（`providerId/model`），让 DSH 100% 一致只用 ModelHub 提供商
 *   3. DSH 工作区虚拟入口（`ws:<工作区名>`）
 */
export function buildDshModelHubProviderYaml({
  gatewayUrl,
  aliases = [],
  providers = [],
  workspaces = [],
  includeProviderModels = true,
}) {
  const entries = [];
  const seen = new Set();
  const addModel = (id, name) => {
    const cleanId = String(id ?? '').trim();
    if (!cleanId || seen.has(cleanId)) return;
    seen.add(cleanId);
    entries.push({ id: cleanId, name: String(name || cleanId).trim() });
  };

  addModel('auto', 'ModelHub 自动（按客户端默认）');
  for (const a of aliases) {
    if (a.enabled === false) continue;
    addModel(a.id, `ModelHub 别名 · ${a.name || a.id} (${a.id})`);
  }
  if (includeProviderModels) {
    for (const p of providers) {
      if (p.enabled === false || !p.baseUrl) continue;
      for (const m of p.models ?? []) {
        const cleanM = String(m ?? '').trim();
        if (!cleanM) continue;
        addModel(`${p.id}/${cleanM}`, `[${p.name || p.id}] ${cleanM}`);
      }
    }
  }
  for (const w of workspaces) {
    if (!w?.name) continue;
    addModel(`ws:${w.name}`, `ModelHub 工作区 · ${w.name}`);
  }

  const lines = [
    '      modelhub:',
    '        displayName: ModelHub（本地统一网关）',
    '        apiKeyEnv: MODELHUB_API_KEY',
    '        api: openai-completions',
    `        baseURL: ${yamlScalar(gatewayUrl)}`,
    '        defaultContextWindow: 131072',
    '        defaultMaxTokens: 32768',
    '        models:',
  ];

  for (const m of entries) {
    lines.push(
      `          - id: ${yamlScalar(m.id)}`,
      `            name: ${yamlScalar(m.name)}`,
      '            contextWindow: 131072',
      '            input:',
      '              - text',
      '              - image',
      '            reasoningEfforts:',
      '              off: null',
      '              high: high',
    );
  }
  return { yamlLines: lines, modelCount: entries.length };
}

/**
 * 在单个 `cordis.patch.yml` 中幂等插入或更新 `modelhub:` 供应商块。
 */
export function upsertModelHubInCordisPatch(rawYaml, providerYamlLines) {
  const eol = rawYaml.includes('\r\n') ? '\r\n' : '\n';
  const lines = rawYaml.split(/\r?\n/);

  let llmStart = -1;
  let llmEnd = lines.length;
  for (let i = 0; i < lines.length; i += 1) {
    if (/^- id:\s*llm-pi-ai\b/.test(lines[i])) {
      llmStart = i;
      continue;
    }
    if (llmStart >= 0 && /^- id:/.test(lines[i])) {
      llmEnd = i;
      break;
    }
  }
  if (llmStart < 0) {
    throw new Error('该 Profile 的 cordis.patch.yml 中未找到 llm-pi-ai 插件块');
  }

  let provIdx = -1;
  for (let i = llmStart + 1; i < llmEnd; i += 1) {
    if (/^    providers:\s*(?:#.*)?$/.test(lines[i])) {
      provIdx = i;
      break;
    }
  }
  if (provIdx < 0) {
    throw new Error('llm-pi-ai 插件块下未找到 providers: 配置段');
  }

  // 检查是否已有 6 空格缩进的 `modelhub:` 块
  let mhStart = -1;
  let mhEnd = -1;
  for (let i = provIdx + 1; i < llmEnd; i += 1) {
    const line = lines[i];
    if (!line.trim()) continue;
    const indent = line.search(/\S/);
    if (mhStart < 0) {
      if (indent <= 4) break;
      if (indent === 6 && /^ {6}modelhub:\s*(?:#.*)?$/.test(line)) {
        mhStart = i;
      }
    } else if (indent <= 6) {
      mhEnd = i;
      break;
    }
  }

  if (mhStart >= 0) {
    if (mhEnd < 0) mhEnd = llmEnd;
    lines.splice(mhStart, mhEnd - mhStart, ...providerYamlLines);
  } else {
    lines.splice(provIdx + 1, 0, ...providerYamlLines);
  }

  return lines.join(eol);
}

/**
 * 一键将 `modelhub` 统一供应商注册/更新到指定的 DSH Profile（自动备份）。
 */
export function registerModelHubInDsh({
  dshDir,
  dataDir,
  profiles = [],
  gatewayUrl = 'http://127.0.0.1:3738/v1',
  tokenValue = 'mh-dsh',
}) {
  const rootDir = resolve(dshDir || defaultDshDir());
  if (!existsSync(rootDir)) {
    throw new Error(`未找到 DSH 目录：${rootDir}`);
  }

  const credRes = ensureModelHubCredential(rootDir, tokenValue);
  const aliases = loadAliases(dataDir);
  const providers = loadProviders(dataDir);
  const bindings = loadBindings(dataDir);
  const dshWorkspaces = bindings.workspaces.filter((w) => w.clientId === 'dsh').slice(0, 30);

  const { yamlLines, modelCount } = buildDshModelHubProviderYaml({
    gatewayUrl,
    aliases,
    providers,
    workspaces: dshWorkspaces,
    includeProviderModels: true,
  });

  const allProfiles = listDshProfilesWithLlm(rootDir).filter((p) => p.hasLlm);
  const targetNames = Array.isArray(profiles) && profiles.length
    ? profiles
    : allProfiles.map((p) => p.name);

  const updated = [];
  const skipped = [];

  for (const name of targetNames) {
    const p = allProfiles.find((x) => x.name === name);
    if (!p) {
      skipped.push({ name, reason: 'Profile 不存在或不含 llm-pi-ai 配置' });
      continue;
    }
    const raw = readFileSync(p.patchPath, 'utf8');
    const next = upsertModelHubInCordisPatch(raw, yamlLines);
    if (next === raw) {
      updated.push({ name, changed: false, backupPath: '', modelCount });
      continue;
    }
    const backupPath = `${p.patchPath}.bak-modelhub-${backupStamp()}`;
    copyFileSync(p.patchPath, backupPath);
    atomicWriteText(p.patchPath, next);
    updated.push({ name, changed: true, backupPath, modelCount });
  }

  return {
    dshDir: rootDir,
    gatewayUrl,
    modelCount,
    credential: credRes,
    updated,
    skipped,
  };
}

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

/**
 * 校验 DSH v4 多帧 Zstandard 会话日志的首帧结构：
 * DSH 要求第 1 个独立 zstd frame 解压后必须严格恰好包含 1 行 `{"type":"session",...}` header。
 */
export function validateDshZstdHeaderFrame(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4 || !buf.subarray(0, 4).equals(ZSTD_MAGIC)) {
    return { ok: false, error: '文件不是合法的 Zstandard 流（缺少 magic header）', firstFrameLines: 0 };
  }
  const secondFramePos = buf.indexOf(ZSTD_MAGIC, 4);
  const firstFrameBuf = secondFramePos > 0 ? buf.subarray(0, secondFramePos) : buf;
  try {
    const firstText = zlib.zstdDecompressSync(firstFrameBuf).toString('utf8');
    const lines = firstText.split(/\r?\n/).filter((l) => l.trim().length > 0);
    if (lines.length !== 1) {
      return {
        ok: false,
        error: `首帧包含 ${lines.length} 行（DSH 要求首帧必须严格只有 1 行 session header）`,
        firstFrameLines: lines.length,
      };
    }
    const header = JSON.parse(lines[0]);
    if (header?.type !== 'session') {
      return { ok: false, error: `首帧首行 type=${header?.type}，不是 session header`, firstFrameLines: 1 };
    }
    return { ok: true, firstFrameLines: 1, frameOffset: secondFramePos > 0 ? secondFramePos : buf.length };
  } catch (err) {
    return { ok: false, error: `首帧解压或解析失败: ${err?.message || err}`, firstFrameLines: 0 };
  }
}

/**
 * 向单个 DSH `session.v4.jsonl.zstd` 会话文件安全追加一条 `model/selection` 事件：
 *   - 严格保持原文件所有已有 zstd 帧字节不动（绝不重压首帧，完全符合 DSH 多帧 zstd 校验！）
 *   - 仅把新增的一行事件单独压缩成新 zstd frame 拼接到文件末尾
 *   - 写入前自动做首帧 + 全流双重完整性自检，首次修改前自动保留 `.bak-before-modelhub`
 */
export function writeDshSessionModelSelection({ zstdPath, provider, model }) {
  if (typeof zlib.zstdDecompressSync !== 'function' || typeof zlib.zstdCompressSync !== 'function') {
    throw new Error('当前 Node 版本不支持内置 zstd 压缩，无法写入 DSH 会话文件（需要 Node >= 22.15）');
  }
  if (!zstdPath || !existsSync(zstdPath)) {
    throw new Error(`未找到 DSH 会话文件：${zstdPath}`);
  }
  const prov = String(provider ?? '').trim();
  const mod = String(model ?? '').trim();
  if (!prov || !mod) {
    throw new Error('provider 和 model 不能为空');
  }

  const rawBuf = readFileSync(zstdPath);
  const headerCheck = validateDshZstdHeaderFrame(rawBuf);
  if (!headerCheck.ok) {
    throw new Error(`拒绝写入：目标 DSH 会话首帧校验未通过（${headerCheck.error}）`);
  }

  const text = zlib.zstdDecompressSync(rawBuf).toString('utf8');
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);

  let maxSeq = 0;
  let lastSel = null;
  for (const l of lines) {
    try {
      const obj = JSON.parse(l);
      if (Number.isInteger(obj.seq) && obj.seq > maxSeq) maxSeq = obj.seq;
      if (obj.type === 'model/selection' && obj.data) {
        lastSel = obj.data;
      }
    } catch {
      // ignore
    }
  }

  // 如果最后一条选择已经完全一致，幂等跳过不写盘
  if (lastSel && lastSel.provider === prov && lastSel.model === mod) {
    return { changed: false, seq: maxSeq, backupPath: '' };
  }

  // 首次修改前保留一份原始备份（避免重复刷出大量 bak 文件）
  const origBackup = join(dirname(zstdPath), 'session.v4.jsonl.zstd.bak-before-modelhub');
  if (!existsSync(origBackup)) {
    copyFileSync(zstdPath, origBackup);
  }

  const nextSeq = maxSeq + 1;
  const event = {
    type: 'model/selection',
    seq: nextSeq,
    time: Date.now(),
    data: {
      provider: prov,
      model: mod,
    },
  };
  if (!Number.isSafeInteger(event.time)) {
    throw new Error('生成事件时间戳异常');
  }
  const appendedLine = `${JSON.stringify(event)}\n`;
  const appendedFrame = zlib.zstdCompressSync(Buffer.from(appendedLine, 'utf8'));
  const nextBuf = Buffer.concat([rawBuf, appendedFrame]);

  // 落盘前双重校验：首帧仍然严格只有 1 行，且完整多帧流可无损解压
  const postCheck = validateDshZstdHeaderFrame(nextBuf);
  if (!postCheck.ok) {
    throw new Error(`写入前自检失败：${postCheck.error}`);
  }
  const verifyText = zlib.zstdDecompressSync(nextBuf).toString('utf8');
  if (!verifyText.trimEnd().endsWith(JSON.stringify(event))) {
    throw new Error('写入前多帧解压自检失败：末尾事件不匹配');
  }

  atomicWriteBuffer(zstdPath, nextBuf);

  return {
    changed: true,
    seq: nextSeq,
    backupPath: origBackup,
  };
}

/**
 * 解析 ModelHub 的有效模型字符串在 DSH 中的目标 { provider, model }：
 *   - 默认（mode = 'hub'，一致使用 ModelHub 提供商）：
 *       无论选逻辑别名（qq-chat / chat-fast）还是具体模型（kdysite/deepseek-v4.1-flash），
 *       100% 统一写入 { provider: 'modelhub', model: '<所选ID>' }，全部经 ModelHub 网关转发、鉴权与记账！
 *   - 若显式传入 bypassHub = true（旧直连模式），才拆分为原始 DSH provider + model。
 */
export function resolveDshTargetForModel(effectiveModel, aliasIdsSet, { bypassHub = false } = {}) {
  const eff = String(effectiveModel ?? '').trim();
  if (!eff) return null;
  // 如果本身已经带 modelhub/ 前缀，避免叠写成 modelhub/modelhub/...
  const cleanEff = eff.startsWith('modelhub/') ? eff.slice('modelhub/'.length) : eff;
  if (!bypassHub || cleanEff === 'auto' || cleanEff === 'default' || aliasIdsSet.has(cleanEff)) {
    return { provider: 'modelhub', model: cleanEff, usesHub: true };
  }
  const slash = cleanEff.indexOf('/');
  if (slash > 0) {
    const prov = cleanEff.slice(0, slash).trim();
    const mod = cleanEff.slice(slash + 1).trim();
    if (prov && mod) {
      return { provider: prov, model: mod, usesHub: prov === 'modelhub' };
    }
  }
  return { provider: 'modelhub', model: cleanEff, usesHub: true };
}

/**
 * 批量将选中的 DSH 会话（或整个工作区下所有会话）同步写回 DSH 的 `session.v4.jsonl.zstd`：
 *
 * mode:
 *   - 'hub'     (默认：全量一致使用 ModelHub 网关提供商):
 *       · 逻辑别名（qq-chat / chat-fast）→ `modelhub / qq-chat`
 *       · 具体模型（kdysite/deepseek-v4.1-flash）→ `modelhub / kdysite/deepseek-v4.1-flash`
 *       · DSH 中清晰显示所选模型名，且 100% 统一经 ModelHub 网关管理 Key 与记账！
 *   - 'managed' (工作区动态跟随):
 *       · 逻辑别名 → `modelhub / <别名>`；工作区跟随 → `modelhub / ws:<工作区名>`
 *   - 'direct'  (绕过 ModelHub 直连 DSH 原供应商)
 */
export function applyDshSessionsSync({
  dataDir,
  dshDir,
  workspaceKey = '',
  sessionKeys = [],
  mode = 'hub',
  onlyFollowingWorkspace = false,
}) {
  const doc = loadBindings(dataDir);
  const aliases = loadAliases(dataDir);
  const aliasIdsSet = new Set(aliases.filter((a) => a.enabled !== false).map((a) => a.id));
  const wTarget = String(workspaceKey ?? '').trim().replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
  const sSet = new Set(Array.isArray(sessionKeys) ? sessionKeys.map((s) => String(s).trim()).filter(Boolean) : []);

  const results = [];
  let usedHubModel = false;

  for (const s of doc.sessions) {
    if (s.clientId !== 'dsh') continue;
    const sWsNorm = String(s.workspaceKey ?? '').trim().replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
    if (wTarget && sWsNorm !== wTarget) continue;
    if (sSet.size && !sSet.has(s.sessionKey)) continue;
    if (onlyFollowingWorkspace && s.defaultModel) continue;

    if (!s.sourceFile || !existsSync(s.sourceFile)) {
      results.push({ sessionKey: s.sessionKey, ok: false, error: '未找到本地 .zstd 会话文件' });
      continue;
    }

    const wsObj = doc.workspaces.find(
      (w) => w.clientId === 'dsh' && String(w.key ?? '').trim().replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase() === sWsNorm,
    );
    const clientObj = doc.clients.find((c) => c.id === 'dsh');
    const effective = s.defaultModel || wsObj?.defaultModel || clientObj?.defaultModel || '';
    if (!effective) {
      results.push({ sessionKey: s.sessionKey, ok: false, skipped: true, error: '未设定模型（沿用原设置）' });
      continue;
    }

    let targetProvider = 'modelhub';
    let targetModel = '';

    if (mode === 'managed') {
      targetProvider = 'modelhub';
      if (s.defaultModel && aliasIdsSet.has(s.defaultModel)) {
        targetModel = s.defaultModel;
      } else if (wsObj?.name) {
        targetModel = `ws:${wsObj.name}`;
      } else {
        targetModel = 'auto';
      }
      usedHubModel = true;
    } else {
      const resolved = resolveDshTargetForModel(effective, aliasIdsSet, { bypassHub: mode === 'direct' });
      targetProvider = resolved.provider;
      targetModel = resolved.model;
      if (resolved.usesHub) usedHubModel = true;
    }

    try {
      const r = writeDshSessionModelSelection({
        zstdPath: s.sourceFile,
        provider: targetProvider,
        model: targetModel,
      });
      s.clientProvider = targetProvider;
      s.clientRawModel = targetModel;
      s.clientModel = `${targetProvider}/${targetModel}`;
      s.managedByHub = targetProvider === 'modelhub';
      s.revision = Date.now();
      s.updatedAt = localIsoNow();
      results.push({
        sessionKey: s.sessionKey,
        ok: true,
        changed: r.changed,
        provider: targetProvider,
        model: targetModel,
      });
    } catch (err) {
      results.push({
        sessionKey: s.sessionKey,
        ok: false,
        error: err?.message || String(err),
      });
    }
  }

  // 若本次同步用到了 modelhub 逻辑别名，自动确保 DSH 的 cordis.patch.yml 已包含最新别名列表（幂等）
  let providerAutoSynced = false;
  if (usedHubModel && results.some((r) => r.ok)) {
    try {
      const st = getDshSyncStatus({ dshDir });
      if (st.dshFound && st.profiles.some((p) => p.hasModelHub)) {
        const reg = registerModelHubInDsh({
          dshDir,
          dataDir,
          profiles: st.profiles.filter((p) => p.hasModelHub).map((p) => p.name),
        });
        providerAutoSynced = reg.updated.some((u) => u.changed);
      }
    } catch {
      // 旁路刷新失败不影响会话写入结果
    }
  }

  const saved = saveBindings(dataDir, doc);
  return {
    mode,
    total: results.length,
    succeeded: results.filter((r) => r.ok).length,
    changed: results.filter((r) => r.ok && r.changed).length,
    failed: results.filter((r) => !r.ok && !r.skipped).length,
    providerAutoSynced,
    results,
    bindings: buildBindingsView(saved),
  };
}
