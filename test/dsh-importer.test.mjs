import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  applyDshImport,
  parseCordisPatchProviders,
  parseCredentialsRefs,
  scanDshConfig,
  unquoteYamlScalar,
} from '../src/dsh-importer.mjs';
import { loadProviders } from '../src/store.mjs';

test('YAML 标量拆封支持单双引号、转义与行尾注释', () => {
  assert.equal(unquoteYamlScalar('"[满血Ais]gemini-3.8-flash"'), '[满血Ais]gemini-3.8-flash');
  assert.equal(unquoteYamlScalar("'it''s ok'"), "it's ok");
  assert.equal(unquoteYamlScalar('https://example.com/v1 # note'), 'https://example.com/v1');
});

test('解析 .credentials.yaml refs 与 cordis.patch.yml 多 Profile 合并及脱敏扫描', () => {
  const root = mkdtempSync(join(tmpdir(), 'modelhub-dsh-'));
  const fakeDsh = join(root, '.dsh');
  const dataDir = join(root, 'data');

  try {
    mkdirSync(join(fakeDsh, 'profiles', 'desktop'), { recursive: true });
    mkdirSync(join(fakeDsh, 'profiles', 'tobs-merged'), { recursive: true });

    writeFileSync(join(fakeDsh, '.credentials.yaml'), `
version: 1
refs:
  ZHIPU_API_KEY: "sk-zhipu-secret-1111"
  NACHONEKO_SPEED_API_KEY: sk-speed-secret-2222
  NACHONEKO_API_KEY: sk-neko-secret-3333
records:
  other/grant:
    kind: grant
`, 'utf8');

    writeFileSync(join(fakeDsh, 'profiles', 'desktop', 'cordis.patch.yml'), `
- id: agent-default-model
  name: '@deepseek-ai/dsh-agent-default-model'
  config:
    provider: deepseek-account
- id: llm-pi-ai
  name: '@deepseek-ai/dsh-llm-pi-ai'
  config:
    providers:
      zhipu:
        displayName: 智谱 GLM
        apiKeyEnv: ZHIPU_API_KEY
        api: openai-completions
        baseURL: https://open.bigmodel.cn/api/paas/v4
        models:
          - id: glm-4-flash
            name: GLM 4 Flash
          - id: "[满血]glm-5.3"
            name: GLM 5.3
      nachoneko:
        displayName: NachoNeko Speed
        apiKeyEnv: NACHONEKO_SPEED_API_KEY
        api: openai-completions
        baseURL: https://speedapi.nachoneko.chat/v1
        headers:
          X-Custom-Tag: speed-route
        models:
          - id: deepseek-v4.1-flash
      nokey-prov:
        displayName: 无密钥项
        apiKeyEnv: MISSING_KEY_ENV
        api: openai-completions
        baseURL: https://example.com/v1
        models:
          - id: test-model
`, 'utf8');

    writeFileSync(join(fakeDsh, 'profiles', 'tobs-merged', 'cordis.patch.yml'), `
- id: llm-pi-ai
  name: '@deepseek-ai/dsh-llm-pi-ai'
  config:
    providers:
      zhipu:
        displayName: 智谱 GLM
        apiKeyEnv: ZHIPU_API_KEY
        api: openai-completions
        baseURL: https://open.bigmodel.cn/api/paas/v4
        models:
          - id: glm-5.4
      nachoneko:
        displayName: NachoNeko 中转
        apiKeyEnv: NACHONEKO_API_KEY
        api: openai-completions
        baseURL: https://nekoapi.muhan.wiki/v1
        models:
          - id: deepseek-v4.1-flash
`, 'utf8');

    const refs = parseCredentialsRefs(`version: 1\nrefs:\n  A_KEY: abc\n`);
    assert.equal(refs.A_KEY, 'abc');

    const parsed = parseCordisPatchProviders(`- id: llm-pi-ai\n  config:\n    providers:\n      p1:\n        baseURL: https://a.com/v1\n        models:\n          - id: m1\n`);
    assert.equal(parsed.length, 1);
    assert.deepEqual(parsed[0].models, ['m1']);

    // 安全扫描预览：禁止泄露任何明文密钥
    const scan = scanDshConfig({ dshDir: fakeDsh, profile: '__all__', dataDir });
    const serialized = JSON.stringify(scan);
    assert.equal(serialized.includes('sk-zhipu-secret-1111'), false);
    assert.equal(serialized.includes('sk-speed-secret-2222'), false);
    assert.equal(serialized.includes('sk-neko-secret-3333'), false);

    // 验证合并与冲突拆分
    assert.equal(scan.items.length, 4);
    const zhipu = scan.items.find((x) => x.id === 'zhipu');
    assert.equal(zhipu.hasKey, true);
    assert.equal(zhipu.modelsCount, 3); // glm-4-flash + [满血]glm-5.3 + glm-5.4
    assert.ok(zhipu.modelsPreview.includes('[满血]glm-5.3'));

    const neko1 = scan.items.find((x) => x.id === 'nachoneko');
    const neko2 = scan.items.find((x) => x.id === 'nachoneko-tobs-merged');
    assert.equal(neko1.baseUrl, 'https://speedapi.nachoneko.chat/v1');
    assert.equal(neko2.baseUrl, 'https://nekoapi.muhan.wiki/v1');

    // 执行勾选导入
    const applied = applyDshImport({
      dshDir: fakeDsh,
      profile: '__all__',
      dataDir,
      selectedIds: ['zhipu', 'nachoneko', 'nachoneko-tobs-merged'],
      overwriteExisting: true,
      enableImported: true,
    });
    assert.equal(applied.imported.length, 3);

    const saved = loadProviders(dataDir);
    const savedZhipu = saved.find((p) => p.id === 'zhipu');
    assert.equal(savedZhipu.apiKey, 'sk-zhipu-secret-1111');
    assert.equal(savedZhipu.enabled, true);
    assert.deepEqual(savedZhipu.models.sort(), ['[满血]glm-5.3', 'glm-4-flash', 'glm-5.4']);

    const savedNeko1 = saved.find((p) => p.id === 'nachoneko');
    assert.equal(savedNeko1.apiKey, 'sk-speed-secret-2222');
    assert.equal(savedNeko1.extraHeaders['X-Custom-Tag'], 'speed-route');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
