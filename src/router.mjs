// modelhub/src/router.mjs —— 三层模型路由解析（逻辑别名 / 显式供应商 / 直名匹配）与目录聚合

/**
 * 解析客户端请求的 model 字段，生成有序候选目标链（支持主备切换）。
 *
 * 优先级：
 *   1. 逻辑别名（aliases.json 中已启用的 id）
 *   2. 显式供应商寻址（`providerId/model` 或 `providerId::model`，仅当前缀精确匹配已知供应商 id）
 *   3. 直名匹配（在已启用的供应商中查找 models 包含 requestedModel 的项）
 *
 * @param {string} requestedModel
 * @param {Array<object>} providers
 * @param {Array<object>} aliases
 */
export function resolveRoute(requestedModel, providers, aliases) {
  const reqModel = String(requestedModel ?? '').trim();
  if (!reqModel) {
    return {
      ok: false,
      error: '请求缺少 model 字段',
      resolvedVia: 'none',
      candidates: [],
      skipped: [],
    };
  }

  const providerMap = new Map(providers.map((p) => [p.id, p]));

  // 1. 逻辑别名
  const alias = aliases.find((a) => a.id === reqModel);
  if (alias) {
    if (alias.enabled === false) {
      return {
        ok: false,
        error: `逻辑别名 "${reqModel}" 当前已停用`,
        resolvedVia: 'alias',
        aliasId: alias.id,
        candidates: [],
        skipped: [],
      };
    }
    const candidates = [];
    const skipped = [];
    for (let i = 0; i < (alias.targets?.length ?? 0); i += 1) {
      const t = alias.targets[i];
      if (t.enabled === false) {
        skipped.push({ providerId: t.providerId, model: t.model, reason: '目标路由已停用' });
        continue;
      }
      const prov = providerMap.get(t.providerId);
      if (!prov) {
        skipped.push({ providerId: t.providerId, model: t.model, reason: '供应商不存在' });
        continue;
      }
      if (prov.enabled === false) {
        skipped.push({ providerId: t.providerId, model: t.model, reason: '供应商已停用' });
        continue;
      }
      if (!prov.baseUrl) {
        skipped.push({ providerId: t.providerId, model: t.model, reason: '供应商未配置 Base URL' });
        continue;
      }
      candidates.push({
        provider: prov,
        model: t.model,
        aliasId: alias.id,
        targetIndex: i,
      });
    }
    if (!candidates.length) {
      const reasonText = skipped.map((s) => `${s.providerId}/${s.model}(${s.reason})`).join('；');
      return {
        ok: false,
        error: `逻辑别名 "${reqModel}" 无可用上游目标${reasonText ? `：${reasonText}` : ''}`,
        resolvedVia: 'alias',
        aliasId: alias.id,
        candidates: [],
        skipped,
      };
    }
    return {
      ok: true,
      resolvedVia: 'alias',
      aliasId: alias.id,
      candidates,
      skipped,
    };
  }

  // 2. 显式供应商寻址：providerId::model 或 providerId/model
  let explicitProviderId = '';
  let explicitModel = '';
  const dblIdx = reqModel.indexOf('::');
  if (dblIdx > 0) {
    const prefix = reqModel.slice(0, dblIdx);
    if (providerMap.has(prefix)) {
      explicitProviderId = prefix;
      explicitModel = reqModel.slice(dblIdx + 2).trim();
    }
  } else {
    const slashIdx = reqModel.indexOf('/');
    if (slashIdx > 0) {
      const prefix = reqModel.slice(0, slashIdx);
      if (providerMap.has(prefix)) {
        explicitProviderId = prefix;
        explicitModel = reqModel.slice(slashIdx + 1).trim();
      }
    }
  }

  if (explicitProviderId) {
    const prov = providerMap.get(explicitProviderId);
    if (!explicitModel) {
      return {
        ok: false,
        error: `显式寻址 "${reqModel}" 缺少模型名称`,
        resolvedVia: 'explicit',
        candidates: [],
        skipped: [],
      };
    }
    if (prov.enabled === false) {
      return {
        ok: false,
        error: `供应商 "${prov.name}" (${prov.id}) 当前已停用`,
        resolvedVia: 'explicit',
        candidates: [],
        skipped: [{ providerId: prov.id, model: explicitModel, reason: '供应商已停用' }],
      };
    }
    return {
      ok: true,
      resolvedVia: 'explicit',
      candidates: [{ provider: prov, model: explicitModel, aliasId: '', targetIndex: 0 }],
      skipped: [],
    };
  }

  // 3. 按模型名直接匹配所有已启用供应商
  const candidates = [];
  for (const prov of providers) {
    if (prov.enabled === false || !prov.baseUrl) continue;
    if (Array.isArray(prov.models) && prov.models.includes(reqModel)) {
      candidates.push({ provider: prov, model: reqModel, aliasId: '', targetIndex: candidates.length });
    }
  }
  if (candidates.length) {
    return {
      ok: true,
      resolvedVia: 'direct',
      candidates,
      skipped: [],
    };
  }

  const activeAliases = aliases.filter((a) => a.enabled !== false).map((a) => a.id);
  const hint = activeAliases.length ? `。可用逻辑别名：${activeAliases.join(', ')}` : '';
  return {
    ok: false,
    error: `未找到模型 "${reqModel}" 对应的已启用供应商或逻辑别名${hint}`,
    resolvedVia: 'none',
    candidates: [],
    skipped: [],
  };
}

/**
 * 生成标准 OpenAI `GET /v1/models` 响应体。
 */
export function buildOpenAiModelsList(providers, aliases, settings = {}) {
  const created = Math.floor(Date.now() / 1000);
  const providerMap = new Map(providers.map((p) => [p.id, p]));
  const data = [];
  const seen = new Set();

  // 先输出启用的逻辑别名（放最前面，方便客户端默认看到）
  for (const a of aliases) {
    if (a.enabled === false) continue;
    const activeTargets = (a.targets ?? []).filter((t) => {
      if (t.enabled === false) return false;
      const p = providerMap.get(t.providerId);
      return Boolean(p && p.enabled !== false && p.baseUrl);
    });
    if (!activeTargets.length) continue;
    if (seen.has(a.id)) continue;
    seen.add(a.id);
    data.push({
      id: a.id,
      object: 'model',
      created,
      owned_by: 'modelhub-alias',
      modelhub: {
        kind: 'alias',
        name: a.name,
        description: a.description,
        primary: `${activeTargets[0].providerId}/${activeTargets[0].model}`,
        fallbackCount: Math.max(0, activeTargets.length - 1),
      },
    });
  }

  // 可选暴露各启用供应商的模型（显式 providerId/model 与原始模型名）
  if (settings.exposeProviderModels !== false) {
    for (const p of providers) {
      if (p.enabled === false || !p.baseUrl) continue;
      for (const m of p.models ?? []) {
        const explicitId = `${p.id}/${m}`;
        if (!seen.has(explicitId)) {
          seen.add(explicitId);
          data.push({
            id: explicitId,
            object: 'model',
            created,
            owned_by: p.id,
            modelhub: {
              kind: 'provider-model',
              providerId: p.id,
              providerName: p.name,
              upstreamModel: m,
            },
          });
        }
        if (!seen.has(m)) {
          seen.add(m);
          data.push({
            id: m,
            object: 'model',
            created,
            owned_by: p.id,
            modelhub: {
              kind: 'direct-model',
              providerId: p.id,
              providerName: p.name,
              upstreamModel: m,
            },
          });
        }
      }
    }
  }

  return {
    object: 'list',
    data,
  };
}

/**
 * 面向管理后台与 memorycore Studio 一键接入的目录摘要。
 */
export function buildCatalog(providers, aliases) {
  const providerMap = new Map(providers.map((p) => [p.id, p]));
  const aliasItems = aliases.map((a) => {
    const resolved = resolveRoute(a.id, providers, aliases);
    return {
      id: a.id,
      name: a.name,
      description: a.description,
      enabled: a.enabled !== false,
      ready: resolved.ok,
      activeTargets: resolved.candidates.map((c) => ({
        providerId: c.provider.id,
        providerName: c.provider.name,
        model: c.model,
      })),
      error: resolved.ok ? '' : resolved.error,
    };
  });

  const providerItems = providers
    .filter((p) => p.enabled !== false)
    .map((p) => ({
      id: p.id,
      name: p.name,
      hasKey: Boolean(p.apiKey),
      models: p.models ?? [],
    }));

  return {
    aliases: aliasItems,
    providers: providerItems,
    readyAliasCount: aliasItems.filter((x) => x.ready).length,
    activeProviderCount: [...providerMap.values()].filter((p) => p.enabled !== false).length,
  };
}
