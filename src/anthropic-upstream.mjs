// modelhub/src/anthropic-upstream.mjs —— Anthropic 旗下模型的「上游原生协议」适配层
//
// 背景：此前 ModelHub 对所有上游一律走 OpenAI `/chat/completions`，Claude 系模型经中转的 OpenAI 兼容层
// 会丢失 thinking 签名、prompt cache、anthropic-beta 等能力，多轮 thinking + 工具循环还会直接 400。
// 现在按「供应商协议 + 模型名」逐候选判定：Claude 系模型改走 Anthropic Messages（`/v1/messages`）。
//
//   · 协议判定：provider.protocol = 'anthropic'（强制）| 'openai'（强制）| 'openai-compat' / 'auto'（自动：
//     官方 anthropic.com 域名或模型名含 claude 即走 Anthropic；自动模式下上游 404/405 会回退 OpenAI 协议）。
//   · 本文件只放纯函数：请求/响应/SSE 双向转换、请求头、脱敏/还原，不依赖 proxy.mjs，避免循环引用。

import { randomUUID } from 'node:crypto';

export const DEFAULT_ANTHROPIC_VERSION = '2023-06-01';
export const DEFAULT_ANTHROPIC_MAX_TOKENS = 8192;

const CLAUDE_MODEL_RE = /(^|[^a-z0-9])claude[-_.\d]/i;

/** 归一化供应商协议设置：'anthropic' | 'openai' | 'auto'。历史值 'openai-compat' 视为自动。 */
export function normalizeProtocolMode(raw) {
  const s = String(raw ?? '').trim().toLowerCase();
  if (s === 'anthropic' || s === 'anthropic-messages' || s === 'claude') return 'anthropic';
  if (s === 'openai' || s === 'openai-only' || s === 'openai-strict') return 'openai';
  return 'auto';
}

export function isAnthropicModelName(model) {
  return CLAUDE_MODEL_RE.test(String(model ?? ''));
}

export function isAnthropicOfficialHost(baseUrl) {
  try {
    return /(^|\.)anthropic\.com$/i.test(new URL(String(baseUrl ?? '')).hostname);
  } catch {
    return false;
  }
}

/**
 * 判定某个候选（供应商 + 上游模型）实际使用的上游协议。
 * @returns {{ protocol: 'anthropic' | 'openai', forced: boolean }}
 */
export function resolveUpstreamProtocol(provider, model) {
  const mode = normalizeProtocolMode(provider?.protocol);
  if (mode === 'anthropic') return { protocol: 'anthropic', forced: true };
  if (mode === 'openai') return { protocol: 'openai', forced: true };
  if (
    isAnthropicOfficialHost(provider?.anthropicBaseUrl || provider?.baseUrl)
    || isAnthropicModelName(model)
  ) {
    return { protocol: 'anthropic', forced: false };
  }
  return { protocol: 'openai', forced: false };
}

/**
 * 计算 Messages 端点：与 Anthropic SDK 语义一致——
 *   `.../v1` → `.../v1/messages`；不带版本段的 base（如 `https://api.anthropic.com`、`.../api/anthropic`）→ 追加 `/v1/messages`。
 * 供应商可用 `anthropicBaseUrl` 单独覆盖（中转的 Anthropic 入口与 OpenAI 入口不同路径时使用）。
 */
export function buildAnthropicMessagesUrl(provider, suffix = '/messages') {
  const base = String(provider?.anthropicBaseUrl || provider?.baseUrl || '').trim().replace(/\/+$/, '');
  if (/\/messages$/i.test(base)) return suffix === '/messages' ? base : base.replace(/\/messages$/i, suffix);
  if (/\/v\d+[a-z0-9]*$/i.test(base)) return `${base}${suffix}`;
  return `${base}/v1${suffix}`;
}

/**
 * Anthropic 上游请求头：`x-api-key` + `anthropic-version`，透传客户端的 `anthropic-beta`。
 * 官方域名只发 `x-api-key`；第三方中转同时附带 `Authorization: Bearer`（两种鉴权方式的中转都能通过）。
 * 可用 provider.anthropicAuth = 'x-api-key' | 'bearer' | 'both' 显式指定。
 */
export function buildAnthropicUpstreamHeaders(provider, isStream, clientHeaders = {}) {
  const headers = {
    'content-type': 'application/json',
    accept: isStream ? 'text/event-stream' : 'application/json',
  };
  const ch = clientHeaders || {};
  headers['anthropic-version'] = String(
    ch['anthropic-version'] || provider?.anthropicVersion || DEFAULT_ANTHROPIC_VERSION,
  );
  if (ch['anthropic-beta']) headers['anthropic-beta'] = String(ch['anthropic-beta']);
  for (const [k, v] of Object.entries(provider?.extraHeaders ?? {})) {
    headers[k.toLowerCase()] = v;
  }
  const key = String(provider?.apiKey ?? '').trim();
  if (key && !headers['x-api-key'] && !headers.authorization) {
    let mode = String(provider?.anthropicAuth ?? '').trim().toLowerCase();
    if (!['x-api-key', 'bearer', 'both'].includes(mode)) {
      mode = isAnthropicOfficialHost(provider?.anthropicBaseUrl || provider?.baseUrl) ? 'x-api-key' : 'both';
    }
    if (mode === 'x-api-key' || mode === 'both') headers['x-api-key'] = key;
    if (mode === 'bearer' || mode === 'both') headers.authorization = `Bearer ${key}`;
  }
  return headers;
}

// ---------------------------------------------------------------------------
// OpenAI Chat Completions 请求 → Anthropic Messages 请求
// ---------------------------------------------------------------------------

function safeJsonParse(str, fallback = {}) {
  if (str && typeof str === 'object') return str;
  try {
    const parsed = JSON.parse(String(str ?? '{}'));
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function positiveInt(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
}

function openAiTextOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((p) => (typeof p === 'string' ? p : (typeof p?.text === 'string' ? p.text : '')))
    .filter(Boolean)
    .join('\n');
}

function imageUrlToBlock(url) {
  const s = String(url ?? '');
  const m = s.match(/^data:([^;,]+);base64,(.*)$/s);
  if (m) return { type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } };
  if (/^https?:\/\//i.test(s)) return { type: 'image', source: { type: 'url', url: s } };
  return null;
}

function openAiContentToBlocks(content) {
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : [];
  if (!Array.isArray(content)) return [];
  const blocks = [];
  for (const part of content) {
    if (typeof part === 'string') {
      if (part) blocks.push({ type: 'text', text: part });
      continue;
    }
    if (!part || typeof part !== 'object') continue;
    if ((part.type === 'text' || part.type === 'input_text') && typeof part.text === 'string') {
      if (part.text) blocks.push({ type: 'text', text: part.text });
    } else if (part.type === 'image_url') {
      const url = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url;
      const blk = imageUrlToBlock(url);
      if (blk) blocks.push(blk);
    }
  }
  return blocks;
}

const EFFORT_BUDGET = {
  low: 2048,
  medium: 8192,
  high: 16384,
  xhigh: 32000,
  max: 32000,
};

/**
 * 把 OpenAI Chat Completions 请求体转换为 Anthropic Messages 请求体。
 *   - system / developer → 顶层 system；tool → user 内的 tool_result；同角色相邻消息自动合并（Anthropic 要求交替）。
 *   - reasoning_effort → thinking.budget_tokens；处在工具循环中（末条为 tool_result）时不开 thinking，
 *     因为 OpenAI 客户端不会回传带签名的 thinking 块，强开会被上游 400 拒绝。
 */
export function openAiToAnthropicRequest(body, upstreamModel, opts = {}) {
  const systemParts = [];
  const messages = [];
  const push = (role, blocks) => {
    if (!blocks.length) return;
    const last = messages[messages.length - 1];
    if (last && last.role === role) last.content.push(...blocks);
    else messages.push({ role, content: [...blocks] });
  };

  for (const m of (Array.isArray(body?.messages) ? body.messages : [])) {
    if (!m || typeof m !== 'object') continue;
    const role = String(m.role ?? 'user');
    if (role === 'system' || role === 'developer') {
      const t = openAiTextOf(m.content);
      if (t.trim()) systemParts.push(t);
      continue;
    }
    if (role === 'tool' || role === 'function') {
      push('user', [{
        type: 'tool_result',
        tool_use_id: String(m.tool_call_id || m.name || ''),
        content: openAiTextOf(m.content),
      }]);
      continue;
    }
    if (role === 'assistant') {
      const blocks = openAiContentToBlocks(m.content).filter((b) => b.type === 'text');
      for (const tc of (Array.isArray(m.tool_calls) ? m.tool_calls : [])) {
        if (!tc?.function?.name) continue;
        blocks.push({
          type: 'tool_use',
          id: String(tc.id || `toolu_${randomUUID().replace(/-/g, '').slice(0, 20)}`),
          name: String(tc.function.name),
          input: safeJsonParse(tc.function.arguments, {}),
        });
      }
      push('assistant', blocks);
      continue;
    }
    push('user', openAiContentToBlocks(m.content));
  }

  const maxTokens = positiveInt(body?.max_completion_tokens)
    ?? positiveInt(body?.max_tokens)
    ?? positiveInt(opts.defaultMaxTokens)
    ?? DEFAULT_ANTHROPIC_MAX_TOKENS;

  const out = { model: upstreamModel, messages, max_tokens: maxTokens };
  if (systemParts.length) out.system = systemParts.join('\n\n');
  if (body?.stream) out.stream = true;

  if (typeof body?.temperature === 'number') {
    out.temperature = Math.max(0, Math.min(1, body.temperature));
  } else if (typeof body?.top_p === 'number') {
    // 新版 Claude 不允许同时指定 temperature 与 top_p，仅在未给 temperature 时透传 top_p
    out.top_p = body.top_p;
  }

  const stops = typeof body?.stop === 'string' ? [body.stop] : (Array.isArray(body?.stop) ? body.stop : []);
  const cleanStops = stops.filter((s) => typeof s === 'string' && s);
  if (cleanStops.length) out.stop_sequences = cleanStops;

  if (Array.isArray(body?.tools) && body.tools.length) {
    const tools = body.tools
      .filter((t) => t && (t.type === 'function' || !t.type) && t.function?.name)
      .map((t) => ({
        name: String(t.function.name),
        description: String(t.function.description ?? ''),
        input_schema: t.function.parameters && typeof t.function.parameters === 'object'
          ? t.function.parameters
          : { type: 'object', properties: {} },
      }));
    if (tools.length) out.tools = tools;
  }

  if (out.tools) {
    const tc = body?.tool_choice;
    let choice = null;
    if (tc === 'auto') choice = { type: 'auto' };
    else if (tc === 'required') choice = { type: 'any' };
    else if (tc === 'none') choice = { type: 'none' };
    else if (tc && typeof tc === 'object' && tc.function?.name) choice = { type: 'tool', name: String(tc.function.name) };
    if (body?.parallel_tool_calls === false) {
      choice = { ...(choice || { type: 'auto' }), disable_parallel_tool_use: true };
    }
    if (choice) out.tool_choice = choice;
  }

  if (typeof body?.user === 'string' && body.user) {
    out.metadata = { user_id: body.user.slice(0, 256) };
  }

  const last = messages[messages.length - 1];
  const inToolLoop = Boolean(last && last.role === 'user' && last.content.some((b) => b.type === 'tool_result'));
  let thinking = null;
  if (body?.thinking && typeof body.thinking === 'object') {
    thinking = body.thinking;
  } else {
    const effort = String(body?.reasoning_effort ?? '').trim().toLowerCase();
    if (EFFORT_BUDGET[effort]) thinking = { type: 'enabled', budget_tokens: EFFORT_BUDGET[effort] };
  }
  if (thinking && thinking.type === 'enabled' && !inToolLoop) {
    out.thinking = thinking;
    const budget = positiveInt(thinking.budget_tokens) || 0;
    if (out.max_tokens <= budget) out.max_tokens = budget + 4096;
    delete out.temperature;
    delete out.top_p;
  } else if (thinking && thinking.type && thinking.type !== 'enabled') {
    out.thinking = thinking; // 透传 disabled / adaptive 等显式配置
  }

  return out;
}

// ---------------------------------------------------------------------------
// Anthropic Messages 响应 → OpenAI Chat Completions 响应
// ---------------------------------------------------------------------------

export function mapAnthropicStopReasonToOpenAi(reason) {
  switch (String(reason ?? '')) {
    case 'max_tokens':
    case 'model_context_window_exceeded':
      return 'length';
    case 'tool_use':
      return 'tool_calls';
    case 'refusal':
      return 'content_filter';
    default:
      return 'stop';
  }
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/** Anthropic usage → OpenAI usage：缓存写入 / 命中都计入 prompt_tokens，命中量放进 cached_tokens。 */
export function anthropicUsageToOpenAi(u) {
  const input = num(u?.input_tokens);
  const cacheWrite = num(u?.cache_creation_input_tokens);
  const cacheRead = num(u?.cache_read_input_tokens);
  const output = num(u?.output_tokens);
  const prompt = input + cacheWrite + cacheRead;
  return {
    prompt_tokens: prompt,
    completion_tokens: output,
    total_tokens: prompt + output,
    prompt_tokens_details: { cached_tokens: cacheRead },
  };
}

export function hasAnthropicUsage(u) {
  return Boolean(u && (u.input_tokens != null || u.output_tokens != null));
}

export function anthropicToOpenAiResponse(obj, model) {
  let text = '';
  let reasoning = '';
  const toolCalls = [];
  for (const b of (Array.isArray(obj?.content) ? obj.content : [])) {
    if (b?.type === 'text' && typeof b.text === 'string') text += b.text;
    else if (b?.type === 'thinking' && typeof b.thinking === 'string') reasoning += b.thinking;
    else if (b?.type === 'tool_use') {
      toolCalls.push({
        id: String(b.id || `call_${randomUUID().replace(/-/g, '').slice(0, 16)}`),
        type: 'function',
        function: { name: String(b.name || ''), arguments: JSON.stringify(b.input ?? {}) },
      });
    }
  }
  const message = { role: 'assistant', content: text || (toolCalls.length ? null : '') };
  if (reasoning) message.reasoning_content = reasoning;
  if (toolCalls.length) message.tool_calls = toolCalls;
  return {
    id: `chatcmpl-${String(obj?.id || randomUUID().replace(/-/g, '')).replace(/^msg_/, '')}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: model || obj?.model || '',
    choices: [{
      index: 0,
      message,
      finish_reason: toolCalls.length ? 'tool_calls' : mapAnthropicStopReasonToOpenAi(obj?.stop_reason),
    }],
    usage: anthropicUsageToOpenAi(obj?.usage),
  };
}

// ---------------------------------------------------------------------------
// SSE 解析与 Anthropic SSE → OpenAI SSE 流式转换
// ---------------------------------------------------------------------------

/**
 * 增量 SSE 事件解析器（兼容 CRLF、跨分片的事件与多行 data）。
 * onEvent({ event, data, raw })：data 为 JSON 解析结果（失败为 null），raw 为原始 data 文本。
 */
export function createSseEventParser(onEvent) {
  const decoder = new TextDecoder('utf-8');
  let buf = '';

  const handleBlock = (block) => {
    let event = '';
    const dataLines = [];
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
    }
    if (!event && dataLines.length === 0) return;
    const raw = dataLines.join('\n');
    let data = null;
    try {
      data = raw ? JSON.parse(raw) : null;
    } catch {
      data = null;
    }
    onEvent({ event: event || (data && typeof data.type === 'string' ? data.type : ''), data, raw });
  };

  const drain = (final) => {
    let text = buf;
    let hold = '';
    if (!final && text.endsWith('\r')) {
      hold = '\r';
      text = text.slice(0, -1);
    }
    text = text.replace(/\r\n?/g, '\n');
    const parts = text.split('\n\n');
    const rest = final ? '' : (parts.pop() ?? '');
    for (const p of parts) if (p.trim()) handleBlock(p);
    if (final && rest.trim()) handleBlock(rest);
    buf = rest + hold;
  };

  return {
    push(chunk) {
      buf += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
      drain(false);
    },
    end() {
      buf += decoder.decode();
      drain(true);
    },
  };
}

/** 把一个 SSE 事件重新序列化为文本。 */
export function formatSseEvent(event, data) {
  const payload = typeof data === 'string' ? data : JSON.stringify(data);
  return event ? `event: ${event}\ndata: ${payload}\n\n` : `data: ${payload}\n\n`;
}

/**
 * Anthropic SSE → OpenAI Chat Completions SSE（`data: {chunk}` + `data: [DONE]`）转换器。
 * push(bytes) / end() 返回需要写给下游的 OpenAI SSE 文本。
 */
export function createAnthropicToOpenAiSseTransformer({ model = '', includeUsage = false } = {}) {
  let id = `chatcmpl-${randomUUID().replace(/-/g, '').slice(0, 24)}`;
  const created = Math.floor(Date.now() / 1000);
  const usage = {};
  const toolIndexByBlock = new Map();
  let nextToolIndex = 0;
  let stopReason = null;
  let sawToolUse = false;
  let finished = false;
  let out = '';

  const emit = (delta, finishReason = null) => {
    out += `data: ${JSON.stringify({
      id,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    })}\n\n`;
  };

  const mergeUsage = (u) => {
    if (!u || typeof u !== 'object') return;
    for (const [k, v] of Object.entries(u)) {
      if (typeof v === 'number') usage[k] = v;
    }
  };

  const finish = () => {
    if (finished) return;
    finished = true;
    emit({}, sawToolUse ? 'tool_calls' : mapAnthropicStopReasonToOpenAi(stopReason));
    if (includeUsage && hasAnthropicUsage(usage)) {
      out += `data: ${JSON.stringify({
        id,
        object: 'chat.completion.chunk',
        created,
        model,
        choices: [],
        usage: anthropicUsageToOpenAi(usage),
      })}\n\n`;
    }
    out += 'data: [DONE]\n\n';
  };

  const parser = createSseEventParser(({ event, data, raw }) => {
    const type = data?.type || event;
    switch (type) {
      case 'message_start': {
        if (data?.message?.id) id = `chatcmpl-${String(data.message.id).replace(/^msg_/, '')}`;
        mergeUsage(data?.message?.usage);
        emit({ role: 'assistant', content: '' });
        break;
      }
      case 'content_block_start': {
        const cb = data?.content_block;
        if (cb?.type === 'tool_use') {
          sawToolUse = true;
          const idx = nextToolIndex++;
          toolIndexByBlock.set(data.index, idx);
          emit({
            tool_calls: [{
              index: idx,
              id: String(cb.id || `call_${randomUUID().replace(/-/g, '').slice(0, 16)}`),
              type: 'function',
              function: { name: String(cb.name || ''), arguments: '' },
            }],
          });
        } else if (cb?.type === 'text' && cb.text) {
          emit({ content: cb.text });
        } else if (cb?.type === 'thinking' && cb.thinking) {
          emit({ reasoning_content: cb.thinking });
        }
        break;
      }
      case 'content_block_delta': {
        const d = data?.delta;
        if (d?.type === 'text_delta' && d.text) emit({ content: d.text });
        else if (d?.type === 'thinking_delta' && d.thinking) emit({ reasoning_content: d.thinking });
        else if (d?.type === 'input_json_delta' && d.partial_json) {
          const idx = toolIndexByBlock.get(data.index) ?? 0;
          emit({ tool_calls: [{ index: idx, function: { arguments: d.partial_json } }] });
        }
        break;
      }
      case 'message_delta': {
        if (data?.delta?.stop_reason) stopReason = data.delta.stop_reason;
        mergeUsage(data?.usage);
        break;
      }
      case 'message_stop':
        finish();
        break;
      case 'error': {
        const err = data?.error || { type: 'api_error', message: raw || 'upstream stream error' };
        out += `data: ${JSON.stringify({ error: { message: String(err.message || ''), type: String(err.type || 'api_error') } })}\n\n`;
        break;
      }
      default:
        break; // ping / signature_delta 等对 OpenAI 客户端无意义
    }
  });

  return {
    push(chunk) {
      parser.push(chunk);
      const s = out;
      out = '';
      return s;
    },
    end() {
      parser.end();
      if (!finished && stopReason !== null) finish();
      const s = out;
      out = '';
      return s;
    },
    get usage() {
      return { ...usage };
    },
  };
}

/** 用转换器包一层上游响应体，得到一个新的 ReadableStream（字节）。 */
export function transformResponseStream(upstreamBody, transformer) {
  const reader = upstreamBody.getReader();
  const encoder = new TextEncoder();
  return new ReadableStream({
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) {
        const tail = transformer.end();
        if (tail) controller.enqueue(encoder.encode(tail));
        controller.close();
        return;
      }
      const out = transformer.push(value);
      if (out) controller.enqueue(encoder.encode(out));
    },
    cancel(reason) {
      return reader.cancel(reason).catch(() => {});
    },
  });
}

// ---------------------------------------------------------------------------
// Anthropic 请求体脱敏 / 响应体还原（thinking 与 redacted_thinking 块绝不改动，否则签名校验失败）
// ---------------------------------------------------------------------------

function mapStringsDeep(value, fn) {
  if (typeof value === 'string') return fn(value);
  if (Array.isArray(value)) return value.map((v) => mapStringsDeep(v, fn));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = mapStringsDeep(v, fn);
    return out;
  }
  return value;
}

function mapAnthropicBlock(block, fn) {
  if (typeof block === 'string') return fn(block);
  if (!block || typeof block !== 'object') return block;
  if (block.type === 'text' && typeof block.text === 'string') return { ...block, text: fn(block.text) };
  if (block.type === 'tool_use') return { ...block, input: mapStringsDeep(block.input, fn) };
  if (block.type === 'tool_result') {
    if (typeof block.content === 'string') return { ...block, content: fn(block.content) };
    if (Array.isArray(block.content)) return { ...block, content: block.content.map((b) => mapAnthropicBlock(b, fn)) };
  }
  return block;
}

export function maskAnthropicBody(privacy, body) {
  if (!privacy?.enabled || !body || typeof body !== 'object') return body;
  const fn = (s) => privacy.maskText(s);
  const next = { ...body };
  if (typeof body.system === 'string') next.system = fn(body.system);
  else if (Array.isArray(body.system)) next.system = body.system.map((b) => mapAnthropicBlock(b, fn));
  if (Array.isArray(body.messages)) {
    next.messages = body.messages.map((m) => {
      if (!m || typeof m !== 'object') return m;
      if (typeof m.content === 'string') return { ...m, content: fn(m.content) };
      if (Array.isArray(m.content)) return { ...m, content: m.content.map((b) => mapAnthropicBlock(b, fn)) };
      return m;
    });
  }
  return next;
}

export function unmaskAnthropicResponse(privacy, obj) {
  if (!privacy || privacy.secretCount === 0 || !obj || !Array.isArray(obj.content)) return obj;
  const fn = (s) => privacy.unmaskText(s);
  return { ...obj, content: obj.content.map((b) => mapAnthropicBlock(b, fn)) };
}
