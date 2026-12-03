import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as zlib from 'node:zlib';

import { discoverQqActiveSessions, getQqBridgeStatus, restoreQqBridge, takeoverQqBridge } from '../src/qq-bridge-sync.mjs';
import { loadAliases } from '../src/store.mjs';
import { parseCordisPatchProviders } from '../src/dsh-importer.mjs';

test('QQ-Bridge 一键托管（迁移主备链 + 保留终极兜底 + 脱敏状态 + 一键无损还原）', () => {
  const root = mkdtempSync(join(tmpdir(), 'modelhub-qq-'));
  const qqDir = join(root, 'qq-bridge');
  const dshDir = join(root, '.dsh');
  const dataDir = join(root, 'data');

  try {
    mkdirSync(qqDir, { recursive: true });
    mkdirSync(join(dshDir, 'profiles', 'desktop'), { recursive: true });

    const origCfg = {
      dsh: {
        baseUrl: 'http://127.0.0.1:7033',
        provider: 'commandcode3',
        model: 'deepseek/deepseek-v4.1-flash',
        channelPinned: ['kdysite'],
        channelChain: [
          { provider: 'kdysite', model: 'deepseek-v4.1-flash' },
          { provider: 'commandcode3', model: 'deepseek/deepseek-v4.1-flash' },
          { provider: 'bailian', model: 'deepseek-v4.1-flash' },
          { provider: 'deepseek-account', model: 'deepseek-flash' },
        ],
      },
      ownerQQ: '123456789',
      consoleToken: 'super-secret-console-token',
      snowluma: { accessToken: 'super-secret-snowluma-token' },
    };
    writeFileSync(join(qqDir, 'config.json'), JSON.stringify(origCfg, null, 2), 'utf8');
    writeFileSync(join(dshDir, '.credentials.yaml'), 'version: 1\nrefs:\n  KDY_API_KEY: sk-kdy\n', 'utf8');
    writeFileSync(join(dshDir, 'profiles', 'desktop', 'cordis.patch.yml'), `- id: llm-pi-ai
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
`, 'utf8');

    // 1. 状态读取绝不泄露敏感字段
    const st0 = getQqBridgeStatus({ qqBridgeDir: qqDir, dataDir });
    const st0Str = JSON.stringify(st0);
    assert.equal(st0.found, true);
    assert.equal(st0.managedByHub, false);
    assert.equal(st0Str.includes('super-secret-console-token'), false);
    assert.equal(st0Str.includes('super-secret-snowluma-token'), false);
    assert.equal(st0Str.includes('123456789'), false);

    // 2. 一键托管
    const res = takeoverQqBridge({
      qqBridgeDir: qqDir,
      dataDir,
      dshDir,
      aliasId: 'qq-chat',
      gatewayUrl: 'http://127.0.0.1:3738/v1',
    });
    assert.equal(res.backupCreated, true);
    assert.ok(existsSync(join(qqDir, 'config.json.bak-before-modelhub')));
    assert.equal(res.status.managedByHub, true);
    assert.equal(res.status.activeAlias, 'qq-chat');

    // 验证 qq-chat 逻辑别名精准迁移了 3 条 OpenAI 兼容主备路线（排除 deepseek-account）
    const qqAlias = loadAliases(dataDir).find((a) => a.id === 'qq-chat');
    assert.ok(qqAlias);
    assert.deepEqual(
      qqAlias.targets.map((t) => `${t.providerId}/${t.model}`),
      ['kdysite/deepseek-v4.1-flash', 'commandcode3/deepseek/deepseek-v4.1-flash', 'bailian/deepseek-v4.1-flash'],
    );

    // 验证 qq-bridge/config.json 只改了 dsh 模型段，其他字段 100% 完好，且保留 deepseek-account 兜底
    const updatedCfg = JSON.parse(readFileSync(join(qqDir, 'config.json'), 'utf8'));
    assert.equal(updatedCfg.dsh.provider, 'modelhub');
    assert.equal(updatedCfg.dsh.model, 'qq-chat');
    assert.deepEqual(updatedCfg.dsh.channelPinned, ['modelhub']);
    assert.deepEqual(updatedCfg.dsh.channelChain, [
      { provider: 'modelhub', model: 'qq-chat' },
      { provider: 'deepseek-account', model: 'deepseek-flash' },
    ]);
    assert.equal(updatedCfg.ownerQQ, '123456789');
    assert.equal(updatedCfg.consoleToken, 'super-secret-console-token');
    assert.equal(updatedCfg.snowluma.accessToken, 'super-secret-snowluma-token');

    // 验证 DSH Profile 已同步注册了 modelhub / qq-chat
    const dshProvs = parseCordisPatchProviders(readFileSync(join(dshDir, 'profiles', 'desktop', 'cordis.patch.yml'), 'utf8'));
    const mh = dshProvs.find((p) => p.rawId === 'modelhub');
    assert.ok(mh);
    assert.ok(mh.models.includes('qq-chat'));

    // 3. 测试读取 QQ 活跃 DSH 会话当前模型 + 隐私脱敏
    if (typeof zlib.zstdCompressSync === 'function') {
      mkdirSync(join(qqDir, 'state'), { recursive: true });
      writeFileSync(join(qqDir, 'state', 'sessions.json'), JSON.stringify({
        sessions: { 'private:123456789': 'session-qq-1' },
      }), 'utf8');
      const qqSessDir = join(dshDir, 'sessions', '--C-QQ-Agents--', 'session-qq-1');
      mkdirSync(qqSessDir, { recursive: true });
      const frames = [
        JSON.stringify({ type: 'session', id: 'session-qq-1', cwd: 'C:\\QQ\\Agents' }),
        JSON.stringify({ type: 'model/selection', seq: 2, data: { provider: 'modelhub', model: 'qq-chat' } }),
      ].map((l) => zlib.zstdCompressSync(Buffer.from(`${l}\n`, 'utf8')));
      writeFileSync(join(qqSessDir, 'session.v4.jsonl.zstd'), Buffer.concat(frames));

      const act = discoverQqActiveSessions({ qqBridgeDir: qqDir, dshDir, dataDir });
      assert.equal(act.length, 1);
      assert.equal(act[0].label, 'QQ 私聊 (…6789)');
      assert.equal(act[0].currentModel, 'modelhub/qq-chat');
      assert.equal(act[0].viaModelHub, true);
      assert.equal(JSON.stringify(act).includes('123456789'), false);
    }

    // 4. 一键无损还原
    const restored = restoreQqBridge({ qqBridgeDir: qqDir, dataDir });
    assert.equal(restored.restored, true);
    assert.equal(restored.status.managedByHub, false);
    const afterRestore = JSON.parse(readFileSync(join(qqDir, 'config.json'), 'utf8'));
    assert.deepEqual(afterRestore, origCfg);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
