import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as zlib from 'node:zlib';

import {
  discoverLocalContexts,
  inspectDshSessionFile,
  loadBindings,
  pullClientModelsToBindings,
  resolveEffectiveBinding,
  upsertSession,
  upsertWorkspace,
} from '../src/bindings.mjs';
import {
  applyDshSessionsSync,
  getDshSyncStatus,
  registerModelHubInDsh,
  validateDshZstdHeaderFrame,
} from '../src/dsh-sync.mjs';
import { parseCordisPatchProviders, parseCredentialsRefs } from '../src/dsh-importer.mjs';

test('DSH 路线 B 全链路：注册 modelhub 供应商（幂等+备份）+ 读取/托管会话 + ws:/sess: 虚拟路由', () => {
  const root = mkdtempSync(join(tmpdir(), 'modelhub-dsh-sync-'));
  const fakeDsh = join(root, '.dsh');
  const dataDir = join(root, 'data');

  try {
    // 1. 构造模拟 DSH 目录
    mkdirSync(join(fakeDsh, 'profiles', 'desktop'), { recursive: true });
    writeFileSync(join(fakeDsh, '.credentials.yaml'), 'version: 1\nrefs:\n  KDY_API_KEY: sk-test-kdy\n', 'utf8');
    writeFileSync(join(fakeDsh, 'profiles', 'desktop', 'cordis.patch.yml'), `- id: llm-pi-ai
  name: '@deepseek-ai/dsh-llm-pi-ai'
  config:
    providers:
      kdysite:
        displayName: KDY
        apiKeyEnv: KDY_API_KEY
        api: openai-completions
        baseURL: https://example.com/v1
        models:
          - id: deepseek-v4.1-flash
            name: deepseek-v4.1-flash
- id: other-plugin
  name: other
  config:
    enabled: true
`, 'utf8');

    const hasZstd = typeof zlib.zstdCompressSync === 'function';
    const sessDir1 = join(fakeDsh, 'sessions', '--C-Work-Alpha--', 'session-alpha-1');
    const sessDir2 = join(fakeDsh, 'sessions', '--C-Work-Alpha--', 'session-alpha-2');
    mkdirSync(sessDir1, { recursive: true });
    mkdirSync(sessDir2, { recursive: true });

    const zstd1 = join(sessDir1, 'session.v4.jsonl.zstd');
    const zstd2 = join(sessDir2, 'session.v4.jsonl.zstd');
    if (hasZstd) {
      // 按 DSH 真实 v4 多帧格式构造：第 1 帧严格只有 1 行 session header，后续事件独立成帧
      const makeMultiFrame = (linesArr) => Buffer.concat(
        linesArr.map((l) => zlib.zstdCompressSync(Buffer.from(`${l}\n`, 'utf8'))),
      );
      const s1Lines = [
        JSON.stringify({ type: 'session', id: 'session-alpha-1', cwd: 'C:\\Work\\Alpha', createdAt: '2026-12-02T10:00:00Z' }),
        JSON.stringify({ type: 'model/selection', seq: 2, data: { provider: 'deepseek-account', model: 'deepseek-flash' } }),
        JSON.stringify({ type: 'session/title', seq: 5, data: { title: '重构路由核心' } }),
        JSON.stringify({ type: 'model/selection', seq: 9, data: { provider: 'kdysite', model: 'deepseek-v4.1-flash' } }),
      ];
      const s2Lines = [
        JSON.stringify({ type: 'session', id: 'session-alpha-2', cwd: 'C:\\Work\\Alpha', createdAt: '2026-12-02T10:05:00Z' }),
        JSON.stringify({ type: 'session/title', seq: 3, data: { title: '日常问答会话' } }),
        JSON.stringify({ type: 'request/context', seq: 6, data: { provider: 'kdysite', model: 'glm-5.3' } }),
      ];
      writeFileSync(zstd1, makeMultiFrame(s1Lines));
      writeFileSync(zstd2, makeMultiFrame(s2Lines));
    }

    // 2. 扫描发现：读出真实标题 + 最新 model/selection
    const disc = discoverLocalContexts(dataDir, { dshDir: fakeDsh, memorycoreRoot: join(root, 'no-fish') });
    assert.equal(disc.discoveredWorkspaces, 1);
    assert.equal(disc.discoveredSessions, 2);

    if (hasZstd) {
      const dshClient = disc.clients.find((c) => c.id === 'dsh');
      const ws = dshClient.workspaces[0];
      assert.equal(ws.name, 'Alpha');
      const s1 = ws.sessions.find((s) => s.sessionKey === 'session-alpha-1');
      const s2 = ws.sessions.find((s) => s.sessionKey === 'session-alpha-2');
      assert.equal(s1.title, '重构路由核心');
      assert.equal(s1.clientModel, 'kdysite/deepseek-v4.1-flash');
      assert.equal(s1.managedByHub, false);
      assert.equal(s2.clientModel, 'kdysite/glm-5.3');

      // 拉齐 DSH 当前模型
      const pulled = pullClientModelsToBindings(dataDir, { clientId: 'dsh', workspaceKey: 'C:\\Work\\Alpha' });
      assert.equal(pulled.updated, 2);
    }

    // 3. 设定工作区默认模型为 chat-fast，session-alpha-1 单独覆盖为 chat-pro，session-alpha-2 跟随工作区
    const wsKey = hasZstd ? 'C:\\Work\\Alpha' : 'C-Work-Alpha';
    upsertWorkspace(dataDir, { clientId: 'dsh', key: wsKey, defaultModel: 'chat-fast' });
    upsertSession(dataDir, { clientId: 'dsh', workspaceKey: wsKey, sessionKey: 'session-alpha-1', defaultModel: 'chat-pro' });
    upsertSession(dataDir, { clientId: 'dsh', workspaceKey: wsKey, sessionKey: 'session-alpha-2', defaultModel: '' });

    // 4. 注册 modelhub 统一供应商到 DSH Profile
    const beforeStatus = getDshSyncStatus({ dshDir: fakeDsh });
    assert.equal(beforeStatus.hasModelHubKey, false);
    assert.equal(beforeStatus.profiles[0].hasModelHub, false);

    const reg1 = registerModelHubInDsh({
      dshDir: fakeDsh,
      dataDir,
      gatewayUrl: 'http://127.0.0.1:3738/v1',
    });
    assert.equal(reg1.credential.changed, true);
    assert.equal(reg1.updated[0].changed, true);
    assert.ok(existsSync(reg1.updated[0].backupPath));

    // 解析写回后的 cordis.patch.yml，验证原供应商完好且新增了 modelhub 含 ws:Alpha
    const refs = parseCredentialsRefs(readFileSync(join(fakeDsh, '.credentials.yaml'), 'utf8'));
    assert.equal(refs.MODELHUB_API_KEY, 'mh-dsh');
    assert.equal(refs.KDY_API_KEY, 'sk-test-kdy');

    const parsedProvs = parseCordisPatchProviders(readFileSync(join(fakeDsh, 'profiles', 'desktop', 'cordis.patch.yml'), 'utf8'));
    assert.equal(parsedProvs.length, 2);
    const mhProv = parsedProvs.find((p) => p.rawId === 'modelhub');
    const kdyProv = parsedProvs.find((p) => p.rawId === 'kdysite');
    assert.ok(mhProv);
    assert.ok(kdyProv);
    assert.equal(mhProv.baseUrl, 'http://127.0.0.1:3738/v1');
    assert.ok(mhProv.models.includes('auto'));
    assert.ok(mhProv.models.includes('chat-fast'));
    if (hasZstd) assert.ok(mhProv.models.includes('ws:Alpha'));

    // 二次注册完全幂等
    const reg2 = registerModelHubInDsh({ dshDir: fakeDsh, dataDir, gatewayUrl: 'http://127.0.0.1:3738/v1' });
    assert.equal(reg2.credential.changed, false);
    assert.equal(reg2.updated[0].changed, false);

    // 5. 默认 mode='hub'（全量一致使用 ModelHub 提供商）：
    //    - session-alpha-1 选逻辑别名 chat-pro → 写 modelhub / chat-pro
    //    - session-alpha-2 跟随工作区（commandcode/deepseek/deepseek-v4.1-flash）→ 仍统一写 modelhub / commandcode/deepseek/deepseek-v4.1-flash
    if (hasZstd) {
      upsertWorkspace(dataDir, { clientId: 'dsh', key: wsKey, defaultModel: 'commandcode/deepseek/deepseek-v4.1-flash' });
      const syncRes = applyDshSessionsSync({ dataDir, dshDir: fakeDsh, workspaceKey: wsKey, mode: 'hub' });
      assert.equal(syncRes.succeeded, 2);
      assert.equal(syncRes.changed, 2);
      assert.ok(existsSync(join(sessDir1, 'session.v4.jsonl.zstd.bak-before-modelhub')));

      const after1 = inspectDshSessionFile(zstd1);
      const after2 = inspectDshSessionFile(zstd2);
      assert.equal(after1.clientProvider, 'modelhub');
      assert.equal(after1.clientRawModel, 'chat-pro');
      assert.equal(after2.clientProvider, 'modelhub');
      assert.equal(after2.clientRawModel, 'commandcode/deepseek/deepseek-v4.1-flash');

      // 关键断言：写入后首帧仍然严格只有 1 行 session header（防止再次触发 DSH corrupt Zstandard session log）
      assert.equal(validateDshZstdHeaderFrame(readFileSync(zstd1)).ok, true);
      assert.equal(validateDshZstdHeaderFrame(readFileSync(zstd2)).ok, true);

      // 修改工作区默认模型为 kdysite/glm-5.3 且 onlyFollowingWorkspace=true → 仅更新 session-alpha-2，不动单独覆盖的 session-alpha-1
      upsertWorkspace(dataDir, { clientId: 'dsh', key: wsKey, defaultModel: 'kdysite/glm-5.3' });
      const wsOnlySync = applyDshSessionsSync({
        dataDir,
        dshDir: fakeDsh,
        workspaceKey: wsKey,
        mode: 'hub',
        onlyFollowingWorkspace: true,
      });
      assert.equal(wsOnlySync.succeeded, 1);
      assert.equal(inspectDshSessionFile(zstd1).clientModel, 'modelhub/chat-pro');
      assert.equal(inspectDshSessionFile(zstd2).clientModel, 'modelhub/kdysite/glm-5.3');

      // 6. 验证 ws: 虚拟路由仍正常工作
      const doc = loadBindings(dataDir);
      const rWs = resolveEffectiveBinding(doc, { clientId: 'dsh', requestedModel: 'ws:Alpha' });
      assert.equal(rWs.applied, true);
      assert.equal(rWs.effectiveModel, 'kdysite/glm-5.3');
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
