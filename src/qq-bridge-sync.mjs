// modelhub/src/qq-bridge-sync.mjs —— QQ-Bridge 模型线路托管与一键还原
//
// 安全原则：
//   1. 只读取与修改 qq-bridge/config.json 中的 `dsh` 模型选择字段（provider / model / channelPinned / channelChain），
//      绝不触碰或向前端暴露 snowluma / ownerQQ / consoleToken / allow / deny 等任何敏感字段。
//   2. 首次接管前自动保存原始完整备份 `config.json.bak-before-modelhub`，支持随时一键无损还原。
//   3. 自动保留 `deepseek-account/deepseek-flash`（若原链存在）作为终极兜底，避免 ModelHub 关闭时 QQ 失联。

import { copyFileSync, existsSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadAliases, loadProviders, localIsoNow, sanitizeId, upsertAlias } from './store.mjs';
import { defaultDshDir } from './dsh-importer.mjs';
import { inspectDshSessionFile } from './bindings.mjs';
import { resolveRoute } from './router.mjs';
import { registerModelHubInDsh } from './dsh-sync.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

export function defaultQqBridgeDir() {
  if (process.env.QQ_BRIDGE_DIR) return resolve(process.env.QQ_BRIDGE_DIR);
  return resolve(HERE, '..', '..', 'qq-bridge');
}

function readJsonRespectingBom(filePath) {
  const raw = readFileSync(filePath, 'utf8');
  const hasBom = raw.charCodeAt(0) === 0xfeff;
  const clean = hasBom ? raw.slice(1) : raw;
  const eol = clean.includes('\r\n') ? '\r\n' : '\n';
  return { data: JSON.parse(clean), hasBom, eol };
}

function atomicWriteJsonRespectingBom(filePath, obj, { hasBom = false, eol = '\n' } = {}) {
  let text = `${JSON.stringify(obj, null, 2)}\n`;
  if (eol === '\r\n') text = text.replace(/\n/g, '\r\n');
  if (hasBom) text = `\ufeff${text}`;
  const tmp = `${filePath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  writeFileSync(tmp, text, 'utf8');
  renameSync(tmp, filePath);
}

function maskQqTarget(rawKey) {
  const s = String(rawKey ?? '').trim();
  const m = s.match(/^(private|group):(.+)$/i);
  if (!m) return s || 'QQ 会话';
  const kindLabel = m[1].toLowerCase() === 'group' ? 'QQ 群聊' : 'QQ 私聊';
  const id = m[2].trim();
  const tail = id.length > 4 ? `…${id.slice(-4)}` : id;
  return `${kindLabel} (${tail})`;
}

/**
 * 在 ~/.dsh/sessions 下按 sessionId 快速定位对应的 `session.v4.jsonl.zstd` 文件路径。
 */
function findDshSessionFilesMap(dshDir, targetIds) {
  const map = new Map();
  if (!targetIds.size) return map;
  const sessRoot = join(resolve(dshDir || defaultDshDir()), 'sessions');
  if (!existsSync(sessRoot)) return map;
  for (const ws of readdirSync(sessRoot)) {
    const wsPath = join(sessRoot, ws);
    try {
      if (!statSync(wsPath).isDirectory()) continue;
    } catch {
      continue;
    }
    for (const sid of targetIds) {
      if (map.has(sid)) continue;
      const fp = join(wsPath, sid, 'session.v4.jsonl.zstd');
      if (existsSync(fp)) {
        map.set(sid, fp);
      }
    }
    if (map.size === targetIds.size) break;
  }
  return map;
}

/**
 * 读取 qq-bridge/state 中当前所有 QQ 活跃会话对应的 DSH 会话及其实时使用模型。
 */
export function discoverQqActiveSessions({ qqBridgeDir, dshDir, dataDir } = {}) {
  const dir = resolve(qqBridgeDir || defaultQqBridgeDir());
  const stateDir = join(dir, 'state');
  if (!existsSync(stateDir)) return [];

  const refs = [];
  const seenSid = new Set();
  const addRef = (kind, label, sessionId) => {
    const sid = String(sessionId ?? '').trim();
    if (!sid || seenSid.has(sid)) return;
    seenSid.add(sid);
    refs.push({ kind, label, sessionId: sid });
  };

  // 1. 主私聊/群聊活跃会话 (state/sessions.json)
  const sessFile = join(stateDir, 'sessions.json');
  if (existsSync(sessFile)) {
    try {
      const obj = readJsonRespectingBom(sessFile).data;
      const sessMap = obj?.sessions && typeof obj.sessions === 'object' ? obj.sessions : {};
      for (const [k, sid] of Object.entries(sessMap)) {
        const kind = /^group:/i.test(k) ? 'group' : 'private';
        addRef(kind, maskQqTarget(k), sid);
      }
    } catch { /* ignore */ }
  }

  // 2. 记忆抽取活跃会话 (state/memory-extract-session.json)
  const memSessFile = join(stateDir, 'memory-extract-session.json');
  if (existsSync(memSessFile)) {
    try {
      const obj = readJsonRespectingBom(memSessFile).data;
      if (obj?.sessionId) addRef('memory-extract', '记忆抽取 Agent', obj.sessionId);
    } catch { /* ignore */ }
  }

  // 3. 热词/梗抽取活跃会话 (state/slang-session.json)
  const slangSessFile = join(stateDir, 'slang-session.json');
  if (existsSync(slangSessFile)) {
    try {
      const obj = readJsonRespectingBom(slangSessFile).data;
      if (obj?.sessionId) addRef('slang-extract', '热词抽取 Agent', obj.sessionId);
    } catch { /* ignore */ }
  }

  if (!refs.length) return [];

  const fileMap = findDshSessionFilesMap(dshDir, new Set(refs.map((r) => r.sessionId)));
  const providers = dataDir ? loadProviders(dataDir) : [];
  const aliases = dataDir ? loadAliases(dataDir) : [];

  return refs.map((r) => {
    const fp = fileMap.get(r.sessionId) || '';
    const meta = fp ? inspectDshSessionFile(fp) : null;
    let mtimeIso = '';
    if (fp) {
      try { mtimeIso = localIsoNow(new Date(statSync(fp).mtimeMs)); } catch { mtimeIso = ''; }
    }
    const viaModelHub = meta?.clientProvider === 'modelhub';
    let resolvedUpstream = '';
    if (viaModelHub && meta?.clientRawModel && dataDir) {
      const rt = resolveRoute(meta.clientRawModel, providers, aliases);
      if (rt.ok && rt.candidates.length) {
        resolvedUpstream = `${rt.candidates[0].provider.id}/${rt.candidates[0].model}`;
      }
    }
    return {
      kind: r.kind,
      label: r.label,
      sessionId: r.sessionId,
      workspaceKey: meta?.cwd || '',
      title: meta?.title || r.sessionId,
      dshProvider: meta?.clientProvider || '',
      dshModel: meta?.clientRawModel || '',
      currentModel: meta?.clientModel || '',
      viaModelHub,
      resolvedUpstream,
      lastActiveAt: mtimeIso,
      foundInDsh: Boolean(fp),
    };
  });
}

/**
 * 读取 qq-bridge 模型托管状态（严格只返回模型/线路与脱敏活跃会话信息，不泄露任何 token 或隐私字段）。
 */
export function getQqBridgeStatus({ qqBridgeDir, dshDir, dataDir } = {}) {
  const dir = resolve(qqBridgeDir || defaultQqBridgeDir());
  const cfgPath = join(dir, 'config.json');
  const bakPath = join(dir, 'config.json.bak-before-modelhub');
  if (!existsSync(cfgPath)) {
    return {
      found: false,
      qqBridgeDir: dir,
      managedByHub: false,
      hasBackup: false,
      activeSessions: [],
    };
  }

  let parsed;
  try {
    parsed = readJsonRespectingBom(cfgPath).data;
  } catch (err) {
    return {
      found: true,
      qqBridgeDir: dir,
      error: `读取 qq-bridge/config.json 失败: ${err?.message || err}`,
      managedByHub: false,
      hasBackup: existsSync(bakPath),
      activeSessions: [],
    };
  }

  const dsh = parsed?.dsh && typeof parsed.dsh === 'object' ? parsed.dsh : {};
  const chain = Array.isArray(dsh.channelChain)
    ? dsh.channelChain
        .filter((x) => x && typeof x === 'object' && x.provider && x.model)
        .map((x) => ({ provider: String(x.provider), model: String(x.model) }))
    : [];

  const managedByHub = dsh.provider === 'modelhub'
    || (chain.length > 0 && chain[0].provider === 'modelhub');
  const activeAlias = dsh.provider === 'modelhub'
    ? String(dsh.model || 'qq-chat')
    : (chain[0]?.provider === 'modelhub' ? String(chain[0].model || 'qq-chat') : 'qq-chat');

  let aliasExists = false;
  let aliasTargetsCount = 0;
  if (dataDir) {
    const a = loadAliases(dataDir).find((x) => x.id === activeAlias);
    if (a) {
      aliasExists = true;
      aliasTargetsCount = (a.targets || []).filter((t) => t.enabled !== false).length;
    }
  }

  const activeSessions = discoverQqActiveSessions({ qqBridgeDir: dir, dshDir, dataDir });

  return {
    found: true,
    qqBridgeDir: dir,
    managedByHub,
    activeAlias,
    aliasExists,
    aliasTargetsCount,
    hasBackup: existsSync(bakPath),
    dsh: {
      provider: String(dsh.provider || ''),
      model: String(dsh.model || ''),
      channelPinned: Array.isArray(dsh.channelPinned) ? dsh.channelPinned.map(String) : [],
      channelChain: chain,
    },
    activeSessions,
  };
}

/**
 * 一键托管 qq-bridge 到 ModelHub：
 *   1. 将 qq-bridge 原有 channelChain 中的 OpenAI 兼容路线迁移为 ModelHub 逻辑别名（默认 `qq-chat`）
 *   2. 幂等更新本机 DSH Profile 的 `modelhub` 供应商清单（确保包含 `qq-chat`）
 *   3. 自动备份 `qq-bridge/config.json.bak-before-modelhub`
 *   4. 仅更新 `config.json` 的 `dsh` 模型选择字段，并保留 `deepseek-account/deepseek-flash` 作终极兜底
 */
export function takeoverQqBridge({
  qqBridgeDir,
  dataDir,
  dshDir,
  aliasId = 'qq-chat',
  gatewayUrl = 'http://127.0.0.1:3738/v1',
  syncDshProvider = true,
}) {
  const dir = resolve(qqBridgeDir || defaultQqBridgeDir());
  const cfgPath = join(dir, 'config.json');
  const bakPath = join(dir, 'config.json.bak-before-modelhub');
  if (!existsSync(cfgPath)) {
    throw new Error(`未找到 qq-bridge 配置文件：${cfgPath}`);
  }

  const cleanAlias = sanitizeId(aliasId) || 'qq-chat';
  const { data: cfg, hasBom, eol } = readJsonRespectingBom(cfgPath);
  if (!cfg.dsh || typeof cfg.dsh !== 'object') {
    throw new Error('qq-bridge/config.json 中缺少 dsh 配置段');
  }

  // 读取原始链（优先用首次备份或当前配置提取非 modelhub 的真实上游路线）
  const sourceChain = (() => {
    const cur = Array.isArray(cfg.dsh.channelChain) ? cfg.dsh.channelChain : [];
    const nonHub = cur.filter((x) => x && x.provider && x.provider !== 'modelhub');
    if (nonHub.length) return nonHub;
    if (existsSync(bakPath)) {
      try {
        const bakCfg = readJsonRespectingBom(bakPath).data;
        if (Array.isArray(bakCfg?.dsh?.channelChain)) return bakCfg.dsh.channelChain;
      } catch { /* ignore */ }
    }
    return cur;
  })();

  // 把原链中的 OpenAI 兼容节点迁移为 qq-chat 逻辑别名目标（排除 DSH 私有账号 deepseek-account）
  const existingAlias = loadAliases(dataDir).find((a) => a.id === cleanAlias);
  const migratedTargets = [];
  const seenKey = new Set();
  let fallbackAccountEntry = null;

  for (const item of sourceChain) {
    const prov = String(item?.provider ?? '').trim();
    const mod = String(item?.model ?? '').trim();
    if (!prov || !mod) continue;
    if (prov === 'deepseek-account') {
      fallbackAccountEntry = { provider: prov, model: mod };
      continue;
    }
    if (prov === 'modelhub') continue;
    const key = `${prov}::${mod}`;
    if (seenKey.has(key)) continue;
    seenKey.add(key);
    migratedTargets.push({ providerId: prov, model: mod, enabled: true });
  }

  // 如果原链里没提取到且当前 provider 非 modelhub/deepseek-account，补充进来
  if (!migratedTargets.length && cfg.dsh.provider && cfg.dsh.provider !== 'modelhub' && cfg.dsh.provider !== 'deepseek-account' && cfg.dsh.model) {
    migratedTargets.push({ providerId: String(cfg.dsh.provider), model: String(cfg.dsh.model), enabled: true });
  }

  // 创建或保留已有 qq-chat 逻辑别名
  let aliasSaved = existingAlias || null;
  if (!existingAlias || !existingAlias.targets?.length) {
    const fallbackTargets = migratedTargets.length
      ? migratedTargets
      : [{ providerId: loadProviders(dataDir).find((p) => p.enabled)?.id || 'ollama-local', model: loadProviders(dataDir).find((p) => p.enabled)?.models?.[0] || 'qwen2.5:7b', enabled: true }];
    aliasSaved = upsertAlias(dataDir, {
      id: cleanAlias,
      name: 'QQ 聊天主备链',
      description: '由 ModelHub 统一托管的 QQ-Bridge 主备模型线路，调整此处顺序或模型无需重启 qq-bridge',
      enabled: true,
      targets: fallbackTargets,
    });
  }

  // 检查 qq-chat 目标中哪些供应商已在 ModelHub 启用
  const provMap = new Map(loadProviders(dataDir).map((p) => [p.id, p]));
  const missingProviders = (aliasSaved?.targets || [])
    .map((t) => t.providerId)
    .filter((pid) => !provMap.has(pid) || provMap.get(pid)?.enabled === false);

  // 同步注册/刷新 DSH 的 modelhub 供应商（确保 DSH 认识 modelhub / qq-chat）
  let dshRegisterResult = null;
  if (syncDshProvider) {
    try {
      dshRegisterResult = registerModelHubInDsh({
        dshDir,
        dataDir,
        gatewayUrl,
      });
    } catch (err) {
      dshRegisterResult = { error: err?.message || String(err) };
    }
  }

  // 首次改写前保存完整备份
  let backupCreated = false;
  if (!existsSync(bakPath)) {
    copyFileSync(cfgPath, bakPath);
    backupCreated = true;
  }

  // 构造新 dsh 模型配置段（主走 modelhub/<alias>，末位保留 deepseek-account 终极兜底）
  const nextChain = [{ provider: 'modelhub', model: cleanAlias }];
  if (fallbackAccountEntry) {
    nextChain.push(fallbackAccountEntry);
  } else {
    nextChain.push({ provider: 'deepseek-account', model: 'deepseek-flash' });
  }

  cfg.dsh.provider = 'modelhub';
  cfg.dsh.model = cleanAlias;
  cfg.dsh.channelPinned = ['modelhub'];
  cfg.dsh.channelChain = nextChain;

  atomicWriteJsonRespectingBom(cfgPath, cfg, { hasBom, eol });

  return {
    alias: aliasSaved,
    missingProviders: [...new Set(missingProviders)],
    backupCreated,
    backupPath: bakPath,
    dshRegisterResult,
    status: getQqBridgeStatus({ qqBridgeDir: dir, dataDir }),
  };
}

/**
 * 一键无损还原 qq-bridge/config.json 至托管前状态。
 */
export function restoreQqBridge({ qqBridgeDir, dataDir } = {}) {
  const dir = resolve(qqBridgeDir || defaultQqBridgeDir());
  const cfgPath = join(dir, 'config.json');
  const bakPath = join(dir, 'config.json.bak-before-modelhub');
  if (!existsSync(bakPath)) {
    throw new Error('未找到托管前备份文件 config.json.bak-before-modelhub，无法自动还原');
  }
  // 先校验备份文件本身 JSON 完整合法
  readJsonRespectingBom(bakPath);
  const tmp = `${cfgPath}.tmp-restore-${process.pid}-${randomBytes(4).toString('hex')}`;
  copyFileSync(bakPath, tmp);
  renameSync(tmp, cfgPath);

  return {
    restored: true,
    backupPath: bakPath,
    status: getQqBridgeStatus({ qqBridgeDir: dir, dataDir }),
  };
}
