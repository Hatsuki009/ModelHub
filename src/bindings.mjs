// modelhub/src/bindings.mjs —— 三级联动模型策略（客户端 → 工作区 → 会话）与本机 DSH / memorycore 会话自动发现

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as zlib from 'node:zlib';
import { atomicWriteJson, localIsoNow, safeReadJson, sanitizeId } from './store.mjs';
import { defaultDshDir } from './dsh-importer.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

export const DEFAULT_CLIENTS = [
  {
    id: 'dsh',
    name: 'DSH (DeepSeek Harness)',
    kind: 'dsh',
    defaultModel: '',
    overrideMode: 'when-set', // 'when-set' | 'auto-only'
    note: '本机 DeepSeek Harness，可自动扫描 ~/.dsh/sessions 下的工作区与会话',
  },
  {
    id: 'memorycore-studio',
    name: 'MemoryCore Studio',
    kind: 'memorycore',
    defaultModel: '',
    overrideMode: 'when-set',
    note: '本机独立记忆工作台 (3737)，请求自动携带工作区与会话上下文',
  },
  {
    id: 'cursor',
    name: 'Cursor',
    kind: 'ide',
    defaultModel: '',
    overrideMode: 'when-set',
    note: '通过 mh-cursor 接入，可按项目工作区设置默认模型',
  },
];

export function bindingsPath(dataDir) {
  return join(dataDir, 'bindings.json');
}

export function normalizeClientId(raw) {
  return sanitizeId(String(raw ?? '').toLowerCase());
}

/** 规范化工作区路径/键（用于跨大小写/斜杠精确匹配）。 */
export function normalizeWorkspaceKey(raw) {
  const s = String(raw ?? '').trim().replace(/\//g, '\\').replace(/\\+$/, '');
  return s;
}

function workspaceMatchKey(raw) {
  return normalizeWorkspaceKey(raw).toLowerCase();
}

export function workspaceDisplayName(wsKey) {
  const clean = normalizeWorkspaceKey(wsKey);
  if (!clean) return '默认工作区';
  const base = basename(clean);
  return base || clean;
}

function normalizeBindingDoc(raw) {
  const clientsRaw = Array.isArray(raw?.clients) ? raw.clients : DEFAULT_CLIENTS;
  const clients = [];
  const seenClient = new Set();
  for (const c of clientsRaw) {
    const id = normalizeClientId(c?.id);
    if (!id || seenClient.has(id)) continue;
    seenClient.add(id);
    clients.push({
      id,
      name: String(c?.name ?? id).trim() || id,
      kind: String(c?.kind ?? 'custom').trim() || 'custom',
      defaultModel: String(c?.defaultModel ?? '').trim(),
      overrideMode: c?.overrideMode === 'auto-only' ? 'auto-only' : 'when-set',
      note: String(c?.note ?? '').trim(),
      revision: Number(c?.revision) || 0,
      updatedAt: String(c?.updatedAt ?? ''),
    });
  }

  const workspaces = [];
  const seenWs = new Set();
  for (const w of Array.isArray(raw?.workspaces) ? raw.workspaces : []) {
    const clientId = normalizeClientId(w?.clientId);
    const key = normalizeWorkspaceKey(w?.key);
    if (!clientId || !key) continue;
    const uniq = `${clientId}::${workspaceMatchKey(key)}`;
    if (seenWs.has(uniq)) continue;
    seenWs.add(uniq);
    workspaces.push({
      clientId,
      key,
      name: String(w?.name ?? workspaceDisplayName(key)).trim() || workspaceDisplayName(key),
      defaultModel: String(w?.defaultModel ?? '').trim(),
      note: String(w?.note ?? '').trim(),
      discovered: Boolean(w?.discovered),
      revision: Number(w?.revision) || 0,
      lastSeenAt: String(w?.lastSeenAt ?? ''),
      updatedAt: String(w?.updatedAt ?? ''),
    });
  }

  const sessions = [];
  const seenSess = new Set();
  for (const s of Array.isArray(raw?.sessions) ? raw.sessions : []) {
    const clientId = normalizeClientId(s?.clientId);
    const workspaceKey = normalizeWorkspaceKey(s?.workspaceKey);
    const sessionKey = String(s?.sessionKey ?? '').trim();
    if (!clientId || !workspaceKey || !sessionKey) continue;
    const uniq = `${clientId}::${workspaceMatchKey(workspaceKey)}::${sessionKey}`;
    if (seenSess.has(uniq)) continue;
    seenSess.add(uniq);
    sessions.push({
      clientId,
      workspaceKey,
      sessionKey,
      title: String(s?.title ?? sessionKey).trim() || sessionKey,
      defaultModel: String(s?.defaultModel ?? '').trim(),
      clientModel: String(s?.clientModel ?? '').trim(),
      clientProvider: String(s?.clientProvider ?? '').trim(),
      clientRawModel: String(s?.clientRawModel ?? '').trim(),
      managedByHub: Boolean(s?.managedByHub || String(s?.clientProvider ?? '').trim() === 'modelhub'),
      sourceFile: String(s?.sourceFile ?? '').trim(),
      note: String(s?.note ?? '').trim(),
      discovered: Boolean(s?.discovered),
      revision: Number(s?.revision) || 0,
      lastSeenAt: String(s?.lastSeenAt ?? ''),
      updatedAt: String(s?.updatedAt ?? ''),
    });
  }

  return { schema: 1, clients, workspaces, sessions };
}

export function loadBindings(dataDir) {
  const fp = bindingsPath(dataDir);
  const saved = safeReadJson(fp, null);
  if (saved && typeof saved === 'object') {
    return normalizeBindingDoc(saved);
  }
  const initial = normalizeBindingDoc({ clients: DEFAULT_CLIENTS, workspaces: [], sessions: [] });
  atomicWriteJson(fp, initial);
  return initial;
}

export function saveBindings(dataDir, doc) {
  const norm = normalizeBindingDoc(doc);
  atomicWriteJson(bindingsPath(dataDir), norm);
  return norm;
}

export function upsertClient(dataDir, input) {
  const id = normalizeClientId(input?.id || input?.name);
  if (!id) throw new Error('客户端 ID 不能为空');
  const doc = loadBindings(dataDir);
  const idx = doc.clients.findIndex((c) => c.id === id);
  const prev = idx >= 0 ? doc.clients[idx] : {};
  const next = {
    ...prev,
    id,
    name: String(input?.name ?? prev.name ?? id).trim() || id,
    kind: String(input?.kind ?? prev.kind ?? 'custom').trim() || 'custom',
    defaultModel: input?.defaultModel !== undefined ? String(input.defaultModel ?? '').trim() : (prev.defaultModel ?? ''),
    overrideMode: input?.overrideMode !== undefined
      ? (input.overrideMode === 'auto-only' ? 'auto-only' : 'when-set')
      : (prev.overrideMode ?? 'when-set'),
    note: input?.note !== undefined ? String(input.note ?? '').trim() : (prev.note ?? ''),
    revision: Date.now(),
    updatedAt: localIsoNow(),
  };
  if (idx >= 0) doc.clients[idx] = next;
  else doc.clients.push(next);
  saveBindings(dataDir, doc);
  return next;
}

export function deleteClient(dataDir, clientId) {
  const id = normalizeClientId(clientId);
  const doc = loadBindings(dataDir);
  const before = doc.clients.length;
  doc.clients = doc.clients.filter((c) => c.id !== id);
  doc.workspaces = doc.workspaces.filter((w) => w.clientId !== id);
  doc.sessions = doc.sessions.filter((s) => s.clientId !== id);
  if (doc.clients.length === before) return false;
  saveBindings(dataDir, doc);
  return true;
}

export function upsertWorkspace(dataDir, input) {
  const clientId = normalizeClientId(input?.clientId);
  const key = normalizeWorkspaceKey(input?.key);
  if (!clientId) throw new Error('所属客户端 ID 不能为空');
  if (!key) throw new Error('工作区路径/标识不能为空');

  const doc = loadBindings(dataDir);
  if (!doc.clients.some((c) => c.id === clientId)) {
    doc.clients.push({
      id: clientId,
      name: clientId,
      kind: 'custom',
      defaultModel: '',
      overrideMode: 'when-set',
      note: '',
      updatedAt: localIsoNow(),
    });
  }
  const match = workspaceMatchKey(key);
  const idx = doc.workspaces.findIndex((w) => w.clientId === clientId && workspaceMatchKey(w.key) === match);
  const prev = idx >= 0 ? doc.workspaces[idx] : {};
  const next = {
    ...prev,
    clientId,
    key: prev.key || key,
    name: String(input?.name ?? prev.name ?? workspaceDisplayName(key)).trim() || workspaceDisplayName(key),
    defaultModel: input?.defaultModel !== undefined ? String(input.defaultModel ?? '').trim() : (prev.defaultModel ?? ''),
    note: input?.note !== undefined ? String(input.note ?? '').trim() : (prev.note ?? ''),
    discovered: input?.discovered !== undefined ? Boolean(input.discovered) : Boolean(prev.discovered),
    revision: Date.now(),
    lastSeenAt: String(input?.lastSeenAt ?? prev.lastSeenAt ?? localIsoNow()),
    updatedAt: localIsoNow(),
  };
  if (idx >= 0) doc.workspaces[idx] = next;
  else doc.workspaces.push(next);
  saveBindings(dataDir, doc);
  return next;
}

export function deleteWorkspace(dataDir, clientId, workspaceKey) {
  const cid = normalizeClientId(clientId);
  const wMatch = workspaceMatchKey(workspaceKey);
  const doc = loadBindings(dataDir);
  const before = doc.workspaces.length;
  doc.workspaces = doc.workspaces.filter((w) => !(w.clientId === cid && workspaceMatchKey(w.key) === wMatch));
  doc.sessions = doc.sessions.filter((s) => !(s.clientId === cid && workspaceMatchKey(s.workspaceKey) === wMatch));
  if (doc.workspaces.length === before) return false;
  saveBindings(dataDir, doc);
  return true;
}

export function upsertSession(dataDir, input) {
  const clientId = normalizeClientId(input?.clientId);
  const workspaceKey = normalizeWorkspaceKey(input?.workspaceKey);
  const sessionKey = String(input?.sessionKey ?? '').trim();
  if (!clientId) throw new Error('所属客户端 ID 不能为空');
  if (!workspaceKey) throw new Error('所属工作区不能为空');
  if (!sessionKey) throw new Error('会话 ID 不能为空');

  const doc = loadBindings(dataDir);
  const wMatch = workspaceMatchKey(workspaceKey);
  let ws = doc.workspaces.find((w) => w.clientId === clientId && workspaceMatchKey(w.key) === wMatch);
  if (!ws) {
    ws = {
      clientId,
      key: workspaceKey,
      name: workspaceDisplayName(workspaceKey),
      defaultModel: '',
      note: '',
      discovered: false,
      lastSeenAt: localIsoNow(),
      updatedAt: localIsoNow(),
    };
    doc.workspaces.push(ws);
  }
  const idx = doc.sessions.findIndex(
    (s) => s.clientId === clientId && workspaceMatchKey(s.workspaceKey) === wMatch && s.sessionKey === sessionKey,
  );
  const prev = idx >= 0 ? doc.sessions[idx] : {};
  const next = {
    ...prev,
    clientId,
    workspaceKey: ws.key,
    sessionKey,
    title: String(input?.title ?? prev.title ?? sessionKey).trim() || sessionKey,
    defaultModel: input?.defaultModel !== undefined ? String(input.defaultModel ?? '').trim() : (prev.defaultModel ?? ''),
    note: input?.note !== undefined ? String(input.note ?? '').trim() : (prev.note ?? ''),
    discovered: input?.discovered !== undefined ? Boolean(input.discovered) : Boolean(prev.discovered),
    revision: Date.now(),
    lastSeenAt: String(input?.lastSeenAt ?? prev.lastSeenAt ?? localIsoNow()),
    updatedAt: localIsoNow(),
  };
  if (idx >= 0) doc.sessions[idx] = next;
  else doc.sessions.push(next);
  saveBindings(dataDir, doc);
  return next;
}

export function deleteSession(dataDir, clientId, workspaceKey, sessionKey) {
  const cid = normalizeClientId(clientId);
  const wMatch = workspaceMatchKey(workspaceKey);
  const skey = String(sessionKey ?? '').trim();
  const doc = loadBindings(dataDir);
  const before = doc.sessions.length;
  doc.sessions = doc.sessions.filter(
    (s) => !(s.clientId === cid && workspaceMatchKey(s.workspaceKey) === wMatch && s.sessionKey === skey),
  );
  if (doc.sessions.length === before) return false;
  saveBindings(dataDir, doc);
  return true;
}

/**
 * 三级继承解析（核心规则：会话 → 工作区 → 客户端 → 原始请求模型）。
 * 同时原生支持通过请求体 model 传入 `sess:<id>` / `ws:<name>` 虚拟模型 ID，
 * 让不支持自定义 HTTP Header 的客户端（如 DSH 走 modelhub 供应商）也能精确按工作区/会话路由！
 *
 * @param {object} doc - loadBindings() 返回值
 * @param {{clientId?: string, workspaceKey?: string, sessionKey?: string, requestedModel?: string}} ctx
 */
export function resolveEffectiveBinding(doc, ctx = {}) {
  const cid = normalizeClientId(ctx.clientId);
  let wMatch = workspaceMatchKey(ctx.workspaceKey);
  let skey = String(ctx.sessionKey ?? '').trim();
  const requestedModel = String(ctx.requestedModel ?? '').trim();

  // 解析虚拟模型 ID：sess:<sessionId> 或 ws:<workspaceName>
  let virtualHint = '';
  let resolvedClientId = cid;
  if (/^sess:/i.test(requestedModel)) {
    const token = requestedModel.slice(5).trim();
    if (token) {
      const hit = doc.sessions.find((s) => (!cid || s.clientId === cid) && s.sessionKey === token)
        || doc.sessions.find((s) => (!cid || s.clientId === cid) && s.sessionKey.startsWith(token))
        || doc.sessions.find((s) => s.sessionKey === token || s.sessionKey.startsWith(token));
      if (hit) {
        resolvedClientId = hit.clientId;
        wMatch = workspaceMatchKey(hit.workspaceKey);
        skey = hit.sessionKey;
        virtualHint = 'session';
      }
    }
  } else if (/^ws:/i.test(requestedModel)) {
    const token = requestedModel.slice(3).trim().toLowerCase();
    if (token) {
      const hit = doc.workspaces.find((w) => (!cid || w.clientId === cid) && (w.name.toLowerCase() === token || workspaceMatchKey(w.key) === token))
        || doc.workspaces.find((w) => w.name.toLowerCase() === token || workspaceMatchKey(w.key) === token);
      if (hit) {
        resolvedClientId = hit.clientId;
        wMatch = workspaceMatchKey(hit.key);
        virtualHint = 'workspace';
      }
    }
  }

  const client = resolvedClientId ? doc.clients.find((c) => c.id === resolvedClientId) : null;
  // 若仅传了 sessionKey 未传 workspaceKey，自动按 sessionKey 反查其所属工作区（方便 qq-bridge 等调用方直接查）
  let session = null;
  if (skey) {
    if (resolvedClientId && wMatch) {
      session = doc.sessions.find((s) => s.clientId === resolvedClientId && workspaceMatchKey(s.workspaceKey) === wMatch && s.sessionKey === skey) || null;
    } else if (resolvedClientId) {
      session = doc.sessions.find((s) => s.clientId === resolvedClientId && s.sessionKey === skey) || null;
      if (session && !wMatch) wMatch = workspaceMatchKey(session.workspaceKey);
    } else {
      session = doc.sessions.find((s) => s.sessionKey === skey) || null;
      if (session) {
        resolvedClientId = session.clientId;
        if (!wMatch) wMatch = workspaceMatchKey(session.workspaceKey);
      }
    }
  }
  const resolvedClient = resolvedClientId ? (client || doc.clients.find((c) => c.id === resolvedClientId)) : null;
  const workspace = (resolvedClientId && wMatch)
    ? doc.workspaces.find((w) => w.clientId === resolvedClientId && workspaceMatchKey(w.key) === wMatch)
    : null;

  let boundModel = '';
  let inheritedFrom = 'none'; // 'session' | 'workspace' | 'client' | 'none'
  let bindingUpdatedAt = '';
  let bindingRevision = 0;

  if (session?.defaultModel) {
    boundModel = session.defaultModel;
    inheritedFrom = 'session';
    bindingUpdatedAt = session.updatedAt || '';
    bindingRevision = Number(session.revision) || 0;
  } else if (workspace?.defaultModel) {
    boundModel = workspace.defaultModel;
    inheritedFrom = 'workspace';
    bindingUpdatedAt = workspace.updatedAt || '';
    bindingRevision = Number(workspace.revision) || 0;
  } else if (resolvedClient?.defaultModel) {
    boundModel = resolvedClient.defaultModel;
    inheritedFrom = 'client';
    bindingUpdatedAt = resolvedClient.updatedAt || '';
    bindingRevision = Number(resolvedClient.revision) || 0;
  }

  const isAutoPlaceholder = !requestedModel
    || requestedModel === 'auto'
    || requestedModel === 'default'
    || requestedModel === 'dsh-default'
    || requestedModel === 'modelhub-default'
    || Boolean(virtualHint);

  const overrideMode = resolvedClient?.overrideMode || 'when-set';
  let effectiveModel = requestedModel;
  let applied = false;

  if (boundModel) {
    if (isAutoPlaceholder || overrideMode === 'when-set') {
      effectiveModel = boundModel;
      applied = true;
    }
  }

  const cleanBound = boundModel.startsWith('modelhub/') ? boundModel.slice('modelhub/'.length) : boundModel;

  return {
    clientId: resolvedClientId,
    workspaceKey: workspace?.key || session?.workspaceKey || normalizeWorkspaceKey(ctx.workspaceKey),
    sessionKey: skey,
    virtualHint,
    boundModel,
    inheritedFrom,
    bindingUpdatedAt,
    bindingRevision,
    overrideMode,
    effectiveModel,
    applied,
    dshTarget: boundModel ? { provider: 'modelhub', model: cleanBound } : null,
    chain: {
      clientModel: resolvedClient?.defaultModel || '',
      workspaceModel: workspace?.defaultModel || '',
      sessionModel: session?.defaultModel || '',
    },
  };
}

/**
 * 构建带「当前实际生效模型与继承来源」计算结果的树形结构，供三栏联动界面渲染。
 */
export function buildBindingsView(doc) {
  const clients = doc.clients.map((c) => {
    const wsList = doc.workspaces
      .filter((w) => w.clientId === c.id)
      .sort((a, b) => String(b.lastSeenAt || b.updatedAt).localeCompare(String(a.lastSeenAt || a.updatedAt)));

    const workspaces = wsList.map((w) => {
      const wsEff = resolveEffectiveBinding(doc, { clientId: c.id, workspaceKey: w.key });
      const sessList = doc.sessions
        .filter((s) => s.clientId === c.id && workspaceMatchKey(s.workspaceKey) === workspaceMatchKey(w.key))
        .sort((a, b) => String(b.lastSeenAt || b.updatedAt).localeCompare(String(a.lastSeenAt || a.updatedAt)));

      const sessions = sessList.map((s) => {
        const sEff = resolveEffectiveBinding(doc, {
          clientId: c.id,
          workspaceKey: w.key,
          sessionKey: s.sessionKey,
        });
        return {
          ...s,
          effectiveModel: sEff.boundModel,
          inheritedFrom: sEff.inheritedFrom,
        };
      });

      return {
        ...w,
        effectiveModel: wsEff.boundModel,
        inheritedFrom: wsEff.inheritedFrom,
        sessionCount: sessions.length,
        sessions,
      };
    });

    const totalSessions = workspaces.reduce((acc, w) => acc + w.sessionCount, 0);
    return {
      ...c,
      workspaceCount: workspaces.length,
      sessionCount: totalSessions,
      workspaces,
    };
  });

  return { clients };
}

/**
 * 读取 DSH `.zstd` 会话元数据：
 *   - cwd / id / createdAt（session 行）
 *   - 真实会话标题（最新 session/title，兜底首条用户消息前 36 字）
 *   - 当前正在使用的模型（最新 model/selection，兜底最新 request/context）
 */
export function inspectDshSessionFile(zstdPath) {
  if (typeof zlib.zstdDecompressSync !== 'function') {
    return {
      cwd: '',
      id: '',
      createdAt: '',
      title: '',
      clientProvider: '',
      clientRawModel: '',
      clientModel: '',
    };
  }
  try {
    const raw = readFileSync(zstdPath);
    const text = zlib.zstdDecompressSync(raw).toString('utf8');
    const lines = text.split(/\r?\n/);
    let cwd = '';
    let id = '';
    let createdAt = '';
    let sessionTitle = '';
    let fallbackUserTitle = '';
    let selProvider = '';
    let selModel = '';
    let ctxProvider = '';
    let ctxModel = '';

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (!line || line[0] !== '{') continue;
      // 快速字符串预筛选，跳过大块 assistant/tool 正文 JSON.parse，显著提速
      const isMeta = line.includes('"type":"session"')
        || line.includes('"type":"session/title"')
        || line.includes('"type":"model/selection"')
        || line.includes('"type":"request/context"')
        || (!fallbackUserTitle && (line.includes('"type":"user/message"') || line.includes('"type":"user_message"')));
      if (!isMeta) continue;

      let obj;
      try { obj = JSON.parse(line); } catch { continue; }
      if (obj.type === 'session') {
        if (obj.cwd) cwd = String(obj.cwd);
        if (obj.id) id = String(obj.id);
        if (obj.createdAt) createdAt = String(obj.createdAt);
      } else if (obj.type === 'session/title' && obj.data?.title) {
        sessionTitle = String(obj.data.title).replace(/\s+/g, ' ').trim().slice(0, 48);
      } else if (obj.type === 'model/selection' && obj.data?.model) {
        selProvider = String(obj.data.provider ?? '').trim();
        selModel = String(obj.data.model ?? '').trim();
      } else if (obj.type === 'request/context' && obj.data?.model) {
        ctxProvider = String(obj.data.provider ?? '').trim();
        ctxModel = String(obj.data.model ?? '').trim();
      } else if (!fallbackUserTitle && (obj.type === 'user/message' || obj.type === 'user_message')) {
        const txt = typeof obj.data?.text === 'string'
          ? obj.data.text
          : (typeof obj.data?.content === 'string' ? obj.data.content : '');
        const clean = txt.replace(/\s+/g, ' ').trim();
        if (clean) fallbackUserTitle = clean.slice(0, 36);
      }
    }

    const clientProvider = selProvider || ctxProvider;
    const clientRawModel = selModel || ctxModel;
    const clientModel = clientProvider && clientRawModel
      ? `${clientProvider}/${clientRawModel}`
      : clientRawModel;

    return {
      cwd,
      id,
      createdAt,
      title: sessionTitle || fallbackUserTitle,
      clientProvider,
      clientRawModel,
      clientModel,
    };
  } catch {
    return {
      cwd: '',
      id: '',
      createdAt: '',
      title: '',
      clientProvider: '',
      clientRawModel: '',
      clientModel: '',
    };
  }
}

function decodeFallbackDshWsDir(dirName) {
  // 兜底把 --<encoded-path>-- 尽量美化展示
  return String(dirName ?? '').replace(/^--|--$/g, '');
}

/**
 * 自动发现本机 DSH（~/.dsh/sessions）与 memorycore Studio（memory/studio/sessions）的工作区和会话，
 * 以非破坏方式合并进 bindings.json（绝不覆盖用户已设置的模型绑定）。
 */
export function discoverLocalContexts(dataDir, opts = {}) {
  const dshDir = resolve(opts.dshDir || defaultDshDir());
  const defaultMemoryCoreRoot = process.env.MEMORYCORE_MEMORY_DIR
    || resolve(HERE, '..', '..', 'memorycore', 'memory');
  const memorycoreRoot = resolve(opts.memorycoreRoot || defaultMemoryCoreRoot);
  const includeTemp = Boolean(opts.includeTemp);
  const maxSessionsPerWorkspace = Number(opts.maxSessionsPerWorkspace) || 25;

  const doc = loadBindings(dataDir);
  let discoveredWorkspaces = 0;
  let discoveredSessions = 0;

  const ensureClient = (id, defaults) => {
    if (!doc.clients.some((c) => c.id === id)) {
      doc.clients.push({ ...defaults, id, updatedAt: localIsoNow() });
    }
  };

  const mergeWorkspace = (clientId, key, name, lastSeenAt) => {
    const cleanKey = normalizeWorkspaceKey(key);
    const wMatch = workspaceMatchKey(cleanKey);
    const existing = doc.workspaces.find((w) => w.clientId === clientId && workspaceMatchKey(w.key) === wMatch);
    if (existing) {
      if (lastSeenAt && lastSeenAt > (existing.lastSeenAt || '')) existing.lastSeenAt = lastSeenAt;
      existing.discovered = true;
      return existing;
    }
    const created = {
      clientId,
      key: cleanKey,
      name: name || workspaceDisplayName(cleanKey),
      defaultModel: '',
      note: '',
      discovered: true,
      lastSeenAt: lastSeenAt || localIsoNow(),
      updatedAt: localIsoNow(),
    };
    doc.workspaces.push(created);
    discoveredWorkspaces += 1;
    return created;
  };

  const mergeSession = (clientId, workspaceKey, sessionKey, info = {}) => {
    const title = info.title || '';
    const lastSeenAt = info.lastSeenAt || '';
    const clientProvider = String(info.clientProvider ?? '').trim();
    const clientRawModel = String(info.clientRawModel ?? '').trim();
    const clientModel = String(info.clientModel ?? '').trim();
    const sourceFile = String(info.sourceFile ?? '').trim();
    const managedByHub = clientProvider === 'modelhub';

    const wMatch = workspaceMatchKey(workspaceKey);
    const existing = doc.sessions.find(
      (s) => s.clientId === clientId && workspaceMatchKey(s.workspaceKey) === wMatch && s.sessionKey === sessionKey,
    );
    if (existing) {
      if (lastSeenAt && lastSeenAt > (existing.lastSeenAt || '')) existing.lastSeenAt = lastSeenAt;
      if (title && (existing.title === existing.sessionKey || existing.discovered)) existing.title = title;
      if (clientModel) {
        existing.clientProvider = clientProvider;
        existing.clientRawModel = clientRawModel;
        existing.clientModel = clientModel;
        existing.managedByHub = managedByHub;
      }
      if (sourceFile) existing.sourceFile = sourceFile;
      existing.discovered = true;
      return existing;
    }
    const created = {
      clientId,
      workspaceKey: normalizeWorkspaceKey(workspaceKey),
      sessionKey,
      title: title || sessionKey,
      defaultModel: '',
      clientProvider,
      clientRawModel,
      clientModel,
      managedByHub,
      sourceFile,
      note: '',
      discovered: true,
      lastSeenAt: lastSeenAt || localIsoNow(),
      updatedAt: localIsoNow(),
    };
    doc.sessions.push(created);
    discoveredSessions += 1;
    return created;
  };

  // 1. 发现本机 DSH 工作区与会话
  const dshSessRoot = join(dshDir, 'sessions');
  if (existsSync(dshSessRoot)) {
    ensureClient('dsh', DEFAULT_CLIENTS[0]);
    for (const wsDirName of readdirSync(dshSessRoot)) {
      const wsFull = join(dshSessRoot, wsDirName);
      let wsStat;
      try { wsStat = statSync(wsFull); } catch { continue; }
      if (!wsStat.isDirectory()) continue;

      if (!includeTemp && /AppData-Local-Temp|dsh-probe-/i.test(wsDirName)) {
        continue;
      }

      const sessEntries = [];
      for (const sName of readdirSync(wsFull)) {
        const sFull = join(wsFull, sName);
        try {
          const st = statSync(sFull);
          if (!st.isDirectory()) continue;
          const zstdFile = join(sFull, 'session.v4.jsonl.zstd');
          const mtimeMs = existsSync(zstdFile) ? statSync(zstdFile).mtimeMs : st.mtimeMs;
          sessEntries.push({ sName, sFull, zstdFile, mtimeMs });
        } catch {
          continue;
        }
      }
      if (!sessEntries.length) continue;

      sessEntries.sort((a, b) => b.mtimeMs - a.mtimeMs);
      const topSess = sessEntries.slice(0, maxSessionsPerWorkspace);

      let realCwd = '';
      const inspected = [];
      for (const item of topSess) {
        const meta = existsSync(item.zstdFile) ? inspectDshSessionFile(item.zstdFile) : {};
        if (!realCwd && meta.cwd) realCwd = meta.cwd;
        inspected.push({ ...item, meta });
      }

      const wsKey = realCwd || decodeFallbackDshWsDir(wsDirName);
      if (!includeTemp && /\\AppData\\Local\\Temp\\/i.test(wsKey)) continue;

      const latestIso = localIsoNow(new Date(topSess[0].mtimeMs));
      const wsObj = mergeWorkspace('dsh', wsKey, workspaceDisplayName(wsKey), latestIso);

      for (const item of inspected) {
        const sid = item.meta.id || item.sName;
        const label = item.meta.title || sid;
        mergeSession('dsh', wsObj.key, sid, {
          title: label,
          lastSeenAt: localIsoNow(new Date(item.mtimeMs)),
          clientProvider: item.meta.clientProvider,
          clientRawModel: item.meta.clientRawModel,
          clientModel: item.meta.clientModel,
          sourceFile: item.zstdFile,
        });
      }
    }
  }

  // 2. 发现本机 memorycore Studio 会话（只读）
  const fishSessDir = join(memorycoreRoot, 'studio', 'sessions');
  const fishProviders = safeReadJson(join(memorycoreRoot, 'studio', 'providers.json'), []);
  const fishProvMap = new Map(Array.isArray(fishProviders) ? fishProviders.map((p) => [p.id, p]) : []);
  if (existsSync(fishSessDir)) {
    ensureClient('memorycore-studio', DEFAULT_CLIENTS[1]);
    const files = readdirSync(fishSessDir).filter((f) => f.endsWith('.json'));
    if (files.length) {
      const wsObj = mergeWorkspace('memorycore-studio', memorycoreRoot, 'MemoryCore 主记忆库', localIsoNow());
      for (const f of files) {
        const obj = safeReadJson(join(fishSessDir, f), null);
        if (!obj || typeof obj.id !== 'string') continue;
        const pObj = fishProvMap.get(obj.providerId);
        const isHub = Boolean(pObj && /^https?:\/\/(127\.0\.0\.1|localhost):3738/i.test(String(pObj.baseUrl || '')));
        mergeSession('memorycore-studio', wsObj.key, obj.id, {
          title: obj.title || obj.id,
          lastSeenAt: obj.updatedAt || obj.createdAt || localIsoNow(),
          clientProvider: isHub ? 'modelhub' : (obj.providerId || ''),
          clientRawModel: pObj?.model || '',
          clientModel: pObj?.model ? `${isHub ? 'modelhub' : (obj.providerId || 'studio')}/${pObj.model}` : '',
        });
      }
    }
  }

  const saved = saveBindings(dataDir, doc);
  return {
    discoveredWorkspaces,
    discoveredSessions,
    dshFound: existsSync(dshSessRoot),
    memorycoreFound: existsSync(fishSessDir),
    ...buildBindingsView(saved),
  };
}

/**
 * 将客户端当前在用的非 modelhub 模型批量拉齐到 ModelHub 会话绑定（便于首次接管时保留原模型习惯）。
 */
export function pullClientModelsToBindings(dataDir, opts = {}) {
  const clientId = normalizeClientId(opts.clientId || 'dsh');
  const wMatch = opts.workspaceKey ? workspaceMatchKey(opts.workspaceKey) : '';
  const onlyEmpty = opts.onlyEmpty !== false;
  const doc = loadBindings(dataDir);
  let updated = 0;

  for (const s of doc.sessions) {
    if (s.clientId !== clientId) continue;
    if (wMatch && workspaceMatchKey(s.workspaceKey) !== wMatch) continue;
    if (!s.clientModel || s.managedByHub || s.clientProvider === 'modelhub') continue;
    if (onlyEmpty && s.defaultModel) continue;
    // 跳过 DSH 官方内置账号协议（如 deepseek-account），仅对齐已导入或标准 provider/model
    s.defaultModel = s.clientModel;
    s.updatedAt = localIsoNow();
    updated += 1;
  }

  const saved = saveBindings(dataDir, doc);
  return { updated, ...buildBindingsView(saved) };
}
