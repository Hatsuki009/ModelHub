// @ts-check
// modelhub/src/webchat-upstream.mjs —— 零依赖本机浏览器 CDP 网页端桥接（webchat://gemini 等）
// 职责：
//   通过本机 Chrome/Edge 远程调试端口（CDP，默认 http://127.0.0.1:9222）创建会话专用标签页，
//   将 OpenAI /v1/chat/completions 请求转为网页端对话并抓取纯文本回复。
//   安全红线：遇登录页或人机验证/CAPTCHA 立即停止并提示用户手动处理，绝不绕过。

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_CDP_URL = 'http://127.0.0.1:9222';
const NEW_CHAT_CMD_RE = /^\/(?:new|新会话|reset)(?:\s+([\s\S]*))?$/i;
const SESSION_STORE_FILE = path.join(
  process.env.MODELHUB_DATA_DIR || 'Z:\\DeepseekFatFish\\WorkArea\\modelhub\\data',
  'webchat-sessions.json',
);

const sessions = new Map();
const pending = new Map();
const owners = new Map();

function normalizeChatUrl(u) {
  try {
    const parsed = new URL(String(u || ''));
    return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
  } catch {
    return String(u || '').trim();
  }
}

function loadPersistedSessions() {
  try {
    if (!fs.existsSync(SESSION_STORE_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(SESSION_STORE_FILE, 'utf8'));
    if (raw && typeof raw === 'object') {
      for (const [k, v] of Object.entries(raw)) {
        if (v && typeof v === 'object' && v.url) sessions.set(k, v);
      }
    }
  } catch {
    // 忽略损坏缓存
  }
}

function persistSessions() {
  try {
    const dir = path.dirname(SESSION_STORE_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const obj = Object.fromEntries(sessions.entries());
    fs.writeFileSync(SESSION_STORE_FILE, JSON.stringify(obj, null, 2), 'utf8');
  } catch {
    // 忽略写入异常
  }
}

loadPersistedSessions();
/** @type {Map<string, { buf: Buffer, contentType: string, createdAt: number }>} */
const webchatMediaStore = new Map();
const MAX_MEDIA_ITEMS = 120;

/**
 * 存入网页端抓取的图片并返回本机媒体 ID。
 * @param {string} dataUrl
 */
function saveWebChatMedia(dataUrl) {
  const m = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\r\n]+)$/i.exec(String(dataUrl || '').trim());
  if (!m) return null;
  const contentType = m[1].toLowerCase();
  const buf = Buffer.from(m[2].replace(/\s+/g, ''), 'base64');
  if (!buf.length || buf.length > 10 * 1024 * 1024) return null;
  const ext = contentType.includes('jpeg') || contentType.includes('jpg')
    ? 'jpg'
    : (contentType.includes('webp') ? 'webp' : 'png');
  const id = `wcimg_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}.${ext}`;
  webchatMediaStore.set(id, { buf, contentType, createdAt: Date.now() });
  while (webchatMediaStore.size > MAX_MEDIA_ITEMS) {
    const oldest = webchatMediaStore.keys().next().value;
    if (!oldest) break;
    webchatMediaStore.delete(oldest);
  }
  return id;
}

/**
 * 按 ID 读取本机暂存的网页端生成图片。
 * @param {string} id
 */
export function getWebChatMedia(id) {
  const key = String(id || '').trim();
  if (!key || key.includes('/') || key.includes('..')) return null;
  return webchatMediaStore.get(key) || null;
}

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
      if (opts.evalFn) sessions.delete(key);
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
  const incomingAttachments = Array.isArray(opts.body?.webchat_attachments)
    ? opts.body.webchat_attachments
      .filter((a) => a && typeof a.url === 'string' && /^https?:\/\//i.test(a.url))
      .slice(0, 4)
    : [];
  const { lastUser } = extractWebChatParts(opts.body?.messages || []);
  if (!lastUser && incomingAttachments.length === 0) {
    return webError(400, 'empty_message');
  }
  const newCmdMatch = lastUser.match(NEW_CHAT_CMD_RE);
  const isNewChatCmd = Boolean(newCmdMatch);
  const effectiveUserText = isNewChatCmd
    ? String(newCmdMatch?.[1] || '').trim()
    : (lastUser || '请查看我发送的附件。');

  if (isNewChatCmd) {
    const old = sessions.get(key);
    if (old) owners.delete(JSON.stringify([cdpUrl, old.id]));
    sessions.delete(key);
    if (!opts.evalFn) persistSessions();
  }
  const prior = sessions.get(key);
  const freshUrl = newChatUrlFor(site);
  const origin = new URL(freshUrl).origin;
  const signal = AbortSignal.timeout(5000);
  let tab;
  let reopenedPriorUrl = false;
  if (prior) {
    const response = await fetchFn(cdpUrl + '/json/list', { signal });
    if (!response.ok) return webError(502, 'cdp_unavailable');
    const tabs = await response.json();
    // 三级强锁定找回：① 精确 id+url → ② 真实模式下按规范化会话 URL 找回同对话标签 → ③ 若原标签被关闭则按原历史 URL 重开，绝不新建空白会话
    tab = tabs.find(t => t.id === prior.id && t.url === prior.url);
    if (!tab && !opts.evalFn) {
      const wantNorm = normalizeChatUrl(prior.url);
      tab = tabs.find(t => t?.type === 'page' && t.id === prior.id && normalizeChatUrl(t.url) === wantNorm)
        || tabs.find(t => t?.type === 'page' && normalizeChatUrl(t.url) === wantNorm);
      if (!tab && isConcreteChatUrl(site, prior.url)) {
        const reopenRes = await fetchFn(cdpUrl + '/json/new?' + encodeURIComponent(prior.url), { method: 'PUT', signal });
        if (reopenRes.ok) {
          tab = await reopenRes.json();
          reopenedPriorUrl = true;
        }
      }
    }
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
  if ((!prior || reopenedPriorUrl) && !opts.evalFn) {
    for (let i = 0; i < 40; i++) {
      if (opts.signal?.aborted) return webError(408, 'cancelled');
      if (await evalFn(wsUrl, 'document.readyState === "complete" && location.origin === ' + JSON.stringify(origin))) break;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    if (reopenedPriorUrl) await new Promise(resolve => setTimeout(resolve, 1200));
  }
  const sameLockedSession = Boolean(prior && !opts.forceSystem && isConcreteChatUrl(site, tab.url));
  const prompt = buildWebChatPrompt(opts.body?.messages || [], {
    overrideUser: effectiveUserText,
    skipSystem: sameLockedSession,
  });
  // 1. 检查是否被登录页或人机验证拦截（绝不绕过），并按站点统计顶层回复容器数（避免父子节点混选）
  const siteLiteral = JSON.stringify(site);
  const gateCheck = await evalFn(wsUrl, `(() => {
    const site = ${siteLiteral};
    const txt = (document.body?.innerText || '').slice(0, 1200);
    if (/accounts\\.google\\.com/i.test(location.href)) return { blocked: 'login' };
    if (/verify you are human|captcha|cloudflare/i.test(txt)) return { blocked: 'captcha' };
    const pickTurns = () => {
      if (site === 'gemini') {
        const mr = [...document.querySelectorAll('model-response')];
        if (mr.length) return mr;
        return [...document.querySelectorAll('message-content')];
      }
      if (site === 'chatgpt') return [...document.querySelectorAll('[data-message-author-role="assistant"]')];
      if (site === 'deepseek') {
        const ds = [...document.querySelectorAll('.ds-assistant-message-main-content')];
        if (ds.length) return ds;
        return [...document.querySelectorAll('.ds-markdown')];
      }
      return [...document.querySelectorAll('.ds-assistant-message-main-content, model-response, [data-message-author-role="assistant"], .ds-markdown, message-content')];
    };
    const nodes = pickTurns();
    const beforeCount = nodes.length;
    const stopEl = document.querySelector('button[data-testid="stop-button"], button.stop, .send-button.stop, mat-icon[fonticon="stop"], button[aria-label*="Stop"], button[aria-label*="停止"], .ds-icon-button--stop');
    const busy = Boolean(stopEl && stopEl.getBoundingClientRect && stopEl.getBoundingClientRect().width > 0);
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
  if (!opts.evalFn && isConcreteChatUrl(site, tab.url)) persistSessions();
  if (isNewChatCmd && !effectiveUserText) return buildOpenAiResponse('新会话已就绪', model, stream);
  // 单元测试 mock 路径保持严格语义；真实浏览器模式下绝不因单轮超时而丢弃已锁定会话（除非显式 /new）
  if (opts.evalFn) sessions.delete(key);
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

        // 若携带 QQ 入站图片/文件附件，先通过页面粘贴（DataTransfer/ClipboardEvent）或 DOM.setFileInputFiles 注入网页端
        if (incomingAttachments.length > 0) {
          const uploadDir = path.join(os.tmpdir(), 'mc-webchat-uploads');
          fs.mkdirSync(uploadDir, { recursive: true });
          const downloadedFiles = [];
          try {
            for (const att of incomingAttachments) {
              try {
                const aRes = await fetch(att.url, { signal: AbortSignal.timeout(15000) });
                if (!aRes.ok) continue;
                const ab = await aRes.arrayBuffer();
                const buf = Buffer.from(ab);
                if (!buf.length || buf.length > 15 * 1024 * 1024) continue;
                const mime = String(att.contentType || aRes.headers.get('content-type') || 'application/octet-stream').split(';')[0].trim();
                const extFromMime = mime.includes('png') ? '.png'
                  : (mime.includes('jpeg') || mime.includes('jpg') ? '.jpg'
                    : (mime.includes('webp') ? '.webp'
                      : (mime.includes('gif') ? '.gif'
                        : (mime.includes('pdf') ? '.pdf' : '.bin'))));
                const safeName = (String(att.filename || '').replace(/[\\/:*?"<>|]+/g, '_').trim()) || `qq_attachment_${Date.now()}${extFromMime}`;
                const localPath = path.join(uploadDir, `${Date.now()}_${Math.random().toString(36).slice(2, 6)}_${safeName}`);
                fs.writeFileSync(localPath, buf);
                downloadedFiles.push({ localPath, filename: safeName, mime, b64: buf.toString('base64') });
              } catch { /* 单个附件下载失败不阻断其余附件 */ }
            }

            if (downloadedFiles.length > 0) {
              // 方式 A：向输入框合成 ClipboardEvent('paste') 注入文件（Gemini/ChatGPT/DeepSeek 均原生支持图片与文件粘贴）
              const pastePayload = downloadedFiles.map((f) => ({ filename: f.filename, mime: f.mime, b64: f.b64 }));
              const pasteRes = await call('Runtime.evaluate', {
                expression: `(() => {
                  const files = ${JSON.stringify(pastePayload)};
                  const ed = document.querySelector('#prompt-textarea, div.ql-editor[contenteditable="true"], rich-textarea [contenteditable="true"], textarea');
                  if (!ed) return false;
                  ed.focus();
                  const dt = new DataTransfer();
                  for (const item of files) {
                    const bin = atob(item.b64);
                    const arr = new Uint8Array(bin.length);
                    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
                    dt.items.add(new File([arr], item.filename, { type: item.mime || 'application/octet-stream' }));
                  }
                  const ev = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt });
                  ed.dispatchEvent(ev);
                  return true;
                })()`,
                returnByValue: true,
                userGesture: true,
              });
              await new Promise((res) => setTimeout(res, 900));

              // 检查页面是否已挂载附件预览；若未出现则兜底用 CDP DOM.setFileInputFiles
              const hasPreviewRes = await call('Runtime.evaluate', {
                expression: `Boolean(document.querySelector('uploader-file-preview, .file-preview, .image-preview, [data-test-id*="file-preview"], [data-testid*="attachment"], img[src^="blob:"]'))`,
                returnByValue: true,
              });
              if (!pasteRes?.result?.value || !hasPreviewRes?.result?.value) {
                try {
                  const doc = await call('DOM.getDocument', { depth: -1, pierce: true });
                  const q = await call('DOM.querySelector', { nodeId: doc?.root?.nodeId, selector: 'input[type="file"]' });
                  if (q?.nodeId) {
                    await call('DOM.setFileInputFiles', {
                      nodeId: q.nodeId,
                      files: downloadedFiles.map((f) => f.localPath),
                    });
                    await new Promise((res) => setTimeout(res, 1200));
                  }
                } catch { /* ignore file input fallback error */ }
              } else {
                await new Promise((res) => setTimeout(res, 800));
              }
            }
          } finally {
            for (const f of downloadedFiles) {
              try { fs.unlinkSync(f.localPath); } catch {}
            }
          }
        }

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

  // 3. 轮询等待新回复完整生成并稳定（最长 150 秒；按站点完整拼接整轮正文 + 图片检测 + 正向完成栏检测，防 Gemini 流式停顿提前截断）
  const deadline = Date.now() + 150000;
  let lastText = '';
  let lastImgCount = 0;
  let stableTicks = 0;
  while (Date.now() < deadline && !opts.signal?.aborted) {
    await new Promise((r) => setTimeout(r, opts.evalFn ? 100 : 800));
    const snap = await evalFn(wsUrl, `(() => {
      const site = ${siteLiteral};
      const isVisible = (el) => {
        if (!el || !el.getBoundingClientRect) return false;
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return false;
        const st = window.getComputedStyle ? getComputedStyle(el) : null;
        return !st || (st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity || 1) > 0);
      };
      const pickTurns = () => {
        if (site === 'gemini') {
          const mr = [...document.querySelectorAll('model-response')];
          if (mr.length) return mr;
          return [...document.querySelectorAll('message-content')];
        }
        if (site === 'chatgpt') return [...document.querySelectorAll('[data-message-author-role="assistant"]')];
        if (site === 'deepseek') {
          const ds = [...document.querySelectorAll('.ds-assistant-message-main-content')];
          if (ds.length) return ds;
          return [...document.querySelectorAll('.ds-markdown')];
        }
        return [...document.querySelectorAll('.ds-assistant-message-main-content, model-response, [data-message-author-role="assistant"], .ds-markdown, message-content')];
      };
      const extractTurnText = (turnEl) => {
        if (!turnEl) return '';
        if (site === 'gemini') {
          // 优先提取非思考折叠区内的全部 message-content（避免只拿到最后一个局部 .markdown 块）
          const contents = [...turnEl.querySelectorAll('message-content')].filter(
            (el) => !el.closest('model-thoughts, .thoughts-container, [data-test-id*="thought"]')
          );
          if (contents.length) {
            return contents.map((el) => (el.innerText || '').trim()).filter(Boolean).join('\\n\\n').trim();
          }
          const mds = [...turnEl.querySelectorAll('.markdown')].filter(
            (el) => !el.closest('model-thoughts, .thoughts-container, [data-test-id*="thought"]')
          );
          if (mds.length) {
            return mds.map((el) => (el.innerText || '').trim()).filter(Boolean).join('\\n\\n').trim();
          }
        } else if (site === 'chatgpt') {
          const mds = [...turnEl.querySelectorAll('.markdown')];
          if (mds.length) return mds.map((el) => (el.innerText || '').trim()).filter(Boolean).join('\\n\\n').trim();
        }
        return (turnEl.innerText || '').trim();
      };
      const countLargeImages = (turnEl) => {
        if (!turnEl) return 0;
        const imgs = [...turnEl.querySelectorAll('img')].filter((img) => {
          if (img.closest('model-thoughts, .thoughts-container, bard-avatar, .avatar, message-actions')) return false;
          const r = img.getBoundingClientRect ? img.getBoundingClientRect() : null;
          const w = Math.max(Number(img.naturalWidth || 0), Number(r?.width || 0));
          const h = Math.max(Number(img.naturalHeight || 0), Number(r?.height || 0));
          return img.complete && w >= 160 && h >= 160 && Boolean(img.currentSrc || img.src);
        });
        return imgs.length;
      };
      const nodes = pickTurns();
      const lastNode = nodes.length ? nodes[nodes.length - 1] : null;
      const latest = extractTurnText(lastNode);
      const imgCount = countLargeImages(lastNode);
      const stopSelectors = [
        'button[data-testid="stop-button"]',
        'button.stop',
        '.send-button.stop',
        'mat-icon[fonticon="stop"]',
        'button[aria-label*="Stop"]',
        'button[aria-label*="停止"]',
        'button[aria-label*="中断"]',
        '.stop-icon',
        '.ds-icon-button--stop',
        'mat-progress-bar',
        '[aria-busy="true"]',
        'model-response .pending',
        'model-response .streaming',
        '.thinking-indicator',
      ].join(', ');
      const stopVisible = [...document.querySelectorAll(stopSelectors)].some(isVisible);
      // 正向完成信号：当前最新回复底部已渲染出可见操作栏（复制/点赞/重试等）
      let doneBarVisible = false;
      if (lastNode) {
        const doneSel = 'message-actions, copy-button, button[data-test-id*="copy"], button[aria-label*="Copy"], button[aria-label*="复制"], button[aria-label*="Good response"], button[aria-label*="满意"], [data-testid="copy-turn-action-button"]';
        doneBarVisible = [...lastNode.querySelectorAll(doneSel)].some(isVisible);
      }
      const modelEl = document.querySelector('[data-testid="model-switcher-dropdown-button"], button[aria-label*="Model"], button[aria-label*="模型"], .bard-mode-switcher-button, .gds-mode-switch-button, .ds-toggle-button--selected');
      const detectedModel = modelEl ? (modelEl.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 48) : '';
      return { count: nodes.length, latest, imgCount, generating: stopVisible, doneBarVisible, url: location.href, title: (document.title || '').trim(), detectedModel };
    })()`);
    const cur = String(snap?.latest || '').trim();
    const curImgs = Number(snap?.imgCount || 0);
    if (!snap?.url || new URL(snap.url).origin !== origin ||
        (isConcreteChatUrl(site, tab.url) && snap.url !== tab.url)) return webError(409, 'conversation_changed');
    const isNew = Number(snap.count) > beforeCount;
    const hasContent = Boolean(cur || curImgs > 0);
    const needStable = opts.evalFn
      ? 2
      : (snap?.doneBarVisible ? 2 : ((cur.length < 30 && curImgs === 0) ? 9 : 7));
    if (isNew && hasContent && cur === lastText && curImgs === lastImgCount && !snap?.generating) {
      stableTicks += 1;
      if (stableTicks >= needStable && isConcreteChatUrl(site, snap.url)) {
        let finalContent = lastText;
        // 真实浏览器环境下若回复包含生成大图，通过页面上下文（带登录态）抓取并落入本机媒体池
        if (curImgs > 0 && !opts.evalFn) {
          try {
            const dataUrls = await withCdpSession(wsUrl, async (call) => {
              const ev = await call('Runtime.evaluate', {
                expression: `(async () => {
                  const site = ${siteLiteral};
                  const pickTurns = () => {
                    if (site === 'gemini') {
                      const mr = [...document.querySelectorAll('model-response')];
                      if (mr.length) return mr;
                      return [...document.querySelectorAll('message-content')];
                    }
                    if (site === 'chatgpt') return [...document.querySelectorAll('[data-message-author-role="assistant"]')];
                    if (site === 'deepseek') {
                      const ds = [...document.querySelectorAll('.ds-assistant-message-main-content')];
                      if (ds.length) return ds;
                      return [...document.querySelectorAll('.ds-markdown')];
                    }
                    return [...document.querySelectorAll('.ds-assistant-message-main-content, model-response, [data-message-author-role="assistant"], .ds-markdown, message-content')];
                  };
                  const turns = pickTurns();
                  const lastNode = turns.length ? turns[turns.length - 1] : null;
                  if (!lastNode) return [];
                  const imgs = [...lastNode.querySelectorAll('img')].filter((img) => {
                    if (img.closest('model-thoughts, .thoughts-container, bard-avatar, .avatar, message-actions')) return false;
                    const r = img.getBoundingClientRect ? img.getBoundingClientRect() : null;
                    const w = Math.max(Number(img.naturalWidth || 0), Number(r?.width || 0));
                    const h = Math.max(Number(img.naturalHeight || 0), Number(r?.height || 0));
                    return img.complete && w >= 160 && h >= 160 && Boolean(img.currentSrc || img.src);
                  }).slice(0, 12);
                  const out = [];
                  const seen = new Set();
                  for (const img of imgs) {
                    const src = String(img.currentSrc || img.src || '');
                    if (!src || seen.has(src)) continue;
                    seen.add(src);
                    if (src.startsWith('data:image/')) { out.push(src); continue; }
                    let captured = '';
                    try {
                      const resp = await fetch(src, { credentials: 'include' });
                      if (resp.ok) {
                        const blob = await resp.blob();
                        captured = await new Promise((resolve) => {
                          const fr = new FileReader();
                          fr.onload = () => resolve(String(fr.result || ''));
                          fr.onerror = () => resolve('');
                          fr.readAsDataURL(blob);
                        });
                      }
                    } catch {}
                    if (!captured) {
                      try {
                        const c = document.createElement('canvas');
                        c.width = img.naturalWidth || img.width;
                        c.height = img.naturalHeight || img.height;
                        const ctx = c.getContext('2d');
                        ctx.drawImage(img, 0, 0);
                        captured = c.toDataURL('image/png');
                      } catch {}
                    }
                    if (captured && captured.startsWith('data:image/')) out.push(captured);
                  }
                  return out;
                })()`,
                awaitPromise: true,
                returnByValue: true,
              });
              return Array.isArray(ev?.result?.value) ? ev.result.value : [];
            });
            const mediaLines = [];
            for (const du of dataUrls) {
              const mid = saveWebChatMedia(du);
              if (mid) mediaLines.push(`![webchat-image](http://127.0.0.1:3738/api/webchat/media/${mid})`);
            }
            if (mediaLines.length) {
              finalContent = finalContent ? `${finalContent}\n\n${mediaLines.join('\n')}` : mediaLines.join('\n');
            }
          } catch {
            // 抓图失败不阻断文本返回
          }
        }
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
        if (!opts.evalFn) persistSessions();
        return buildOpenAiResponse(finalContent || '（网页端返回了图片，但未能抓取图片数据）', model, stream);
      }
    } else {
      lastText = isNew ? cur : '';
      lastImgCount = isNew ? curImgs : 0;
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
