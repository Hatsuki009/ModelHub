// modelhub/src/agy-upstream.mjs —— Antigravity CLI (agy) 虚拟上游适配层
//
// 让 Tobs（QQ / Channel 通道）或任意 OpenAI 兼容客户端，零改动地通过 ModelHub 把消息透传给
// 本机 Antigravity CLI (`agy --conversation <id>`) 的指定会话，并把反重力的操作结果与回复
// 以标准 OpenAI Chat Completions（支持普通回复、流式 SSE 保活以及 Tobs 原生 bot_send_message
// 工具回传闭环）原路返回。

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const VALID_MODES = new Set(['accept-edits', 'auto', 'plan']);
const VALID_EFFORTS = new Set(['low', 'medium', 'high', 'max']);
const KEEPALIVE_INTERVAL_MS = 15000;
const TOBS_SEND_TOOL = 'bot_send_message';

/** 判断供应商是否为 agy-cli 虚拟上游。 */
export function isAgyCliProvider(provider) {
  const proto = String(provider?.protocol ?? '').trim().toLowerCase();
  if (proto === 'agy-cli' || proto === 'agy' || proto === 'antigravity-cli') return true;
  const baseUrl = String(provider?.baseUrl ?? '').trim().toLowerCase();
  return baseUrl.startsWith('agy://');
}

/** 判断请求是否来自具备 bot_send_message 工具的 Tobs Orchestrator。 */
export function hasTobsSendTool(payload) {
  const tools = payload?.tools;
  if (!Array.isArray(tools)) return false;
  return tools.some((t) => {
    const name = t?.function?.name || t?.name || '';
    return String(name).trim() === TOBS_SEND_TOOL;
  });
}

/** 自动定位本机 agy 可执行文件。 */
export function resolveAgyBin(provider = null) {
  const fromHeader = getProviderHeader(provider, 'x-agy-bin');
  const explicit = fromHeader || String(process.env.AGY_BIN ?? '').trim();
  if (explicit) return explicit;

  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
    const winDefault = join(localAppData, 'agy', 'bin', 'agy.exe');
    if (existsSync(winDefault)) return winDefault;
    return 'agy.exe';
  }

  const unixDefault = join(homedir(), '.local', 'bin', 'agy');
  if (existsSync(unixDefault)) return unixDefault;
  return 'agy';
}

function spawnAgyProcess(bin, args, opts) {
  if (/\.(mjs|cjs|js)$/i.test(String(bin ?? ''))) {
    return spawn(process.execPath, [bin, ...args], opts);
  }
  return spawn(bin, args, opts);
}

function getProviderHeader(provider, name) {
  const target = String(name ?? '').toLowerCase();
  const headers = provider?.extraHeaders;
  if (!headers || typeof headers !== 'object') return '';
  for (const [k, v] of Object.entries(headers)) {
    if (String(k).toLowerCase() === target) {
      return String(v ?? '').trim();
    }
  }
  return '';
}

function sessionsFilePath(dataDir) {
  return join(resolve(dataDir), 'agy-sessions.json');
}

export function loadAgySessions(dataDir) {
  if (!dataDir) return { schema: 1, slots: {} };
  const fp = sessionsFilePath(dataDir);
  if (!existsSync(fp)) return { schema: 1, slots: {} };
  try {
    const parsed = JSON.parse(readFileSync(fp, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.slots && typeof parsed.slots === 'object') {
      return { schema: 1, slots: parsed.slots };
    }
  } catch {
    // ignore corrupt file
  }
  return { schema: 1, slots: {} };
}

export function saveAgySessions(dataDir, store) {
  if (!dataDir) return store;
  const dir = resolve(dataDir);
  mkdirSync(dir, { recursive: true });
  const fp = sessionsFilePath(dir);
  const tmp = `${fp}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, `${JSON.stringify(store, null, 2)}\n`, 'utf8');
  renameSync(tmp, fp);
  return store;
}

function normalizeSlotKey(providerId, modelName) {
  const p = String(providerId || 'agy').trim();
  const m = String(modelName || 'default').trim() || 'default';
  return `${p}/${m}`;
}

export function getSlotRecord(dataDir, slotKey) {
  const store = loadAgySessions(dataDir);
  return store.slots[slotKey] || null;
}

export function upsertSlotRecord(dataDir, slotKey, patch = {}) {
  const store = loadAgySessions(dataDir);
  const prev = store.slots[slotKey] || {
    slot: slotKey,
    conversationId: '',
    cwd: '',
    agyModel: '',
    lastDetectedModel: '',
    turnCount: 0,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  const next = {
    ...prev,
    slot: slotKey,
    conversationId: patch.conversationId !== undefined
      ? String(patch.conversationId).trim()
      : prev.conversationId,
    cwd: patch.cwd !== undefined ? String(patch.cwd).trim() : prev.cwd,
    agyModel: patch.agyModel !== undefined ? String(patch.agyModel).trim() : (prev.agyModel || ''),
    lastDetectedModel: patch.lastDetectedModel !== undefined
      ? String(patch.lastDetectedModel).trim()
      : (prev.lastDetectedModel || ''),
    turnCount: Number.isFinite(Number(patch.turnCount))
      ? Number(patch.turnCount)
      : prev.turnCount,
    updatedAt: new Date().toISOString(),
  };
  store.slots[slotKey] = next;
  saveAgySessions(dataDir, store);
  return next;
}

function flattenMessageText(content) {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      if (typeof part === 'string') return part;
      if (part?.type === 'text' && typeof part.text === 'string') return part.text;
      return '';
    })
    .filter(Boolean)
    .join('\n')
    .trim();
}

function isSystemReminderText(text) {
  const s = String(text ?? '').trim();
  return /^<system-reminder>/i.test(s);
}

/**
 * 解析 Tobs Inbox 格式文本，抽出最新一条真实聊天事件的 sourceEventId 与消息正文。
 * 同时兼容两种 Tobs 1.8.0 原生格式：
 *   1) 单条实时事件（群聊 @ / 私聊新消息）：
 *      Source Event ID: im-ebc46b97...
 *      [Bot Inbox: direct Group mention from Human]
 *      Channel: group-...
 *      Message ID: im-ebc46b97...
 *      Message: /agy status
 *      [Host Group mention reminder] ...
 *   2) Open Inbox 列表格式：
 *      - [Source Event ef1ac30e-...] Channel "论文主管", 2026-12-06T03:03:04.922Z: 连通测试
 */
export function parseTobsInboxEvent(text) {
  const raw = String(text ?? '');

  // 格式 1：单条实时事件（群聊 @ / 私聊实时触发）
  const singleIdMatch = raw.match(/^\s*Source Event ID:\s*(\S+)/im);
  if (singleIdMatch) {
    const sourceEventId = singleIdMatch[1].trim();
    const channelMatch = raw.match(/^\s*Channel:\s*(.+)$/im);
    const channelKind = channelMatch ? channelMatch[1].trim() : 'direct';
    const msgMatch = raw.match(/^\s*Message:\s*([\s\S]*?)(?:\r?\n\[Host\s|$)/im);
    const message = msgMatch ? msgMatch[1].trim() : '';
    if (sourceEventId && message) {
      return { sourceEventId, channelKind, message };
    }
  }

  // 格式 2：Open Inbox 汇总列表
  if (!raw.includes('[Source Event ')) return null;

  const lines = raw.split(/\r?\n/);
  const itemRe = /^\s*-\s*\[Source Event\s+([^\]]+)\]\s*([^,]+),\s*(\S+):\s*(.*)$/;
  let fallback = null;

  for (const line of lines) {
    const m = line.match(itemRe);
    if (!m) continue;
    const sourceEventId = m[1].trim();
    const channelKind = m[2].trim();
    const body = m[4].trim();
    if (!sourceEventId || !body) continue;

    // 跳过系统噪音事件（memory-change / Assignment 失败报告等）
    if (/^(memory-change|assignment\b)/i.test(channelKind)) {
      continue;
    }

    const parsed = {
      sourceEventId,
      channelKind,
      message: body.replace(/\s*\(\+\d+\s+more in this conversation\)\s*$/i, '').trim(),
    };
    if (!fallback) fallback = parsed;
    return parsed;
  }
  return fallback;
}

/**
 * 检查当前是否是 Tobs 刚执行完 bot_send_message 后的收尾回调：
 * 即最后一条非 <system-reminder> 消息是 role='tool'。
 */
export function isPostToolFinishTurn(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return false;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    const role = String(msg?.role ?? '').toLowerCase();
    const text = flattenMessageText(msg?.content);
    if (role === 'user' && isSystemReminderText(text)) continue;
    return role === 'tool';
  }
  return false;
}

/**
 * 从 OpenAI messages 中提取最后一条有效用户消息（自动跳过 <system-reminder>，
 * 并在 Tobs Inbox 模式下抽出真实聊天正文和 sourceEventId）。
 */
export function extractIncomingPrompt(messages) {
  if (!Array.isArray(messages)) return { prompt: '', sourceEventId: '', rawUserText: '' };
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (String(msg?.role ?? '').toLowerCase() !== 'user') continue;
    const text = flattenMessageText(msg?.content);
    if (!text || isSystemReminderText(text)) continue;

    const inbox = parseTobsInboxEvent(text);
    if (inbox && inbox.message) {
      return {
        prompt: inbox.message,
        sourceEventId: inbox.sourceEventId,
        rawUserText: text,
      };
    }
    return {
      prompt: text,
      sourceEventId: '',
      rawUserText: text,
    };
  }
  return { prompt: '', sourceEventId: '', rawUserText: '' };
}

/** 兼容旧导出名。 */
export function extractLatestUserMessage(messages) {
  return extractIncomingPrompt(messages).prompt;
}

/**
 * 解析轻量内置控制指令（支持 /agy ... 与 #agy ...，避免 Tobs 拦截斜杠命令）。
 */
export function parseAgyCommand(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return null;
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const candidates = [raw];
  if (lines.length > 1) candidates.push(lines[lines.length - 1]);

  for (const line of candidates) {
    const m = line.match(/(?:^|[:：]\s*)[/#]agy(?:\s+(.*))?$/i);
    if (!m) continue;
    const rest = String(m[1] ?? '').trim();
    const parts = rest ? rest.split(/\s+/) : [];
    const cmd = (parts[0] || 'status').toLowerCase();
    const arg = rest.slice(cmd.length).trim();
    return { cmd, arg };
  }
  return null;
}

async function handleBuiltInCommand({ cmd, arg, dataDir, slotKey, defaultCwd, provider }) {
  const store = loadAgySessions(dataDir);
  const cur = store.slots[slotKey] || null;
  const headerModel = getProviderHeader(provider, 'x-agy-model');
  const effectiveModel = cur?.agyModel || headerModel || cur?.lastDetectedModel || '';

  if (cmd === 'help') {
    return [
      'Antigravity 会话桥接指令（不消耗反重力 Token，支持 `/agy` 或 `#agy`）：',
      '- `#agy status`：查看当前绑定的反重力会话 ID、后台模型与工作目录',
      '- `#agy models`：列出本机 `agy` 可用的全部后台模型',
      '- `#agy model <模型slug|default>`：切换当前槽位使用的反重力后台模型',
      '- `#agy list`：查看所有已登记的反重力会话槽位',
      '- `#agy use <conversation_id>`：切换到指定的反重力 CLI 会话 ID',
      '- `#agy new`：解绑当前会话 ID，下一条消息自动开启新会话',
      '- `#agy cwd <目录路径>`：修改当前槽位的工作目录',
    ].join('\n');
  }

  if (cmd === 'models') {
    const bin = resolveAgyBin(provider);
    const res = await runChildProcess(bin, ['models'], {});
    if (res.exitCode !== 0 && !res.stdout.trim()) {
      return `获取 agy 可用模型失败：${res.spawnError || res.stderr || `exit ${res.exitCode}`}`;
    }
    const items = res.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('Fetching '));
    if (items.length === 0) return '未获取到可用模型列表。';
    const curTag = cur?.agyModel || headerModel || 'CLI 默认';
    return `当前槽位模型：\`${curTag}\`\n本机可用 Antigravity 模型（用 \`#agy model <左侧slug>\` 切换）：\n${items.map((x) => `- \`${x.replace(/\t+/, '` · ')}`).join('\n')}`;
  }

  if (cmd === 'model') {
    const nextModel = String(arg ?? '').trim();
    if (!nextModel) {
      return `当前后台模型：\`${effectiveModel || 'CLI 默认（未显式指定）'}\`\n用法：\`#agy model <模型slug>\`（发送 \`#agy models\` 查看全部可选模型，发 \`#agy model default\` 恢复默认）`;
    }
    const cleared = nextModel.toLowerCase() === 'default' || nextModel.toLowerCase() === 'auto';
    const next = upsertSlotRecord(dataDir, slotKey, { agyModel: cleared ? '' : nextModel });
    return cleared
      ? `槽位 \`${slotKey}\` 已恢复使用 agy CLI 默认后台模型。`
      : `槽位 \`${slotKey}\` 后台模型已切换为：\`${next.agyModel}\``;
  }

  if (cmd === 'new' || cmd === 'reset') {
    upsertSlotRecord(dataDir, slotKey, { conversationId: '', turnCount: 0 });
    return `已解绑槽位 \`${slotKey}\` 的反重力会话，下一条消息将自动创建新会话。`;
  }

  if (cmd === 'use' || cmd === 'bind') {
    const id = String(arg ?? '').trim();
    if (!id) return '用法：`#agy use <conversation_id>`';
    const next = upsertSlotRecord(dataDir, slotKey, {
      conversationId: id,
      cwd: cur?.cwd || defaultCwd,
    });
    return `槽位 \`${slotKey}\` 已绑定到反重力会话 \`${next.conversationId}\`。\n本机终端同步接管命令：\`agy --conversation ${next.conversationId}\``;
  }

  if (cmd === 'cwd') {
    const nextCwd = String(arg ?? '').trim();
    if (!nextCwd) return `当前槽位工作目录：\`${cur?.cwd || defaultCwd}\`\n用法：\`#agy cwd <目录路径>\``;
    const next = upsertSlotRecord(dataDir, slotKey, { cwd: nextCwd });
    return `槽位 \`${slotKey}\` 工作目录已更新为：\`${next.cwd}\``;
  }

  if (cmd === 'list') {
    const entries = Object.values(store.slots || {});
    if (entries.length === 0) {
      return `当前暂无已绑定的反重力会话。直接发消息即可为槽位 \`${slotKey}\` 自动创建会话。`;
    }
    const rows = entries.map((s) => {
      const mark = s.slot === slotKey ? '（当前）' : '';
      const m = s.agyModel || headerModel || s.lastDetectedModel || 'CLI默认';
      return `- \`${s.slot}\`${mark} → \`${s.conversationId || '未创建'}\` · 模型 \`${m}\` · 轮次 ${s.turnCount || 0} · 目录 \`${s.cwd || defaultCwd}\``;
    });
    return `已登记的反重力会话槽位：\n${rows.join('\n')}`;
  }

  const cid = cur?.conversationId || '（尚未创建，发一条消息即自动建会话）';
  const cwd = cur?.cwd || defaultCwd;
  const modelLabel = cur?.agyModel
    ? `${cur.agyModel}（槽位指定）`
    : (headerModel
      ? `${headerModel}（供应商配置）`
      : (cur?.lastDetectedModel ? `${cur.lastDetectedModel}（实测检测）` : 'CLI 默认（发 `#agy models` 查看并指定）'));
  const lines = [
    `槽位：\`${slotKey}\``,
    `后台模型：\`${modelLabel}\``,
    `反重力会话 ID：\`${cid}\``,
    `工作目录：\`${cwd}\``,
    `累计轮次：${cur?.turnCount || 0}`,
  ];
  if (cur?.conversationId) {
    lines.push(`本机终端接管：\`agy --conversation ${cur.conversationId}\``);
  }
  return lines.join('\n');
}

export function buildAgyCliArgs({
  prompt,
  conversationId = '',
  outputFormat = 'json',
  model = '',
  effort = '',
  mode = '',
  timeoutSec = 300,
  skipPermissions = false,
}) {
  const args = [];
  if (conversationId) args.push('--conversation', conversationId);
  if (model) args.push('--model', model);
  if (effort && VALID_EFFORTS.has(effort.toLowerCase())) {
    args.push('--effort', effort.toLowerCase());
  }
  if (mode && VALID_MODES.has(mode.toLowerCase())) {
    args.push('--mode', mode.toLowerCase());
  }
  if (skipPermissions) {
    args.push('--dangerously-skip-permissions');
  }
  const clampedSec = Math.max(10, Math.min(1800, Math.round(Number(timeoutSec) || 300)));
  args.push('--print-timeout', `${clampedSec}s`);
  args.push('--output-format', outputFormat);
  args.push('-p', prompt);
  return args;
}

export function parseAgyJsonLine(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  try {
    return JSON.parse(s);
  } catch {
    const lines = s.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      if (!lines[i].startsWith('{')) continue;
      try {
        return JSON.parse(lines[i]);
      } catch {
        // continue
      }
    }
    return null;
  }
}

function mapAgyUsageToOpenAi(usage) {
  if (!usage || typeof usage !== 'object') return undefined;
  const promptTokens = Number(usage.input_tokens) || 0;
  const completionTokens = Number(usage.output_tokens) || 0;
  const totalTokens = Number(usage.total_tokens) || (promptTokens + completionTokens);
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: totalTokens,
  };
}

function buildTobsSendToolCall(content, sourceEventId) {
  const callId = `call_agy_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const argsObj = {
    body: String(content ?? '').trim() || '（反重力已处理完成，无额外正文输出）',
    source_event_id: sourceEventId,
    resolve_inbox_ids: [sourceEventId],
  };
  return {
    id: callId,
    type: 'function',
    function: {
      name: TOBS_SEND_TOOL,
      arguments: JSON.stringify(argsObj),
    },
  };
}

function makeOpenAiChatJson({ id, model, content, usage, tobsSourceEventId = '' }) {
  if (tobsSourceEventId) {
    const tc = buildTobsSendToolCall(content, tobsSourceEventId);
    return {
      id,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: null, tool_calls: [tc] },
          finish_reason: 'tool_calls',
        },
      ],
      ...(usage ? { usage } : {}),
    };
  }
  return {
    id,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content },
        finish_reason: 'stop',
      },
    ],
    ...(usage ? { usage } : {}),
  };
}

function makeOpenAiSseChunk({ id, model, delta = {}, finishReason = null, usage = undefined }) {
  const payload = {
    id,
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        delta,
        finish_reason: finishReason,
      },
    ],
  };
  if (usage) payload.usage = usage;
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function makeInstantResponse({
  content,
  model,
  isStream,
  includeUsage,
  tobsSourceEventId = '',
  extraHeaders = {},
}) {
  const id = `chatcmpl-agy-${randomUUID().slice(0, 12)}`;
  const usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  if (isStream) {
    const encoder = new TextEncoder();
    const chunks = [];
    if (tobsSourceEventId) {
      const tc = buildTobsSendToolCall(content, tobsSourceEventId);
      chunks.push(makeOpenAiSseChunk({
        id,
        model,
        delta: {
          role: 'assistant',
          content: null,
          tool_calls: [{ index: 0, ...tc }],
        },
      }));
      chunks.push(makeOpenAiSseChunk({
        id,
        model,
        delta: {},
        finishReason: 'tool_calls',
        usage: includeUsage ? usage : undefined,
      }));
    } else {
      chunks.push(makeOpenAiSseChunk({ id, model, delta: { role: 'assistant', content } }));
      chunks.push(makeOpenAiSseChunk({
        id,
        model,
        delta: {},
        finishReason: 'stop',
        usage: includeUsage ? usage : undefined,
      }));
    }
    chunks.push('data: [DONE]\n\n');

    const stream = new ReadableStream({
      start(controller) {
        for (const c of chunks) controller.enqueue(encoder.encode(c));
        controller.close();
      },
    });
    return new Response(stream, {
      status: 200,
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'x-modelhub-protocol-bridge': 'openai-to-agy-cli',
        ...extraHeaders,
      },
    });
  }

  return new Response(
    JSON.stringify(makeOpenAiChatJson({ id, model, content, usage, tobsSourceEventId })),
    {
      status: 200,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'x-modelhub-protocol-bridge': 'openai-to-agy-cli',
        ...extraHeaders,
      },
    },
  );
}

// 同一槽位串行排队，防止两条 QQ 消息同时写入同一个 agy 会话
const slotQueues = new Map();

function enqueueSlot(slotKey, taskFn) {
  const prev = slotQueues.get(slotKey) || Promise.resolve();
  const next = prev.catch(() => {}).then(taskFn);
  const tracked = next.finally(() => {
    if (slotQueues.get(slotKey) === tracked) {
      slotQueues.delete(slotKey);
    }
  });
  slotQueues.set(slotKey, tracked);
  return next;
}

function resolveExecutionConfig(provider, modelName, dataDir) {
  const slotKey = normalizeSlotKey(provider?.id, modelName);
  const slot = getSlotRecord(dataDir, slotKey);
  const fixedConversation = getProviderHeader(provider, 'x-agy-conversation');
  const defaultCwd = getProviderHeader(provider, 'x-agy-cwd')
    || String(process.env.AGY_BRIDGE_CWD ?? '').trim()
    || process.cwd();
  const cwd = slot?.cwd || defaultCwd;
  const agyModel = slot?.agyModel || getProviderHeader(provider, 'x-agy-model');
  const effort = getProviderHeader(provider, 'x-agy-effort');
  const mode = getProviderHeader(provider, 'x-agy-mode');
  const skipRaw = getProviderHeader(provider, 'x-agy-skip-permissions').toLowerCase();
  const skipPermissions = skipRaw === '1' || skipRaw === 'true' || process.env.AGY_BRIDGE_SKIP_PERMISSIONS === '1';
  const timeoutSec = Math.max(
    15,
    Math.min(1800, Math.round((Number(provider?.timeoutMs) || 300000) / 1000)),
  );
  return {
    slotKey,
    slot,
    conversationId: fixedConversation || slot?.conversationId || '',
    cwd,
    defaultCwd,
    agyModel,
    effort,
    mode,
    skipPermissions,
    timeoutSec,
    agyBin: resolveAgyBin(provider),
  };
}

/**
 * 以 OpenAI Chat Completions 语义执行 agy CLI 虚拟上游调用，返回标准 fetch Response。
 */
export async function fetchAgyCliUpstream(provider, payload, { isStream = false, signal, dataDir = '' } = {}) {
  const requestedModel = String(payload?.model || 'default').trim() || 'default';
  const includeUsage = Boolean(payload?.stream_options?.include_usage);
  const tobsMode = hasTobsSendTool(payload);

  // Tobs 刚执行完 bot_send_message 工具后的收尾回合：直接 0ms 结束，不重复调 agy
  if (tobsMode && isPostToolFinishTurn(payload?.messages)) {
    return makeInstantResponse({
      content: '已通过 bot_send_message 回传。',
      model: requestedModel,
      isStream,
      includeUsage,
    });
  }

  const incoming = extractIncomingPrompt(payload?.messages);
  const prompt = incoming.prompt;
  const tobsSourceEventId = tobsMode ? incoming.sourceEventId : '';

  if (!prompt) {
    return new Response(JSON.stringify({
      error: { message: 'agy-cli 上游未在 messages 中找到有效的 user 消息', type: 'invalid_request_error' },
    }), {
      status: 400,
      headers: { 'content-type': 'application/json; charset=utf-8' },
    });
  }

  const preCfg = resolveExecutionConfig(provider, requestedModel, dataDir);
  const builtIn = parseAgyCommand(prompt);
  if (builtIn) {
    const reply = await handleBuiltInCommand({
      ...builtIn,
      dataDir,
      slotKey: preCfg.slotKey,
      defaultCwd: preCfg.defaultCwd,
      provider,
    });
    return makeInstantResponse({
      content: reply,
      model: requestedModel,
      isStream,
      includeUsage,
      tobsSourceEventId,
    });
  }

  if (isStream) {
    return streamAgyCliResponse({
      provider,
      requestedModel,
      prompt,
      includeUsage,
      tobsSourceEventId,
      signal,
      dataDir,
      slotKey: preCfg.slotKey,
    });
  }

  // 非流式：进入槽位串行队列
  return enqueueSlot(preCfg.slotKey, async () => {
    const cfg = resolveExecutionConfig(provider, requestedModel, dataDir);
    const args = buildAgyCliArgs({
      prompt,
      conversationId: cfg.conversationId,
      outputFormat: 'json',
      model: cfg.agyModel,
      effort: cfg.effort,
      mode: cfg.mode,
      timeoutSec: cfg.timeoutSec,
      skipPermissions: cfg.skipPermissions,
    });

    const exec = await runChildProcess(cfg.agyBin, args, { cwd: cfg.cwd, signal });
    const parsed = parseAgyJsonLine(exec.stdout);
    const cid = parsed?.conversation_id || cfg.conversationId || '';
    const status = parsed?.status || (exec.exitCode === 0 ? 'SUCCESS' : 'ERROR');
    const ok = exec.exitCode === 0 && status === 'SUCCESS';

    if (cid && dataDir) {
      upsertSlotRecord(dataDir, cfg.slotKey, {
        conversationId: cid,
        cwd: cfg.cwd,
        turnCount: Number.isFinite(Number(parsed?.num_turns))
          ? Number(parsed.num_turns)
          : (cfg.slot?.turnCount || 0) + (ok ? 1 : 0),
      });
    }

    if (!ok) {
      const errMsg = parsed?.error || exec.spawnError || exec.stderr || `agy exited with code ${exec.exitCode}`;
      return new Response(JSON.stringify({
        error: { message: `agy-cli 执行失败: ${errMsg}`, type: 'agy_cli_error' },
      }), {
        status: 502,
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'x-modelhub-protocol-bridge': 'openai-to-agy-cli',
          ...(cid ? { 'x-agy-conversation-id': cid } : {}),
        },
      });
    }

    const content = typeof parsed?.response === 'string'
      ? parsed.response.trim()
      : exec.stdout.trim();
    const usage = mapAgyUsageToOpenAi(parsed?.usage);
    const body = makeOpenAiChatJson({
      id: `chatcmpl-agy-${randomUUID().slice(0, 12)}`,
      model: requestedModel,
      content,
      usage,
      tobsSourceEventId,
    });

    return new Response(JSON.stringify(body), {
      status: 200,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'x-modelhub-protocol-bridge': 'openai-to-agy-cli',
        ...(cid ? { 'x-agy-conversation-id': cid } : {}),
      },
    });
  });
}

function streamAgyCliResponse({
  provider,
  requestedModel,
  prompt,
  includeUsage,
  tobsSourceEventId = '',
  signal,
  dataDir,
  slotKey,
}) {
  const encoder = new TextEncoder();
  const id = `chatcmpl-agy-${randomUUID().slice(0, 12)}`;

  const stream = new ReadableStream({
    start(controller) {
      enqueueSlot(slotKey, () => new Promise((finishQueue) => {
        const cfg = resolveExecutionConfig(provider, requestedModel, dataDir);
        const args = buildAgyCliArgs({
          prompt,
          conversationId: cfg.conversationId,
          outputFormat: 'stream-json',
          model: cfg.agyModel,
          effort: cfg.effort,
          mode: cfg.mode,
          timeoutSec: cfg.timeoutSec,
          skipPermissions: cfg.skipPermissions,
        });

        let closed = false;
        let sentRole = false;
        let sentAnyText = false;
        let collectedText = '';
        let lineBuf = '';
        let stderrBuf = '';
        let capturedCid = cfg.conversationId || '';
        let detectedModel = cfg.agyModel || '';
        let finalUsage;
        let finalTurns = null;
        let sawResult = false;
        let resultStatus = '';
        let resultError = '';
        const calledTools = [];

        const safeEnqueue = (str) => {
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(str));
          } catch {
            closed = true;
          }
        };

        const safeClose = () => {
          if (closed) return;
          closed = true;
          try {
            controller.close();
          } catch {
            // ignore
          }
        };

        const ensureRoleSent = () => {
          if (!sentRole) {
            sentRole = true;
            safeEnqueue(makeOpenAiSseChunk({ id, model: requestedModel, delta: { role: 'assistant' } }));
          }
        };

        const child = spawnAgyProcess(cfg.agyBin, args, {
          cwd: cfg.cwd,
          env: { ...process.env },
          windowsHide: true,
        });

        const keepAliveTimer = setInterval(() => {
          safeEnqueue(': keep-alive\n\n');
        }, KEEPALIVE_INTERVAL_MS);

        const onAbort = () => {
          try {
            child.kill('SIGTERM');
          } catch {
            // ignore
          }
        };
        if (signal) {
          if (signal.aborted) onAbort();
          else signal.addEventListener('abort', onAbort, { once: true });
        }

        const handleEventLine = (line) => {
          const trimmed = line.trim();
          if (!trimmed || !trimmed.startsWith('{')) return;
          let ev;
          try {
            ev = JSON.parse(trimmed);
          } catch {
            return;
          }

          if (ev.conversation_id) capturedCid = ev.conversation_id;
          if (ev.event === 'init' && ev.init?.model) {
            detectedModel = String(ev.init.model).trim();
          }

          if (ev.event === 'step_update' && ev.step_update) {
            const su = ev.step_update;
            if (su.conversation_id) capturedCid = su.conversation_id;
            if (su.step_type === 'agent_response' && typeof su.text_delta === 'string' && su.text_delta) {
              collectedText += su.text_delta;
              if (!tobsSourceEventId) {
                ensureRoleSent();
                sentAnyText = true;
                safeEnqueue(makeOpenAiSseChunk({
                  id,
                  model: requestedModel,
                  delta: { content: su.text_delta },
                }));
              }
            } else if (su.step_type === 'tool' && su.state === 'ACTIVE' && su.tool_name) {
              calledTools.push(su.tool_name);
              ensureRoleSent();
              safeEnqueue(makeOpenAiSseChunk({
                id,
                model: requestedModel,
                delta: { reasoning_content: `[agy工具] ${su.tool_name}\n` },
              }));
            }
          } else if (ev.event === 'result' && ev.result) {
            sawResult = true;
            const resObj = ev.result;
            resultStatus = String(resObj.status || '').trim();
            if (resObj.conversation_id) capturedCid = resObj.conversation_id;
            if (Number.isFinite(Number(resObj.num_turns))) finalTurns = Number(resObj.num_turns);
            if (resObj.usage) finalUsage = mapAgyUsageToOpenAi(resObj.usage);

            if (resObj.status && resObj.status !== 'SUCCESS') {
              resultError = resObj.error || `状态=${resObj.status}`;
              if (!tobsSourceEventId) {
                ensureRoleSent();
                sentAnyText = true;
                safeEnqueue(makeOpenAiSseChunk({
                  id,
                  model: requestedModel,
                  delta: { content: `[agy-cli ${resObj.status}] ${resultError}` },
                }));
              }
            } else if (typeof resObj.response === 'string' && resObj.response.trim()) {
              if (!collectedText.trim()) collectedText = resObj.response.trim();
              if (!tobsSourceEventId && !sentAnyText) {
                ensureRoleSent();
                sentAnyText = true;
                safeEnqueue(makeOpenAiSseChunk({
                  id,
                  model: requestedModel,
                  delta: { content: resObj.response.trim() },
                }));
              }
            }
          }
        };

        child.stdout?.on('data', (chunk) => {
          lineBuf += chunk.toString('utf8');
          const parts = lineBuf.split(/\r?\n/);
          lineBuf = parts.pop() || '';
          for (const line of parts) handleEventLine(line);
        });

        child.stderr?.on('data', (chunk) => {
          stderrBuf += chunk.toString('utf8');
        });

        const finalize = (code, spawnErr = '') => {
          clearInterval(keepAliveTimer);
          if (signal) signal.removeEventListener('abort', onAbort);
          if (lineBuf.trim()) handleEventLine(lineBuf);

          if (capturedCid && dataDir) {
            upsertSlotRecord(dataDir, slotKey, {
              conversationId: capturedCid,
              cwd: cfg.cwd,
              ...(detectedModel ? { lastDetectedModel: detectedModel } : {}),
              turnCount: finalTurns ?? (cfg.slot?.turnCount || 0) + (code === 0 ? 1 : 0),
            });
          }

          if (tobsSourceEventId) {
            let finalBody = collectedText.trim();
            if (!finalBody) {
              const toolsNote = calledTools.length ? `（已调用工具：${[...new Set(calledTools)].join(', ')}）` : '';
              const stderrNote = stderrBuf.trim() ? `\n详情：${stderrBuf.trim().slice(0, 300)}` : '';
              if (resultError) {
                finalBody = `[agy-cli ${resultStatus || 'ERROR'}] ${resultError}${toolsNote}${stderrNote}`;
              } else if (spawnErr || code !== 0) {
                finalBody = `[agy-cli 异常] ${spawnErr || stderrBuf.trim() || `exit code ${code}`}${toolsNote}`;
              } else {
                finalBody = `[agy-cli 未输出正文${resultStatus ? ` · ${resultStatus}` : ''}]${toolsNote} 可能在无头模式下因工具权限未放行（如 run_command）被暂停或拦截。${stderrNote}`;
              }
            }
            const tc = buildTobsSendToolCall(finalBody, tobsSourceEventId);
            ensureRoleSent();
            safeEnqueue(makeOpenAiSseChunk({
              id,
              model: requestedModel,
              delta: {
                tool_calls: [{ index: 0, ...tc }],
              },
            }));
            safeEnqueue(makeOpenAiSseChunk({
              id,
              model: requestedModel,
              delta: {},
              finishReason: 'tool_calls',
              usage: includeUsage ? finalUsage : undefined,
            }));
          } else {
            if (!sawResult && !sentAnyText && (spawnErr || code !== 0)) {
              ensureRoleSent();
              safeEnqueue(makeOpenAiSseChunk({
                id,
                model: requestedModel,
                delta: { content: `[agy-cli 异常] ${spawnErr || stderrBuf.trim() || `exit code ${code}`}` },
              }));
            }
            ensureRoleSent();
            safeEnqueue(makeOpenAiSseChunk({
              id,
              model: requestedModel,
              delta: {},
              finishReason: 'stop',
              usage: includeUsage ? finalUsage : undefined,
            }));
          }

          safeEnqueue('data: [DONE]\n\n');
          safeClose();
          finishQueue();
        };

        child.on('error', (err) => finalize(-1, err.message));
        child.on('close', (code) => finalize(code ?? -1));
      }));
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'x-modelhub-protocol-bridge': 'openai-to-agy-cli',
    },
  });
}

function runChildProcess(bin, args, { cwd, signal } = {}) {
  return new Promise((resolvePromise) => {
    let stdout = '';
    let stderr = '';
    let settled = false;

    const child = spawnAgyProcess(bin, args, {
      cwd: cwd || process.cwd(),
      env: { ...process.env },
      windowsHide: true,
    });

    const onAbort = () => {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }

    child.stdout?.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });

    child.on('error', (err) => {
      if (signal) signal.removeEventListener('abort', onAbort);
      if (settled) return;
      settled = true;
      resolvePromise({ exitCode: -1, stdout, stderr: stderr.trim(), spawnError: err.message });
    });

    child.on('close', (code) => {
      if (signal) signal.removeEventListener('abort', onAbort);
      if (settled) return;
      settled = true;
      resolvePromise({ exitCode: code ?? -1, stdout, stderr: stderr.trim(), spawnError: '' });
    });
  });
}

let cachedAgyModels = { ts: 0, bin: '', items: [] };

/** 拉取本机 agy 可用模型列表（带 60 秒内存缓存，forceRefresh=true 强制刷新）。 */
export async function listAgyModels(provider = null, { forceRefresh = false, timeoutMs = 12000 } = {}) {
  const bin = resolveAgyBin(provider);
  const now = Date.now();
  if (!forceRefresh && cachedAgyModels.bin === bin && cachedAgyModels.items.length > 0 && now - cachedAgyModels.ts < 60000) {
    return { ok: true, models: cachedAgyModels.items, cached: true, error: '' };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await runChildProcess(bin, ['models'], { signal: controller.signal });
    if (res.exitCode !== 0 && !res.stdout.trim()) {
      return {
        ok: false,
        models: cachedAgyModels.items || [],
        cached: false,
        error: res.spawnError || res.stderr || `agy models exited with code ${res.exitCode}`,
      };
    }
    const items = res.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('Fetching '))
      .map((l) => {
        const [id, ...rest] = l.split(/\t+/);
        const cleanId = String(id ?? '').trim();
        const label = rest.join(' ').trim() || cleanId;
        return { id: cleanId, label };
      })
      .filter((x) => x.id);
    cachedAgyModels = { ts: Date.now(), bin, items };
    return { ok: true, models: items, cached: false, error: '' };
  } finally {
    clearTimeout(timer);
  }
}

/** 探测本机 agy CLI 是否安装就绪（供 ModelHub UI 连通性测试使用）。 */
export async function probeAgyCliProvider(provider, timeoutMs = 10000) {
  const started = Date.now();
  const bin = resolveAgyBin(provider);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await runChildProcess(bin, ['--version'], { signal: controller.signal });
    const latencyMs = Date.now() - started;
    if (res.exitCode !== 0) {
      return {
        ok: false,
        mode: 'agy-cli',
        status: 500,
        latencyMs,
        models: provider?.models || ['default'],
        error: res.spawnError || res.stderr || `agy --version exited with code ${res.exitCode}`,
      };
    }
    const ver = res.stdout.trim() || 'unknown';
    return {
      ok: true,
      mode: 'agy-cli',
      status: 200,
      latencyMs,
      models: Array.isArray(provider?.models) && provider.models.length ? provider.models : ['default'],
      replyPreview: `agy ${ver} (${bin})`,
      error: '',
    };
  } finally {
    clearTimeout(timer);
  }
}
