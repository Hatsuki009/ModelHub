// modelhub/src/store.mjs —— 本地配置原子读写、校验与密钥脱敏（前端永不明文回显）

import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { DEFAULT_ALIASES, DEFAULT_PROVIDERS, DEFAULT_SETTINGS } from './defaults.mjs';
import { normalizePrivacyMaskConfig } from './privacy.mjs';
import {
  decryptSecret,
  encryptSecret,
  hardenPathPermissions,
  isEncryptedValue,
} from './vault.mjs';

export function localIsoNow(d = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const hh = pad(Math.floor(Math.abs(off) / 60));
  const mm = pad(Math.abs(off) % 60);
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T`
    + `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${hh}:${mm}`
  );
}

export function atomicWriteJson(filePath, obj, { sensitive = false } = {}) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  if (sensitive) hardenPathPermissions(dir, { isDir: true });
  const rand = randomBytes(4).toString('hex');
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${rand}`;
  writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, sensitive ? { encoding: 'utf8', mode: 0o600 } : 'utf8');
  renameSync(tmp, filePath);
  if (sensitive) hardenPathPermissions(filePath, { isDir: false });
}

export function safeReadJson(filePath, fallback) {
  try {
    if (!existsSync(filePath)) return fallback;
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

export function maskKey(k) {
  const s = String(k ?? '').trim();
  if (!s) return '';
  if (s.length <= 8) return '***';
  return `${s.slice(0, 4)}…${s.slice(-4)}`;
}

export function sanitizeId(raw) {
  return String(raw ?? '')
    .trim()
    .replace(/[^a-zA-Z0-9._-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

export function normalizeBaseUrl(raw) {
  const s = String(raw ?? '').trim().replace(/\/+$/, '');
  return s;
}

export function normalizeModels(models) {
  if (typeof models === 'string') {
    models = models.split(/[\n,]+/);
  }
  if (!Array.isArray(models)) return [];
  const seen = new Set();
  const out = [];
  for (const item of models) {
    const m = String(item ?? '').trim();
    if (!m || seen.has(m)) continue;
    seen.add(m);
    out.push(m);
  }
  return out;
}

export function normalizeExtraHeaders(headers) {
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return {};
  const out = {};
  for (const [k, v] of Object.entries(headers)) {
    const key = String(k ?? '').trim();
    if (!key) continue;
    // 防止通过 extraHeaders 绕过或污染核心头
    if (key.toLowerCase() === 'host' || key.toLowerCase() === 'content-length') continue;
    out[key] = String(v ?? '').trim();
  }
  return out;
}

export function providersPath(dataDir) {
  return join(dataDir, 'providers.json');
}

export function aliasesPath(dataDir) {
  return join(dataDir, 'aliases.json');
}

export function settingsPath(dataDir) {
  return join(dataDir, 'settings.json');
}

export function ensureDataDir(dataDir) {
  mkdirSync(dataDir, { recursive: true });
  hardenPathPermissions(dataDir, { isDir: true });
}

export function loadProviders(dataDir) {
  const fp = providersPath(dataDir);
  const saved = safeReadJson(fp, null);
  if (Array.isArray(saved)) {
    let needsMigration = false;
    const list = saved.map((p) => {
      const rec = normalizeProviderRecord(p);
      if (rec.apiKey) {
        if (isEncryptedValue(rec.apiKey)) {
          try {
            rec.apiKey = decryptSecret(dataDir, rec.apiKey);
          } catch {
            // 若解密失败保留空串避免把密文当作 Bearer 发往上游
            rec.apiKey = '';
          }
        } else {
          needsMigration = true;
        }
      }
      return rec;
    });
    if (needsMigration) {
      try { saveProviders(dataDir, list); } catch { /* 迁移失败不影响本次读取 */ }
    }
    return list;
  }
  const initial = DEFAULT_PROVIDERS.map((p) => normalizeProviderRecord(p));
  saveProviders(dataDir, initial);
  return initial;
}

export function saveProviders(dataDir, list) {
  const clean = list.map((p) => normalizeProviderRecord(p));
  const encryptedForDisk = clean.map((p) => ({
    ...p,
    apiKey: p.apiKey ? encryptSecret(dataDir, p.apiKey) : '',
  }));
  atomicWriteJson(providersPath(dataDir), encryptedForDisk, { sensitive: true });
  return clean;
}

export function normalizeProviderRecord(p) {
  return {
    id: sanitizeId(p?.id),
    name: String(p?.name ?? p?.id ?? '').trim() || sanitizeId(p?.id),
    baseUrl: normalizeBaseUrl(p?.baseUrl),
    apiKey: String(p?.apiKey ?? '').trim(),
    enabled: p?.enabled !== false,
    protocol: String(p?.protocol ?? 'openai-compat').trim() || 'openai-compat',
    includeUsageOnStream: p?.includeUsageOnStream !== false,
    timeoutMs: Number.isFinite(Number(p?.timeoutMs)) && Number(p.timeoutMs) > 0
      ? Math.round(Number(p.timeoutMs))
      : DEFAULT_SETTINGS.defaultTimeoutMs,
    maxConcurrency: Number.isFinite(Number(p?.maxConcurrency)) && Number(p.maxConcurrency) > 0
      ? Math.min(64, Math.round(Number(p.maxConcurrency)))
      : null,
    extraHeaders: normalizeExtraHeaders(p?.extraHeaders),
    models: normalizeModels(p?.models),
    note: String(p?.note ?? '').trim(),
    updatedAt: String(p?.updatedAt ?? ''),
  };
}

/** 面向前端的安全视图：绝不返回明文 apiKey。 */
export function publicProvider(p) {
  const rec = normalizeProviderRecord(p);
  return {
    id: rec.id,
    name: rec.name,
    baseUrl: rec.baseUrl,
    enabled: rec.enabled,
    protocol: rec.protocol,
    includeUsageOnStream: rec.includeUsageOnStream,
    timeoutMs: rec.timeoutMs,
    maxConcurrency: rec.maxConcurrency,
    extraHeaders: rec.extraHeaders,
    models: rec.models,
    note: rec.note,
    updatedAt: rec.updatedAt,
    hasKey: Boolean(rec.apiKey),
    apiKeyMasked: maskKey(rec.apiKey),
  };
}

export function upsertProvider(dataDir, input) {
  const id = sanitizeId(input?.id || input?.name);
  if (!id) throw new Error('供应商 ID 不能为空（仅支持字母、数字、点、下划线、短横线）');
  const baseUrl = normalizeBaseUrl(input?.baseUrl);
  if (!baseUrl || !/^(https?|agy|webchat):\/\/.+/i.test(baseUrl)) {
    throw new Error('Base URL 必须以 http://、https://、agy:// 或 webchat:// 开头');
  }

  const list = loadProviders(dataDir);
  const idx = list.findIndex((x) => x.id === id);
  const existing = idx >= 0 ? list[idx] : null;

  let nextKey = existing ? existing.apiKey : '';
  if (input?.clearApiKey === true) {
    nextKey = '';
  } else if (typeof input?.apiKey === 'string' && input.apiKey.trim() !== '') {
    nextKey = input.apiKey.trim();
  }

  const next = normalizeProviderRecord({
    ...(existing ?? {}),
    ...input,
    id,
    baseUrl,
    apiKey: nextKey,
    models: input?.models !== undefined ? normalizeModels(input.models) : (existing?.models ?? []),
    extraHeaders: input?.extraHeaders !== undefined
      ? normalizeExtraHeaders(input.extraHeaders)
      : (existing?.extraHeaders ?? {}),
    updatedAt: localIsoNow(),
  });

  if (idx >= 0) {
    list[idx] = next;
  } else {
    list.push(next);
  }
  saveProviders(dataDir, list);
  return next;
}

export function deleteProvider(dataDir, id) {
  const cleanId = sanitizeId(id);
  const list = loadProviders(dataDir);
  const next = list.filter((p) => p.id !== cleanId);
  if (next.length === list.length) return false;
  saveProviders(dataDir, next);
  return true;
}

export function normalizeAliasTarget(t) {
  return {
    providerId: sanitizeId(t?.providerId),
    model: String(t?.model ?? '').trim(),
    enabled: t?.enabled !== false,
  };
}

export function normalizeAliasRecord(a) {
  const targets = Array.isArray(a?.targets)
    ? a.targets
        .map((t) => normalizeAliasTarget(t))
        .filter((t) => t.providerId && t.model)
    : [];
  return {
    id: sanitizeId(a?.id),
    name: String(a?.name ?? a?.id ?? '').trim() || sanitizeId(a?.id),
    description: String(a?.description ?? '').trim(),
    enabled: a?.enabled !== false,
    targets,
    updatedAt: String(a?.updatedAt ?? ''),
  };
}

export function loadAliases(dataDir) {
  const fp = aliasesPath(dataDir);
  const saved = safeReadJson(fp, null);
  if (Array.isArray(saved)) {
    return saved.map((a) => normalizeAliasRecord(a));
  }
  const initial = DEFAULT_ALIASES.map((a) => normalizeAliasRecord(a));
  atomicWriteJson(fp, initial);
  return initial;
}

export function saveAliases(dataDir, list) {
  const clean = list.map((a) => normalizeAliasRecord(a));
  atomicWriteJson(aliasesPath(dataDir), clean);
  return clean;
}

export function upsertAlias(dataDir, input) {
  const id = sanitizeId(input?.id);
  if (!id) throw new Error('别名 ID 不能为空（例如 chat-fast、chat-pro）');
  const targets = Array.isArray(input?.targets)
    ? input.targets
        .map((t) => normalizeAliasTarget(t))
        .filter((t) => t.providerId && t.model)
    : [];
  if (!targets.length) throw new Error('逻辑别名至少需要配置一个有效目标（供应商 + 模型）');

  const list = loadAliases(dataDir);
  const idx = list.findIndex((x) => x.id === id);
  const existing = idx >= 0 ? list[idx] : null;
  const next = normalizeAliasRecord({
    ...(existing ?? {}),
    ...input,
    id,
    targets,
    updatedAt: localIsoNow(),
  });
  if (idx >= 0) {
    list[idx] = next;
  } else {
    list.push(next);
  }
  saveAliases(dataDir, list);
  return next;
}

export function deleteAlias(dataDir, id) {
  const cleanId = sanitizeId(id);
  const list = loadAliases(dataDir);
  const next = list.filter((a) => a.id !== cleanId);
  if (next.length === list.length) return false;
  saveAliases(dataDir, next);
  return true;
}

export function normalizeSettings(raw) {
  const merged = { ...DEFAULT_SETTINGS, ...(raw && typeof raw === 'object' ? raw : {}) };
  const localTokens = Array.isArray(merged.localTokens)
    ? merged.localTokens
        .map((it) => {
          if (typeof it === 'string') return { token: it.trim(), label: 'default' };
          return {
            token: String(it?.token ?? '').trim(),
            label: String(it?.label ?? 'default').trim() || 'default',
          };
        })
        .filter((it) => it.token)
    : [];
  const failoverStatuses = Array.isArray(merged.failoverStatuses)
    ? merged.failoverStatuses.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n >= 400 && n < 600)
    : DEFAULT_SETTINGS.failoverStatuses;
  const corsOrigins = Array.isArray(merged.corsOrigins)
    ? merged.corsOrigins.map((s) => String(s ?? '').trim()).filter(Boolean)
    : DEFAULT_SETTINGS.corsOrigins;

  const adminAuthRaw = merged.adminAuth && typeof merged.adminAuth === 'object' ? merged.adminAuth : {};
  const passwordHash = String(adminAuthRaw.passwordHash ?? '').trim();
  const ttlRaw = Number(adminAuthRaw.sessionTtlHours);
  const sessionTtlHours = Number.isFinite(ttlRaw) && ttlRaw >= 1 && ttlRaw <= 24 * 365
    ? Math.round(ttlRaw)
    : DEFAULT_SETTINGS.adminAuth.sessionTtlHours;

  return {
    schema: 1,
    onboardingDone: Boolean(merged.onboardingDone),
    adminAuth: {
      enabled: Boolean(adminAuthRaw.enabled && passwordHash),
      passwordHash,
      sessionTtlHours,
    },
    privacyMask: normalizePrivacyMaskConfig(merged.privacyMask),
    requireLocalToken: Boolean(merged.requireLocalToken),
    localTokens,
    defaultTimeoutMs: Number.isFinite(Number(merged.defaultTimeoutMs)) && Number(merged.defaultTimeoutMs) >= 1000
      ? Math.round(Number(merged.defaultTimeoutMs))
      : DEFAULT_SETTINGS.defaultTimeoutMs,
    probeTimeoutMs: Number.isFinite(Number(merged.probeTimeoutMs)) && Number(merged.probeTimeoutMs) >= 1000
      ? Math.round(Number(merged.probeTimeoutMs))
      : DEFAULT_SETTINGS.probeTimeoutMs,
    enableFailover: merged.enableFailover !== false,
    failoverStatuses: failoverStatuses.length ? failoverStatuses : DEFAULT_SETTINGS.failoverStatuses,
    includeUsageOnStream: merged.includeUsageOnStream !== false,
    exposeProviderModels: merged.exposeProviderModels !== false,
    corsOrigins,
  };
}

function saveSettingsEncrypted(dataDir, norm) {
  const forDisk = {
    ...norm,
    localTokens: norm.localTokens.map((t) => ({
      label: t.label,
      token: t.token ? encryptSecret(dataDir, t.token) : '',
    })),
  };
  atomicWriteJson(settingsPath(dataDir), forDisk, { sensitive: true });
}

export function loadSettings(dataDir) {
  const fp = settingsPath(dataDir);
  const saved = safeReadJson(fp, null);
  if (saved && typeof saved === 'object') {
    const norm = normalizeSettings(saved);
    let needsMigration = false;
    norm.localTokens = norm.localTokens.map((t) => {
      if (t.token && isEncryptedValue(t.token)) {
        try {
          return { ...t, token: decryptSecret(dataDir, t.token) };
        } catch {
          return { ...t, token: '' };
        }
      }
      if (t.token) needsMigration = true;
      return t;
    }).filter((t) => t.token);
    if (needsMigration) {
      try { saveSettingsEncrypted(dataDir, norm); } catch { /* ignore */ }
    }
    return norm;
  }
  const initial = normalizeSettings(DEFAULT_SETTINGS);
  saveSettingsEncrypted(dataDir, initial);
  return initial;
}

export function publicSettings(s) {
  const norm = normalizeSettings(s);
  return {
    ...norm,
    adminAuth: {
      enabled: Boolean(norm.adminAuth?.enabled && norm.adminAuth?.passwordHash),
      hasPassword: Boolean(norm.adminAuth?.passwordHash),
      sessionTtlHours: norm.adminAuth?.sessionTtlHours ?? 168,
    },
    localTokens: norm.localTokens.map((t) => ({
      label: t.label,
      tokenMasked: maskKey(t.token),
      hasToken: Boolean(t.token),
    })),
  };
}

export function updateSettings(dataDir, patch) {
  const current = loadSettings(dataDir);
  const nextRaw = { ...current, ...(patch && typeof patch === 'object' ? patch : {}) };
  // 绝不允许通过通用 settings 接口直接篡改 adminAuth.passwordHash（必须走专用 auth 接口）
  if (patch && typeof patch === 'object' && patch.adminAuth && patch._allowAuthPatch !== true) {
    nextRaw.adminAuth = {
      ...current.adminAuth,
      ...(Number.isFinite(Number(patch.adminAuth.sessionTtlHours))
        ? { sessionTtlHours: Number(patch.adminAuth.sessionTtlHours) }
        : {}),
    };
  }
  delete nextRaw._allowAuthPatch;

  // 如果前端未显式更新 localTokens，则保留原有令牌（避免脱敏对象覆盖真实令牌）
  if (!Array.isArray(patch?.localTokens)) {
    nextRaw.localTokens = current.localTokens;
  } else {
    nextRaw.localTokens = patch.localTokens
      .filter((it) => typeof it === 'string' || (it && typeof it.token === 'string' && it.token.trim()))
      .map((it) => (typeof it === 'string'
        ? { token: it.trim(), label: 'default' }
        : { token: it.token.trim(), label: String(it.label ?? 'default').trim() || 'default' }));
  }
  const next = normalizeSettings(nextRaw);
  saveSettingsEncrypted(dataDir, next);
  return next;
}
