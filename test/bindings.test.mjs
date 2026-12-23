import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as zlib from 'node:zlib';

import {
  buildBindingsView,
  discoverLocalContexts,
  loadBindings,
  resolveEffectiveBinding,
  upsertClient,
  upsertSession,
  upsertWorkspace,
} from '../src/bindings.mjs';
import { createModelHubServer } from '../src/server.mjs';
import { saveAliases, saveProviders } from '../src/store.mjs';

test('三级继承规则：会话 → 工作区 → 客户端，会话默认按工作区生效', () => {
  const dir = mkdtempSync(join(tmpdir(), 'modelhub-bind-'));
  try {
    upsertClient(dir, { id: 'dsh', name: 'DSH', defaultModel: 'chat-fast' });
    upsertWorkspace(dir, { clientId: 'dsh', key: 'Z:\\Work\\projA', defaultModel: 'chat-pro' });
    upsertWorkspace(dir, { clientId: 'dsh', key: 'Z:\\Work\\projB', defaultModel: '' });
    upsertSession(dir, { clientId: 'dsh', workspaceKey: 'Z:\\Work\\projA', sessionKey: 's1', defaultModel: '' });
    upsertSession(dir, { clientId: 'dsh', workspaceKey: 'Z:\\Work\\projA', sessionKey: 's2', defaultModel: 'extract-cheap' });
    upsertSession(dir, { clientId: 'dsh', workspaceKey: 'Z:\\Work\\projB', sessionKey: 's3', defaultModel: '' });

    const doc = loadBindings(dir);

    // s1 没单独设 → 继承工作区 projA (chat-pro)
    const r1 = resolveEffectiveBinding(doc, {
      clientId: 'dsh',
      workspaceKey: 'z:/work/proja/',
      sessionKey: 's1',
      requestedModel: 'auto',
    });
    assert.equal(r1.effectiveModel, 'chat-pro');
    assert.equal(r1.inheritedFrom, 'workspace');
    assert.equal(r1.applied, true);

    // s2 单独设了 → 覆盖工作区 (extract-cheap)
    const r2 = resolveEffectiveBinding(doc, {
      clientId: 'dsh',
      workspaceKey: 'Z:\\Work\\projA',
      sessionKey: 's2',
      requestedModel: 'chat-fast',
    });
    assert.equal(r2.effectiveModel, 'extract-cheap');
    assert.equal(r2.inheritedFrom, 'session');

    // s3 所在工作区 projB 没设 → 继承客户端 dsh (chat-fast)
    const r3 = resolveEffectiveBinding(doc, {
      clientId: 'dsh',
      workspaceKey: 'Z:\\Work\\projB',
      sessionKey: 's3',
      requestedModel: 'auto',
    });
    assert.equal(r3.effectiveModel, 'chat-fast');
    assert.equal(r3.inheritedFrom, 'client');

    // auto-only 模式下，显式传具体模型不被覆盖，传 auto 才生效
    upsertClient(dir, { id: 'dsh', overrideMode: 'auto-only' });
    const doc2 = loadBindings(dir);
    const rExplicit = resolveEffectiveBinding(doc2, {
      clientId: 'dsh',
      workspaceKey: 'Z:\\Work\\projA',
      sessionKey: 's1',
      requestedModel: 'deepseek-chat',
    });
    assert.equal(rExplicit.applied, false);
    assert.equal(rExplicit.effectiveModel, 'deepseek-chat');

    const rAuto = resolveEffectiveBinding(doc2, {
      clientId: 'dsh',
      workspaceKey: 'Z:\\Work\\projA',
      sessionKey: 's1',
      requestedModel: 'auto',
    });
    assert.equal(rAuto.applied, true);
    assert.equal(rAuto.effectiveModel, 'chat-pro');

    // 视图树聚合验证
    const view = buildBindingsView(doc2);
    const dshNode = view.clients.find((c) => c.id === 'dsh');
    assert.equal(dshNode.workspaceCount, 2);
    assert.equal(dshNode.sessionCount, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('自动发现 DSH (.zstd) 与 memorycore 会话，且重复扫描不覆盖已有模型绑定', () => {
  const root = mkdtempSync(join(tmpdir(), 'modelhub-disc-'));
  const dataDir = join(root, 'data');
  const fakeDsh = join(root, '.dsh');
  const fakeFish = join(root, 'memorycore-mem');

  try {
    const sDir = join(fakeDsh, 'sessions', '--Z-Proj-Demo--', 'session-abc');
    mkdirSync(sDir, { recursive: true });
    const zstdContent = [
      JSON.stringify({ type: 'session', id: 'session-abc', cwd: 'C:\\Proj\\Demo', createdAt: '2026-12-02T10:00:00Z' }),
      JSON.stringify({ type: 'user_message', data: { text: '帮我重构模型路由模块' } }),
    ].join('\n');
    const hasZstd = typeof zlib.zstdCompressSync === 'function';
    if (hasZstd) {
      writeFileSync(join(sDir, 'session.v4.jsonl.zstd'), zlib.zstdCompressSync(Buffer.from(zstdContent, 'utf8')));
    }

    const fishSessDir = join(fakeFish, 'studio', 'sessions');
    mkdirSync(fishSessDir, { recursive: true });
    writeFileSync(join(fishSessDir, 'studio-1.json'), JSON.stringify({
      id: 'studio-1',
      title: '记忆核调试对话',
      updatedAt: '2026-12-02T11:00:00+08:00',
    }), 'utf8');

    const first = discoverLocalContexts(dataDir, { dshDir: fakeDsh, memorycoreRoot: fakeFish });
    assert.equal(first.discoveredWorkspaces, 2);
    assert.equal(first.discoveredSessions, 2);

    const expectedWsKey = hasZstd ? 'C:\\Proj\\Demo' : 'Z-Proj-Demo';
    // 给发现的工作区设置默认模型后再次扫描，不能被重置
    upsertWorkspace(dataDir, { clientId: 'dsh', key: expectedWsKey, defaultModel: 'chat-pro' });
    const second = discoverLocalContexts(dataDir, { dshDir: fakeDsh, memorycoreRoot: fakeFish });
    assert.equal(second.discoveredWorkspaces, 0);
    const dshClient = second.clients.find((c) => c.id === 'dsh');
    const ws = dshClient.workspaces.find((w) => w.key === expectedWsKey);
    assert.equal(ws.defaultModel, 'chat-pro');
    if (hasZstd) assert.equal(ws.sessions[0].title, '帮我重构模型路由模块');
    assert.equal(ws.sessions[0].effectiveModel, 'chat-pro');
    assert.equal(ws.sessions[0].inheritedFrom, 'workspace');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('端到端网关实时按 三级绑定 路由并支持 URL 编码中文工作区路径', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'modelhub-bind-e2e-'));
  const seenModels = [];

  const mockUpstream = await new Promise((resolvePromise) => {
    const srv = createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      seenModels.push(body.model);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'cmpl-1',
        object: 'chat.completion',
        model: body.model,
        choices: [{ index: 0, message: { role: 'assistant', content: `used:${body.model}` }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
      }));
    });
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      resolvePromise({ url: `http://127.0.0.1:${port}/v1`, close: () => new Promise((r) => srv.close(r)) });
    });
  });

  const hub = createModelHubServer({ host: '127.0.0.1', port: 0, dataDir: dir });
  const info = await hub.start();

  try {
    saveProviders(dir, [
      { id: 'p1', name: 'P1', baseUrl: mockUpstream.url, apiKey: 'k1', enabled: true, models: ['model-ws', 'model-sess'] },
    ]);
    saveAliases(dir, [
      { id: 'alias-ws', name: 'WS默认', enabled: true, targets: [{ providerId: 'p1', model: 'model-ws', enabled: true }] },
      { id: 'alias-sess', name: '会话覆盖', enabled: true, targets: [{ providerId: 'p1', model: 'model-sess', enabled: true }] },
    ]);

    const cnWs = 'Z:\\中文工作区\\memorycore';
    upsertWorkspace(dir, { clientId: 'memorycore-studio', key: cnWs, defaultModel: 'alias-ws' });
    upsertSession(dir, { clientId: 'memorycore-studio', workspaceKey: cnWs, sessionKey: 's-override', defaultModel: 'alias-sess' });

    // 未单独配置的会话 s-default → 继承工作区 alias-ws → model-ws
    const r1 = await fetch(`${info.gatewayUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-modelhub-source': 'memorycore-studio',
        'x-modelhub-workspace': encodeURIComponent(cnWs),
        'x-modelhub-session': 's-default',
      },
      body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get('x-modelhub-binding'), 'workspace');
    assert.equal(r1.headers.get('x-modelhub-effective-model'), 'alias-ws');

    // 单独配置的会话 s-override → 命中会话 alias-sess → model-sess
    const r2 = await fetch(`${info.gatewayUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-modelhub-source': 'memorycore-studio',
        'x-modelhub-workspace': encodeURIComponent(cnWs),
        'x-modelhub-session': 's-override',
      },
      body: JSON.stringify({ model: 'alias-ws', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(r2.status, 200);
    assert.equal(r2.headers.get('x-modelhub-binding'), 'session');
    assert.equal(r2.headers.get('x-modelhub-effective-model'), 'alias-sess');

    assert.deepEqual(seenModels, ['model-ws', 'model-sess']);
  } finally {
    await hub.stop();
    await mockUpstream.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
