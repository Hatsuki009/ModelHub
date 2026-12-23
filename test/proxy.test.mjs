import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createModelHubServer } from '../src/server.mjs';
import { saveAliases, saveProviders } from '../src/store.mjs';
import { queryLedger } from '../src/ledger.mjs';

function startMockUpstream(handler) {
  return new Promise((resolvePromise) => {
    const srv = createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? JSON.parse(raw) : {};
      await handler(req, res, body);
    });
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      resolvePromise({
        url: `http://127.0.0.1:${port}/v1`,
        close: () => new Promise((r) => srv.close(r)),
      });
    });
  });
}

function getUnusedPort() {
  return new Promise((resolvePromise) => {
    const srv = createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolvePromise(port));
    });
  });
}

test('安全限制：默认禁止绑定非本机地址', () => {
  assert.throws(() => createModelHubServer({ host: '0.0.0.0', port: 0 }), /仅允许绑定本机|只允许绑定本机/);
});

test('端到端网关测试：非流式 / SSE流式 / 主备切换 / 密钥脱敏 / 本地令牌校验 / Embeddings', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'modelhub-e2e-'));
  let primaryCalls = 0;
  let backupCalls = 0;

  // 主上游：对 model=fail-me 返回 503，其余正常
  const primary = await startMockUpstream(async (req, res, body) => {
    primaryCalls += 1;
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'mock-primary' }, { id: 'mock-embed' }] }));
      return;
    }
    if (req.url === '/v1/embeddings') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        object: 'list',
        data: [{ object: 'embedding', index: 0, embedding: [0.1, 0.2] }],
        model: body.model,
        usage: { prompt_tokens: 12, total_tokens: 12 },
      }));
      return;
    }
    if (body.model === 'fail-me') {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'primary overloaded' } }));
      return;
    }
    if (body.stream) {
      assert.equal(body.stream_options?.include_usage, true);
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      res.write(`data: ${JSON.stringify({ id: 'c1', choices: [{ index: 0, delta: { reasoning_content: '思考中' } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id: 'c1', choices: [{ index: 0, delta: { content: '你好世界' } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id: 'c1', choices: [], usage: { prompt_tokens: 21, completion_tokens: 9, total_tokens: 30 } })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    assert.equal(req.headers.authorization, 'Bearer sk-real-primary-secret-9999');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: 'chatcmpl-1',
      object: 'chat.completion',
      model: body.model,
      choices: [{ index: 0, message: { role: 'assistant', content: 'pong-primary' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }));
  });

  // 备选上游
  const backup = await startMockUpstream(async (req, res, body) => {
    backupCalls += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: 'chatcmpl-backup',
      object: 'chat.completion',
      model: body.model,
      choices: [{ index: 0, message: { role: 'assistant', content: 'pong-backup' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 14, completion_tokens: 6, total_tokens: 20 },
    }));
  });

  const hub = createModelHubServer({ host: '127.0.0.1', port: 0, dataDir: dir });
  const info = await hub.start();

  try {
    saveProviders(dir, [
      {
        id: 'primary-p',
        name: '主供应商',
        baseUrl: primary.url,
        apiKey: 'sk-real-primary-secret-9999',
        enabled: true,
        models: ['mock-primary', 'fail-me', 'mock-embed'],
      },
      {
        id: 'backup-p',
        name: '备用供应商',
        baseUrl: backup.url,
        apiKey: 'sk-real-backup-secret-8888',
        enabled: true,
        models: ['mock-backup'],
      },
    ]);
    saveAliases(dir, [
      {
        id: 'chat-fast',
        name: '快聊',
        enabled: true,
        targets: [
          { providerId: 'primary-p', model: 'mock-primary', enabled: true },
          { providerId: 'backup-p', model: 'mock-backup', enabled: true },
        ],
      },
      {
        id: 'chat-failover',
        name: '主备切换测试',
        enabled: true,
        targets: [
          { providerId: 'primary-p', model: 'fail-me', enabled: true },
          { providerId: 'backup-p', model: 'mock-backup', enabled: true },
        ],
      },
    ]);

    // 1. 验证前端管理接口永不明文回显 API Key
    const stateRes = await fetch(`${info.url}/api/state`);
    const stateText = await stateRes.text();
    assert.equal(stateRes.status, 200);
    assert.equal(stateText.includes('sk-real-primary-secret-9999'), false);
    assert.equal(stateText.includes('sk-real-backup-secret-8888'), false);
    const stateJson = JSON.parse(stateText);
    assert.equal(stateJson.providers[0].hasKey, true);
    assert.match(stateJson.providers[0].apiKeyMasked, /^sk-r…9999$/);

    // 2. 非流式请求 + mh-cursor 来源打标
    const r1 = await fetch(`${info.gatewayUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer mh-cursor',
      },
      body: JSON.stringify({
        model: 'chat-fast',
        messages: [{ role: 'user', content: 'hello' }],
      }),
    });
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get('x-modelhub-provider'), 'primary-p');
    assert.equal(r1.headers.get('x-modelhub-fallback'), 'false');
    const j1 = await r1.json();
    assert.equal(j1.choices[0].message.content, 'pong-primary');

    // 3. SSE 流式请求 + X-ModelHub-Source + 实测 usage 提取
    const r2 = await fetch(`${info.gatewayUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-modelhub-source': 'memorycore-studio',
      },
      body: JSON.stringify({
        model: 'chat-fast',
        stream: true,
        messages: [{ role: 'user', content: 'stream please' }],
      }),
    });
    assert.equal(r2.status, 200);
    const sseText = await r2.text();
    assert.ok(sseText.includes('思考中'));
    assert.ok(sseText.includes('你好世界'));
    assert.ok(sseText.includes('[DONE]'));

    // 4. 主备自动切换（主返回 503 → 自动切 backup-p）
    const r3 = await fetch(`${info.gatewayUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer mh-dsh',
      },
      body: JSON.stringify({
        model: 'chat-failover',
        messages: [{ role: 'user', content: 'test failover' }],
      }),
    });
    assert.equal(r3.status, 200);
    assert.equal(r3.headers.get('x-modelhub-provider'), 'backup-p');
    assert.equal(r3.headers.get('x-modelhub-fallback'), 'true');
    const j3 = await r3.json();
    assert.equal(j3.choices[0].message.content, 'pong-backup');
    assert.equal(backupCalls, 1);

    // 5. Embeddings 透传
    const rEmb = await fetch(`${info.gatewayUrl}/embeddings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer mh-memorycore-embed' },
      body: JSON.stringify({ model: 'mock-embed', input: 'hello world' }),
    });
    assert.equal(rEmb.status, 200);
    const jEmb = await rEmb.json();
    assert.deepEqual(jEmb.data[0].embedding, [0.1, 0.2]);

    // 6. 校验账本记录准确性
    const ledger = queryLedger(dir, { range: 'all', limit: 20 });
    assert.equal(ledger.summary.requests, 4);
    assert.equal(ledger.summary.totalTokens, 15 + 30 + 20 + 12);
    assert.equal(ledger.summary.fallbackRequests, 1);
    const sources = new Set(ledger.bySource.map((s) => s.key));
    assert.ok(sources.has('cursor'));
    assert.ok(sources.has('memorycore-studio'));
    assert.ok(sources.has('dsh'));
    assert.ok(sources.has('memorycore-embed'));

    // 7. 供应商一键测速
    const probeRes = await fetch(`${info.url}/api/providers/primary-p/probe`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'models' }),
    });
    const probeJson = await probeRes.json();
    assert.equal(probeJson.probe.ok, true);
    assert.ok(probeJson.probe.models.includes('mock-primary'));

    // 8. 开启本地令牌强校验
    const tokRes = await fetch(`${info.url}/api/settings/tokens`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ label: 'strict-client' }),
    });
    const tokJson = await tokRes.json();
    assert.ok(tokJson.created.token);

    await fetch(`${info.url}/api/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ requireLocalToken: true }),
    });

    const denied = await fetch(`${info.gatewayUrl}/models`);
    assert.equal(denied.status, 401);

    const allowed = await fetch(`${info.gatewayUrl}/models`, {
      headers: { authorization: `Bearer ${tokJson.created.token}` },
    });
    assert.equal(allowed.status, 200);
    const modelsJson = await allowed.json();
    assert.ok(modelsJson.data.some((m) => m.id === 'chat-fast'));

    assert.ok(primaryCalls >= 4);
  } finally {
    await hub.stop();
    await primary.close();
    await backup.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('安全退出与在途请求检测：有活跃模型请求时返回 409 拒绝打断，完成后允许安全退出', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'modelhub-inflight-'));
  let releaseUpstream;
  const upstreamGate = new Promise((r) => { releaseUpstream = r; });

  const slowUpstream = await startMockUpstream(async (_req, res, body) => {
    await upstreamGate;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: 'chatcmpl-slow',
      object: 'chat.completion',
      model: body.model,
      choices: [{ index: 0, message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
    }));
  });

  const hub = createModelHubServer({ host: '127.0.0.1', port: 0, dataDir: dir });
  const info = await hub.start();

  try {
    saveProviders(dir, [
      { id: 'slow-p', name: '慢上游', baseUrl: slowUpstream.url, apiKey: 'k', enabled: true, models: ['slow-m'] },
    ]);

    // 发起一个正在进行的请求（携带程序/工作区/会话上下文，不 await 结束）
    const pendingReq = fetch(`${info.gatewayUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer mh-dsh',
        'x-modelhub-workspace': 'C:\\Demo\\Workspace',
        'x-modelhub-session': 'session-demo-busy',
      },
      body: JSON.stringify({ model: 'slow-m', messages: [{ role: 'user', content: 'hi' }] }),
    });

    // 等待服务端登记到 inFlight
    for (let i = 0; i < 20; i += 1) {
      const h = await (await fetch(`${info.url}/api/health`)).json();
      if (h.inFlightCount === 1) break;
      await new Promise((r) => setTimeout(r, 20));
    }

    const busyHealth = await (await fetch(`${info.url}/api/health`)).json();
    assert.equal(busyHealth.inFlightCount, 1);
    assert.equal(busyHealth.inFlight[0].source, 'dsh');
    assert.equal(busyHealth.inFlight[0].workspace, 'C:\\Demo\\Workspace');
    assert.equal(busyHealth.inFlight[0].session, 'session-demo-busy');
    assert.equal(busyHealth.inFlight[0].model, 'slow-m');

    // 繁忙时调用 shutdown(check) 或 restart 必须返回 409 拒绝打断
    const sdBusy = await fetch(`${info.url}/api/admin/shutdown`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'check' }),
    });
    assert.equal(sdBusy.status, 409);

    const rsBusy = await fetch(`${info.url}/api/admin/restart`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(rsBusy.status, 409);

    // 放行在途请求，确认完成后 inFlightCount 归零
    releaseUpstream();
    const completed = await pendingReq;
    assert.equal(completed.status, 200);

    const idleHealth = await (await fetch(`${info.url}/api/health`)).json();
    assert.equal(idleHealth.inFlightCount, 0);

    // 空闲后允许安全退出（200）
    const sdIdle = await fetch(`${info.url}/api/admin/shutdown`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'check' }),
    });
    assert.equal(sdIdle.status, 200);
  } finally {
    releaseUpstream();
    await hub.stop({ waitTimeoutMs: 1000 });
    await slowUpstream.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('智能假 400/402 Failover：上游请求体超时与渠道余额不足自动切备链，真参数错不误切', async () => {
  const { shouldFailoverStatus } = await import('../src/proxy.mjs');
  const settings = { enableFailover: true, failoverStatuses: [408, 429, 500, 502, 503, 504] };

  assert.equal(
    shouldFailoverStatus(400, settings, '{"error":{"message":"The request body did not arrive in time."}}'),
    true,
    '上游把接收请求体超时包装成 400 时应触发 Failover',
  );
  assert.equal(
    shouldFailoverStatus(400, settings, 'You have insufficient credits to make this request.'),
    true,
    '上游渠道余额不足返 400 时应触发 Failover',
  );
  assert.equal(shouldFailoverStatus(402, settings, ''), true, 'HTTP 402 欠费应触发 Failover');
  assert.equal(
    shouldFailoverStatus(400, settings, '{"error":{"message":"maximum context length exceeded"}}'),
    false,
    '真上下文超限 400 不应盲目切换',
  );
  assert.equal(
    shouldFailoverStatus(400, settings, '{"error":{"message":"invalid parameter temperature"}}'),
    false,
    '真参数错误 400 不应盲目切换',
  );
  assert.equal(
    shouldFailoverStatus(400, { enableFailover: false }, 'The request body did not arrive in time.'),
    false,
    '关闭 enableFailover 时一律不切',
  );
});

test('上游 ECONNREFUSED 快速失败：5 秒内返回 502，不等待完整 timeout', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'modelhub-fastfail-'));
  const deadPort = await getUnusedPort();
  saveProviders(dir, [
    {
      id: 'dead-p',
      name: '离线本地模型',
      baseUrl: `http://127.0.0.1:${deadPort}/v1`,
      enabled: true,
      timeoutMs: 120000,
      models: ['dead-m'],
    },
  ]);

  const hub = createModelHubServer({ host: '127.0.0.1', port: 0, dataDir: dir });
  const info = await hub.start();

  try {
    const started = Date.now();
    const res = await fetch(`${info.gatewayUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'dead-m',
        messages: [{ role: 'user', content: 'hello' }],
      }),
    });
    const elapsed = Date.now() - started;
    const body = await res.json();

    assert.equal(res.status, 502);
    assert.equal(body.error.type, 'upstream_error');
    assert.ok(elapsed < 5000, `ECONNREFUSED 应快速返回，实际 ${elapsed}ms`);
    const ledger = queryLedger(dir, { range: 'all', limit: 5 });
    assert.equal(ledger.recent[0].status, 502);
    assert.match(ledger.recent[0].error, /ECONNREFUSED|连接被拒绝/);
  } finally {
    await hub.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('provider maxConcurrency=1：并发请求串行执行，两个请求均成功', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'modelhub-concurrency-'));
  let active = 0;
  let maxInFlight = 0;
  const slow = await startMockUpstream(async (_req, res, body) => {
    active += 1;
    maxInFlight = Math.max(maxInFlight, active);
    try {
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 120));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'chatcmpl-slow',
        object: 'chat.completion',
        model: body.model,
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 },
      }));
    } finally {
      active -= 1;
    }
  });

  saveProviders(dir, [
    {
      id: 'serial-p',
      name: '串行上游',
      baseUrl: slow.url,
      enabled: true,
      timeoutMs: 5000,
      maxConcurrency: 1,
      models: ['slow-m'],
    },
  ]);
  const hub = createModelHubServer({ host: '127.0.0.1', port: 0, dataDir: dir });
  const info = await hub.start();

  try {
    const send = async () => {
      const started = Date.now();
      const res = await fetch(`${info.gatewayUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'slow-m', messages: [{ role: 'user', content: 'hi' }] }),
      });
      await res.text();
      return { status: res.status, elapsedMs: Date.now() - started };
    };
    const [r1, r2] = await Promise.all([send(), send()]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(maxInFlight, 1);
  } finally {
    await hub.stop();
    await slow.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('provider maxConcurrency=1：上游连接断开后释放槽位，后续请求仍成功', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'modelhub-concurrency-release-'));
  let calls = 0;
  const flaky = await startMockUpstream(async (_req, res, body) => {
    calls += 1;
    if (calls === 1) {
      res.destroy();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: 'chatcmpl-after-error',
      object: 'chat.completion',
      model: body.model,
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 },
    }));
  });

  saveProviders(dir, [
    {
      id: 'flaky-p',
      name: '断开一次的上游',
      baseUrl: flaky.url,
      enabled: true,
      timeoutMs: 5000,
      maxConcurrency: 1,
      models: ['flaky-m'],
    },
  ]);
  const hub = createModelHubServer({ host: '127.0.0.1', port: 0, dataDir: dir });
  const info = await hub.start();

  try {
    const send = () => fetch(`${info.gatewayUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'flaky-m', messages: [{ role: 'user', content: 'hi' }] }),
    });
    const first = await send();
    await first.text();
    assert.equal(first.status, 502);

    const second = await send();
    const secondBody = await second.json();
    assert.equal(second.status, 200);
    assert.equal(secondBody.choices[0].message.content, 'ok');
  } finally {
    await hub.stop();
    await flaky.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
