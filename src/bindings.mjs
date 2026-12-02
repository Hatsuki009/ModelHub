// modelhub/src/bindings.mjs —— 三级联动模型策略（客户端 → 工作区 → 会话）与本机 DSH / fishmem 会话自动发现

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
    id: 'fishmem-studio',
    name: 'fishmem Studio',
    kind: 'fishmem',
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
      note: String(s?.note ?? '').trim(),
      discovered: Boolean(s?.discovered),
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
 *
 * @param {object} doc - loadBindings() 返回值
 * @param {{clientId?: string, workspaceKey?: string, sessionKey?: string, requestedModel?: string}} ctx
 */
export function resolveEffectiveBinding(doc, ctx = {}) {
  const cid = normalizeClientId(ctx.clientId);
  const wMatch = workspaceMatchKey(ctx.workspaceKey);
  const skey = String(ctx.sessionKey ?? '').trim();
  const requestedModel = String(ctx.requestedModel ?? '').trim();

  const client = cid ? doc.clients.find((c) => c.id === cid) : null;
  const workspace = (cid && wMatch)
    ? doc.workspaces.find((w) => w.clientId === cid && workspaceMatchKey(w.key) === wMatch)
    : null;
  const session = (cid && wMatch && skey)
    ? doc.sessions.find((s) => s.clientId === cid && workspaceMatchKey(s.workspaceKey) === wMatch && s.sessionKey === skey)
    : null;

  let boundModel = '';
  let inheritedFrom = 'none'; // 'session' | 'workspace' | 'client' | 'none'

  if (session?.defaultModel) {
    boundModel = session.defaultModel;
    inheritedFrom = 'session';
  } else if (workspace?.defaultModel) {
    boundModel = workspace.defaultModel;
    inheritedFrom = 'workspace';
  } else if (client?.defaultModel) {
    boundModel = client.defaultModel;
    inheritedFrom = 'client';
  }

  const isAutoPlaceholder = !requestedModel
    || requestedModel === 'auto'
    || requestedModel === 'default'
    || requestedModel === 'modelhub-default';

  const overrideMode = client?.overrideMode || 'when-set';
  let effectiveModel = requestedModel;
  let applied = false;

  if (boundModel) {
    if (isAutoPlaceholder || overrideMode === 'when-set') {
      effectiveModel = boundModel;
      applied = true;
    }
  }

  return {
    clientId: cid,
    workspaceKey: workspace?.key || normalizeWorkspaceKey(ctx.workspaceKey),
    sessionKey: skey,
    boundModel,
    inheritedFrom,
    overrideMode,
    effectiveModel,
    applied,
    chain: {
      clientModel: client?.defaultModel || '',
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
 * 读取 DSH `.zstd` 会话首行元数据（仅读取 cwd / id / createdAt 与首条简短标题，不保存正文）。
 */
function inspectDshSessionFile(zstdPath) {
  if (typeof zlib.zstdDecompressSync !== 'function') {
    return { cwd: '', id: '', createdAt: '', title: '' };
  }
  try {
    const raw = readFileSync(zstdPath);
    const text = zlib.zstdDecompressSync(raw).toString('utf8');
    const lines = text.split(/\r?\n/);
    let cwd = '';
    let id = '';
    let createdAt = '';
    let title = '';
    for (let i = 0; i < Math.min(lines.length, 40); i += 1) {
      if (!lines[i].trim()) continue;
      let obj;
      try { obj = JSON.parse(lines[i]); } catch { continue; }
      if (obj.type === 'session') {
        if (obj.cwd) cwd = String(obj.cwd);
        if (obj.id) id = String(obj.id);
        if (obj.createdAt) createdAt = String(obj.createdAt);
      }
      if (!title && (obj.type === 'message' || obj.type === 'user_message' || obj.role === 'user')) {
        const txt = typeof obj.content === 'string'
          ? obj.content
          : (typeof obj.data?.text === 'string' ? obj.data.text : (typeof obj.data?.content === 'string' ? obj.data.content : ''));
        const clean = txt.replace(/\s+/g, ' ').trim();
        if (clean) title = clean.slice(0, 36);
      }
      if (cwd && title) break;
    }
    return { cwd, id, createdAt, title };
  } catch {
    return { cwd: '', id: '', createdAt: '', title: '' };
  }
}

function decodeFallbackDshWsDir(dirName) {
  // 兜底把 --<encoded-path>-- 尽量美化展示
  return String(dirName ?? '').replace(/^--|--$/g, '');
}

/**
 * 自动发现本机 DSH（~/.dsh/sessions）与 fishmem Studio（memory/studio/sessions）的工作区和会话，
 * 以非破坏方式合并进 bindings.json（绝不覆盖用户已设置的模型绑定）。
 */
export function discoverLocalContexts(dataDir, opts = {}) {
  const dshDir = resolve(opts.dshDir || defaultDshDir());
  const defaultFishmemRoot = process.env.FISHMEM_MEMORY_DIR
    || resolve(HERE, '..', '..', 'fishmem', 'memory');
  const fishmemRoot = resolve(opts.fishmemRoot || defaultFishmemRoot);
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

  const mergeSession = (clientId, workspaceKey, sessionKey, title, lastSeenAt) => {
    const wMatch = workspaceMatchKey(workspaceKey);
    const existing = doc.sessions.find(
      (s) => s.clientId === clientId && workspaceMatchKey(s.workspaceKey) === wMatch && s.sessionKey === sessionKey,
    );
    if (existing) {
      if (lastSeenAt && lastSeenAt > (existing.lastSeenAt || '')) existing.lastSeenAt = lastSeenAt;
      if (title && existing.title === existing.sessionKey) existing.title = title;
      existing.discovered = true;
      return existing;
    }
    const created = {
      clientId,
      workspaceKey: normalizeWorkspaceKey(workspaceKey),
      sessionKey,
      title: title || sessionKey,
      defaultModel: '',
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
        mergeSession('dsh', wsObj.key, sid, label, localIsoNow(new Date(item.mtimeMs)));
      }
    }
  }

  // 2. 发现本机 fishmem Studio 会话
  const fishSessDir = join(fishmemRoot, 'studio', 'sessions');
  if (existsSync(fishSessDir)) {
    ensureClient('fishmem-studio', DEFAULT_CLIENTS[1]);
    const files = readdirSync(fishSessDir).filter((f) => f.endsWith('.json'));
    if (files.length) {
      const wsObj = mergeWorkspace('fishmem-studio', fishmemRoot, 'fishmem 主记忆库', localIsoNow());
      for (const f of files) {
        const obj = safeReadJson(join(fishSessDir, f), null);
        if (!obj || typeof obj.id !== 'string') continue;
        mergeSession(
          'fishmem-studio',
          wsObj.key,
          obj.id,
          obj.title || obj.id,
          obj.updatedAt || obj.createdAt || localIsoNow(),
        );
      }
    }
  }

  const saved = saveBindings(dataDir, doc);
  return {
    discoveredWorkspaces,
    discoveredSessions,
    dshFound: existsSync(dshSessRoot),
    fishmemFound: existsSync(fishSessDir),
    ...buildBindingsView(saved),
  };
}
