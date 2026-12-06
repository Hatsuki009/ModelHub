// modelhub/src/probe.mjs —— 供应商一键测速连通与上游模型列表拉取

import { buildUpstreamUrl } from './proxy.mjs';
import { isAgyCliProvider, probeAgyCliProvider } from './agy-upstream.mjs';

function makeHeaders(provider, isJson = false) {
  const headers = {
    accept: 'application/json',
  };
  if (isJson) headers['content-type'] = 'application/json';
  for (const [k, v] of Object.entries(provider.extraHeaders ?? {})) {
    headers[k.toLowerCase()] = v;
  }
  if (provider.apiKey && !headers.authorization) {
    headers.authorization = `Bearer ${provider.apiKey}`;
  }
  return headers;
}

/**
 * 拉取上游 `/models` 列表并测速。
 */
export async function probeModelsEndpoint(provider, timeoutMs = 12000) {
  if (isAgyCliProvider(provider)) {
    return probeAgyCliProvider(provider, timeoutMs);
  }
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`探测超时 (${timeoutMs}ms)`)), timeoutMs);
  try {
    const url = buildUpstreamUrl(provider.baseUrl, '/models');
    const res = await fetch(url, {
      method: 'GET',
      headers: makeHeaders(provider, false),
      signal: controller.signal,
    });
    const latencyMs = Date.now() - started;
    const text = await res.text().catch(() => '');
    if (!res.ok) {
      return {
        ok: false,
        mode: 'models',
        status: res.status,
        latencyMs,
        models: [],
        error: `HTTP ${res.status}${text ? `: ${text.slice(0, 180)}` : ''}`,
      };
    }
    let models = [];
    try {
      const json = JSON.parse(text);
      const list = Array.isArray(json?.data) ? json.data : (Array.isArray(json?.models) ? json.models : []);
      models = list
        .map((it) => (typeof it === 'string' ? it : String(it?.id ?? it?.name ?? '').trim()))
        .filter(Boolean);
    } catch {
      // 某些接口返回非标准 JSON
    }
    return {
      ok: true,
      mode: 'models',
      status: res.status,
      latencyMs,
      models: [...new Set(models)].sort(),
      error: '',
    };
  } catch (err) {
    return {
      ok: false,
      mode: 'models',
      status: 0,
      latencyMs: Date.now() - started,
      models: [],
      error: err?.cause?.message || err?.message || String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 发一次极小 chat/completions 探测真实推理可用性与耗时。
 */
export async function probeChatEndpoint(provider, model, timeoutMs = 15000) {
  if (isAgyCliProvider(provider)) {
    return probeAgyCliProvider(provider, timeoutMs);
  }
  const targetModel = String(model || provider.models?.[0] || '').trim();
  if (!targetModel) {
    return {
      ok: false,
      mode: 'chat',
      status: 0,
      latencyMs: 0,
      model: '',
      error: '请先为该供应商配置至少一个模型名再执行对话测速',
    };
  }
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`对话测速超时 (${timeoutMs}ms)`)), timeoutMs);
  try {
    const url = buildUpstreamUrl(provider.baseUrl, '/chat/completions');
    const res = await fetch(url, {
      method: 'POST',
      headers: makeHeaders(provider, true),
      body: JSON.stringify({
        model: targetModel,
        messages: [{ role: 'user', content: 'hi' }],
        max_tokens: 4,
        temperature: 0,
        stream: false,
      }),
      signal: controller.signal,
    });
    const latencyMs = Date.now() - started;
    const text = await res.text().catch(() => '');
    if (!res.ok) {
      return {
        ok: false,
        mode: 'chat',
        status: res.status,
        latencyMs,
        model: targetModel,
        error: `HTTP ${res.status}${text ? `: ${text.slice(0, 200)}` : ''}`,
      };
    }
    let replyPreview = '';
    let usage = null;
    try {
      const json = JSON.parse(text);
      const msg = json?.choices?.[0]?.message;
      replyPreview = String(msg?.content ?? msg?.reasoning_content ?? '').trim().slice(0, 60);
      usage = json?.usage ?? null;
    } catch {
      // ignore
    }
    return {
      ok: true,
      mode: 'chat',
      status: res.status,
      latencyMs,
      model: targetModel,
      replyPreview,
      usage,
      error: '',
    };
  } catch (err) {
    return {
      ok: false,
      mode: 'chat',
      status: 0,
      latencyMs: Date.now() - started,
      model: targetModel,
      error: err?.cause?.message || err?.message || String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 综合测速：mode='models' | 'chat' | 'auto'（auto 先测 /models，若 404/405 再回退 chat 测速）。
 */
export async function probeProvider(provider, opts = {}) {
  const mode = String(opts.mode ?? 'auto');
  const timeoutMs = Number(opts.timeoutMs) || 12000;
  if (mode === 'models') {
    return probeModelsEndpoint(provider, timeoutMs);
  }
  if (mode === 'chat') {
    return probeChatEndpoint(provider, opts.model, timeoutMs);
  }
  const m = await probeModelsEndpoint(provider, timeoutMs);
  if (m.ok || (m.status !== 404 && m.status !== 405 && m.status !== 501)) {
    return m;
  }
  const c = await probeChatEndpoint(provider, opts.model, timeoutMs);
  return { ...c, fallbackFromModels: true };
}
