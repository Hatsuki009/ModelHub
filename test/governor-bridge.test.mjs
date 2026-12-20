// @ts-check

import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createModelHubServer } from '../src/server.mjs';
import { saveAliases, saveProviders } from '../src/store.mjs';
import {
  DEFAULT_GOVERNOR_MODULE_PATH,
  GOVERNOR_ENABLED_ENV,
  GOVERNOR_REQUEST_HEADER,
  governChatRequest,
  isGovernorEnabled,
} from '../src/governor-bridge.mjs';

const GOVERNOR_HEADERS = [
  'x-mh-gov-enabled',
  'x-mh-gov-original-tokens',
  'x-mh-gov-governed-tokens',
  'x-mh-gov-saved-tokens',
  'x-mh-gov-dropped',
  'x-mh-gov-degraded',
];

function startMockUpstream(handler) {
  return new Promise((resolvePromise) => {
    const server = createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? JSON.parse(raw) : {};
      await handler(req, res, body);
    });
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = address && typeof address === 'object' ? address.port : 0;
      resolvePromise({
        url: `http://127.0.0.1:${port}/v1`,
        close: () => new Promise((resolveClose) => server.close(resolveClose)),
      });
    });
  });
}

function makeLongConversation(turns) {
  const messages = [{ role: 'system', content: '固定系统前缀：遵守工具契约并保持准确。' }];
  for (let turn = 1; turn <= turns; turn += 1) {
    messages.push({ role: 'user', content: `第 ${turn} 轮：运行测试并检查完整日志。` });
    const callId = `call_${turn}`;
    messages.push({
      role: 'assistant',
      content: null,
      tool_calls: [{
        id: callId,
        type: 'function',
        function: { name: 'run_tests', arguments: JSON.stringify({ turn }) },
      }],
    });
    messages.push({
      role: 'tool',
      tool_call_id: callId,
      content: Array.from({ length: 180 }, (_, line) =>
        `turn=${turn} log-line=${line} payload=offline-fixture-${turn}-${line}`).join('\n'),
    });
    messages.push({ role: 'assistant', content: `第 ${turn} 轮结论：测试完成。` });
  }
  return messages;
}

function retainedToolChains(messages) {
  let chains = 0;
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (message?.role !== 'assistant' || !Array.isArray(message.tool_calls) || message.tool_calls.length === 0) continue;
    const callIds = message.tool_calls.map((call) => call.id);
    const resultIds = [];
    for (let next = index + 1; next < messages.length && messages[next]?.role === 'tool'; next += 1) {
      resultIds.push(messages[next].tool_call_id);
    }
    assert.deepEqual(resultIds, callIds, '保留的 assistant(tool_calls) 必须紧邻完整 tool 结果');
    chains += 1;
  }
  return chains;
}

test('默认开关关闭时 messages 字节级一字不动；环境变量或请求头开启时透传指标', async () => {
  assert.equal(isGovernorEnabled({ headers: {} }, {}), false);
  assert.equal(isGovernorEnabled({ headers: {} }, { [GOVERNOR_ENABLED_ENV]: '1' }), true);
  assert.equal(isGovernorEnabled({ headers: { [GOVERNOR_REQUEST_HEADER]: '1' } }, {}), true);
  assert.ok(DEFAULT_GOVERNOR_MODULE_PATH.endsWith(join('context-governor', 'src', 'window.mjs')));

  const previous = process.env[GOVERNOR_ENABLED_ENV];
  delete process.env[GOVERNOR_ENABLED_ENV];
  const dir = mkdtempSync(join(tmpdir(), 'modelhub-governor-off-'));
  const captured = [];
  const upstream = await startMockUpstream(async (_req, res, body) => {
    captured.push({
      body,
      authorization: _req.headers.authorization,
    });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: 'offline-chat',
      object: 'chat.completion',
      model: body.model,
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 8, completion_tokens: 1, total_tokens: 9 },
    }));
  });

  saveProviders(dir, [{
    id: 'offline-provider',
    name: '离线模拟上游',
    baseUrl: upstream.url,
    apiKey: 'sk-provider-offline',
    enabled: true,
    models: ['offline-model'],
  }]);
  saveAliases(dir, [{
    id: 'offline-alias',
    name: '离线别名',
    enabled: true,
    targets: [{ providerId: 'offline-provider', model: 'offline-model', enabled: true }],
  }]);
  const hub = createModelHubServer({ host: '127.0.0.1', port: 0, dataDir: dir });
  const info = await hub.start();

  try {
    const messages = [
      { role: 'system', content: '固定约束：保持原始字节。' },
      { role: 'user', content: '请原样转发，不改这一条。' },
    ];
    const tools = [{ type: 'function', function: { name: 'offline_tool', parameters: { type: 'object' } } }];
    const beforeMessages = JSON.stringify(messages);
    const beforeTools = JSON.stringify(tools);
    const send = async (headers = {}) => {
      const response = await fetch(`${info.gatewayUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer local-client-token', ...headers },
        body: JSON.stringify({ model: 'offline-alias', messages, tools }),
      });
      return { response, text: await response.text() };
    };

    const first = await send();
    assert.equal(first.response.status, 200);
    assert.equal(JSON.stringify(captured[0].body.messages), beforeMessages);
    assert.equal(JSON.stringify(captured[0].body.tools), beforeTools);
    assert.equal(captured[0].authorization, 'Bearer sk-provider-offline');
    for (const header of GOVERNOR_HEADERS) assert.equal(first.response.headers.get(header), null);

    const second = await send({ [GOVERNOR_REQUEST_HEADER]: '1' });
    assert.equal(second.response.status, 200);
    assert.equal(JSON.stringify(captured[1].body.messages), beforeMessages);
    assert.equal(JSON.stringify(captured[1].body.tools), beforeTools);
    assert.equal(captured[1].authorization, 'Bearer sk-provider-offline');
    assert.equal(second.response.headers.get('x-mh-gov-enabled'), 'true');
    assert.ok(Number(second.response.headers.get('x-mh-gov-original-tokens')) > 0);
    assert.equal(
      second.response.headers.get('x-mh-gov-original-tokens'),
      second.response.headers.get('x-mh-gov-governed-tokens'),
    );
    assert.equal(second.response.headers.get('x-mh-gov-saved-tokens'), '0');
    assert.equal(second.response.headers.get('x-mh-gov-dropped'), '0');
    assert.equal(second.response.headers.get('x-mh-gov-degraded'), 'false');

    process.env[GOVERNOR_ENABLED_ENV] = '1';
    const third = await send();
    assert.equal(third.response.status, 200);
    assert.equal(JSON.stringify(captured[2].body.messages), beforeMessages);
    assert.equal(third.response.headers.get('x-mh-gov-enabled'), 'true');
    assert.equal(third.response.headers.get('x-mh-gov-degraded'), 'false');
  } finally {
    await hub.stop();
    await upstream.close();
    rmSync(dir, { recursive: true, force: true });
    if (previous === undefined) delete process.env[GOVERNOR_ENABLED_ENV];
    else process.env[GOVERNOR_ENABLED_ENV] = previous;
  }
});

test('30 轮长会话大幅净省 Token，静态前缀不变且工具链零拆散', async () => {
  const messages = makeLongConversation(30);
  const before = JSON.stringify(messages);
  const result = await governChatRequest(
    { model: 'offline', messages },
    { env: { [GOVERNOR_ENABLED_ENV]: '1' } },
  );

  assert.equal(result.enabled, true);
  assert.equal(result.degraded, false);
  assert.equal(JSON.stringify(messages), before);
  assert.equal(JSON.stringify(result.body.messages[0]), JSON.stringify(messages[0]));
  assert.ok(result.savedTokens > 10000, `净节省应超过 10000，实际 ${result.savedTokens}`);
  assert.ok(result.savedTokens / result.originalTokens > 0.6);
  assert.ok(result.dropped > 0);
  assert.equal(result.headers['x-mh-gov-original-tokens'], String(result.originalTokens));
  assert.equal(result.headers['x-mh-gov-governed-tokens'], String(result.governedTokens));
  assert.equal(result.headers['x-mh-gov-saved-tokens'], String(result.savedTokens));
  assert.equal(result.headers['x-mh-gov-dropped'], String(result.dropped));
  assert.equal(result.headers['x-mh-gov-degraded'], 'false');
  assert.ok(retainedToolChains(result.body.messages) > 0);
});

test('P0-R 单轮约 36K 指令超限时安全保护，当前 user 与 23 个工具定义完整保留', async () => {
  const system = { role: 'system', content: 'Follow the tool contract.'.padEnd(5129, 's') };
  const rows = Array.from({ length: 50 }, (_, seq) =>
    JSON.stringify({
      seq,
      site: ['NORTH', 'SOUTH', 'EAST', 'WEST'][seq % 4],
      value: (seq * 7 + 3) % 97,
    }));
  const ending = '\nReturn rowCount, firstValue, lastValue.';
  const task = {
    role: 'user',
    content: ['Use pwsh once to verify synthetic_telemetry.jsonl against these 50 rows:', ...rows]
      .join('\n').padEnd(123257 - ending.length, 'x') + ending,
  };
  const messages = [
    system,
    task,
    { role: 'user', content: '<system-reminder>Current runtime context: local</system-reminder>' },
    { role: 'user', content: 'Time sampled while preparing turn 1, step 1: 2026-12-18T08:40:00+08:00' },
  ];
  const tools = Array.from({ length: 23 }, (_, index) => ({
    type: 'function',
    function: {
      name: index === 0 ? 'pwsh' : `tool_${index}`,
      parameters: { type: 'object', properties: { command: { type: 'string' } } },
    },
  }));
  const taskSnapshot = JSON.stringify(task);
  const toolsSnapshot = JSON.stringify(tools);
  const result = await governChatRequest(
    { model: 'offline', messages, tools },
    { env: { [GOVERNOR_ENABLED_ENV]: '1' } },
  );

  assert.equal(result.degraded, false);
  assert.equal(result.originalTokens, 36004);
  assert.equal(result.budgetLevel, 'required-overflow');
  assert.equal(result.budgetSatisfied, false);
  assert.ok(result.governedTokens > 32000);
  assert.ok(result.body.messages.includes(task));
  assert.equal(JSON.stringify(task), taskSnapshot);
  assert.equal(result.body.tools, tools);
  assert.equal(JSON.stringify(result.body.tools), toolsSnapshot);
  assert.equal(result.headers['x-mh-gov-original-tokens'], '36004');
  assert.equal(result.headers['x-mh-gov-degraded'], 'false');
});

test('Governor 模块路径不存在时原样透传并标记 degraded', async () => {
  const missingPath = join(
    tmpdir(),
    `modelhub-governor-missing-${process.pid}-${Date.now()}.mjs`,
  );
  assert.equal(existsSync(missingPath), false);
  const body = {
    model: 'offline',
    messages: [
      { role: 'system', content: '固定约束' },
      { role: 'user', content: '模块不可用时必须原样透传。' },
    ],
    tools: [{ type: 'function', function: { name: 'keep_me', parameters: {} } }],
  };
  const before = JSON.stringify(body);
  const result = await governChatRequest(body, { modulePath: missingPath });

  assert.equal(result.body, body);
  assert.equal(JSON.stringify(result.body), before);
  assert.equal(result.enabled, true);
  assert.equal(result.degraded, true);
  assert.equal(result.savedTokens, 0);
  assert.equal(result.dropped, 0);
  assert.ok(result.originalTokens > 0);
  assert.equal(result.headers['x-mh-gov-enabled'], 'true');
  assert.equal(result.headers['x-mh-gov-original-tokens'], String(result.originalTokens));
  assert.equal(result.headers['x-mh-gov-governed-tokens'], String(result.originalTokens));
  assert.equal(result.headers['x-mh-gov-saved-tokens'], '0');
  assert.equal(result.headers['x-mh-gov-dropped'], '0');
  assert.equal(result.headers['x-mh-gov-degraded'], 'true');
});

test('负净节省按真实差值透传，绝不被截断为零', async () => {
  const body = {
    model: 'offline',
    messages: [
      { role: 'system', content: '固定约束' },
      { role: 'user', content: '保持统计口径真实。' },
    ],
  };
  const result = await governChatRequest(body, {
    env: { [GOVERNOR_ENABLED_ENV]: '1' },
    governOptions: { memoryBlock: '额外注入上下文。'.repeat(500) },
  });

  assert.equal(result.degraded, false);
  assert.ok(result.savedTokens < 0);
  assert.equal(result.headers['x-mh-gov-saved-tokens'], String(result.savedTokens));
});
