// @ts-check
// modelhub/src/webchat-upstream.mjs —— 零依赖本机浏览器 CDP 网页端桥接（webchat://gemini 等）
// 职责：
//   通过本机 Chrome/Edge 远程调试端口（CDP，默认 http://127.0.0.1:9222）创建会话专用标签页，
//   将 OpenAI /v1/chat/completions 请求转为网页端对话并抓取纯文本回复。
//   安全红线：遇登录页或人机验证/CAPTCHA 立即停止并提示用户手动处理，绝不绕过。

import { randomUUID } from 'node:crypto';

const DEFAULT_CDP_URL = 'http://127.0.0.1:9222';
const NEW_CHAT_CMD_RE = /^\/(?:new|新会话|reset)(?:\s+([\s\S]*))?$/i;

const sessions = new Map();
const pending = new Map();
const owners = new Map();

function webError(status, code) {
  return Response.json({ error: { type: 'webchat_error', message: code } }, { status });
}

/**
 * @param {string} site
 */
function newChatUrlFor(site) {
  if (site === 'chatgpt') return 'https://chatgpt.com/';
  if (site === 'deepseek') return 'https://chat.deepseek.com/';
  return 'https://gemini.google.com/app';
}

/**
 * 判断标签页 URL 是否已经落在具体对话会话中（而非空白首页）。
 * @param {string} site
 * @param {string} url
 */
function isConcreteChatUrl(site, url) {
  const u = String(url || '');
  if (site === 'deepseek') return /\/a\/chat\/s\/[^/?#]+/i.test(u);
  if (site === 'chatgpt') return /\/c\/[^/?#]+/i.test(u);
  if (site === 'gemini') return /\/app\/[^/?#]+/i.test(u);
  return false;
}

/**
 * 提取 OpenAI messages[] 中最后一条用户原文与系统设定。
 * @param {Array<Record<string, any>>} messages
 */
export function extractWebChatParts(messages) {
  if (!Array.isArray(messages) || !messages.length) return { systemText: '', lastUser: '' };
  const systemParts = [];
  let lastUser = '';
  for (const m of messages) {
    const role = String(m?.role || '');
    const text = typeof m?.content === 'string'
      ? m.content.trim()
      : Array.isArray(m?.content)
        ? m.content.map((p) => (typeof p === 'string' ? p : p?.text || '')).filter(Boolean).join('\n').trim()
        : '';
    if (!text) continue;
    if (role === 'system') systemParts.push(text);
    else if (role === 'user') lastUser = text;
  }
  return { systemText: systemParts.join('\n\n').slice(0, 1800), lastUser };
}

/**
 * @param {Record<string, any> | null | undefined} provider
 * @returns {boolean}
 */
export function isWebChatProvider(provider) {
  if (!provider || typeof provider !== 'object') return false;
  if (String(provider.protocol || '').toLowerCase() === 'webchat') return true;
  return String(provider.baseUrl || '').trim().toLowerCase().startsWith('webchat://');
}

/**
 * 解析 webchat://gemini?cdp=http://127.0.0.1:9222
 * @param {Record<string, any>} provider
 */
export function parseWebChatTarget(provider) {
  const raw = String(provider?.baseUrl || 'webchat://gemini').trim();
  const withoutScheme = raw.replace(/^webchat:\/\//i, '');
  const [hostPart, queryPart = ''] = withoutScheme.split('?');
  const site = (hostPart || 'gemini').trim().toLowerCase();
  const params = new URLSearchParams(queryPart);
  const cdpUrl = (params.get('cdp') || process.env.WEBCHAT_CDP_URL || DEFAULT_CDP_URL).replace(/\/+$/, '');
  return { site, cdpUrl };
}

/**
 * 从 OpenAI messages[] 提取适合网页端单轮发送的精简文本。
 * @param {Array<Record<string, any>>} messages
 * @returns {string}
 */
export function buildWebChatPrompt(messages, opts = {}) {
  const { systemText, lastUser } = extractWebChatParts(messages);
  const userText = typeof opts.overrideUser === 'string' ? opts.overrideUser : lastUser;
  if (!userText) return '';
  if (opts.skipSystem || !systemText) return userText;
  return `【系统设定与记忆背景】\n${systemText}\n\n【用户消息】\n${userText}`;
}

/**
 * 在同一条 CDP WebSocket 会话上顺序执行多个 CDP 命令。
 * @param {string} wsUrl
 * @param {(call: (method: string, params?: Record<string, any>) => Promise<any>) => Promise<any>} fn
 * @param {number} [timeoutMs]
 */
async function withCdpSession(wsUrl, fn, timeoutMs = 20000) {
  const ws = new WebSocket(wsUrl);
  let seq = 1;
  let closed = false;
  const closeQuiet = () => {
    if (closed) return;
    closed = true;
    try { ws.close(); } catch {}
  };
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => { closeQuiet(); reject(new Error('CDP 连接超时')); }, 5000);
    ws.addEventListener('open', () => { clearTimeout(t); resolve(undefined); });
    ws.addEventListener('error', () => { clearTimeout(t); reject(new Error('无法连接浏览器 CDP WebSocket')); });
  });
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const id = seq++;
    const t = setTimeout(() => reject(new Error(`CDP ${method} 超时`)), timeoutMs);
    const onMsg = (ev) => {
      try {
        const m = JSON.parse(String(ev.data || '{}'));
        if (m.id !== id) return;
        ws.removeEventListener('message', onMsg);
        clearTimeout(t);
        if (m.error) return reject(new Error(m.error.message || `CDP ${method} error`));
        resolve(m.result);
      } catch (e) {
        ws.removeEventListener('message', onMsg);
        clearTimeout(t);
        reject(e);
      }
    };
    ws.addEventListener('message', onMsg);
    ws.send(JSON.stringify({ id, method, params }));
  });
  try {
    return await fn(call);
  } finally {
    closeQuiet();
  }
}

/**
 * 通过原生 WebSocket 执行一条 CDP Runtime.evaluate。
 * @param {string} wsUrl
 * @param {string} expression
 * @param {number} [timeoutMs]
 * @returns {Promise<any>}
 */
export function cdpEvaluate(wsUrl, expression, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const id = 1;
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { ws.close(); } catch {}
      reject(new Error(`CDP 执行超时 (${timeoutMs}ms)`));
    }, timeoutMs);

    ws.addEventListener('open', () => {
      ws.send(JSON.stringify({
        id,
        method: 'Runtime.evaluate',
        params: { expression, awaitPromise: true, returnByValue: true, userGesture: true },
      }));
    });

    ws.addEventListener('message', (ev) => {
      if (settled) return;
      try {
        const msg = JSON.parse(String(ev.data || '{}'));
        if (msg.id !== id) return;
        settled = true;
        clearTimeout(timer);
        try { ws.close(); } catch {}
        if (msg.error) return reject(new Error(msg.error.message || 'CDP error'));
        if (msg.result?.exceptionDetails) {
          return reject(new Error(msg.result.exceptionDetails.text || '页面脚本异常'));
        }
        resolve(msg.result?.result?.value);
      } catch (err) {
        settled = true;
        clearTimeout(timer);
        try { ws.close(); } catch {}
        reject(err);
      }
    });

    ws.addEventListener('error', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error('无法连接浏览器 CDP WebSocket'));
    });
  });
}

/**
 * @param {string} content
 * @param {string} model
 * @param {boolean} stream
 */
function buildOpenAiResponse(content, model, stream) {
  const id = `chatcmpl-webchat-${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const created = Math.floor(Date.now() / 1000);
  if (!stream) {
    return new Response(JSON.stringify({
      id,
      object: 'chat.completion',
      created,
      model,
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    }), { status: 200, headers: { 'content-type': 'application/json; charset=utf-8' } });
  }
  const chunk1 = `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }] })}\n\n`;
  const chunk2 = `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`;
  return new Response(`${chunk1}${chunk2}data: [DONE]\n\n`, {
    status: 200,
    headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' },
  });
}

/**
 * 驱动本机已打开的 Gemini 网页端发送消息并抓取回复。
 * @param {{ provider: Record<string, any>, body: Record<string, any>, stream?: boolean, fetchFn?: typeof fetch, evalFn?: typeof cdpEvaluate }} opts
 */
export async function fetchWebChatUpstream(opts) {
  const { site, cdpUrl } = parseWebChatTarget(opts.provider);
  if (!opts.sessionId || !opts.personaId) return webError(400, 'missing_identity');
  const key = JSON.stringify([cdpUrl, site, opts.provider.id, opts.sessionId, opts.personaId]);
  const previous = pending.get(key) || Promise.resolve();
  const operation = previous.then(async () => {
    if (opts.signal?.aborted) return webError(408, 'cancelled');
    try {
      return await runTurn(opts, key);
    } catch {
      sessions.delete(key);
      return webError(502, 'webchat_interrupted');
    } finally {
      for (const [target, owner] of owners) {
        if (owner === key && !sessions.has(key)) owners.delete(target);
      }
    }
  });
  pending.set(key, operation);
  try {
    return await operation;
  } finally {
    if (pending.get(key) === operation) pending.delete(key);
  }
}

async function runTurn(opts, key) {
  const { site, cdpUrl } = parseWebChatTarget(opts.provider);
  const fetchFn = opts.fetchFn || globalThis.fetch;
  const evalFn = opts.evalFn || cdpEvaluate;
  const model = String(opts.body?.model || `webchat-${site}`);
  const stream = Boolean(opts.stream ?? opts.body?.stream);
  const { lastUser } = extractWebChatParts(opts.body?.messages || []);
  if (!lastUser) {
    return webError(400, 'empty_message');
  }
  const newCmdMatch = lastUser.match(NEW_CHAT_CMD_RE);
  const isNewChatCmd = Boolean(newCmdMatch);
  const effectiveUserText = isNewChatCmd ? String(newCmdMatch?.[1] || '').trim() : lastUser;

  if (isNewChatCmd) {
    const old = sessions.get(key);
    if (old) owners.delete(JSON.stringify([cdpUrl, old.id]));
    sessions.delete(key);
  }
  const prior = sessions.get(key);
  const freshUrl = newChatUrlFor(site);
  const origin = new URL(freshUrl).origin;
  const signal = AbortSignal.timeout(5000);
  let tab;
  if (prior) {
    const response = await fetchFn(cdpUrl + '/json/list', { signal });
    if (!response.ok) return webError(502, 'cdp_unavailable');
    const tabs = await response.json();
    tab = tabs.find(t => t.id === prior.id && t.url === prior.url);
  } else {
    const response = await fetchFn(cdpUrl + '/json/new?' + encodeURIComponent(freshUrl), { method: 'PUT', signal });
    if (!response.ok) return webError(502, 'cdp_unavailable');
    tab = await response.json();
  }
  if (!tab?.id || tab.type !== 'page' || !tab.webSocketDebuggerUrl ||
      new URL(tab.url).origin !== origin || (!prior && isConcreteChatUrl(site, tab.url))) {
    return webError(409, 'target_changed');
  }
  const target = JSON.stringify([cdpUrl, tab.id]);
  if (owners.has(target) && owners.get(target) !== key) return webError(409, 'target_already_owned');
  owners.set(target, key);
  const wsUrl = tab.webSocketDebuggerUrl;
  if (!prior && !opts.evalFn) {
    for (let i = 0; i < 40; i++) {
      if (opts.signal?.aborted) return webError(408, 'cancelled');
      if (await evalFn(wsUrl, 'document.readyState === "complete" && location.origin === ' + JSON.stringify(origin))) break;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
  }
  const sameLockedSession = Boolean(prior && !opts.forceSystem && isConcreteChatUrl(site, tab.url));
  const prompt = buildWebChatPrompt(opts.body?.messages || [], {
    overrideUser: effectiveUserText,
    skipSystem: sameLockedSession,
  });
  // 1. 检查是否被登录页或人机验证拦截（绝不绕过）
  const gateCheck = await evalFn(wsUrl, `(() => {
    const txt = (document.body?.innerText || '').slice(0, 1200);
    if (/accounts\\.google\\.com/i.test(location.href)) return { blocked: 'login' };
    if (/verify you are human|captcha|cloudflare/i.test(txt)) return { blocked: 'captcha' };
    const nodes = [...document.querySelectorAll('.ds-assistant-message-main-content, model-response message-content, model-response .markdown, [data-message-author-role="assistant"] .markdown, [data-message-author-role="assistant"], .ds-markdown, message-content')];
    const beforeCount = nodes.length;
    const busy = Boolean(document.querySelector('button[data-testid="stop-button"], .ds-icon-button--stop'));
    return { blocked: '', beforeCount, busy, url: location.href };

  })()`);
  if (gateCheck?.blocked) return webError(403, gateCheck.blocked);
  if (!gateCheck || gateCheck.busy || gateCheck.url !== tab.url || (!prior && gateCheck.beforeCount)) {
    return webError(409, 'unexpected_page_state');
  }
  if (opts.signal?.aborted) return webError(408, 'cancelled');
  const baseSessionMeta = {
    id: tab.id,
    url: tab.url,
    site,
    sessionId: String(opts.sessionId || ''),
    personaId: String(opts.personaId || ''),
    title: String(tab.title || '').trim(),
    detectedModel: prior?.detectedModel || '',
    updatedAt: new Date().toISOString(),
  };
  sessions.set(key, baseSessionMeta);
  if (isNewChatCmd && !effectiveUserText) return buildOpenAiResponse('新会话已就绪', model, stream);
  // 未能确认本轮完成时隔离该标签，避免下轮误取迟到的回复。
  sessions.delete(key);
  const beforeCount = Number(gateCheck?.beforeCount || 0);

  // 2. 注入消息并点击发送（使用原生 CDP 真实鼠标点击输入框 + Input.insertText + 真实点击发送按钮，兼容 Quill/Angular/React）
  let sendOk = false;
  if (opts.evalFn) {
    // 单元测试 mock 路径保持兼容
    const sendRes = await evalFn(wsUrl, `(() => ({ ok: true }))()`);
    sendOk = Boolean(sendRes?.ok);
  } else {
    try {
      const r = await withCdpSession(wsUrl, async (call) => {
        const verifyTarget = async () => {
          opts.signal?.throwIfAborted();
          const check = await call('Runtime.evaluate', { expression: 'location.href', returnByValue: true });
          if (check?.result?.value !== tab.url) throw new Error('target_changed');
        };
        await verifyTarget();
        const edRes = await call('Runtime.evaluate', {
          expression: `(() => {
            const ed = document.querySelector('#prompt-textarea, div.ql-editor[contenteditable="true"], rich-textarea [contenteditable="true"], textarea');
            if (!ed) return null;
            ed.scrollIntoView({ block: 'center' });
            ed.focus();
            const r = ed.getBoundingClientRect();
            return { x: Math.round(r.left + Math.min(r.width / 2, 80)), y: Math.round(r.top + r.height / 2), w: Math.round(r.width) };
          })()`,
          returnByValue: true,
          userGesture: true,
        });
        const edRect = edRes?.result?.value;
        if (!edRect || edRect.w <= 0) return { ok: false, err: '未找到可见输入框' };

        // 真实点击输入框激活 Quill/Angular 表单模型
        await call('Input.dispatchMouseEvent', { type: 'mousePressed', x: edRect.x, y: edRect.y, button: 'left', clickCount: 1 });
        await call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: edRect.x, y: edRect.y, button: 'left', clickCount: 1 });
        await new Promise((res) => setTimeout(res, 120));

        // 清空残留内容并用 CDP 原生 Input.insertText 写入（100% 触发前端状态同步）
        await call('Runtime.evaluate', {
          expression: `document.execCommand('selectAll', false, null); document.execCommand('delete', false, null);`,
          userGesture: true,
        });
        await verifyTarget();
        await call('Input.insertText', { text: prompt });
        await new Promise((res) => setTimeout(res, 300));

        // 轮询找到可点击的发送按钮并发送真实鼠标点击（兼容 Gemini / ChatGPT / DeepSeek）
        for (let i = 0; i < 10; i += 1) {
          const btnRes = await call('Runtime.evaluate', {
            expression: `(() => {
              const b = document.querySelector('button[aria-label="发送"], button[aria-label*="发送"], button[aria-label*="Send"], button.send-button, button[data-testid="send-button"], div[role="button"].ds-button--primary, [role="button"].ds-icon-button');
              if (!b || b.disabled || b.getAttribute('aria-disabled') === 'true' || b.classList.contains('ds-button--disabled')) return null;
              const r = b.getBoundingClientRect();
              return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), w: Math.round(r.width) };
            })()`,
            returnByValue: true,
            userGesture: true,
          });
          const btnRect = btnRes?.result?.value;
          if (btnRect && btnRect.w > 0) {
            await verifyTarget();
            await call('Input.dispatchMouseEvent', { type: 'mousePressed', x: btnRect.x, y: btnRect.y, button: 'left', clickCount: 1 });
            await call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: btnRect.x, y: btnRect.y, button: 'left', clickCount: 1 });
            return { ok: true };
          }
          await new Promise((res) => setTimeout(res, 200));
        }
        await verifyTarget();
        // 兜底：原生 Enter
        await call('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
        await call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
        return { ok: true };
      });
      sendOk = Boolean(r?.ok);
    } catch {
      sendOk = false;
    }
  }
  if (!sendOk) {
    return webError(502, 'send_failed');
  }

  // 3. 轮询等待新回复完整生成并稳定（最长 90 秒，防流式停顿提前截断）
  const deadline = Date.now() + 90000;
  let lastText = '';
  let stableTicks = 0;
  while (Date.now() < deadline && !opts.signal?.aborted) {
    await new Promise((r) => setTimeout(r, opts.evalFn ? 100 : 800));
    const snap = await evalFn(wsUrl, `(() => {
      const nodes = [...document.querySelectorAll('.ds-assistant-message-main-content, model-response message-content, model-response .markdown, [data-message-author-role="assistant"] .markdown, [data-message-author-role="assistant"], .ds-markdown, message-content')];
      const latest = nodes.length ? (nodes[nodes.length - 1].innerText || '').trim() : '';
      const stopBtn = document.querySelector('button[data-testid="stop-button"], button[aria-label*="Stop"], button[aria-label*="停止"], button[aria-label*="中断"], .stop-icon, .ds-icon-button--stop, mat-progress-bar');
      const stopVisible = Boolean(stopBtn && stopBtn.getBoundingClientRect && stopBtn.getBoundingClientRect().width > 0);
      const modelEl = document.querySelector('[data-testid="model-switcher-dropdown-button"], button[aria-label*="Model"], button[aria-label*="模型"], .bard-mode-switcher-button, .gds-mode-switch-button, .ds-toggle-button--selected');
      const detectedModel = modelEl ? (modelEl.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 48) : '';
      return { count: nodes.length, latest, generating: stopVisible, url: location.href, title: (document.title || '').trim(), detectedModel };
    })()`);
    const cur = String(snap?.latest || '').trim();
    if (!snap?.url || new URL(snap.url).origin !== origin ||
        (isConcreteChatUrl(site, tab.url) && snap.url !== tab.url)) return webError(409, 'conversation_changed');
    const isNew = Number(snap.count) > beforeCount;
    const needStable = opts.evalFn ? 2 : (cur.length < 15 ? 6 : 4);
    if (isNew && cur && cur === lastText && !snap?.generating) {
      stableTicks += 1;
      if (stableTicks >= needStable && isConcreteChatUrl(site, snap.url)) {
        sessions.set(key, {
          id: tab.id,
          url: snap.url,
          site,
          sessionId: String(opts.sessionId || ''),
          personaId: String(opts.personaId || ''),
          title: String(snap.title || tab.title || '').trim(),
          detectedModel: String(snap.detectedModel || prior?.detectedModel || '').trim(),
          updatedAt: new Date().toISOString(),
        });
        return buildOpenAiResponse(lastText, model, stream);
      }
    } else {
      lastText = isNew ? cur : '';
      stableTicks = 0;
    }
  }

  return webError(504, 'reply_timeout');
}

/**
 * 列出当前所有已锁定的网页端会话（含标签标题、URL 与页面探测到的模型名）。
 */
export function listWebChatSessions() {
  const list = [];
  for (const [key, rec] of sessions.entries()) {
    list.push({ key, ...rec });
  }
  return list;
}

/**
 * 只读同步本机 CDP 标签页元数据（刷新已锁定会话的标题/URL，同时返回当前浏览器打开的 AI 网页端标签摘要，不抢焦点不修改页面）。
 * @param {string} [cdpUrl]
 */
export async function refreshWebChatSessions(cdpUrl = process.env.WEBCHAT_CDP_URL || DEFAULT_CDP_URL) {
  const base = String(cdpUrl || DEFAULT_CDP_URL).replace(/\/+$/, '');
  /** @type {Array<Record<string, any>>} */
  let openTabs = [];
  try {
    const res = await fetch(`${base}/json/list`, { signal: AbortSignal.timeout(2500) });
    if (res.ok) {
      const all = await res.json();
      if (Array.isArray(all)) {
        const byId = new Map(all.filter((t) => t?.type === 'page').map((t) => [t.id, t]));
        for (const [key, rec] of sessions.entries()) {
          const hit = byId.get(rec.id);
          if (hit) {
            sessions.set(key, {
              ...rec,
              url: String(hit.url || rec.url || ''),
              title: String(hit.title || rec.title || '').trim(),
              alive: true,
              updatedAt: new Date().toISOString(),
            });
          } else {
            sessions.set(key, { ...rec, alive: false });
          }
        }
        openTabs = all
          .filter((t) => t?.type === 'page' && /(gemini\.google\.com|chatgpt\.com|chat\.deepseek\.com)/i.test(String(t?.url || '')))
          .map((t) => {
            const u = String(t.url || '');
            const site = /gemini\.google\.com/i.test(u) ? 'gemini' : (/chatgpt\.com/i.test(u) ? 'chatgpt' : 'deepseek');
            return { id: t.id, site, url: u, title: String(t.title || '').trim() };
          });
      }
    }
  } catch {
    /* CDP 未开启时优雅降级返回内存快照 */
  }
  return { sessions: listWebChatSessions(), openTabs };
}
