import test from 'node:test';
import assert from 'node:assert/strict';
import { buildOpenAiModelsList, resolveRoute } from '../src/router.mjs';

const PROVIDERS = [
  {
    id: 'deepseek',
    name: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: 'sk-ds-123456789',
    enabled: true,
    models: ['deepseek-chat', 'deepseek-reasoner'],
  },
  {
    id: 'glm-disabled',
    name: 'GLM停用',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    apiKey: '',
    enabled: false,
    models: ['glm-4-flash'],
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKey: 'sk-or-123456789',
    enabled: true,
    models: ['openai/gpt-4o-mini', 'deepseek-chat'],
  },
];

const ALIASES = [
  {
    id: 'chat-fast',
    name: '快聊',
    enabled: true,
    targets: [
      { providerId: 'glm-disabled', model: 'glm-4-flash', enabled: true },
      { providerId: 'deepseek', model: 'deepseek-chat', enabled: true },
      { providerId: 'openrouter', model: 'openai/gpt-4o-mini', enabled: true },
    ],
  },
];

test('逻辑别名解析会自动跳过停用供应商并保留主备链顺序', () => {
  const r = resolveRoute('chat-fast', PROVIDERS, ALIASES);
  assert.equal(r.ok, true);
  assert.equal(r.resolvedVia, 'alias');
  assert.equal(r.candidates.length, 2);
  assert.equal(r.candidates[0].provider.id, 'deepseek');
  assert.equal(r.candidates[0].model, 'deepseek-chat');
  assert.equal(r.candidates[1].provider.id, 'openrouter');
  assert.equal(r.candidates[1].model, 'openai/gpt-4o-mini');
  assert.equal(r.skipped.length, 1);
  assert.equal(r.skipped[0].providerId, 'glm-disabled');
});

test('显式供应商寻址与带斜杠模型直名不会冲突', () => {
  const explicit = resolveRoute('openrouter/openai/gpt-4o-mini', PROVIDERS, ALIASES);
  assert.equal(explicit.ok, true);
  assert.equal(explicit.resolvedVia, 'explicit');
  assert.equal(explicit.candidates[0].provider.id, 'openrouter');
  assert.equal(explicit.candidates[0].model, 'openai/gpt-4o-mini');

  // 模型名自身带 / 但前缀不是供应商 id，应走直名匹配
  const directSlash = resolveRoute('openai/gpt-4o-mini', PROVIDERS, ALIASES);
  assert.equal(directSlash.ok, true);
  assert.equal(directSlash.resolvedVia, 'direct');
  assert.equal(directSlash.candidates[0].provider.id, 'openrouter');
});

test('同名模型在多个启用供应商间可构成直名候选链', () => {
  const r = resolveRoute('deepseek-chat', PROVIDERS, ALIASES);
  assert.equal(r.ok, true);
  assert.equal(r.resolvedVia, 'direct');
  assert.deepEqual(r.candidates.map((c) => c.provider.id), ['deepseek', 'openrouter']);
});

test('buildOpenAiModelsList 聚合逻辑别名与启用供应商模型', () => {
  const list = buildOpenAiModelsList(PROVIDERS, ALIASES, { exposeProviderModels: true });
  assert.equal(list.object, 'list');
  const ids = list.data.map((d) => d.id);
  assert.ok(ids.includes('chat-fast'));
  assert.ok(ids.includes('deepseek/deepseek-chat'));
  assert.ok(!ids.includes('glm-disabled/glm-4-flash'));
});
