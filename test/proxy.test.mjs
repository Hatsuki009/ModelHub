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
        'x-modelhub-source': 'fishmem-studio',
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
      headers: { 'content-type': 'application/json', authorization: 'Bearer mh-fishmem-embed' },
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
    assert.ok(sources.has('fishmem-studio'));
    assert.ok(sources.has('dsh'));
    assert.ok(sources.has('fishmem-embed'));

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
