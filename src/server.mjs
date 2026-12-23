// modelhub/src/server.mjs —— 多端兼容本地模型 API 网关 + 管理台服务端

import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { DEFAULT_HOST, DEFAULT_PORT } from './defaults.mjs';
import { getVaultStatus, hashPassword, verifyPassword } from './vault.mjs';
import {
  deleteAlias,
  deleteProvider,
  ensureDataDir,
  loadAliases,
  loadProviders,
  loadSettings,
  publicProvider,
  publicSettings,
  sanitizeId,
  updateSettings,
  upsertAlias,
  upsertProvider,
} from './store.mjs';
import { buildCatalog, buildOpenAiModelsList, resolveRoute } from './router.mjs';
import { checkLocalAuth, detectRequestContext, handleChatCompletions, handleEmbeddings } from './proxy.mjs';
import { getGovernorStats } from './governor-bridge.mjs';
import { handleAnthropicCountTokens, handleAnthropicMessages } from './anthropic.mjs';
import { listAgyModels, loadAgySessions, upsertSlotRecord } from './agy-upstream.mjs';
import { getWebChatMedia, listWebChatSessions, refreshWebChatSessions } from './webchat-upstream.mjs';
import { previewPrivacyMask } from './privacy.mjs';
import { probeChatEndpoint, probeProvider } from './probe.mjs';
import { appendLedger, clearLedger, queryLedger } from './ledger.mjs';
import { applyDshImport, defaultDshDir, scanDshConfig } from './dsh-importer.mjs';
import {
  buildBindingsView,
  deleteClient,
  deleteSession,
  deleteWorkspace,
  discoverLocalContexts,
  loadBindings,
  pullClientModelsToBindings,
  resolveEffectiveBinding,
  upsertClient,
  upsertSession,
  upsertWorkspace,
} from './bindings.mjs';
import {
  applyDshSessionsSync,
  getDshSyncStatus,
  registerModelHubInDsh,
} from './dsh-sync.mjs';
import {
  getQqBridgeStatus,
  restoreQqBridge,
  takeoverQqBridge,
} from './qq-bridge-sync.mjs';
import {
  disableBootAutostart,
  enableBootAutostart,
  getAllStartupStatus,
  installBridgeCompanion,
  installCompanionShell,
  uninstallBridgeCompanion,
  uninstallCompanionShell,
} from './autostart.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..');
const UI_DIR = resolve(REPO_ROOT, 'ui');
const PKG_VERSION = (() => {
  try {
    return JSON.parse(readFileSync(resolve(REPO_ROOT, 'package.json'), 'utf8')).version || '0.1.0';
  } catch {
    return '0.1.0';
  }
})();

const MAX_BODY_BYTES = 16 * 1024 * 1024; // 16MB，支持长上下文与图片 base64

function isLoopbackHost(host) {
  const h = String(host ?? '').trim().toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1';
}

function isAllowedHostHeader(hostHeader) {
  const raw = String(hostHeader ?? '').trim().toLowerCase();
  if (!raw) return true;
  // 匹配 127.0.0.1[:port], localhost[:port], [::1][:port]
  if (/^127\.0\.0\.1(:\d+)?$/.test(raw)) return true;
  if (/^localhost(:\d+)?$/.test(raw)) return true;
  if (/^\[::1\](:\d+)?$/.test(raw)) return true;
  return false;
}

function parseCookies(req) {
  const raw = String(req.headers?.cookie ?? '');
  const out = {};
  if (!raw) return out;
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

const ADMIN_COOKIE_NAME = 'mh_admin_sid';

function corsHeadersFor(req, settings) {
  const origin = String(req.headers?.origin ?? '').trim();
  if (!origin) return {};
  const allowed = Array.isArray(settings?.corsOrigins) ? settings.corsOrigins : [];
  const isLocalOrigin = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(origin);
  if (isLocalOrigin || allowed.includes(origin) || allowed.includes('*')) {
    return {
      'access-control-allow-origin': origin,
      'access-control-allow-methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'access-control-allow-headers': 'Content-Type, Authorization, X-API-Key, anthropic-version, anthropic-beta, X-ModelHub-Source, X-Client-Source, X-ModelHub-Workspace, X-ModelHub-Session, X-ModelHub-Bypass-Binding, X-ModelHub-Privacy-Mask',
      'access-control-expose-headers': 'X-ModelHub-Request-Id, X-ModelHub-Provider, X-ModelHub-Model, X-ModelHub-Fallback, X-ModelHub-Binding, X-ModelHub-Effective-Model, X-ModelHub-Privacy-Masked, X-ModelHub-Protocol-Bridge',
      vary: 'Origin',
    };
  }
  return {};
}

function sendJson(res, status, obj, extraHeaders = {}) {
  const body = `${JSON.stringify(obj)}\n`;
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      throw Object.assign(new Error('请求体超过 16MB 上限'), { statusCode: 413 });
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw Object.assign(new Error('请求体不是合法的 JSON'), { statusCode: 400 });
  }
}

function serveStaticUi(res, fileName, contentType) {
  const fp = join(UI_DIR, fileName);
  if (!existsSync(fp)) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('UI 资源未找到');
    return;
  }
  const content = readFileSync(fp);
  res.writeHead(200, {
    'content-type': contentType,
    'cache-control': 'no-cache',
  });
  res.end(content);
}

/**
 * 创建 ModelHub HTTP Server 实例（可被 CLI 或自动化测试直接调用）。
 */
export function createModelHubServer(opts = {}) {
  const host = String(opts.host ?? DEFAULT_HOST).trim() || DEFAULT_HOST;
  const port = Number.isFinite(Number(opts.port)) ? Number(opts.port) : DEFAULT_PORT;
  const allowNonLocal = Boolean(opts.allowNonLocal);
  if (!allowNonLocal && !isLoopbackHost(host)) {
    throw new Error(`出于安全限制，ModelHub 默认只允许绑定本机地址（127.0.0.1 / localhost），收到: ${host}`);
  }
  const dataDir = resolve(opts.dataDir ?? join(REPO_ROOT, 'data'));
  ensureDataDir(dataDir);
  // 首次启动即初始化骨架文件，方便用户查看与备份
  loadProviders(dataDir);
  loadAliases(dataDir);
  loadSettings(dataDir);
  loadBindings(dataDir);

  const startedAt = Date.now();
  const inFlight = new Map(); // id -> { endpoint, source, model, stream, startedAt }
  let inFlightSeq = 0;
  let draining = false;
  let drainWaiters = [];

  // 本地管理台登录会话与防爆破计数器
  const adminSessions = new Map(); // sid -> { createdAt, expiresAt }
  let loginFailCount = 0;
  let loginLockedUntil = 0;

  function isAdminAuthenticated(req, settings) {
    if (!settings?.adminAuth?.enabled) return true;
    const cookies = parseCookies(req);
    const sid = cookies[ADMIN_COOKIE_NAME];
    if (!sid) return false;
    const sess = adminSessions.get(sid);
    if (!sess) return false;
    if (Date.now() > sess.expiresAt) {
      adminSessions.delete(sid);
      return false;
    }
    return true;
  }

  function issueAdminCookie(settings, remember = true) {
    const sid = randomBytes(32).toString('hex');
    const ttlHours = Number(settings?.adminAuth?.sessionTtlHours) || 168;
    const ttlMs = (remember ? ttlHours : 12) * 3600 * 1000;
    adminSessions.set(sid, { createdAt: Date.now(), expiresAt: Date.now() + ttlMs });
    const maxAgePart = remember ? `; Max-Age=${Math.floor(ttlMs / 1000)}` : '';
    return `${ADMIN_COOKIE_NAME}=${sid}; HttpOnly; SameSite=Strict; Path=/${maxAgePart}`;
  }

  function clearAdminCookie() {
    return `${ADMIN_COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`;
  }

  function notifyIfDrained() {
    if (inFlight.size === 0 && drainWaiters.length) {
      const list = drainWaiters;
      drainWaiters = [];
      for (const fn of list) fn();
    }
  }

  function snapshotInFlight() {
    const now = Date.now();
    return [...inFlight.entries()].map(([id, info]) => ({
      id,
      endpoint: info.endpoint,
      source: info.source,
      workspace: info.workspace || '',
      session: info.session || '',
      sessionTitle: info.sessionTitle || '',
      model: info.model,
      stream: info.stream,
      elapsedMs: now - info.startedAt,
    }));
  }

  function lookupSessionTitle(clientId, sessionKey) {
    if (!sessionKey) return '';
    try {
      const doc = loadBindings(dataDir);
      const hit = doc.sessions.find((s) => (!clientId || s.clientId === clientId) && s.sessionKey === sessionKey)
        || doc.sessions.find((s) => s.sessionKey === sessionKey);
      return hit?.title || '';
    } catch {
      return '';
    }
  }

  function waitUntilIdle(timeoutMs = 120000) {
    if (inFlight.size === 0) return Promise.resolve(true);
    return new Promise((resolveWait) => {
      const done = () => {
        clearTimeout(timer);
        resolveWait(inFlight.size === 0);
      };
      const timer = setTimeout(() => {
        drainWaiters = drainWaiters.filter((f) => f !== done);
        resolveWait(inFlight.size === 0);
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      drainWaiters.push(done);
    });
  }

  const server = createServer(async (req, res) => {
    const settings = loadSettings(dataDir);
    const corsHeaders = corsHeadersFor(req, settings);

    // Host 头校验：防御 DNS Rebinding 攻击
    if (!allowNonLocal && !isAllowedHostHeader(req.headers?.host)) {
      return sendJson(res, 403, { ok: false, error: '非法 Host 头：ModelHub 仅接受本机回环地址访问' });
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204, corsHeaders);
      res.end();
      return;
    }

    const urlObj = new URL(req.url || '/', `http://${host}:${port}`);
    const pathname = urlObj.pathname;
    const method = (req.method || 'GET').toUpperCase();

    try {
      // ================== 静态可视化管理界面 ==================
      if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        return serveStaticUi(res, 'index.html', 'text/html; charset=utf-8');
      }
      if (method === 'GET' && pathname === '/style.css') {
        return serveStaticUi(res, 'style.css', 'text/css; charset=utf-8');
      }
      if (method === 'GET' && pathname === '/app.js') {
        return serveStaticUi(res, 'app.js', 'application/javascript; charset=utf-8');
      }

      // ================== 本地管理台登录认证 (/api/auth/*) ==================
      if (pathname === '/api/auth/status' && method === 'GET') {
        const enabled = Boolean(settings.adminAuth?.enabled);
        return sendJson(res, 200, {
          ok: true,
          enabled,
          authenticated: isAdminAuthenticated(req, settings),
          sessionTtlHours: settings.adminAuth?.sessionTtlHours ?? 168,
          vault: getVaultStatus(dataDir),
        }, corsHeaders);
      }

      if (pathname === '/api/auth/login' && method === 'POST') {
        if (!settings.adminAuth?.enabled) {
          return sendJson(res, 200, { ok: true, enabled: false, authenticated: true }, corsHeaders);
        }
        if (Date.now() < loginLockedUntil) {
          const waitSec = Math.ceil((loginLockedUntil - Date.now()) / 1000);
          return sendJson(res, 429, { ok: false, error: `密码连续错误次数过多，请 ${waitSec} 秒后再试` }, corsHeaders);
        }
        const body = await readJsonBody(req);
        const ok = verifyPassword(body?.password, settings.adminAuth.passwordHash);
        if (!ok) {
          loginFailCount += 1;
          if (loginFailCount >= 5) {
            loginLockedUntil = Date.now() + 30_000;
            loginFailCount = 0;
          }
          return sendJson(res, 401, { ok: false, error: '主密码不正确' }, corsHeaders);
        }
        loginFailCount = 0;
        loginLockedUntil = 0;
        const cookie = issueAdminCookie(settings, body?.remember !== false);
        return sendJson(res, 200, {
          ok: true,
          enabled: true,
          authenticated: true,
        }, { ...corsHeaders, 'set-cookie': cookie });
      }

      if (pathname === '/api/auth/logout' && method === 'POST') {
        const cookies = parseCookies(req);
        if (cookies[ADMIN_COOKIE_NAME]) adminSessions.delete(cookies[ADMIN_COOKIE_NAME]);
        return sendJson(res, 200, { ok: true, authenticated: false }, { ...corsHeaders, 'set-cookie': clearAdminCookie() });
      }

      if (pathname === '/api/auth/setup' && method === 'POST') {
        if (settings.adminAuth?.enabled) {
          return sendJson(res, 400, { ok: false, error: '已设置本地登录密码，请使用修改密码功能' }, corsHeaders);
        }
        const body = await readJsonBody(req);
        const pwHash = hashPassword(body?.password);
        const ttlHours = Number(body?.sessionTtlHours) || settings.adminAuth?.sessionTtlHours || 168;
        const saved = updateSettings(dataDir, {
          _allowAuthPatch: true,
          adminAuth: { enabled: true, passwordHash: pwHash, sessionTtlHours: ttlHours },
        });
        adminSessions.clear();
        const cookie = issueAdminCookie(saved, true);
        return sendJson(res, 200, {
          ok: true,
          enabled: true,
          authenticated: true,
          settings: publicSettings(saved),
        }, { ...corsHeaders, 'set-cookie': cookie });
      }

      if (pathname === '/api/auth/change-password' && method === 'POST') {
        if (!isAdminAuthenticated(req, settings)) {
          return sendJson(res, 401, { ok: false, authRequired: true, error: '请先登录 ModelHub 本地管理台' }, corsHeaders);
        }
        const body = await readJsonBody(req);
        if (!verifyPassword(body?.currentPassword, settings.adminAuth?.passwordHash)) {
          return sendJson(res, 401, { ok: false, error: '当前密码不正确' }, corsHeaders);
        }
        const pwHash = hashPassword(body?.newPassword);
        const saved = updateSettings(dataDir, {
          _allowAuthPatch: true,
          adminAuth: {
            enabled: true,
            passwordHash: pwHash,
            sessionTtlHours: Number(body?.sessionTtlHours) || settings.adminAuth?.sessionTtlHours || 168,
          },
        });
        adminSessions.clear();
        const cookie = issueAdminCookie(saved, true);
        return sendJson(res, 200, {
          ok: true,
          enabled: true,
          authenticated: true,
          settings: publicSettings(saved),
        }, { ...corsHeaders, 'set-cookie': cookie });
      }

      if (pathname === '/api/auth/disable' && method === 'POST') {
        if (!isAdminAuthenticated(req, settings)) {
          return sendJson(res, 401, { ok: false, authRequired: true, error: '请先登录 ModelHub 本地管理台' }, corsHeaders);
        }
        const body = await readJsonBody(req);
        if (!verifyPassword(body?.currentPassword, settings.adminAuth?.passwordHash)) {
          return sendJson(res, 401, { ok: false, error: '当前密码不正确，无法关闭登录保护' }, corsHeaders);
        }
        const saved = updateSettings(dataDir, {
          _allowAuthPatch: true,
          adminAuth: { enabled: false, passwordHash: '', sessionTtlHours: settings.adminAuth?.sessionTtlHours || 168 },
        });
        adminSessions.clear();
        return sendJson(res, 200, {
          ok: true,
          enabled: false,
          authenticated: true,
          settings: publicSettings(saved),
        }, { ...corsHeaders, 'set-cookie': clearAdminCookie() });
      }

      // ================== 管理接口统一登录门禁（若开启主密码） ==================
      const isPublicLocalApi = (
        (pathname === '/api/health' && method === 'GET')
        || (pathname === '/api/catalog' && method === 'GET')
        || (pathname === '/api/bindings/resolve' && method === 'GET')
      );
      if (pathname.startsWith('/api/') && !isPublicLocalApi && !isAdminAuthenticated(req, settings)) {
        return sendJson(res, 401, {
          ok: false,
          authRequired: true,
          error: '管理台已开启主密码保护，请先登录解锁',
        }, corsHeaders);
      }

      // ================== OpenAI 兼容网关 (/v1/*) ==================
      if (pathname === '/v1/models' && method === 'GET') {
        const auth = checkLocalAuth(req, settings);
        if (!auth.ok) {
          return sendJson(res, 401, { error: { message: auth.error, type: 'authentication_error' } }, corsHeaders);
        }
        const providers = loadProviders(dataDir);
        const aliases = loadAliases(dataDir);
        return sendJson(res, 200, buildOpenAiModelsList(providers, aliases, settings), corsHeaders);
      }

      if (pathname === '/v1/chat/completions' && method === 'POST') {
        if (draining) {
          return sendJson(res, 503, { error: { message: 'ModelHub 正在准备优雅退出，暂不接受新模型请求，请稍后重试', type: 'server_draining' } }, corsHeaders);
        }
        const auth = checkLocalAuth(req, settings);
        if (!auth.ok) {
          return sendJson(res, 401, { error: { message: auth.error, type: 'authentication_error' } }, corsHeaders);
        }
        const body = await readJsonBody(req);
        const providers = loadProviders(dataDir);
        const aliases = loadAliases(dataDir);
        const requestContext = detectRequestContext(req, settings, auth.matchedLabel);
        const trackId = ++inFlightSeq;
        inFlight.set(trackId, {
          endpoint: '/v1/chat/completions',
          source: requestContext.clientId,
          workspace: requestContext.workspaceKey || '',
          session: requestContext.sessionKey || '',
          sessionTitle: lookupSessionTitle(requestContext.clientId, requestContext.sessionKey),
          model: String(body?.model ?? ''),
          stream: Boolean(body?.stream),
          startedAt: Date.now(),
        });
        try {
          return await handleChatCompletions({
            req,
            res,
            body,
            dataDir,
            providers,
            aliases,
            settings,
            source: requestContext.clientId,
            requestContext,
            corsHeaders,
          });
        } finally {
          inFlight.delete(trackId);
          notifyIfDrained();
        }
      }

      if (pathname === '/v1/embeddings' && method === 'POST') {
        if (draining) {
          return sendJson(res, 503, { error: { message: 'ModelHub 正在准备优雅退出，暂不接受新模型请求，请稍后重试', type: 'server_draining' } }, corsHeaders);
        }
        const auth = checkLocalAuth(req, settings);
        if (!auth.ok) {
          return sendJson(res, 401, { error: { message: auth.error, type: 'authentication_error' } }, corsHeaders);
        }
        const body = await readJsonBody(req);
        const providers = loadProviders(dataDir);
        const aliases = loadAliases(dataDir);
        const requestContext = detectRequestContext(req, settings, auth.matchedLabel);
        const trackId = ++inFlightSeq;
        inFlight.set(trackId, {
          endpoint: '/v1/embeddings',
          source: requestContext.clientId,
          workspace: requestContext.workspaceKey || '',
          session: requestContext.sessionKey || '',
          sessionTitle: lookupSessionTitle(requestContext.clientId, requestContext.sessionKey),
          model: String(body?.model ?? ''),
          stream: false,
          startedAt: Date.now(),
        });
        try {
          return await handleEmbeddings({
            req,
            res,
            body,
            dataDir,
            providers,
            aliases,
            settings,
            source: requestContext.clientId,
            corsHeaders,
          });
        } finally {
          inFlight.delete(trackId);
          notifyIfDrained();
        }
      }

      // ================== Anthropic Messages 兼容网关 (/v1/messages) ==================
      if (pathname === '/v1/messages/count_tokens' && method === 'POST') {
        const auth = checkLocalAuth(req, settings);
        if (!auth.ok) {
          return sendJson(res, 401, { type: 'error', error: { type: 'authentication_error', message: auth.error } }, corsHeaders);
        }
        const body = await readJsonBody(req);
        return handleAnthropicCountTokens(res, body, corsHeaders);
      }

      if (pathname === '/v1/messages' && method === 'POST') {
        if (draining) {
          return sendJson(res, 503, {
            type: 'error',
            error: { type: 'overloaded_error', message: 'ModelHub 正在准备优雅退出，暂不接受新模型请求，请稍后重试' },
          }, corsHeaders);
        }
        const auth = checkLocalAuth(req, settings);
        if (!auth.ok) {
          return sendJson(res, 401, {
            type: 'error',
            error: { type: 'authentication_error', message: auth.error },
          }, corsHeaders);
        }
        const body = await readJsonBody(req);
        const providers = loadProviders(dataDir);
        const aliases = loadAliases(dataDir);
        const requestContext = detectRequestContext(req, settings, auth.matchedLabel);
        const trackId = ++inFlightSeq;
        inFlight.set(trackId, {
          endpoint: '/v1/messages',
          source: requestContext.clientId,
          workspace: requestContext.workspaceKey || '',
          session: requestContext.sessionKey || '',
          sessionTitle: lookupSessionTitle(requestContext.clientId, requestContext.sessionKey),
          model: String(body?.model ?? ''),
          stream: Boolean(body?.stream),
          startedAt: Date.now(),
        });
        try {
          return await handleAnthropicMessages({
            req,
            res,
            body,
            dataDir,
            providers,
            aliases,
            settings,
            source: requestContext.clientId,
            requestContext,
            corsHeaders,
          });
        } finally {
          inFlight.delete(trackId);
          notifyIfDrained();
        }
      }

      // ================== 本地管理 API (/api/*) ==================
      if (pathname === '/api/health' && method === 'GET') {
        const addr = server.address();
        const actualPort = typeof addr === 'object' && addr ? addr.port : port;
        const activeList = snapshotInFlight();
        return sendJson(res, 200, {
          ok: true,
          service: 'modelhub',
          version: PKG_VERSION,
          host,
          port: actualPort,
          gatewayUrl: `http://${host}:${actualPort}/v1`,
          uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
          dataDir,
          inFlightCount: activeList.length,
          inFlight: activeList,
          draining,
        }, corsHeaders);
      }

      if (pathname === '/api/governor/stats' && method === 'GET') {
        return sendJson(res, 200, {
          ok: true,
          ...getGovernorStats(process.env),
        }, corsHeaders);
      }

      // 安全退出接口：默认检查是否有在途模型请求，繁忙时返回 409 绝不打断正在运行的任务
      if (pathname === '/api/admin/shutdown' && method === 'POST') {
        const body = await readJsonBody(req);
        const mode = String(body?.mode || 'check'); // 'check' | 'drain' | 'force'
        const activeList = snapshotInFlight();
        if (activeList.length > 0 && mode === 'check') {
          return sendJson(res, 409, {
            ok: false,
            busy: true,
            inFlightCount: activeList.length,
            inFlight: activeList,
            error: `当前仍有 ${activeList.length} 个进行中的模型请求，拒绝打断退出`,
          }, corsHeaders);
        }
        draining = true;
        sendJson(res, 200, {
          ok: true,
          mode,
          draining: true,
          inFlightCount: activeList.length,
          message: activeList.length > 0
            ? `已进入排空状态，将在 ${activeList.length} 个进行中的请求完成后自动退出`
            : '当前无在途请求，正在优雅退出',
        }, corsHeaders);
        setImmediate(async () => {
          if (mode === 'drain' && inFlight.size > 0) {
            await waitUntilIdle(Number(body?.timeoutMs) || 120000);
          }
          server.close(() => {
            if (typeof opts.onShutdown === 'function') opts.onShutdown();
          });
        });
        return;
      }

      // 安全重启接口：同样严格要求 inFlightCount === 0（繁忙返回 409），空闲后拉起独立子进程接管再优雅退出
      if (pathname === '/api/admin/restart' && method === 'POST') {
        const activeList = snapshotInFlight();
        if (activeList.length > 0) {
          return sendJson(res, 409, {
            ok: false,
            busy: true,
            inFlightCount: activeList.length,
            inFlight: activeList,
            error: `当前仍有 ${activeList.length} 个进行中的模型请求，拒绝打断重启`,
          }, corsHeaders);
        }
        const addr = server.address();
        const actualPort = typeof addr === 'object' && addr ? addr.port : port;
        draining = true;
        sendJson(res, 200, {
          ok: true,
          restarting: true,
          message: '检测通过，正在安全重启 ModelHub 服务...',
        }, corsHeaders);

        setImmediate(() => {
          server.close(() => {
            try {
              const ensureScript = resolve(REPO_ROOT, 'scripts', 'ensure-modelhub.mjs');
              const child = spawn(process.execPath, [ensureScript, '--quiet'], {
                cwd: REPO_ROOT,
                detached: true,
                windowsHide: true,
                stdio: 'ignore',
                env: {
                  ...process.env,
                  MODELHUB_HOST: host,
                  MODELHUB_PORT: String(actualPort),
                  MODELHUB_DATA_DIR: dataDir,
                },
              });
              child.unref();
            } catch {
              // ignore
            }
            if (typeof opts.onShutdown === 'function') opts.onShutdown();
          });
        });
        return;
      }

      if (pathname === '/api/catalog' && method === 'GET') {
        const providers = loadProviders(dataDir);
        const aliases = loadAliases(dataDir);
        const addr = server.address();
        const actualPort = typeof addr === 'object' && addr ? addr.port : port;
        return sendJson(res, 200, {
          ok: true,
          gatewayUrl: `http://${host}:${actualPort}/v1`,
          ...buildCatalog(providers, aliases),
        }, corsHeaders);
      }

      if (pathname === '/api/state' && method === 'GET') {
        const providers = loadProviders(dataDir);
        const aliases = loadAliases(dataDir);
        const addr = server.address();
        const actualPort = typeof addr === 'object' && addr ? addr.port : port;
        const todayLedger = queryLedger(dataDir, { range: 'today', limit: 1 });
        const weekLedger = queryLedger(dataDir, { range: '7d', limit: 1 });
        return sendJson(res, 200, {
          ok: true,
          health: {
            service: 'modelhub',
            version: PKG_VERSION,
            host,
            port: actualPort,
            gatewayUrl: `http://${host}:${actualPort}/v1`,
            anthropicBaseUrl: `http://${host}:${actualPort}`,
            uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
            dataDir,
          },
          vault: getVaultStatus(dataDir),
          providers: providers.map(publicProvider),
          aliases,
          settings: publicSettings(settings),
          catalog: buildCatalog(providers, aliases),
          bindings: buildBindingsView(loadBindings(dataDir)),
          quickStats: {
            today: todayLedger.summary,
            week: weekLedger.summary,
          },
        }, corsHeaders);
      }

      // --- 三级联动模型策略（客户端 → 工作区 → 会话） ---
      if (pathname === '/api/bindings' && method === 'GET') {
        return sendJson(res, 200, {
          ok: true,
          ...buildBindingsView(loadBindings(dataDir)),
        }, corsHeaders);
      }

      if (pathname === '/api/bindings/discover' && method === 'POST') {
        const body = await readJsonBody(req);
        const result = discoverLocalContexts(dataDir, {
          dshDir: body?.dshDir || undefined,
          memorycoreRoot: body?.memorycoreRoot || undefined,
          includeTemp: Boolean(body?.includeTemp),
          maxSessionsPerWorkspace: body?.maxSessionsPerWorkspace,
        });
        return sendJson(res, 200, { ok: true, ...result }, corsHeaders);
      }

      if (pathname === '/api/bindings/resolve' && method === 'GET') {
        const clientId = urlObj.searchParams.get('client') || '';
        const workspaceKey = urlObj.searchParams.get('workspace') || '';
        const sessionKey = urlObj.searchParams.get('session') || '';
        const shouldRegister = urlObj.searchParams.get('register') === '1';
        let doc = loadBindings(dataDir);
        // 若外部客户端（如 qq-bridge）刚新开了会话，且尚未登记在 bindings 中，轻量登记以便立即可见（不覆盖已有绑定）
        if (shouldRegister && clientId && workspaceKey && sessionKey) {
          const exists = doc.sessions.some((s) => s.clientId === clientId && s.sessionKey === sessionKey);
          if (!exists) {
            try {
              upsertSession(dataDir, { clientId, workspaceKey, sessionKey });
              doc = loadBindings(dataDir);
            } catch { /* ignore */ }
          }
        }
        const resolved = resolveEffectiveBinding(doc, {
          clientId,
          workspaceKey,
          sessionKey,
          requestedModel: urlObj.searchParams.get('model') || '',
        });
        return sendJson(res, 200, { ok: true, ...resolved }, corsHeaders);
      }

      if (pathname === '/api/bindings/clients' && method === 'POST') {
        const body = await readJsonBody(req);
        const saved = upsertClient(dataDir, body);
        return sendJson(res, 200, {
          ok: true,
          client: saved,
          bindings: buildBindingsView(loadBindings(dataDir)),
        }, corsHeaders);
      }

      const clientDelMatch = pathname.match(/^\/api\/bindings\/clients\/([^/]+)$/);
      if (clientDelMatch && method === 'DELETE') {
        const id = decodeURIComponent(clientDelMatch[1]);
        const removed = deleteClient(dataDir, id);
        if (!removed) return sendJson(res, 404, { ok: false, error: `未找到客户端: ${id}` }, corsHeaders);
        return sendJson(res, 200, {
          ok: true,
          bindings: buildBindingsView(loadBindings(dataDir)),
        }, corsHeaders);
      }

      if (pathname === '/api/bindings/workspaces' && method === 'POST') {
        const body = await readJsonBody(req);
        const saved = upsertWorkspace(dataDir, body);
        return sendJson(res, 200, {
          ok: true,
          workspace: saved,
          bindings: buildBindingsView(loadBindings(dataDir)),
        }, corsHeaders);
      }

      if (pathname === '/api/bindings/workspaces' && method === 'DELETE') {
        const body = await readJsonBody(req);
        const removed = deleteWorkspace(dataDir, body?.clientId, body?.key);
        if (!removed) return sendJson(res, 404, { ok: false, error: '未找到对应工作区' }, corsHeaders);
        return sendJson(res, 200, {
          ok: true,
          bindings: buildBindingsView(loadBindings(dataDir)),
        }, corsHeaders);
      }

      if (pathname === '/api/bindings/sessions' && method === 'POST') {
        const body = await readJsonBody(req);
        const saved = upsertSession(dataDir, body);
        return sendJson(res, 200, {
          ok: true,
          session: saved,
          bindings: buildBindingsView(loadBindings(dataDir)),
        }, corsHeaders);
      }

      if (pathname === '/api/bindings/sessions' && method === 'DELETE') {
        const body = await readJsonBody(req);
        const removed = deleteSession(dataDir, body?.clientId, body?.workspaceKey, body?.sessionKey);
        if (!removed) return sendJson(res, 404, { ok: false, error: '未找到对应会话' }, corsHeaders);
        return sendJson(res, 200, {
          ok: true,
          bindings: buildBindingsView(loadBindings(dataDir)),
        }, corsHeaders);
      }

      // --- DSH 路线 B 同步接口（只读状态 / 一键注册 modelhub 供应商 / 拉齐模型 / 托管会话） ---
      if (pathname === '/api/dsh/sync/status' && method === 'GET') {
        const status = getDshSyncStatus({ dshDir: urlObj.searchParams.get('dshDir') || undefined });
        return sendJson(res, 200, { ok: true, ...status }, corsHeaders);
      }

      if (pathname === '/api/dsh/sync/register-provider' && method === 'POST') {
        const body = await readJsonBody(req);
        const addr = server.address();
        const actualPort = typeof addr === 'object' && addr ? addr.port : port;
        const result = registerModelHubInDsh({
          dshDir: body?.dshDir || undefined,
          dataDir,
          profiles: Array.isArray(body?.profiles) ? body.profiles : [],
          gatewayUrl: body?.gatewayUrl || `http://${host}:${actualPort}/v1`,
          tokenValue: body?.tokenValue || 'mh-dsh',
        });
        return sendJson(res, 200, {
          ok: true,
          ...result,
          status: getDshSyncStatus({ dshDir: body?.dshDir || undefined }),
        }, corsHeaders);
      }

      if (pathname === '/api/dsh/sync/pull-models' && method === 'POST') {
        const body = await readJsonBody(req);
        const result = pullClientModelsToBindings(dataDir, {
          clientId: body?.clientId || 'dsh',
          workspaceKey: body?.workspaceKey || '',
          onlyEmpty: body?.onlyEmpty !== false,
        });
        return sendJson(res, 200, { ok: true, ...result }, corsHeaders);
      }

      if (pathname === '/api/dsh/sync/apply-sessions' && method === 'POST') {
        const body = await readJsonBody(req);
        const result = applyDshSessionsSync({
          dataDir,
          dshDir: body?.dshDir || undefined,
          workspaceKey: body?.workspaceKey || '',
          sessionKeys: Array.isArray(body?.sessionKeys) ? body.sessionKeys : [],
          mode: body?.mode || 'hub',
          onlyFollowingWorkspace: Boolean(body?.onlyFollowingWorkspace),
        });
        return sendJson(res, 200, { ok: true, ...result }, corsHeaders);
      }

      // --- QQ-Bridge 模型线路托管与一键还原 ---
      if (pathname === '/api/qq-bridge/status' && method === 'GET') {
        const status = getQqBridgeStatus({
          qqBridgeDir: urlObj.searchParams.get('qqBridgeDir') || undefined,
          dshDir: urlObj.searchParams.get('dshDir') || undefined,
          dataDir,
        });
        return sendJson(res, 200, { ok: true, ...status }, corsHeaders);
      }

      if (pathname === '/api/qq-bridge/takeover' && method === 'POST') {
        const body = await readJsonBody(req);
        const addr = server.address();
        const actualPort = typeof addr === 'object' && addr ? addr.port : port;
        const result = takeoverQqBridge({
          qqBridgeDir: body?.qqBridgeDir || undefined,
          dataDir,
          dshDir: body?.dshDir || undefined,
          aliasId: body?.aliasId || 'qq-chat',
          gatewayUrl: body?.gatewayUrl || `http://${host}:${actualPort}/v1`,
          syncDshProvider: body?.syncDshProvider !== false,
        });
        return sendJson(res, 200, { ok: true, ...result }, corsHeaders);
      }

      if (pathname === '/api/qq-bridge/restore' && method === 'POST') {
        const body = await readJsonBody(req);
        const result = restoreQqBridge({
          qqBridgeDir: body?.qqBridgeDir || undefined,
          dataDir,
        });
        return sendJson(res, 200, { ok: true, ...result }, corsHeaders);
      }

      // --- 开机自启与伴随启动管理 ---
      if (pathname === '/api/autostart/status' && method === 'GET') {
        return sendJson(res, 200, { ok: true, ...getAllStartupStatus() }, corsHeaders);
      }

      if (pathname === '/api/autostart/boot' && method === 'POST') {
        const body = await readJsonBody(req);
        if (body?.enabled) enableBootAutostart();
        else disableBootAutostart();
        return sendJson(res, 200, { ok: true, ...getAllStartupStatus() }, corsHeaders);
      }

      if (pathname === '/api/autostart/companion' && method === 'POST') {
        const body = await readJsonBody(req);
        if (body?.enabled) {
          installCompanionShell({ commands: Array.isArray(body?.commands) ? body.commands : undefined });
        } else {
          uninstallCompanionShell();
        }
        return sendJson(res, 200, { ok: true, ...getAllStartupStatus() }, corsHeaders);
      }

      if (pathname === '/api/autostart/bridge' && method === 'POST') {
        const body = await readJsonBody(req);
        if (body?.enabled) installBridgeCompanion();
        else uninstallBridgeCompanion();
        return sendJson(res, 200, { ok: true, ...getAllStartupStatus() }, corsHeaders);
      }

      // --- 供应商管理 ---
      if (pathname === '/api/providers' && method === 'GET') {
        return sendJson(res, 200, {
          ok: true,
          providers: loadProviders(dataDir).map(publicProvider),
        }, corsHeaders);
      }

      if (pathname === '/api/providers' && method === 'POST') {
        const body = await readJsonBody(req);
        const saved = upsertProvider(dataDir, body);
        return sendJson(res, 200, {
          ok: true,
          provider: publicProvider(saved),
          providers: loadProviders(dataDir).map(publicProvider),
        }, corsHeaders);
      }

      // --- 从 DSH 只读扫描并一键导入 ---
      if (pathname === '/api/import/dsh/scan' && method === 'POST') {
        const body = await readJsonBody(req);
        const result = scanDshConfig({
          dshDir: body?.dshDir || defaultDshDir(),
          profile: body?.profile || '__all__',
          dataDir,
        });
        return sendJson(res, 200, { ok: true, ...result }, corsHeaders);
      }

      if (pathname === '/api/import/dsh/apply' && method === 'POST') {
        const body = await readJsonBody(req);
        const result = applyDshImport({
          dshDir: body?.dshDir || defaultDshDir(),
          profile: body?.profile || '__all__',
          dataDir,
          selectedIds: Array.isArray(body?.selectedIds) ? body.selectedIds : [],
          overwriteExisting: body?.overwriteExisting !== false,
          enableImported: body?.enableImported !== false,
        });
        return sendJson(res, 200, {
          ok: true,
          ...result,
          providers: loadProviders(dataDir).map(publicProvider),
        }, corsHeaders);
      }

      if (pathname === '/api/providers/probe-draft' && method === 'POST') {
        const body = await readJsonBody(req);
        const existing = body?.id
          ? loadProviders(dataDir).find((p) => p.id === sanitizeId(body.id))
          : null;
        const draftProvider = {
          id: sanitizeId(body?.id || 'draft'),
          name: String(body?.name || '草稿供应商'),
          baseUrl: String(body?.baseUrl ?? existing?.baseUrl ?? '').trim().replace(/\/+$/, ''),
          apiKey: typeof body?.apiKey === 'string' && body.apiKey.trim()
            ? body.apiKey.trim()
            : (existing?.apiKey || ''),
          extraHeaders: body?.extraHeaders ?? existing?.extraHeaders ?? {},
          models: Array.isArray(body?.models) ? body.models : (existing?.models ?? []),
        };
        if (!draftProvider.baseUrl) {
          return sendJson(res, 400, { ok: false, error: '请先填写 Base URL' }, corsHeaders);
        }
        const result = await probeProvider(draftProvider, {
          mode: body?.mode || 'auto',
          model: body?.model,
          timeoutMs: settings.probeTimeoutMs,
        });
        return sendJson(res, 200, { ok: true, probe: result }, corsHeaders);
      }

      const provProbeMatch = pathname.match(/^\/api\/providers\/([^/]+)\/probe$/);
      if (provProbeMatch && method === 'POST') {
        const id = decodeURIComponent(provProbeMatch[1]);
        const body = await readJsonBody(req);
        const prov = loadProviders(dataDir).find((p) => p.id === sanitizeId(id));
        if (!prov) return sendJson(res, 404, { ok: false, error: `未找到供应商: ${id}` }, corsHeaders);

        const result = await probeProvider(prov, {
          mode: body?.mode || 'auto',
          model: body?.model,
          timeoutMs: settings.probeTimeoutMs,
        });

        let updatedProvider = null;
        if (result.ok && body?.saveModels && Array.isArray(result.models) && result.models.length) {
          const merged = [...new Set([...(prov.models ?? []), ...result.models])];
          updatedProvider = publicProvider(upsertProvider(dataDir, { id: prov.id, baseUrl: prov.baseUrl, models: merged }));
        }
        return sendJson(res, 200, { ok: true, probe: result, provider: updatedProvider }, corsHeaders);
      }

      const provDeleteMatch = pathname.match(/^\/api\/providers\/([^/]+)$/);
      if (provDeleteMatch && method === 'DELETE') {
        const id = decodeURIComponent(provDeleteMatch[1]);
        const removed = deleteProvider(dataDir, id);
        if (!removed) return sendJson(res, 404, { ok: false, error: `未找到供应商: ${id}` }, corsHeaders);
        return sendJson(res, 200, {
          ok: true,
          providers: loadProviders(dataDir).map(publicProvider),
        }, corsHeaders);
      }

      // --- Antigravity CLI (agy-local) 后台模型与会话槽位可视化管理 ---
      if (pathname === '/api/agy/status' && method === 'GET') {
        const providerId = sanitizeId(urlObj.searchParams.get('providerId') || '');
        const forceRefresh = urlObj.searchParams.get('refresh') === '1';
        const slotsOnly = urlObj.searchParams.get('slotsOnly') === '1';
        const sessions = loadAgySessions(dataDir);
        if (slotsOnly) {
          return sendJson(res, 200, {
            ok: true,
            modelsOk: true,
            modelsError: '',
            models: [],
            slots: sessions.slots || {},
          }, corsHeaders);
        }
        const prov = providerId
          ? loadProviders(dataDir).find((p) => p.id === providerId) || null
          : null;
        const modelsRes = await listAgyModels(prov, { forceRefresh });
        return sendJson(res, 200, {
          ok: true,
          modelsOk: modelsRes.ok,
          modelsError: modelsRes.error,
          models: modelsRes.models,
          slots: sessions.slots || {},
        }, corsHeaders);
      }

      if (pathname === '/api/agy/slot' && method === 'POST') {
        const body = await readJsonBody(req);
        const slotKey = String(body?.slot ?? '').trim();
        if (!slotKey || !slotKey.includes('/')) {
          return sendJson(res, 400, { ok: false, error: 'slot 格式应为 <providerId>/<model>' }, corsHeaders);
        }
        const patch = {};
        if (body?.agyModel !== undefined) patch.agyModel = String(body.agyModel ?? '').trim();
        if (body?.cwd !== undefined) patch.cwd = String(body.cwd ?? '').trim();
        if (body?.conversationId !== undefined) {
          patch.conversationId = String(body.conversationId ?? '').trim();
          if (!patch.conversationId) patch.turnCount = 0;
        }
        const record = upsertSlotRecord(dataDir, slotKey, patch);
        const sessions = loadAgySessions(dataDir);
        return sendJson(res, 200, {
          ok: true,
          record,
          slots: sessions.slots || {},
        }, corsHeaders);
      }

      // --- 网页端桥接（webchat://）已锁定会话与浏览器标签摘要 ---
      if (pathname === '/api/webchat/sessions' && method === 'GET') {
        const forceRefresh = urlObj.searchParams.get('refresh') === '1';
        if (forceRefresh) {
          const data = await refreshWebChatSessions();
          return sendJson(res, 200, { ok: true, ...data }, corsHeaders);
        }
        return sendJson(res, 200, { ok: true, sessions: listWebChatSessions(), openTabs: [] }, corsHeaders);
      }

      if (pathname.startsWith('/api/webchat/media/') && method === 'GET') {
        const mediaId = decodeURIComponent(pathname.slice('/api/webchat/media/'.length));
        const media = getWebChatMedia(mediaId);
        if (!media) return sendJson(res, 404, { ok: false, error: 'media_not_found' }, corsHeaders);
        res.writeHead(200, {
          'content-type': media.contentType,
          'content-length': String(media.buf.length),
          'cache-control': 'private, max-age=3600',
          ...corsHeaders,
        });
        res.end(media.buf);
        return;
      }

      // --- 逻辑别名与主备管理 ---
      if (pathname === '/api/aliases' && method === 'GET') {
        return sendJson(res, 200, { ok: true, aliases: loadAliases(dataDir) }, corsHeaders);
      }

      if (pathname === '/api/aliases' && method === 'POST') {
        const body = await readJsonBody(req);
        const saved = upsertAlias(dataDir, body);
        return sendJson(res, 200, {
          ok: true,
          alias: saved,
          aliases: loadAliases(dataDir),
        }, corsHeaders);
      }

      if (pathname === '/api/aliases/resolve' && method === 'POST') {
        const body = await readJsonBody(req);
        const providers = loadProviders(dataDir);
        const aliases = loadAliases(dataDir);
        const route = resolveRoute(body?.model, providers, aliases);
        return sendJson(res, 200, {
          ok: route.ok,
          resolvedVia: route.resolvedVia,
          aliasId: route.aliasId || '',
          error: route.error || '',
          candidates: route.candidates.map((c, idx) => ({
            order: idx + 1,
            role: idx === 0 ? 'primary' : `fallback-${idx}`,
            providerId: c.provider.id,
            providerName: c.provider.name,
            model: c.model,
            hasKey: Boolean(c.provider.apiKey),
          })),
          skipped: route.skipped,
        }, corsHeaders);
      }

      const aliasTestMatch = pathname.match(/^\/api\/aliases\/([^/]+)\/test$/);
      if (aliasTestMatch && method === 'POST') {
        const aliasId = decodeURIComponent(aliasTestMatch[1]);
        const providers = loadProviders(dataDir);
        const aliases = loadAliases(dataDir);
        const route = resolveRoute(aliasId, providers, aliases);
        if (!route.ok) {
          return sendJson(res, 200, { ok: false, error: route.error, attempts: [] }, corsHeaders);
        }

        const attempts = [];
        for (let i = 0; i < route.candidates.length; i += 1) {
          const c = route.candidates[i];
          const r = await probeChatEndpoint(c.provider, c.model, settings.probeTimeoutMs);
          attempts.push({
            order: i + 1,
            providerId: c.provider.id,
            providerName: c.provider.name,
            model: c.model,
            ...r,
          });
          if (r.ok) {
            appendLedger(dataDir, {
              requestId: `mh_test_${Date.now().toString(36)}`,
              endpoint: '/v1/chat/completions',
              source: 'modelhub-ui-test',
              requestedModel: aliasId,
              resolvedVia: route.resolvedVia,
              providerId: c.provider.id,
              providerName: c.provider.name,
              upstreamModel: c.model,
              stream: false,
              ok: true,
              status: r.status || 200,
              latencyMs: r.latencyMs,
              promptTokens: Number(r.usage?.prompt_tokens) || 0,
              completionTokens: Number(r.usage?.completion_tokens) || 0,
              totalTokens: Number(r.usage?.total_tokens) || 0,
              usageSource: r.usage ? 'upstream' : 'none',
              fallbackUsed: i > 0,
              attempts: i + 1,
            });
            return sendJson(res, 200, {
              ok: true,
              aliasId,
              usedProvider: c.provider.id,
              usedModel: c.model,
              fallbackUsed: i > 0,
              latencyMs: r.latencyMs,
              replyPreview: r.replyPreview,
              attempts,
            }, corsHeaders);
          }
          if (settings.enableFailover === false) break;
        }
        return sendJson(res, 200, {
          ok: false,
          aliasId,
          error: attempts[attempts.length - 1]?.error || '全部上游目标均不可用',
          attempts,
        }, corsHeaders);
      }

      const aliasDeleteMatch = pathname.match(/^\/api\/aliases\/([^/]+)$/);
      if (aliasDeleteMatch && method === 'DELETE') {
        const id = decodeURIComponent(aliasDeleteMatch[1]);
        const removed = deleteAlias(dataDir, id);
        if (!removed) return sendJson(res, 404, { ok: false, error: `未找到别名: ${id}` }, corsHeaders);
        return sendJson(res, 200, { ok: true, aliases: loadAliases(dataDir) }, corsHeaders);
      }

      // --- 账本与统计 ---
      if (pathname === '/api/ledger' && method === 'GET') {
        const data = queryLedger(dataDir, {
          range: urlObj.searchParams.get('range') || '7d',
          source: urlObj.searchParams.get('source') || '',
          providerId: urlObj.searchParams.get('providerId') || '',
          model: urlObj.searchParams.get('model') || '',
          status: urlObj.searchParams.get('status') || '',
          limit: urlObj.searchParams.get('limit') || 100,
        });
        return sendJson(res, 200, { ok: true, ...data }, corsHeaders);
      }

      if (pathname === '/api/ledger' && method === 'DELETE') {
        const removed = clearLedger(dataDir);
        return sendJson(res, 200, { ok: true, removedFiles: removed }, corsHeaders);
      }

      if (pathname === '/api/privacy/preview' && method === 'POST') {
        const body = await readJsonBody(req);
        const result = previewPrivacyMask(body?.text ?? '', body?.config ?? settings.privacyMask);
        return sendJson(res, 200, { ok: true, ...result }, corsHeaders);
      }

      // --- 网关设置与本地令牌 ---
      if (pathname === '/api/settings' && method === 'GET') {
        return sendJson(res, 200, { ok: true, settings: publicSettings(settings) }, corsHeaders);
      }

      if (pathname === '/api/settings' && method === 'POST') {
        const body = await readJsonBody(req);
        const saved = updateSettings(dataDir, body);
        return sendJson(res, 200, { ok: true, settings: publicSettings(saved) }, corsHeaders);
      }

      if (pathname === '/api/settings/tokens' && method === 'POST') {
        const body = await readJsonBody(req);
        const label = String(body?.label ?? 'client').trim() || 'client';
        const customToken = String(body?.token ?? '').trim();
        const plainToken = customToken || `mh-${sanitizeId(label) || 'client'}-${randomBytes(12).toString('hex')}`;
        const nextTokens = [...settings.localTokens, { label, token: plainToken }];
        const saved = updateSettings(dataDir, { localTokens: nextTokens });
        return sendJson(res, 200, {
          ok: true,
          created: { label, token: plainToken }, // 仅创建瞬间展示一次明文
          settings: publicSettings(saved),
        }, corsHeaders);
      }

      const tokenDelMatch = pathname.match(/^\/api\/settings\/tokens\/(\d+)$/);
      if (tokenDelMatch && method === 'DELETE') {
        const idx = Number(tokenDelMatch[1]);
        const nextTokens = settings.localTokens.filter((_, i) => i !== idx);
        const saved = updateSettings(dataDir, { localTokens: nextTokens });
        return sendJson(res, 200, { ok: true, settings: publicSettings(saved) }, corsHeaders);
      }

      return sendJson(res, 404, { ok: false, error: `未知路由: ${method} ${pathname}` }, corsHeaders);
    } catch (err) {
      const code = Number.isInteger(err?.statusCode) ? err.statusCode : 500;
      if (!res.headersSent) {
        sendJson(res, code, { ok: false, error: err?.message || String(err) }, corsHeaders);
      }
    }
  });

  return {
    server,
    host,
    port,
    dataDir,
    start() {
      return new Promise((resolvePromise, rejectPromise) => {
        server.once('error', rejectPromise);
        server.listen(port, host, () => {
          server.off('error', rejectPromise);
          const addr = server.address();
          const actualPort = typeof addr === 'object' && addr ? addr.port : port;
          resolvePromise({
            host,
            port: actualPort,
            url: `http://${host}:${actualPort}`,
            gatewayUrl: `http://${host}:${actualPort}/v1`,
            dataDir,
          });
        });
      });
    },
    stop(stopOpts = {}) {
      draining = true;
      const waitMs = Number.isFinite(Number(stopOpts.waitTimeoutMs)) ? Number(stopOpts.waitTimeoutMs) : 60000;
      return (async () => {
        if (inFlight.size > 0 && waitMs > 0) {
          await waitUntilIdle(waitMs);
        }
        await new Promise((resolvePromise) => {
          server.close(() => resolvePromise());
        });
      })();
    },
    getInFlightCount() {
      return inFlight.size;
    },
    getInFlight() {
      return snapshotInFlight();
    },
  };
}
