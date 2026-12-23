// modelhub/src/proxy.mjs —— OpenAI 兼容转发引擎（非流式 / SSE 流式 / Embeddings / 主备 Failover / 实测用量记账）

import { randomUUID } from 'node:crypto';
import { createConnection } from 'node:net';
import { appendLedger } from './ledger.mjs';
import { resolveRoute } from './router.mjs';
import { loadBindings, resolveEffectiveBinding, upsertSession, upsertWorkspace } from './bindings.mjs';
import { createPrivacyContext } from './privacy.mjs';
import {
  anthropicToOpenAiResponse,
  buildAnthropicMessagesUrl,
  buildAnthropicUpstreamHeaders,
  createAnthropicToOpenAiSseTransformer,
  openAiToAnthropicRequest,
  resolveUpstreamProtocol,
  transformResponseStream,
} from './anthropic-upstream.mjs';
import { fetchAgyCliUpstream, isAgyCliProvider } from './agy-upstream.mjs';
import { fetchWebChatUpstream, isWebChatProvider } from './webchat-upstream.mjs';
import { governChatRequest, isGovernorEnabled } from './governor-bridge.mjs';

export function buildUpstreamUrl(baseUrl, pathSuffix) {
  const cleanBase = String(baseUrl ?? '').trim().replace(/\/+$/, '');
  const cleanPath = String(pathSuffix ?? '').startsWith('/') ? pathSuffix : `/${pathSuffix}`;
  return `${cleanBase}${cleanPath}`;
}

/**
 * 本地回环上游快速预检：连接被拒时立即抛错，避免 fetch 挂到完整 timeoutMs。
 * @param {string} baseUrl
 * @param {number} [timeoutMs]
 */
async function preflightLoopbackUpstream(baseUrl, timeoutMs = 1500) {
  let target;
  try {
    target = new URL(String(baseUrl || ''));
  } catch {
    return;
  }
  const host = target.hostname.replace(/^\[|\]$/g, '');
  if (!['127.0.0.1', 'localhost', '::1'].includes(host)) return;
  const port = Number(target.port || (target.protocol === 'https:' ? 443 : 80));
  if (!Number.isInteger(port) || port <= 0) return;
  await new Promise((resolvePromise, rejectPromise) => {
    const socket = createConnection({ host, port });
    let settled = false;
    const finish = (err) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (err) rejectPromise(err);
      else resolvePromise(undefined);
    };
    socket.setTimeout(timeoutMs, () => {
      const err = new Error(`上游连接超时 (${timeoutMs}ms): ${host}:${port}`);
      err.code = 'ETIMEDOUT';
      finish(err);
    });
    socket.once('connect', () => finish());
    socket.once('error', (cause) => {
      const err = new Error(`上游连接被拒绝 (${cause?.code || cause?.message || 'ECONNREFUSED'}): ${host}:${port}`);
      err.code = cause?.code || 'ECONNREFUSED';
      err.cause = cause;
      finish(err);
    });
  });
}

/** @type {Map<string, { active: number, queue: Array<() => void> }>} */
const providerSlotStates = new Map();

/**
 * 按 provider 获取轻量并发槽位；未配置 maxConcurrency 时直接放行。
 * @param {Record<string, any>} provider
 * @param {AbortSignal | undefined} signal
 * @returns {Promise<() => void>}
 */
function acquireProviderSlot(provider, signal) {
  const max = Number(provider?.maxConcurrency);
  if (!Number.isInteger(max) || max < 1) return Promise.resolve(() => {});
  const key = String(provider.id || provider.baseUrl || 'provider');
  let state = providerSlotStates.get(key);
  if (!state) {
    state = { active: 0, queue: [] };
    providerSlotStates.set(key, state);
  }

  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      state.active = Math.max(0, state.active - 1);
      const next = state.queue.shift();
      if (next) next();
      if (state.active === 0 && state.queue.length === 0) providerSlotStates.delete(key);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      const idx = state.queue.indexOf(run);
      if (idx >= 0) state.queue.splice(idx, 1);
      const err = new Error('客户端提前断开连接');
      err.name = 'AbortError';
      rejectPromise(err);
    };
    const run = () => {
      if (settled) return;
      if (signal?.aborted) {
        onAbort();
        return;
      }
      if (state.active < max) {
        settled = true;
        state.active += 1;
        signal?.removeEventListener('abort', onAbort);
        resolvePromise(release);
        return;
      }
      if (!state.queue.includes(run)) state.queue.push(run);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    run();
  });
}

export function extractBearerToken(req) {
  const auth = String(req.headers?.authorization ?? '').trim();
  if (/^bearer\s+/i.test(auth)) {
    return auth.replace(/^bearer\s+/i, '').trim();
  }
  const apiKeyHeader = String(req.headers?.['x-api-key'] ?? '').trim();
  return apiKeyHeader;
}

/**
 * 本地网关鉴权（默认本机免强校验，开启 requireLocalToken 后强制匹配令牌）。
 */
export function checkLocalAuth(req, settings) {
  if (!settings?.requireLocalToken) {
    return { ok: true, matchedLabel: '' };
  }
  const token = extractBearerToken(req);
  if (!token) {
    return { ok: false, error: '网关已开启本地令牌校验，请提供 Authorization: Bearer <token>' };
  }
  const tokens = Array.isArray(settings.localTokens) ? settings.localTokens : [];
  const hit = tokens.find((t) => t.token === token);
  if (!hit) {
    return { ok: false, error: '无效的本地访问令牌' };
  }
  return { ok: true, matchedLabel: hit.label || '' };
}

/**
 * 三级来源识别：
 *   1. X-ModelHub-Source / X-Client-Source 请求头
 *   2. 令牌标签（localTokens label）或 Bearer key 前缀 `mh-<source>`（如 mh-cursor / mh-dsh / mh-memorycore）
 *   3. User-Agent 兜底推断
 */
export function detectSource(req, settings, matchedLabel = '') {
  const hdr = String(
    req.headers?.['x-modelhub-source']
    ?? req.headers?.['x-client-source']
    ?? '',
  ).trim();
  if (hdr) return sanitizeSource(hdr);

  if (matchedLabel) return sanitizeSource(matchedLabel);

  const token = extractBearerToken(req);
  if (token) {
    const tokens = Array.isArray(settings?.localTokens) ? settings.localTokens : [];
    const hit = tokens.find((t) => t.token === token);
    if (hit?.label) return sanitizeSource(hit.label);
    if (/^mh[-_:]/i.test(token)) {
      const tag = token.replace(/^mh[-_:]/i, '').trim();
      if (tag) return sanitizeSource(tag);
    }
  }

  const ua = String(req.headers?.['user-agent'] ?? '').toLowerCase();
  if (ua.includes('claude-code') || ua.includes('claude-cli')) return 'claude-code';
  if (ua.includes('anthropic')) return 'anthropic-sdk';
  if (ua.includes('memorycore')) return 'memorycore';
  if (ua.includes('memorycore')) return 'memorycore';
  if (ua.includes('cursor')) return 'cursor';
  if (ua.includes('dsh')) return 'dsh';
  if (ua.includes('openai/python') || ua.includes('python-httpx') || ua.includes('python-requests')) return 'python-sdk';
  if (ua.includes('openai/js') || ua.includes('node')) return 'node-script';
  if (ua.includes('curl/')) return 'curl';
  return 'unknown';
}

function sanitizeSource(raw) {
  const s = String(raw ?? '').trim().slice(0, 48).replace(/[^a-zA-Z0-9._:/-]/g, '-');
  return s || 'unknown';
}

function safeDecodeHeader(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/**
 * 提取请求的客户端 / 工作区 / 会话三元组上下文。
 */
export function detectRequestContext(req, settings, matchedLabel = '') {
  const source = detectSource(req, settings, matchedLabel);
  const workspaceKey = safeDecodeHeader(
    req.headers?.['x-modelhub-workspace']
    ?? req.headers?.['x-workspace']
    ?? '',
  );
  const sessionKey = safeDecodeHeader(
    req.headers?.['x-modelhub-session']
    ?? req.headers?.['x-session-id']
    ?? req.headers?.['x-cg-session-id']
    ?? req.headers?.['x-cg-session']
    ?? '',
  );
  const bypassBinding = /^(1|true|yes)$/i.test(String(req.headers?.['x-modelhub-bypass-binding'] ?? '').trim());
  return { clientId: source, workspaceKey, sessionKey, bypassBinding };
}

export function maybeAutoRegisterContext(dataDir, ctx) {
  try {
    if (!ctx.clientId || ctx.clientId === 'unknown') return;
    if (ctx.workspaceKey && ctx.sessionKey) {
      upsertSession(dataDir, {
        clientId: ctx.clientId,
        workspaceKey: ctx.workspaceKey,
        sessionKey: ctx.sessionKey,
      });
    } else if (ctx.workspaceKey) {
      upsertWorkspace(dataDir, {
        clientId: ctx.clientId,
        key: ctx.workspaceKey,
      });
    }
  } catch {
    // 旁路登记失败绝不阻塞主转发
  }
}

/** 仅在上游不返回 usage 时的粗略估算（中英混合按经验系数）。 */
export function estimateTokensFromText(text) {
  const s = String(text ?? '');
  if (!s) return 0;
  let cjk = 0;
  let ascii = 0;
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code > 127) cjk += 1;
    else ascii += 1;
  }
  return Math.max(1, Math.ceil(cjk / 1.5 + ascii / 4));
}

export function estimatePromptTokens(body) {
  if (!body || typeof body !== 'object') return 0;
  if (Array.isArray(body.messages)) {
    let text = '';
    for (const m of body.messages) {
      if (typeof m?.content === 'string') text += `${m.content}\n`;
      else if (Array.isArray(m?.content)) {
        for (const part of m.content) {
          if (typeof part?.text === 'string') text += `${part.text}\n`;
        }
      }
    }
    return estimateTokensFromText(text);
  }
  if (typeof body.input === 'string') return estimateTokensFromText(body.input);
  if (Array.isArray(body.input)) return estimateTokensFromText(body.input.join('\n'));
  return 0;
}

export function buildUpstreamHeaders(provider, isStream) {
  const headers = {
    'content-type': 'application/json',
    accept: isStream ? 'text/event-stream' : 'application/json',
  };
  for (const [k, v] of Object.entries(provider.extraHeaders ?? {})) {
    headers[k.toLowerCase()] = v;
  }
  if (provider.apiKey && !headers.authorization) {
    headers.authorization = `Bearer ${provider.apiKey}`;
  }
  return headers;
}

// 某些中转网关会把「接收请求体超时」「渠道余额不足」「上游过载」包装成 HTTP 400/403 返回，
// 仅靠状态码列表会漏切备链；这里按明确的渠道/传输故障特征放行 Failover，真参数错与上下文超限绝不误切。
const TRANSIENT_OR_QUOTA_ERR_RE =
  /request body did not arrive in time|did not arrive in time|(?:request|upstream|gateway|read)\s*timed?\s*out|insufficient[\s_-]*(?:credits?|quota|balance)|out of credits|quota exceeded|余额不足|额度不足|rate[\s_-]*limit|too many requests|overloaded|server is busy|service unavailable|temporarily unavailable|bad gateway|服务器繁忙/i;

export function shouldFailoverStatus(status, settings, errText = '') {
  if (!settings?.enableFailover) return false;
  const code = Number(status);
  const list = Array.isArray(settings.failoverStatuses) ? settings.failoverStatuses : [408, 429, 500, 502, 503, 504];
  // 402 余额不足、529 Anthropic overloaded_error 一律视为可切换的渠道故障
  if (list.includes(code) || code === 402 || code === 529) return true;
  if ((code === 400 || code === 403) && errText && TRANSIENT_OR_QUOTA_ERR_RE.test(String(errText))) {
    return true;
  }
  return false;
}

export function extractErrorSnippet(rawText, status) {
  const s = String(rawText ?? '').trim();
  if (!s) return `HTTP ${status}`;
  try {
    const obj = JSON.parse(s);
    const msg = obj?.error?.message || obj?.message || obj?.detail;
    if (typeof msg === 'string' && msg.trim()) return `HTTP ${status}: ${msg.trim().slice(0, 220)}`;
  } catch {
    // 非 JSON 错误体
  }
  return `HTTP ${status}: ${s.slice(0, 220)}`;
}

/**
 * 以 OpenAI Chat Completions 语义请求某个候选上游，返回 fetch Response（或语义等价的合成 Response）。
 *   - 普通上游：原样 POST `<baseUrl>/chat/completions`。
 *   - Anthropic 旗下模型：转换为 Messages 协议 POST `/v1/messages`，再把响应（含 SSE）转换回 OpenAI 格式，
 *     调用方（Failover / 脱敏还原 / 记账）无需感知协议差异。
 *   - 自动判定模式下若中转不支持 `/messages`（404/405），对同一候选回退 OpenAI 协议。
 */
export async function fetchUpstreamChat(provider, payload, { isStream = false, signal, dataDir = '', forceWebChatSystem = false, webIdentity } = {}) {
  if (isAgyCliProvider(provider)) {
    return fetchAgyCliUpstream(provider, payload, { isStream, signal, dataDir });
  }
  if (isWebChatProvider(provider)) {
    return fetchWebChatUpstream({
      provider, body: payload, stream: isStream, forceSystem: forceWebChatSystem,
      signal, ...webIdentity,
    });
  }

  await preflightLoopbackUpstream(provider.baseUrl);

  const viaOpenAi = () => fetch(buildUpstreamUrl(provider.baseUrl, '/chat/completions'), {
    method: 'POST',
    headers: buildUpstreamHeaders(provider, isStream),
    body: JSON.stringify(payload),
    signal,
  });

  const proto = resolveUpstreamProtocol(provider, payload?.model);
  if (proto.protocol !== 'anthropic') return viaOpenAi();

  const anthropicBody = openAiToAnthropicRequest(payload, payload?.model, {
    defaultMaxTokens: provider.maxTokens,
  });
  const upstreamRes = await fetch(buildAnthropicMessagesUrl(provider), {
    method: 'POST',
    headers: buildAnthropicUpstreamHeaders(provider, isStream),
    body: JSON.stringify(anthropicBody),
    signal,
  });

  if (!upstreamRes.ok) {
    if (!proto.forced && (upstreamRes.status === 404 || upstreamRes.status === 405)) {
      await upstreamRes.text().catch(() => '');
      return viaOpenAi();
    }
    return upstreamRes; // Anthropic 错误体 {type:'error',error:{message}} 可被 extractErrorSnippet 正常解析
  }

  const bridgeHeaders = { 'x-modelhub-protocol-bridge': 'openai-to-anthropic' };
  if (isStream && upstreamRes.body) {
    const transformer = createAnthropicToOpenAiSseTransformer({
      model: payload?.model || '',
      includeUsage: Boolean(payload?.stream_options?.include_usage),
    });
    return new Response(transformResponseStream(upstreamRes.body, transformer), {
      status: 200,
      headers: { 'content-type': 'text/event-stream; charset=utf-8', ...bridgeHeaders },
    });
  }

  const rawText = await upstreamRes.text();
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return new Response(rawText, {
      status: upstreamRes.status,
      headers: { 'content-type': upstreamRes.headers.get('content-type') || 'text/plain; charset=utf-8' },
    });
  }
  return new Response(JSON.stringify(anthropicToOpenAiResponse(parsed, payload?.model)), {
    status: 200,
    headers: { 'content-type': 'application/json; charset=utf-8', ...bridgeHeaders },
  });
}

function sendOpenAiError(res, status, message, type = 'modelhub_error', extraHeaders = {}) {
  if (res.headersSent) return;
  const payload = JSON.stringify({
    error: {
      message,
      type,
      code: status,
    },
  });
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    ...extraHeaders,
  });
  res.end(payload);
}

// 仅将已验证的会话标识传给本地网页适配器，避免向外部上游转发客户端头。
function readWebIdentity(headers) {
  const sessions = ['x-session-id', 'x-modelhub-session', 'x-cg-session-id', 'x-cg-session']
    .map(name => headers[name]).filter(value => value !== undefined);
  const personas = ['x-memorycore-persona', 'x-persona-id']
    .map(name => headers[name]).filter(value => value !== undefined);
  if (sessions.some(value => typeof value !== 'string' || /[,\x00-\x1f\x7f]/.test(safeDecodeHeader(value)) || !safeDecodeHeader(value).trim())
      || personas.some(value => typeof value !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,39}$/i.test(value))
      || new Set(sessions.map(safeDecodeHeader)).size > 1 || new Set(personas).size > 1) {
    return null;
  }
  const sessionId = safeDecodeHeader(sessions[0]);
  const personaId = personas[0] || '';
  return { sessionId, personaId, headers: { 'x-session-id': sessionId, 'x-memorycore-persona': personaId } };
}

export async function handleChatCompletions({
  req,
  res,
  body,
  dataDir,
  providers,
  aliases,
  settings,
  source,
  requestContext = null,
  corsHeaders = {},
}) {
  const requestId = `mh_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const startTime = Date.now();
  const isStream = Boolean(body?.stream);
  const rawRequestedModel = String(body?.model ?? '').trim();
  const webIdentity = readWebIdentity(req.headers ?? {});
  if (!webIdentity) return sendOpenAiError(res, 400, '会话或角色标识无效或冲突', 'invalid_request_error', corsHeaders);
  const governor = isGovernorEnabled(req)
    ? await governChatRequest(body, { source: requestContext?.clientId || source || 'unknown' })
    : null;
  const baseBody = governor?.body ?? body;
  const governorHeaders = governor?.headers ?? {};

  // 应用三级绑定（会话 → 工作区 → 客户端）
  const ctx = requestContext || { clientId: source, workspaceKey: '', sessionKey: '', bypassBinding: false };
  maybeAutoRegisterContext(dataDir, ctx);
  const binding = ctx.bypassBinding
    ? { applied: false, inheritedFrom: 'none', effectiveModel: rawRequestedModel }
    : resolveEffectiveBinding(loadBindings(dataDir), {
        clientId: ctx.clientId || source,
        workspaceKey: ctx.workspaceKey,
        sessionKey: ctx.sessionKey,
        requestedModel: rawRequestedModel,
      });
  const requestedModel = binding.applied ? binding.effectiveModel : rawRequestedModel;
  const bindingHeaders = binding.applied
    ? {
        'x-modelhub-binding': binding.inheritedFrom,
        'x-modelhub-effective-model': requestedModel,
      }
    : {};

  const route = resolveRoute(requestedModel, providers, aliases);
  if (!route.ok) {
    appendLedger(dataDir, {
      requestId,
      endpoint: '/v1/chat/completions',
      source,
      requestedModel,
      resolvedVia: route.resolvedVia,
      stream: isStream,
      ok: false,
      status: 404,
      latencyMs: Date.now() - startTime,
      error: route.error,
    });
    return sendOpenAiError(res, 404, route.error, 'invalid_request_error', {
      ...corsHeaders,
      ...bindingHeaders,
      ...governorHeaders,
      'x-modelhub-request-id': requestId,
    });
  }

  const candidates = settings?.enableFailover === false
    ? route.candidates.slice(0, 1)
    : route.candidates;

  // 本地隐私脱敏与回复还原（仅在开启时生效；未命中任何敏感值时下游零拷贝直传）
  const privacy = createPrivacyContext(
    settings?.privacyMask,
    req.headers?.['x-modelhub-privacy-mask'],
  );
  const effectiveBody = privacy.enabled ? privacy.maskOpenAiBody(baseBody) : baseBody;
  const privacyHeaders = privacy.enabled
    ? { 'x-modelhub-privacy-masked': String(privacy.secretCount) }
    : {};

  let lastFailure = null;

  for (let i = 0; i < candidates.length; i += 1) {
    const cand = candidates[i];
    const provider = cand.provider;
    const webChat = isWebChatProvider(provider);
    if (webChat && (!webIdentity.sessionId || !webIdentity.personaId)) {
      return sendOpenAiError(res, 400, '网页通道需要会话及角色标识', 'invalid_request_error', corsHeaders);
    }
    const upstreamModel = cand.model;
    const isLast = i === candidates.length - 1;
    const fallbackUsed = i > 0;
    const attemptStart = Date.now();
    const timeoutMs = provider.timeoutMs || settings?.defaultTimeoutMs || 90000;

    const upstreamPayload = { ...effectiveBody, model: upstreamModel };
    if (
      isStream
      && settings?.includeUsageOnStream !== false
      && provider.includeUsageOnStream !== false
      && upstreamPayload.stream_options === undefined
    ) {
      upstreamPayload.stream_options = { include_usage: true };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`上游超时 (${timeoutMs}ms)`)), timeoutMs);
    const onClientClose = () => {
      if (!res.writableEnded) controller.abort(new Error('客户端提前断开连接'));
    };
    req.on('close', onClientClose);

    let releaseSlot = () => {};
    try {
      releaseSlot = await acquireProviderSlot(provider, controller.signal);
      const upstreamRes = await fetchUpstreamChat(provider, upstreamPayload, {
        isStream,
        signal: controller.signal,
        dataDir,
        forceWebChatSystem: String(req?.headers?.['x-webchat-force-system'] || '').trim() === '1',
        webIdentity,
      });
      const bridgeHeader = upstreamRes.headers.get('x-modelhub-protocol-bridge');

      if (!upstreamRes.ok) {
        const errText = await upstreamRes.text().catch(() => '');
        const errSnippet = extractErrorSnippet(errText, upstreamRes.status);
        lastFailure = {
          status: upstreamRes.status,
          rawText: errText,
          contentType: upstreamRes.headers.get('content-type') || 'application/json; charset=utf-8',
          snippet: errSnippet,
          provider,
          upstreamModel,
        };
        if (!webChat && !isLast && shouldFailoverStatus(upstreamRes.status, settings, errText)) {
          continue;
        }
        // 不切换或已是最后一个候选，直接返回上游原始错误
        appendLedger(dataDir, {
          requestId,
          endpoint: '/v1/chat/completions',
          source,
          requestedModel,
          resolvedVia: route.resolvedVia,
          providerId: provider.id,
          providerName: provider.name,
          upstreamModel,
          stream: isStream,
          ok: false,
          status: upstreamRes.status,
          latencyMs: Date.now() - startTime,
          fallbackUsed,
          attempts: i + 1,
          error: errSnippet,
        });
        res.writeHead(upstreamRes.status, {
          'content-type': lastFailure.contentType,
          ...(webChat ? { 'x-modelhub-no-replay': '1' } : {}),
          ...corsHeaders,
          ...governorHeaders,
          'x-modelhub-request-id': requestId,
          'x-modelhub-provider': provider.id,
          'x-modelhub-model': upstreamModel,
          'x-modelhub-fallback': String(fallbackUsed),
        });
        res.end(errText || JSON.stringify({ error: { message: errSnippet } }));
        return;
      }

      // 上游返回 2xx：区分流式 SSE 与非流式
      const metaHeaders = {
        ...corsHeaders,
        ...bindingHeaders,
        ...privacyHeaders,
        ...governorHeaders,
        'x-modelhub-request-id': requestId,
        'x-modelhub-provider': provider.id,
        'x-modelhub-model': upstreamModel,
        'x-modelhub-fallback': String(fallbackUsed),
        ...(bridgeHeader ? { 'x-modelhub-protocol-bridge': bridgeHeader } : {}),
      };

      if (isStream) {
        res.writeHead(upstreamRes.status, {
          'content-type': upstreamRes.headers.get('content-type') || 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
          ...metaHeaders,
        });

        let ttftMs = null;
        let usage = null;
        let completionText = '';
        let lineBuffer = '';
        const decoder = new TextDecoder('utf-8');
        const reader = upstreamRes.body?.getReader();

        const needUnmask = privacy.secretCount > 0;
        const contentUnmasker = needUnmask ? privacy.createStreamUnmasker() : null;
        const reasoningUnmasker = needUnmask ? privacy.createStreamUnmasker() : null;
        const toolArgUnmaskers = new Map();
        let lastChunkTemplate = null;
        let flushed = false;

        const flushUnmaskers = () => {
          if (!needUnmask || flushed || res.writableEnded) return;
          flushed = true;
          const tailContent = contentUnmasker ? contentUnmasker.flush() : '';
          const tailReasoning = reasoningUnmasker ? reasoningUnmasker.flush() : '';
          const tailTools = [];
          for (const [idx, um] of toolArgUnmaskers.entries()) {
            const t = um.flush();
            if (t) tailTools.push({ index: idx, function: { arguments: t } });
          }
          if (!tailContent && !tailReasoning && tailTools.length === 0) return;
          const delta = {};
          if (tailContent) delta.content = tailContent;
          if (tailReasoning) delta.reasoning_content = tailReasoning;
          if (tailTools.length) delta.tool_calls = tailTools;
          const synthetic = {
            id: lastChunkTemplate?.id || requestId,
            object: lastChunkTemplate?.object || 'chat.completion.chunk',
            created: lastChunkTemplate?.created || Math.floor(Date.now() / 1000),
            model: lastChunkTemplate?.model || upstreamModel,
            choices: [{ index: 0, delta, finish_reason: null }],
          };
          res.write(`data: ${JSON.stringify(synthetic)}\n\n`);
        };

        const processSseLine = (line) => {
          const trimmed = line.trim();
          if (!trimmed.startsWith('data:')) {
            if (needUnmask && !res.writableEnded) res.write(`${line}\n`);
            return;
          }
          const dataStr = trimmed.slice(5).trim();
          if (!dataStr || dataStr === '[DONE]') {
            if (needUnmask) {
              flushUnmaskers();
              if (!res.writableEnded) res.write(`${line}\n`);
            }
            return;
          }
          try {
            const chunk = JSON.parse(dataStr);
            if (chunk?.usage && typeof chunk.usage === 'object') {
              usage = chunk.usage;
            }
            const choice = chunk?.choices?.[0];
            const delta = choice?.delta;
            const piece = String(delta?.content ?? '') + String(delta?.reasoning_content ?? '');
            if (piece) {
              if (ttftMs === null) ttftMs = Date.now() - attemptStart;
              completionText += piece;
            } else if (delta?.tool_calls && ttftMs === null) {
              ttftMs = Date.now() - attemptStart;
            }

            if (needUnmask) {
              lastChunkTemplate = chunk;
              if (delta && typeof delta === 'object') {
                if (typeof delta.content === 'string') {
                  delta.content = contentUnmasker.push(delta.content);
                }
                if (typeof delta.reasoning_content === 'string') {
                  delta.reasoning_content = reasoningUnmasker.push(delta.reasoning_content);
                }
                if (Array.isArray(delta.tool_calls)) {
                  for (const tc of delta.tool_calls) {
                    if (tc?.function && typeof tc.function.arguments === 'string') {
                      const idx = Number.isInteger(tc.index) ? tc.index : 0;
                      let um = toolArgUnmaskers.get(idx);
                      if (!um) {
                        um = privacy.createStreamUnmasker();
                        toolArgUnmaskers.set(idx, um);
                      }
                      tc.function.arguments = um.push(tc.function.arguments);
                    }
                  }
                }
              }
              if (choice?.finish_reason) {
                flushUnmaskers();
              }
              if (!res.writableEnded) res.write(`data: ${JSON.stringify(chunk)}\n`);
            }
          } catch {
            // 忽略非 JSON SSE 行
            if (needUnmask && !res.writableEnded) res.write(`${line}\n`);
          }
        };

        try {
          if (reader) {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              if (value && value.byteLength) {
                if (!needUnmask && !res.writableEnded) {
                  res.write(Buffer.from(value));
                }
                lineBuffer += decoder.decode(value, { stream: true });
                const parts = lineBuffer.split(/\r?\n/);
                lineBuffer = parts.pop() ?? '';
                for (const line of parts) processSseLine(line);
              }
            }
            lineBuffer += decoder.decode();
            if (lineBuffer) processSseLine(lineBuffer);
            if (needUnmask) flushUnmaskers();
          }
          if (!res.writableEnded) res.end();

          let promptTokens = 0;
          let completionTokens = 0;
          let totalTokens = 0;
          let usageSource = 'none';
          if (usage && (usage.prompt_tokens != null || usage.completion_tokens != null || usage.total_tokens != null)) {
            promptTokens = Number(usage.prompt_tokens) || 0;
            completionTokens = Number(usage.completion_tokens) || 0;
            totalTokens = Number(usage.total_tokens) || (promptTokens + completionTokens);
            usageSource = 'upstream';
          } else {
            promptTokens = estimatePromptTokens(body);
            completionTokens = estimateTokensFromText(completionText);
            totalTokens = promptTokens + completionTokens;
            usageSource = totalTokens > 0 ? 'estimated' : 'none';
          }

          appendLedger(dataDir, {
            requestId,
            endpoint: '/v1/chat/completions',
            source,
            requestedModel,
            resolvedVia: route.resolvedVia,
            providerId: provider.id,
            providerName: provider.name,
            upstreamModel,
            stream: true,
            ok: true,
            status: upstreamRes.status,
            ttftMs,
            latencyMs: Date.now() - startTime,
            promptTokens,
            completionTokens,
            totalTokens,
            usageSource,
            maskedCount: privacy.secretCount,
            fallbackUsed,
            attempts: i + 1,
          });
          return;
        } catch (streamErr) {
          if (!res.writableEnded) res.end();
          appendLedger(dataDir, {
            requestId,
            endpoint: '/v1/chat/completions',
            source,
            requestedModel,
            resolvedVia: route.resolvedVia,
            providerId: provider.id,
            providerName: provider.name,
            upstreamModel,
            stream: true,
            ok: false,
            status: 502,
            ttftMs,
            latencyMs: Date.now() - startTime,
            fallbackUsed,
            attempts: i + 1,
            error: `流式传输中断: ${streamErr?.message || String(streamErr)}`,
          });
          return;
        }
      }

      // 非流式 2xx
      const rawText = await upstreamRes.text();
      let responseText = rawText;
      let promptTokens = 0;
      let completionTokens = 0;
      let totalTokens = 0;
      let usageSource = 'none';
      try {
        const parsed = JSON.parse(rawText);
        if (parsed?.usage && typeof parsed.usage === 'object') {
          promptTokens = Number(parsed.usage.prompt_tokens) || 0;
          completionTokens = Number(parsed.usage.completion_tokens) || 0;
          totalTokens = Number(parsed.usage.total_tokens) || (promptTokens + completionTokens);
          usageSource = 'upstream';
        } else {
          const msg = parsed?.choices?.[0]?.message;
          const outText = String(msg?.content ?? '') + String(msg?.reasoning_content ?? '');
          promptTokens = estimatePromptTokens(body);
          completionTokens = estimateTokensFromText(outText);
          totalTokens = promptTokens + completionTokens;
          usageSource = totalTokens > 0 ? 'estimated' : 'none';
        }
        if (privacy.secretCount > 0) {
          responseText = JSON.stringify(privacy.unmaskOpenAiResponse(parsed));
        }
      } catch {
        // 原样透传非 JSON
      }

      appendLedger(dataDir, {
        requestId,
        endpoint: '/v1/chat/completions',
        source,
        requestedModel,
        resolvedVia: route.resolvedVia,
        providerId: provider.id,
        providerName: provider.name,
        upstreamModel,
        stream: false,
        ok: true,
        status: upstreamRes.status,
        ttftMs: null,
        latencyMs: Date.now() - startTime,
        promptTokens,
        completionTokens,
        totalTokens,
        usageSource,
        maskedCount: privacy.secretCount,
        fallbackUsed,
        attempts: i + 1,
      });

      res.writeHead(upstreamRes.status, {
        'content-type': upstreamRes.headers.get('content-type') || 'application/json; charset=utf-8',
        ...metaHeaders,
      });
      res.end(responseText);
      return;
    } catch (err) {
      const msg = err?.name === 'AbortError'
        ? (err?.message || `上游请求超时 (${timeoutMs}ms)`)
        : (err?.cause?.message || err?.message || String(err));
      lastFailure = {
        status: 502,
        snippet: `网络/连接异常: ${msg}`,
        provider,
        upstreamModel,
      };
      // 如果客户端已断开，不再尝试备选节点
      if (res.writableEnded || res.destroyed) {
        appendLedger(dataDir, {
          requestId,
          endpoint: '/v1/chat/completions',
          source,
          requestedModel,
          resolvedVia: route.resolvedVia,
          providerId: provider.id,
          providerName: provider.name,
          upstreamModel,
          stream: isStream,
          ok: false,
          status: 499,
          latencyMs: Date.now() - startTime,
          fallbackUsed,
          attempts: i + 1,
          error: lastFailure.snippet,
        });
        return;
      }
      if (!webChat && !isLast && settings?.enableFailover !== false) {
        continue;
      }
      appendLedger(dataDir, {
        requestId,
        endpoint: '/v1/chat/completions',
        source,
        requestedModel,
        resolvedVia: route.resolvedVia,
        providerId: provider.id,
        providerName: provider.name,
        upstreamModel,
        stream: isStream,
        ok: false,
        status: 502,
        latencyMs: Date.now() - startTime,
        fallbackUsed,
        attempts: i + 1,
        error: lastFailure.snippet,
      });
      return sendOpenAiError(res, 502, lastFailure.snippet, 'upstream_error', {
        ...(webChat ? { 'x-modelhub-no-replay': '1' } : {}),
        ...corsHeaders,
        ...governorHeaders,
        'x-modelhub-request-id': requestId,
        'x-modelhub-provider': provider.id,
        'x-modelhub-model': upstreamModel,
        'x-modelhub-fallback': String(fallbackUsed),
      });
    } finally {
      releaseSlot();
      clearTimeout(timer);
      req.off('close', onClientClose);
    }
  }
}

/**
 * 转发 `/v1/embeddings`（支持别名/主备与用量记账）。
 */
export async function handleEmbeddings({
  req,
  res,
  body,
  dataDir,
  providers,
  aliases,
  settings,
  source,
  corsHeaders = {},
}) {
  const requestId = `mh_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const startTime = Date.now();
  const requestedModel = String(body?.model ?? '').trim();

  const route = resolveRoute(requestedModel, providers, aliases);
  if (!route.ok) {
    appendLedger(dataDir, {
      requestId,
      endpoint: '/v1/embeddings',
      source,
      requestedModel,
      resolvedVia: route.resolvedVia,
      stream: false,
      ok: false,
      status: 404,
      latencyMs: Date.now() - startTime,
      error: route.error,
    });
    return sendOpenAiError(res, 404, route.error, 'invalid_request_error', {
      ...corsHeaders,
      'x-modelhub-request-id': requestId,
    });
  }

  const candidates = settings?.enableFailover === false
    ? route.candidates.slice(0, 1)
    : route.candidates;

  for (let i = 0; i < candidates.length; i += 1) {
    const { provider, model: upstreamModel } = candidates[i];
    const isLast = i === candidates.length - 1;
    const fallbackUsed = i > 0;
    const timeoutMs = provider.timeoutMs || settings?.defaultTimeoutMs || 90000;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`上游超时 (${timeoutMs}ms)`)), timeoutMs);

    try {
      const upstreamUrl = buildUpstreamUrl(provider.baseUrl, '/embeddings');
      const upstreamRes = await fetch(upstreamUrl, {
        method: 'POST',
        headers: buildUpstreamHeaders(provider, false),
        body: JSON.stringify({ ...body, model: upstreamModel }),
        signal: controller.signal,
      });

      const rawText = await upstreamRes.text().catch(() => '');
      if (!upstreamRes.ok) {
        const snippet = extractErrorSnippet(rawText, upstreamRes.status);
        if (!isLast && shouldFailoverStatus(upstreamRes.status, settings, rawText)) {
          continue;
        }
        appendLedger(dataDir, {
          requestId,
          endpoint: '/v1/embeddings',
          source,
          requestedModel,
          resolvedVia: route.resolvedVia,
          providerId: provider.id,
          providerName: provider.name,
          upstreamModel,
          stream: false,
          ok: false,
          status: upstreamRes.status,
          latencyMs: Date.now() - startTime,
          fallbackUsed,
          attempts: i + 1,
          error: snippet,
        });
        res.writeHead(upstreamRes.status, {
          'content-type': upstreamRes.headers.get('content-type') || 'application/json; charset=utf-8',
          ...corsHeaders,
          'x-modelhub-request-id': requestId,
          'x-modelhub-provider': provider.id,
          'x-modelhub-model': upstreamModel,
        });
        res.end(rawText || JSON.stringify({ error: { message: snippet } }));
        return;
      }

      let promptTokens = 0;
      let totalTokens = 0;
      let usageSource = 'none';
      try {
        const parsed = JSON.parse(rawText);
        if (parsed?.usage) {
          promptTokens = Number(parsed.usage.prompt_tokens) || 0;
          totalTokens = Number(parsed.usage.total_tokens) || promptTokens;
          usageSource = 'upstream';
        }
      } catch {
        // ignore
      }

      appendLedger(dataDir, {
        requestId,
        endpoint: '/v1/embeddings',
        source,
        requestedModel,
        resolvedVia: route.resolvedVia,
        providerId: provider.id,
        providerName: provider.name,
        upstreamModel,
        stream: false,
        ok: true,
        status: upstreamRes.status,
        latencyMs: Date.now() - startTime,
        promptTokens,
        completionTokens: 0,
        totalTokens,
        usageSource,
        fallbackUsed,
        attempts: i + 1,
      });

      res.writeHead(upstreamRes.status, {
        'content-type': upstreamRes.headers.get('content-type') || 'application/json; charset=utf-8',
        ...corsHeaders,
        'x-modelhub-request-id': requestId,
        'x-modelhub-provider': provider.id,
        'x-modelhub-model': upstreamModel,
        'x-modelhub-fallback': String(fallbackUsed),
      });
      res.end(rawText);
      return;
    } catch (err) {
      const msg = err?.cause?.message || err?.message || String(err);
      if (!isLast && settings?.enableFailover !== false) continue;
      appendLedger(dataDir, {
        requestId,
        endpoint: '/v1/embeddings',
        source,
        requestedModel,
        resolvedVia: route.resolvedVia,
        providerId: provider.id,
        providerName: provider.name,
        upstreamModel,
        stream: false,
        ok: false,
        status: 502,
        latencyMs: Date.now() - startTime,
        fallbackUsed,
        attempts: i + 1,
        error: `网络/连接异常: ${msg}`,
      });
      return sendOpenAiError(res, 502, `网络/连接异常: ${msg}`, 'upstream_error', {
        ...corsHeaders,
        'x-modelhub-request-id': requestId,
      });
    } finally {
      clearTimeout(timer);
    }
  }
}
