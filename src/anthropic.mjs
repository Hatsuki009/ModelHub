// modelhub/src/anthropic.mjs —— Anthropic Messages API (/v1/messages) 双向协议转译引擎
//
// 让 Claude Code、Anthropic SDK 等工具直连 ModelHub，无缝路由到任意 OpenAI 兼容上游
// （DeepSeek / GLM / Kimi / Gemini / Ollama / 逻辑别名），同时完整享有主备切换、三级绑定、
// 本地隐私脱敏还原、在途请求追踪与实测用量记账。

import { randomUUID } from 'node:crypto';
import { appendLedger } from './ledger.mjs';
import { resolveRoute } from './router.mjs';
import { loadBindings, resolveEffectiveBinding } from './bindings.mjs';
import { createPrivacyContext } from './privacy.mjs';
import {
  buildUpstreamHeaders,
  buildUpstreamUrl,
  estimatePromptTokens,
  estimateTokensFromText,
  extractErrorSnippet,
  maybeAutoRegisterContext,
  shouldFailoverStatus,
} from './proxy.mjs';
import {
  buildAnthropicMessagesUrl,
  buildAnthropicUpstreamHeaders,
  createSseEventParser,
  formatSseEvent,
  hasAnthropicUsage,
  maskAnthropicBody,
  resolveUpstreamProtocol,
  unmaskAnthropicResponse,
} from './anthropic-upstream.mjs';

function flattenAnthropicText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => {
      if (typeof block === 'string') return block;
      if (block?.type === 'text' && typeof block.text === 'string') return block.text;
      if (block?.type === 'tool_result') return flattenAnthropicText(block.content);
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

function safeJsonParse(str, fallback = {}) {
  if (str && typeof str === 'object') return str;
  try {
    const parsed = JSON.parse(String(str ?? '{}'));
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch {
    return fallback;
  }
}

export function mapFinishReasonToAnthropic(reason) {
  switch (String(reason ?? '').toLowerCase()) {
    case 'stop':
      return 'end_turn';
    case 'length':
      return 'max_tokens';
    case 'tool_calls':
    case 'function_call':
      return 'tool_use';
    case 'content_filter':
      return 'refusal';
    default:
      return 'end_turn';
  }
}

/**
 * 将 Anthropic Messages API 请求体转换为标准 OpenAI Chat Completions 请求体。
 */
export function anthropicToOpenAiRequest(body, upstreamModel) {
  const messages = [];

  // 1. system prompt
  if (typeof body?.system === 'string' && body.system.trim()) {
    messages.push({ role: 'system', content: body.system });
  } else if (Array.isArray(body?.system)) {
    const sysText = body.system
      .map((b) => (typeof b === 'string' ? b : (b?.type === 'text' ? String(b.text ?? '') : '')))
      .filter(Boolean)
      .join('\n\n');
    if (sysText.trim()) messages.push({ role: 'system', content: sysText });
  }

  // 2. messages 转换
  for (const msg of (Array.isArray(body?.messages) ? body.messages : [])) {
    if (!msg || typeof msg !== 'object') continue;
    const role = msg.role === 'assistant' ? 'assistant' : 'user';
    const content = msg.content;

    if (typeof content === 'string') {
      messages.push({ role, content });
      continue;
    }
    if (!Array.isArray(content)) {
      messages.push({ role, content: '' });
      continue;
    }

    if (role === 'assistant') {
      let textParts = [];
      const toolCalls = [];
      for (const block of content) {
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'text' && typeof block.text === 'string') {
          textParts.push(block.text);
        } else if (block.type === 'tool_use') {
          toolCalls.push({
            id: String(block.id || `call_${randomUUID().slice(0, 12)}`),
            type: 'function',
            function: {
              name: String(block.name || ''),
              arguments: typeof block.input === 'string'
                ? block.input
                : JSON.stringify(block.input ?? {}),
            },
          });
        }
      }
      const openAiMsg = {
        role: 'assistant',
        content: textParts.length ? textParts.join('') : (toolCalls.length ? null : ''),
      };
      if (toolCalls.length) openAiMsg.tool_calls = toolCalls;
      messages.push(openAiMsg);
    } else {
      // user 消息可能混含 tool_result + text/image：先输出独立 role:'tool'，再输出用户内容
      const toolResults = [];
      const userParts = [];
      for (const block of content) {
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'tool_result') {
          const toolText = typeof block.content === 'string'
            ? block.content
            : flattenAnthropicText(block.content);
          toolResults.push({
            role: 'tool',
            tool_call_id: String(block.tool_use_id || ''),
            content: block.is_error ? `[ERROR] ${toolText}` : toolText,
          });
        } else if (block.type === 'text' && typeof block.text === 'string') {
          userParts.push({ type: 'text', text: block.text });
        } else if (block.type === 'image' && block.source) {
          if (block.source.type === 'base64' && block.source.data) {
            const media = block.source.media_type || 'image/png';
            userParts.push({
              type: 'image_url',
              image_url: { url: `data:${media};base64,${block.source.data}` },
            });
          } else if (block.source.type === 'url' && block.source.url) {
            userParts.push({
              type: 'image_url',
              image_url: { url: block.source.url },
            });
          }
        }
      }
      for (const tr of toolResults) messages.push(tr);
      if (userParts.length) {
        if (userParts.every((p) => p.type === 'text')) {
          messages.push({ role: 'user', content: userParts.map((p) => p.text).join('\n') });
        } else {
          messages.push({ role: 'user', content: userParts });
        }
      }
    }
  }

  const out = {
    model: upstreamModel,
    messages,
    stream: Boolean(body?.stream),
  };

  if (Number.isFinite(Number(body?.max_tokens)) && Number(body.max_tokens) > 0) {
    out.max_tokens = Math.round(Number(body.max_tokens));
  }
  if (typeof body?.temperature === 'number') out.temperature = body.temperature;
  if (typeof body?.top_p === 'number') out.top_p = body.top_p;
  if (Array.isArray(body?.stop_sequences) && body.stop_sequences.length) {
    out.stop = body.stop_sequences;
  }

  // 3. tools 转换
  if (Array.isArray(body?.tools) && body.tools.length) {
    out.tools = body.tools
      .filter((t) => t && typeof t === 'object' && t.name)
      .map((t) => ({
        type: 'function',
        function: {
          name: String(t.name),
          description: String(t.description ?? ''),
          parameters: t.input_schema && typeof t.input_schema === 'object'
            ? t.input_schema
            : { type: 'object', properties: {} },
        },
      }));
  }

  // 4. tool_choice 转换
  if (body?.tool_choice && typeof body.tool_choice === 'object') {
    const tcType = String(body.tool_choice.type ?? '').toLowerCase();
    if (tcType === 'auto') out.tool_choice = 'auto';
    else if (tcType === 'any') out.tool_choice = 'required';
    else if (tcType === 'none') out.tool_choice = 'none';
    else if (tcType === 'tool' && body.tool_choice.name) {
      out.tool_choice = { type: 'function', function: { name: String(body.tool_choice.name) } };
    }
  }

  return out;
}

/**
 * 将非流式 OpenAI Chat Completions 响应转换为标准 Anthropic Messages 响应。
 */
export function openAiToAnthropicResponse(openAiObj, requestedModel, requestId) {
  const choice = openAiObj?.choices?.[0] ?? {};
  const msg = choice?.message ?? {};
  const content = [];

  if (typeof msg.reasoning_content === 'string' && msg.reasoning_content) {
    content.push({ type: 'thinking', thinking: msg.reasoning_content });
  }
  if (typeof msg.content === 'string' && msg.content) {
    content.push({ type: 'text', text: msg.content });
  }
  if (Array.isArray(msg.tool_calls)) {
    for (const tc of msg.tool_calls) {
      content.push({
        type: 'tool_use',
        id: String(tc?.id || `toolu_${randomUUID().replace(/-/g, '').slice(0, 16)}`),
        name: String(tc?.function?.name || ''),
        input: safeJsonParse(tc?.function?.arguments, {}),
      });
    }
  }
  if (content.length === 0) {
    content.push({ type: 'text', text: '' });
  }

  const hasToolUse = content.some((b) => b.type === 'tool_use');
  const stopReason = hasToolUse
    ? 'tool_use'
    : mapFinishReasonToAnthropic(choice.finish_reason);

  const inputTokens = Number(openAiObj?.usage?.prompt_tokens) || 0;
  const outputTokens = Number(openAiObj?.usage?.completion_tokens) || 0;

  return {
    id: `msg_${String(requestId || randomUUID().replace(/-/g, '').slice(0, 16)).replace(/^mh_/, '')}`,
    type: 'message',
    role: 'assistant',
    model: requestedModel || openAiObj?.model || '',
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: {
      input_tokens: inputTokens,
      output_tokens: outputTokens,
    },
  };
}

function sendAnthropicError(res, status, message, type = 'api_error', extraHeaders = {}) {
  if (res.headersSent) return;
  const payload = JSON.stringify({
    type: 'error',
    error: {
      type,
      message,
    },
  });
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    ...extraHeaders,
  });
  res.end(payload);
}

function anthropicErrorType(status) {
  if (status === 401) return 'authentication_error';
  if (status === 403) return 'permission_error';
  if (status === 404) return 'not_found_error';
  if (status === 429) return 'rate_limit_error';
  if (status === 529) return 'overloaded_error';
  if (status >= 400 && status < 500) return 'invalid_request_error';
  return 'api_error';
}

function usageToLedger(usage) {
  const input = Number(usage?.input_tokens) || 0;
  const cacheWrite = Number(usage?.cache_creation_input_tokens) || 0;
  const cacheRead = Number(usage?.cache_read_input_tokens) || 0;
  const promptTokens = input + cacheWrite + cacheRead;
  const completionTokens = Number(usage?.output_tokens) || 0;
  return { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens, cacheReadTokens: cacheRead };
}

function estimateAnthropicPrompt(body) {
  return estimatePromptTokens(anthropicToOpenAiRequest(body, String(body?.model ?? '')));
}

/**
 * 单个候选的 Anthropic 原生直通（/v1/messages → 上游 /v1/messages）。
 * 返回 'done'（已写响应）| 'failover'（切下一个候选）| 'bridge'（自动模式下中转无 /messages，改走 OpenAI 桥接）。
 */
async function forwardAnthropicNative({
  req,
  res,
  body,
  privacy,
  provider,
  upstreamModel,
  isStream,
  isLast,
  forced,
  fallbackUsed,
  attempt,
  timeoutMs,
  settings,
  startTime,
  writeLedger,
  metaHeaders,
}) {
  const attemptStart = Date.now();
  const payload = { ...body, model: upstreamModel };
  if (isStream) payload.stream = true;
  else delete payload.stream;
  const ledgerBase = {
    providerId: provider.id,
    providerName: provider.name,
    upstreamModel,
    stream: isStream,
    fallbackUsed,
    attempts: attempt,
    protocol: 'anthropic',
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`上游超时 (${timeoutMs}ms)`)), timeoutMs);
  const onClientClose = () => {
    if (!res.writableEnded) controller.abort(new Error('客户端提前断开连接'));
  };
  req.on('close', onClientClose);

  try {
    const upstreamRes = await fetch(buildAnthropicMessagesUrl(provider), {
      method: 'POST',
      headers: buildAnthropicUpstreamHeaders(provider, isStream, req.headers),
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    if (!upstreamRes.ok) {
      const errText = await upstreamRes.text().catch(() => '');
      const status = upstreamRes.status;
      if (!forced && (status === 404 || status === 405)) return 'bridge';
      if (!isLast && shouldFailoverStatus(status, settings, errText)) return 'failover';
      const snippet = extractErrorSnippet(errText, status);
      writeLedger({ ...ledgerBase, ok: false, status, latencyMs: Date.now() - startTime, error: snippet });
      let isAnthropicErr = false;
      try {
        isAnthropicErr = JSON.parse(errText)?.type === 'error';
      } catch {
        isAnthropicErr = false;
      }
      if (isAnthropicErr && !res.headersSent) {
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...metaHeaders });
        res.end(errText);
      } else {
        sendAnthropicError(res, status, snippet, anthropicErrorType(status), metaHeaders);
      }
      return 'done';
    }

    const headers = { ...metaHeaders, 'x-modelhub-protocol-bridge': 'anthropic-native' };

    // ================= 流式：原样透传（需要还原占位符时逐事件改写） =================
    if (isStream) {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
        ...headers,
      });

      const needUnmask = privacy.secretCount > 0;
      const usage = {};
      const blockTypes = new Map();
      const unmaskers = new Map();
      let ttftMs = null;
      let completionText = '';
      let streamError = '';
      const write = (s) => {
        if (s && !res.writableEnded) res.write(s);
      };
      const mergeUsage = (u) => {
        if (!u || typeof u !== 'object') return;
        for (const [k, v] of Object.entries(u)) if (typeof v === 'number') usage[k] = v;
      };

      const parser = createSseEventParser(({ event, data, raw }) => {
        const type = data?.type || event;
        if (type === 'message_start') mergeUsage(data?.message?.usage);
        else if (type === 'message_delta') mergeUsage(data?.usage);
        else if (type === 'content_block_start') blockTypes.set(data?.index, data?.content_block?.type);
        else if (type === 'error') streamError = String(data?.error?.message || raw || 'stream error');
        else if (type === 'content_block_delta') {
          const d = data?.delta;
          const piece = d?.text ?? d?.thinking ?? d?.partial_json ?? '';
          if (piece) {
            if (ttftMs === null) ttftMs = Date.now() - attemptStart;
            completionText += piece;
          }
        }
        if (!needUnmask) return; // 字节已原样写出

        const bt = blockTypes.get(data?.index);
        const rewritable = bt === 'text' || bt === 'tool_use';
        if (type === 'content_block_delta' && rewritable && data?.delta) {
          let um = unmaskers.get(data.index);
          if (!um) {
            um = privacy.createStreamUnmasker();
            unmaskers.set(data.index, um);
          }
          if (data.delta.type === 'text_delta') data.delta.text = um.push(data.delta.text);
          else if (data.delta.type === 'input_json_delta') data.delta.partial_json = um.push(data.delta.partial_json);
          write(formatSseEvent(event || type, data));
          return;
        }
        if (type === 'content_block_stop') {
          const um = unmaskers.get(data?.index);
          const tail = um ? um.flush() : '';
          if (tail) {
            const delta = bt === 'tool_use'
              ? { type: 'input_json_delta', partial_json: tail }
              : { type: 'text_delta', text: tail };
            write(formatSseEvent('content_block_delta', { type: 'content_block_delta', index: data.index, delta }));
          }
        }
        write(data ? formatSseEvent(event || type, data) : formatSseEvent(event, raw));
      });

      try {
        const reader = upstreamRes.body?.getReader();
        if (reader) {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value && value.byteLength) {
              if (!needUnmask && !res.writableEnded) res.write(Buffer.from(value));
              parser.push(value);
            }
          }
        }
        parser.end();
        if (!res.writableEnded) res.end();

        let tokens;
        let usageSource;
        if (hasAnthropicUsage(usage)) {
          tokens = usageToLedger(usage);
          usageSource = 'upstream';
        } else {
          const promptTokens = estimateAnthropicPrompt(body);
          const completionTokens = estimateTokensFromText(completionText);
          tokens = { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens };
          usageSource = tokens.totalTokens > 0 ? 'estimated' : 'none';
        }
        writeLedger({
          ...ledgerBase,
          ok: !streamError,
          status: streamError ? 502 : 200,
          ttftMs,
          latencyMs: Date.now() - startTime,
          ...tokens,
          usageSource,
          maskedCount: privacy.secretCount,
          ...(streamError ? { error: `上游流内错误: ${streamError}` } : {}),
        });
      } catch (streamErr) {
        if (!res.writableEnded) res.end();
        writeLedger({
          ...ledgerBase,
          ok: false,
          status: 502,
          ttftMs,
          latencyMs: Date.now() - startTime,
          error: `Anthropic 原生流中断: ${streamErr?.message || String(streamErr)}`,
        });
      }
      return 'done';
    }

    // ================= 非流式 =================
    const rawText = await upstreamRes.text();
    let parsed = null;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      parsed = null;
    }
    let tokens;
    let usageSource;
    if (hasAnthropicUsage(parsed?.usage)) {
      tokens = usageToLedger(parsed.usage);
      usageSource = 'upstream';
    } else {
      const promptTokens = estimateAnthropicPrompt(body);
      const outText = Array.isArray(parsed?.content)
        ? parsed.content.map((b) => b?.text || b?.thinking || (b?.input ? JSON.stringify(b.input) : '')).join('')
        : '';
      const completionTokens = estimateTokensFromText(outText);
      tokens = { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens };
      usageSource = tokens.totalTokens > 0 ? 'estimated' : 'none';
    }
    writeLedger({
      ...ledgerBase,
      ok: true,
      status: upstreamRes.status,
      ttftMs: null,
      latencyMs: Date.now() - startTime,
      ...tokens,
      usageSource,
      maskedCount: privacy.secretCount,
    });
    const outText = parsed && privacy.secretCount > 0
      ? JSON.stringify(unmaskAnthropicResponse(privacy, parsed))
      : rawText;
    res.writeHead(upstreamRes.status, {
      'content-type': upstreamRes.headers.get('content-type') || 'application/json; charset=utf-8',
      ...headers,
    });
    res.end(outText);
    return 'done';
  } catch (err) {
    const msg = err?.name === 'AbortError'
      ? (err?.message || `上游请求超时 (${timeoutMs}ms)`)
      : (err?.cause?.message || err?.message || String(err));
    if (res.writableEnded || req.destroyed) {
      writeLedger({ ...ledgerBase, ok: false, status: 499, latencyMs: Date.now() - startTime, error: `网络/连接异常: ${msg}` });
      return 'done';
    }
    if (!isLast && settings?.enableFailover !== false) return 'failover';
    writeLedger({ ...ledgerBase, ok: false, status: 502, latencyMs: Date.now() - startTime, error: `网络/连接异常: ${msg}` });
    sendAnthropicError(res, 502, `网络/连接异常: ${msg}`, 'api_error', metaHeaders);
    return 'done';
  } finally {
    clearTimeout(timer);
    req.off('close', onClientClose);
  }
}

function writeAnthropicSse(res, eventName, dataObj) {
  if (res.writableEnded) return;
  res.write(`event: ${eventName}\ndata: ${JSON.stringify(dataObj)}\n\n`);
}

/**
 * 轻量估算 `/v1/messages/count_tokens`（Claude Code / Anthropic SDK 常用辅助端点）。
 */
export function handleAnthropicCountTokens(res, body, corsHeaders = {}) {
  const openAiReq = anthropicToOpenAiRequest(body, String(body?.model ?? ''));
  let text = '';
  for (const m of openAiReq.messages) {
    if (typeof m.content === 'string') text += `${m.content}\n`;
    else if (Array.isArray(m.content)) {
      for (const p of m.content) {
        if (typeof p?.text === 'string') text += `${p.text}\n`;
      }
    }
  }
  if (Array.isArray(openAiReq.tools)) {
    text += JSON.stringify(openAiReq.tools);
  }
  const inputTokens = estimateTokensFromText(text);
  res.writeHead(200, {
    'content-type': 'application/json; charset=utf-8',
    ...corsHeaders,
  });
  res.end(JSON.stringify({ input_tokens: inputTokens }));
}

/**
 * 处理 `POST /v1/messages`（Anthropic Messages 协议兼容转发引擎）。
 */
export async function handleAnthropicMessages({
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
  const msgId = `msg_${requestId.slice(3)}`;
  const startTime = Date.now();
  const isStream = Boolean(body?.stream);
  const rawRequestedModel = String(body?.model ?? '').trim();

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
      endpoint: '/v1/messages',
      source,
      requestedModel,
      resolvedVia: route.resolvedVia,
      stream: isStream,
      ok: false,
      status: 404,
      latencyMs: Date.now() - startTime,
      error: route.error,
    });
    return sendAnthropicError(res, 404, route.error, 'not_found_error', {
      ...corsHeaders,
      ...bindingHeaders,
      'x-modelhub-request-id': requestId,
    });
  }

  const candidates = settings?.enableFailover === false
    ? route.candidates.slice(0, 1)
    : route.candidates;

  // 协议转换 + 本地隐私脱敏
  const baseOpenAiBody = anthropicToOpenAiRequest(body, requestedModel);
  const privacy = createPrivacyContext(
    settings?.privacyMask,
    req.headers?.['x-modelhub-privacy-mask'],
  );
  const effectiveOpenAiBody = privacy.enabled ? privacy.maskOpenAiBody(baseOpenAiBody) : baseOpenAiBody;
  const privacyHeaders = privacy.enabled
    ? { 'x-modelhub-privacy-masked': String(privacy.secretCount) }
    : {};
  let nativeBody = null;
  const writeLedger = (fields) => appendLedger(dataDir, {
    requestId,
    endpoint: '/v1/messages',
    source,
    requestedModel,
    resolvedVia: route.resolvedVia,
    ...fields,
  });

  for (let i = 0; i < candidates.length; i += 1) {
    const cand = candidates[i];
    const provider = cand.provider;
    const upstreamModel = cand.model;
    const isLast = i === candidates.length - 1;
    const fallbackUsed = i > 0;
    const attemptStart = Date.now();
    const timeoutMs = provider.timeoutMs || settings?.defaultTimeoutMs || 90000;

    // Anthropic 旗下模型：原生 Messages 协议直通（保留 thinking 签名 / cache_control / anthropic-beta）
    const proto = resolveUpstreamProtocol(provider, upstreamModel);
    if (proto.protocol === 'anthropic') {
      if (!nativeBody) nativeBody = maskAnthropicBody(privacy, body);
      const outcome = await forwardAnthropicNative({
        req,
        res,
        body: nativeBody,
        privacy,
        provider,
        upstreamModel,
        isStream,
        isLast,
        forced: proto.forced,
        fallbackUsed,
        attempt: i + 1,
        timeoutMs,
        settings,
        startTime,
        writeLedger,
        metaHeaders: {
          ...corsHeaders,
          ...bindingHeaders,
          ...privacyHeaders,
          'x-modelhub-request-id': requestId,
          'x-modelhub-provider': provider.id,
          'x-modelhub-model': upstreamModel,
          'x-modelhub-fallback': String(fallbackUsed),
        },
      });
      if (outcome === 'failover') continue;
      if (outcome !== 'bridge') return;
      // 'bridge'：自动模式下中转不支持 /messages，继续走下方 OpenAI 协议桥接
    }

    const upstreamPayload = { ...effectiveOpenAiBody, model: upstreamModel };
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

    try {
      const upstreamUrl = buildUpstreamUrl(provider.baseUrl, '/chat/completions');
      const upstreamRes = await fetch(upstreamUrl, {
        method: 'POST',
        headers: buildUpstreamHeaders(provider, isStream),
        body: JSON.stringify(upstreamPayload),
        signal: controller.signal,
      });

      if (!upstreamRes.ok) {
        const errText = await upstreamRes.text().catch(() => '');
        const errSnippet = extractErrorSnippet(errText, upstreamRes.status);
        if (!isLast && shouldFailoverStatus(upstreamRes.status, settings, errText)) {
          continue;
        }
        appendLedger(dataDir, {
          requestId,
          endpoint: '/v1/messages',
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
        const errType = upstreamRes.status === 401
          ? 'authentication_error'
          : (upstreamRes.status === 429 ? 'rate_limit_error' : 'api_error');
        return sendAnthropicError(res, upstreamRes.status, errSnippet, errType, {
          ...corsHeaders,
          ...bindingHeaders,
          'x-modelhub-request-id': requestId,
          'x-modelhub-provider': provider.id,
          'x-modelhub-model': upstreamModel,
          'x-modelhub-fallback': String(fallbackUsed),
        });
      }

      const metaHeaders = {
        ...corsHeaders,
        ...bindingHeaders,
        ...privacyHeaders,
        'x-modelhub-request-id': requestId,
        'x-modelhub-provider': provider.id,
        'x-modelhub-model': upstreamModel,
        'x-modelhub-fallback': String(fallbackUsed),
        'x-modelhub-protocol-bridge': 'anthropic-to-openai',
      };

      // ================= 流式 SSE 协议桥接 =================
      if (isStream) {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
          ...metaHeaders,
        });

        const estimatedInput = estimatePromptTokens(baseOpenAiBody);
        writeAnthropicSse(res, 'message_start', {
          type: 'message_start',
          message: {
            id: msgId,
            type: 'message',
            role: 'assistant',
            model: requestedModel,
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: estimatedInput, output_tokens: 0 },
          },
        });

        let ttftMs = null;
        let usage = null;
        let completionText = '';
        let finishReason = null;
        let lineBuffer = '';
        const decoder = new TextDecoder('utf-8');
        const reader = upstreamRes.body?.getReader();

        const needUnmask = privacy.secretCount > 0;
        let nextBlockIndex = 0;
        let currentBlock = null; // { kind: 'thinking'|'text'|'tool', blockIndex, toolKey?, unmasker? }
        const seenTools = new Map(); // openAiToolIdx -> { blockIndex, id, name, unmasker }

        const closeCurrentBlock = () => {
          if (!currentBlock) return;
          if (currentBlock.unmasker) {
            const tail = currentBlock.unmasker.flush();
            if (tail) {
              if (currentBlock.kind === 'thinking') {
                writeAnthropicSse(res, 'content_block_delta', {
                  type: 'content_block_delta',
                  index: currentBlock.blockIndex,
                  delta: { type: 'thinking_delta', thinking: tail },
                });
              } else if (currentBlock.kind === 'text') {
                writeAnthropicSse(res, 'content_block_delta', {
                  type: 'content_block_delta',
                  index: currentBlock.blockIndex,
                  delta: { type: 'text_delta', text: tail },
                });
              } else if (currentBlock.kind === 'tool') {
                writeAnthropicSse(res, 'content_block_delta', {
                  type: 'content_block_delta',
                  index: currentBlock.blockIndex,
                  delta: { type: 'input_json_delta', partial_json: tail },
                });
              }
            }
          }
          writeAnthropicSse(res, 'content_block_stop', {
            type: 'content_block_stop',
            index: currentBlock.blockIndex,
          });
          currentBlock = null;
        };

        const ensureBlock = (kind, meta = {}) => {
          if (currentBlock && currentBlock.kind === kind && (kind !== 'tool' || currentBlock.toolKey === meta.toolKey)) {
            return currentBlock;
          }
          closeCurrentBlock();
          const blockIndex = nextBlockIndex++;
          const unmasker = needUnmask ? privacy.createStreamUnmasker() : null;
          if (kind === 'thinking') {
            writeAnthropicSse(res, 'content_block_start', {
              type: 'content_block_start',
              index: blockIndex,
              content_block: { type: 'thinking', thinking: '' },
            });
          } else if (kind === 'text') {
            writeAnthropicSse(res, 'content_block_start', {
              type: 'content_block_start',
              index: blockIndex,
              content_block: { type: 'text', text: '' },
            });
          } else if (kind === 'tool') {
            writeAnthropicSse(res, 'content_block_start', {
              type: 'content_block_start',
              index: blockIndex,
              content_block: {
                type: 'tool_use',
                id: meta.id || `toolu_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
                name: meta.name || '',
                input: {},
              },
            });
          }
          currentBlock = { kind, blockIndex, toolKey: meta.toolKey, unmasker };
          return currentBlock;
        };

        const processOpenAiSseLine = (line) => {
          const trimmed = line.trim();
          if (!trimmed.startsWith('data:')) return;
          const dataStr = trimmed.slice(5).trim();
          if (!dataStr || dataStr === '[DONE]') return;
          try {
            const chunk = JSON.parse(dataStr);
            if (chunk?.usage && typeof chunk.usage === 'object') {
              usage = chunk.usage;
            }
            const choice = chunk?.choices?.[0];
            if (choice?.finish_reason) finishReason = choice.finish_reason;
            const delta = choice?.delta;
            if (!delta || typeof delta !== 'object') return;

            if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
              if (ttftMs === null) ttftMs = Date.now() - attemptStart;
              completionText += delta.reasoning_content;
              const blk = ensureBlock('thinking');
              const out = blk.unmasker ? blk.unmasker.push(delta.reasoning_content) : delta.reasoning_content;
              if (out) {
                writeAnthropicSse(res, 'content_block_delta', {
                  type: 'content_block_delta',
                  index: blk.blockIndex,
                  delta: { type: 'thinking_delta', thinking: out },
                });
              }
            }

            if (typeof delta.content === 'string' && delta.content) {
              if (ttftMs === null) ttftMs = Date.now() - attemptStart;
              completionText += delta.content;
              const blk = ensureBlock('text');
              const out = blk.unmasker ? blk.unmasker.push(delta.content) : delta.content;
              if (out) {
                writeAnthropicSse(res, 'content_block_delta', {
                  type: 'content_block_delta',
                  index: blk.blockIndex,
                  delta: { type: 'text_delta', text: out },
                });
              }
            }

            if (Array.isArray(delta.tool_calls)) {
              for (const tc of delta.tool_calls) {
                if (ttftMs === null) ttftMs = Date.now() - attemptStart;
                const toolKey = Number.isInteger(tc.index) ? tc.index : 0;
                let info = seenTools.get(toolKey);
                if (!info) {
                  info = {
                    id: String(tc.id || `toolu_${randomUUID().replace(/-/g, '').slice(0, 16)}`),
                    name: String(tc.function?.name || ''),
                  };
                  seenTools.set(toolKey, info);
                } else {
                  if (tc.id) info.id = String(tc.id);
                  if (tc.function?.name) info.name += String(tc.function.name);
                }
                const blk = ensureBlock('tool', { toolKey, id: info.id, name: info.name });
                if (typeof tc.function?.arguments === 'string' && tc.function.arguments) {
                  completionText += tc.function.arguments;
                  const out = blk.unmasker ? blk.unmasker.push(tc.function.arguments) : tc.function.arguments;
                  if (out) {
                    writeAnthropicSse(res, 'content_block_delta', {
                      type: 'content_block_delta',
                      index: blk.blockIndex,
                      delta: { type: 'input_json_delta', partial_json: out },
                    });
                  }
                }
              }
            }
          } catch {
            // 忽略非 JSON SSE 行
          }
        };

        try {
          if (reader) {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              if (value && value.byteLength) {
                lineBuffer += decoder.decode(value, { stream: true });
                const parts = lineBuffer.split(/\r?\n/);
                lineBuffer = parts.pop() ?? '';
                for (const line of parts) processOpenAiSseLine(line);
              }
            }
            lineBuffer += decoder.decode();
            if (lineBuffer) processOpenAiSseLine(lineBuffer);
          }

          closeCurrentBlock();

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
            promptTokens = estimatedInput;
            completionTokens = estimateTokensFromText(completionText);
            totalTokens = promptTokens + completionTokens;
            usageSource = totalTokens > 0 ? 'estimated' : 'none';
          }

          const stopReason = seenTools.size > 0
            ? 'tool_use'
            : mapFinishReasonToAnthropic(finishReason);

          writeAnthropicSse(res, 'message_delta', {
            type: 'message_delta',
            delta: { stop_reason: stopReason, stop_sequence: null },
            usage: { output_tokens: completionTokens },
          });
          writeAnthropicSse(res, 'message_stop', { type: 'message_stop' });
          if (!res.writableEnded) res.end();

          appendLedger(dataDir, {
            requestId,
            endpoint: '/v1/messages',
            source,
            requestedModel,
            resolvedVia: route.resolvedVia,
            providerId: provider.id,
            providerName: provider.name,
            upstreamModel,
            stream: true,
            ok: true,
            status: 200,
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
            endpoint: '/v1/messages',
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
            error: `Anthropic 流式桥接中断: ${streamErr?.message || String(streamErr)}`,
          });
          return;
        }
      }

      // ================= 非流式 2xx 协议桥接 =================
      const rawText = await upstreamRes.text();
      let parsed;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        return sendAnthropicError(res, 502, '上游返回非 JSON 响应，无法转换为 Anthropic 格式', 'api_error', metaHeaders);
      }

      const finalOpenAi = privacy.secretCount > 0 ? privacy.unmaskOpenAiResponse(parsed) : parsed;
      const anthropicResp = openAiToAnthropicResponse(finalOpenAi, requestedModel, requestId);

      let promptTokens = 0;
      let completionTokens = 0;
      let totalTokens = 0;
      let usageSource = 'none';
      if (parsed?.usage && typeof parsed.usage === 'object') {
        promptTokens = Number(parsed.usage.prompt_tokens) || 0;
        completionTokens = Number(parsed.usage.completion_tokens) || 0;
        totalTokens = Number(parsed.usage.total_tokens) || (promptTokens + completionTokens);
        usageSource = 'upstream';
      } else {
        promptTokens = estimatePromptTokens(baseOpenAiBody);
        const outText = anthropicResp.content
          .map((b) => (b.text || b.thinking || (b.input ? JSON.stringify(b.input) : '')))
          .join('');
        completionTokens = estimateTokensFromText(outText);
        totalTokens = promptTokens + completionTokens;
        usageSource = totalTokens > 0 ? 'estimated' : 'none';
        anthropicResp.usage = { input_tokens: promptTokens, output_tokens: completionTokens };
      }

      appendLedger(dataDir, {
        requestId,
        endpoint: '/v1/messages',
        source,
        requestedModel,
        resolvedVia: route.resolvedVia,
        providerId: provider.id,
        providerName: provider.name,
        upstreamModel,
        stream: false,
        ok: true,
        status: 200,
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

      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        ...metaHeaders,
      });
      res.end(JSON.stringify(anthropicResp));
      return;
    } catch (err) {
      const msg = err?.name === 'AbortError'
        ? (err?.message || `上游请求超时 (${timeoutMs}ms)`)
        : (err?.cause?.message || err?.message || String(err));
      if (res.writableEnded || req.destroyed) {
        appendLedger(dataDir, {
          requestId,
          endpoint: '/v1/messages',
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
          error: `网络/连接异常: ${msg}`,
        });
        return;
      }
      if (!isLast && settings?.enableFailover !== false) continue;
      appendLedger(dataDir, {
        requestId,
        endpoint: '/v1/messages',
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
        error: `网络/连接异常: ${msg}`,
      });
      return sendAnthropicError(res, 502, `网络/连接异常: ${msg}`, 'api_error', {
        ...corsHeaders,
        'x-modelhub-request-id': requestId,
        'x-modelhub-provider': provider.id,
        'x-modelhub-model': upstreamModel,
        'x-modelhub-fallback': String(fallbackUsed),
      });
    } finally {
      clearTimeout(timer);
      req.off('close', onClientClose);
    }
  }
}
