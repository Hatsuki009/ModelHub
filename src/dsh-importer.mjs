// modelhub/src/dsh-importer.mjs —— 只读解析本机 DSH 配置（.credentials.yaml + profiles/*/cordis.patch.yml）
//
// 安全原则：
//   1. 严格只读 ~/.dsh 下的配置，绝不修改 DSH 原始文件。
//   2. 扫描预览（scanDshConfig）永远只返回脱敏后的 apiKeyMasked 与 hasKey，绝不向前端暴露明文密钥。
//   3. 实际导入（applyDshImport）在服务端直接把匹配到的密钥原子写入 modelhub 本地 data/providers.json。

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadProviders, maskKey, normalizeBaseUrl, sanitizeId, upsertProvider } from './store.mjs';

export function defaultDshDir() {
  return join(process.env.USERPROFILE || process.env.HOME || homedir(), '.dsh');
}

/**
 * 去掉 YAML 标量值外侧的单/双引号以及非引号内的行尾注释。
 */
export function unquoteYamlScalar(raw) {
  let s = String(raw ?? '').trim();
  if (!s) return '';
  if (s.startsWith('"')) {
    // 找匹配的结束双引号
    let escaped = false;
    let endIdx = -1;
    for (let i = 1; i < s.length; i += 1) {
      if (escaped) {
        escaped = false;
      } else if (s[i] === '\\') {
        escaped = true;
      } else if (s[i] === '"') {
        endIdx = i;
        break;
      }
    }
    const quoted = endIdx > 0 ? s.slice(0, endIdx + 1) : s;
    try {
      return JSON.parse(quoted);
    } catch {
      return quoted.slice(1, quoted.endsWith('"') ? -1 : undefined);
    }
  }
  if (s.startsWith("'")) {
    let endIdx = -1;
    for (let i = 1; i < s.length; i += 1) {
      if (s[i] === "'") {
        if (s[i + 1] === "'") {
          i += 1; // YAML 单引号转义 ''
        } else {
          endIdx = i;
          break;
        }
      }
    }
    const inner = endIdx > 0 ? s.slice(1, endIdx) : s.slice(1);
    return inner.replace(/''/g, "'");
  }
  // 裸值去掉空白后的 # 注释
  const hashIdx = s.search(/\s+#/);
  if (hashIdx >= 0) s = s.slice(0, hashIdx).trim();
  if (s === 'null' || s === '~') return '';
  return s;
}

/**
 * 解析 `~/.dsh/.credentials.yaml` 中的顶层 `refs:` 字典。
 */
export function parseCredentialsRefs(yamlText) {
  const refs = {};
  const lines = String(yamlText ?? '').split(/\r?\n/);
  let inRefs = false;
  let refsIndent = -1;
  let entryIndent = -1;

  for (const line of lines) {
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const indent = line.search(/\S/);
    if (!inRefs) {
      if (/^\s*refs:\s*(?:#.*)?$/.test(line)) {
        inRefs = true;
        refsIndent = indent;
        entryIndent = -1;
      }
      continue;
    }
    if (indent <= refsIndent) {
      inRefs = false;
      continue;
    }
    if (entryIndent === -1) entryIndent = indent;
    if (indent !== entryIndent) continue;
    const m = line.slice(indent).match(/^([a-zA-Z0-9._-]+)\s*:\s*(.*)$/);
    if (!m) continue;
    const [, key, rawVal] = m;
    const val = unquoteYamlScalar(rawVal);
    if (val) refs[key] = val;
  }
  return refs;
}

/**
 * 解析单个 `cordis.patch.yml` 中 `llm-pi-ai` 的 `config.providers` 列表。
 */
export function parseCordisPatchProviders(yamlText) {
  const lines = String(yamlText ?? '').split(/\r?\n/);
  const providers = [];

  let inLlmPlugin = false;
  let pluginIndent = 0;
  let inProviders = false;
  let providersIndent = -1;
  let provKeyIndent = -1;
  let fieldIndent = -1;

  let cur = null;
  let subSection = ''; // '' | 'models' | 'headers'
  let subIndent = -1;

  const pushCurrent = () => {
    if (!cur) return;
    if (cur.baseUrl) {
      providers.push({
        rawId: cur.rawId,
        name: cur.displayName || cur.rawId,
        baseUrl: normalizeBaseUrl(cur.baseUrl),
        api: cur.api || 'openai-completions',
        apiKeyEnv: cur.apiKeyEnv || '',
        inlineApiKey: cur.inlineApiKey || '',
        extraHeaders: cur.extraHeaders,
        models: [...new Set(cur.models)],
      });
    }
    cur = null;
    subSection = '';
    subIndent = -1;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const indent = line.search(/\S/);
    const trimmed = line.slice(indent);

    // 检测顶层插件条目起点 `- id: ...`（注意：仅在顶层缩进时生效，避免误拦截内部 models 的 `- id:`）
    if (/^-\s+id:\s*/.test(trimmed) && (!inLlmPlugin || indent <= pluginIndent)) {
      const idVal = unquoteYamlScalar(trimmed.replace(/^-\s+id:\s*/, ''));
      if (inLlmPlugin && indent <= pluginIndent) {
        pushCurrent();
        inLlmPlugin = false;
        inProviders = false;
      }
      if (idVal === 'llm-pi-ai') {
        inLlmPlugin = true;
        pluginIndent = indent;
        inProviders = false;
        providersIndent = -1;
        provKeyIndent = -1;
        fieldIndent = -1;
      }
      continue;
    }

    // 兼容以 `name: '@deepseek-ai/dsh-llm-pi-ai'` 标识但 id 不同的情况
    if (!inLlmPlugin && /^name:\s*['"]?@deepseek-ai\/dsh-llm-pi-ai['"]?/.test(trimmed)) {
      inLlmPlugin = true;
      pluginIndent = Math.max(0, indent - 2);
      inProviders = false;
      providersIndent = -1;
      provKeyIndent = -1;
      fieldIndent = -1;
      continue;
    }

    if (!inLlmPlugin) continue;

    // 离开 llm-pi-ai 块
    if (indent <= pluginIndent && !/^-\s+id:/.test(trimmed)) {
      pushCurrent();
      inLlmPlugin = false;
      inProviders = false;
      continue;
    }

    if (!inProviders) {
      if (/^providers:\s*(?:#.*)?$/.test(trimmed)) {
        inProviders = true;
        providersIndent = indent;
        provKeyIndent = -1;
        fieldIndent = -1;
      }
      continue;
    }

    // 离开 providers 块
    if (indent <= providersIndent) {
      pushCurrent();
      inProviders = false;
      continue;
    }

    if (provKeyIndent === -1) provKeyIndent = indent;

    // 新的供应商键
    if (indent === provKeyIndent) {
      const pm = trimmed.match(/^([a-zA-Z0-9._-]+)\s*:\s*(?:#.*)?$/);
      if (pm) {
        pushCurrent();
        cur = {
          rawId: pm[1],
          displayName: '',
          baseUrl: '',
          api: '',
          apiKeyEnv: '',
          inlineApiKey: '',
          extraHeaders: {},
          models: [],
        };
        fieldIndent = -1;
        subSection = '';
        subIndent = -1;
      }
      continue;
    }

    if (!cur) continue;

    if (fieldIndent === -1) fieldIndent = indent;

    // 供应商一级字段
    if (indent === fieldIndent) {
      subSection = '';
      subIndent = -1;
      const fm = trimmed.match(/^([a-zA-Z0-9._-]+)\s*:\s*(.*)$/);
      if (!fm) continue;
      const [, k, rawV] = fm;
      const v = unquoteYamlScalar(rawV);
      if (k === 'displayName' || k === 'name') cur.displayName = v;
      else if (k === 'baseURL' || k === 'baseUrl' || k === 'base_url') cur.baseUrl = v;
      else if (k === 'api') cur.api = v;
      else if (k === 'apiKeyEnv' || k === 'api_key_env') cur.apiKeyEnv = v;
      else if (k === 'apiKey' || k === 'api_key') cur.inlineApiKey = v;
      else if (k === 'models') { subSection = 'models'; subIndent = indent; }
      else if (k === 'headers' || k === 'extraHeaders') { subSection = 'headers'; subIndent = indent; }
      continue;
    }

    // models 子块
    if (subSection === 'models' && indent > subIndent) {
      const idMatch = trimmed.match(/^-\s+id:\s*(.+)$/);
      if (idMatch) {
        const mid = unquoteYamlScalar(idMatch[1]);
        if (mid) cur.models.push(mid);
        continue;
      }
      // 兼容简写 `- model-name`（非键值对对象行）
      const plainMatch = trimmed.match(/^-\s+([^:\s][^:]*)$/);
      if (plainMatch && indent === subIndent + 2) {
        const mid = unquoteYamlScalar(plainMatch[1]);
        if (mid) cur.models.push(mid);
      }
      continue;
    }

    // headers 子块
    if (subSection === 'headers' && indent > subIndent) {
      const hm = trimmed.match(/^([a-zA-Z0-9._-]+)\s*:\s*(.+)$/);
      if (hm) {
        const hk = hm[1].trim();
        const hv = unquoteYamlScalar(hm[2]);
        if (hk && hv) cur.extraHeaders[hk] = hv;
      }
    }
  }

  pushCurrent();
  return providers;
}

function listDshProfiles(dshDir) {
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
    const patchFile = join(dir, 'cordis.patch.yml');
    if (existsSync(patchFile)) {
      out.push({ name, filePath: patchFile });
    }
  }
  // 让常用 profile 排在前面
  const order = { desktop: 0, 'tobs-merged': 1, tobs: 2 };
  out.sort((a, b) => (order[a.name] ?? 99) - (order[b.name] ?? 99) || a.name.localeCompare(b.name));
  return out;
}

/**
 * 内部扫描：返回完整记录（含真实解析出的 apiKey，仅在服务端使用，禁止直接返回前端）。
 */
function scanDshInternal({ dshDir, profile = '__all__', dataDir }) {
  const rootDir = resolve(dshDir || defaultDshDir());
  if (!existsSync(rootDir)) {
    throw new Error(`未找到 DSH 配置目录：${rootDir}`);
  }

  const credPath = join(rootDir, '.credentials.yaml');
  const refs = existsSync(credPath) ? parseCredentialsRefs(readFileSync(credPath, 'utf8')) : {};
  const allProfiles = listDshProfiles(rootDir);
  if (!allProfiles.length) {
    throw new Error(`在 ${join(rootDir, 'profiles')} 下未找到任何包含 cordis.patch.yml 的 Profile`);
  }

  const targetProfiles = profile === '__all__'
    ? allProfiles
    : allProfiles.filter((p) => p.name === profile);

  if (!targetProfiles.length) {
    throw new Error(`未找到名为 "${profile}" 的 DSH Profile`);
  }

  const existingProviders = dataDir ? loadProviders(dataDir) : [];
  const existingMap = new Map(existingProviders.map((p) => [p.id, p]));

  // 合并多个 profile 的供应商：同名且同 baseUrl 合并模型；同名但不同 baseUrl 自动区分 ID，避免互相覆盖
  const mergedMap = new Map();

  for (const prof of targetProfiles) {
    const parsed = parseCordisPatchProviders(readFileSync(prof.filePath, 'utf8'));
    for (const item of parsed) {
      let resolvedKey = '';
      let keySource = 'missing';
      if (item.inlineApiKey) {
        resolvedKey = item.inlineApiKey;
        keySource = 'inline';
      } else if (item.apiKeyEnv && refs[item.apiKeyEnv]) {
        resolvedKey = refs[item.apiKeyEnv];
        keySource = `credentials:${item.apiKeyEnv}`;
      } else if (item.apiKeyEnv && process.env[item.apiKeyEnv]) {
        resolvedKey = process.env[item.apiKeyEnv];
        keySource = `env:${item.apiKeyEnv}`;
      }

      const baseId = sanitizeId(item.rawId);
      let finalId = baseId;
      const prevSame = mergedMap.get(baseId);
      if (prevSame && prevSame.baseUrl !== item.baseUrl) {
        finalId = sanitizeId(`${baseId}-${prof.name}`);
      }

      const curEntry = mergedMap.get(finalId);
      if (curEntry) {
        // 合并模型列表，保留更完整的密钥与名称
        curEntry.models = [...new Set([...curEntry.models, ...item.models])];
        if (!curEntry.apiKey && resolvedKey) {
          curEntry.apiKey = resolvedKey;
          curEntry.keySource = keySource;
        }
        curEntry.fromProfiles = [...new Set([...curEntry.fromProfiles, prof.name])];
      } else {
        mergedMap.set(finalId, {
          id: finalId,
          rawId: item.rawId,
          name: item.name,
          baseUrl: item.baseUrl,
          api: item.api,
          apiKeyEnv: item.apiKeyEnv,
          apiKey: resolvedKey,
          keySource,
          extraHeaders: item.extraHeaders,
          models: item.models,
          fromProfiles: [prof.name],
          existsInModelHub: existingMap.has(finalId),
        });
      }
    }
  }

  const items = [...mergedMap.values()];
  return {
    dshDir: rootDir,
    credentialsFound: existsSync(credPath),
    credentialsCount: Object.keys(refs).length,
    profiles: allProfiles.map((p) => p.name),
    selectedProfile: profile,
    items,
  };
}

/**
 * 面向前端的安全扫描预览（彻底脱敏，不返回明文 apiKey）。
 */
export function scanDshConfig({ dshDir, profile = '__all__', dataDir }) {
  const res = scanDshInternal({ dshDir, profile, dataDir });
  return {
    dshDir: res.dshDir,
    credentialsFound: res.credentialsFound,
    credentialsCount: res.credentialsCount,
    profiles: res.profiles,
    selectedProfile: res.selectedProfile,
    items: res.items.map((it) => ({
      id: it.id,
      rawId: it.rawId,
      name: it.name,
      baseUrl: it.baseUrl,
      api: it.api,
      apiKeyEnv: it.apiKeyEnv,
      hasKey: Boolean(it.apiKey),
      apiKeyMasked: maskKey(it.apiKey),
      keySource: it.keySource,
      modelsCount: it.models.length,
      modelsPreview: it.models.slice(0, 6),
      fromProfiles: it.fromProfiles,
      existsInModelHub: it.existsInModelHub,
      compatible: !it.api || it.api === 'openai-completions' || it.api === 'openai',
    })),
  };
}

/**
 * 执行导入：按用户勾选的 id 列表将 DSH 供应商与对应密钥落盘到 modelhub 本地 providers.json。
 */
export function applyDshImport({
  dshDir,
  profile = '__all__',
  dataDir,
  selectedIds = [],
  overwriteExisting = true,
  enableImported = true,
}) {
  const res = scanDshInternal({ dshDir, profile, dataDir });
  const wanted = new Set(Array.isArray(selectedIds) ? selectedIds.map((s) => sanitizeId(s)) : []);
  const existingMap = new Map(loadProviders(dataDir).map((p) => [p.id, p]));

  const imported = [];
  const updated = [];
  const skipped = [];

  for (const it of res.items) {
    if (wanted.size && !wanted.has(it.id)) continue;

    const existing = existingMap.get(it.id);
    if (existing && !overwriteExisting) {
      skipped.push({ id: it.id, reason: '已存在且未勾选覆盖' });
      continue;
    }

    const mergedModels = existing
      ? [...new Set([...(existing.models ?? []), ...it.models])]
      : it.models;

    const mergedHeaders = {
      ...(existing?.extraHeaders ?? {}),
      ...(it.extraHeaders ?? {}),
    };

    const shouldEnable = enableImported ? Boolean(it.apiKey || existing?.apiKey) : false;

    upsertProvider(dataDir, {
      id: it.id,
      name: it.name,
      baseUrl: it.baseUrl,
      ...(it.apiKey ? { apiKey: it.apiKey } : {}),
      enabled: shouldEnable,
      models: mergedModels,
      extraHeaders: mergedHeaders,
      note: `从 DSH (${it.fromProfiles.join('/')}) 导入${it.apiKeyEnv ? ` · ${it.apiKeyEnv}` : ''}`,
    });

    if (existing) updated.push(it.id);
    else imported.push(it.id);
  }

  return {
    dshDir: res.dshDir,
    imported,
    updated,
    skipped,
    totalAffected: imported.length + updated.length,
  };
}
