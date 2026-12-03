// modelhub/test/v030-features.test.mjs —— 本地隐私脱敏还原 + Anthropic /v1/messages 协议桥接测试

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createPrivacyContext, previewPrivacyMask } from '../src/privacy.mjs';
import { anthropicToOpenAiRequest, openAiToAnthropicResponse } from '../src/anthropic.mjs';
import { createModelHubServer } from '../src/server.mjs';
import { updateSettings, upsertAlias, upsertProvider } from '../src/store.mjs';
import { queryLedger } from '../src/ledger.mjs';

function startMockUpstream(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const raw = Buffer.concat(chunks).toString('utf8');
      let json = null;
      try { json = JSON.parse(raw); } catch { /* ignore */ }
      await handler(req, res, json);
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}/v1`,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

test('本地隐私脱敏还原：多类敏感信息、语义一致性与 SSE 任意切分流式还原', () => {
  const sample = [
    'Key1: sk-proj-alpha1234567890abcdef12345678',
    'SameKey: sk-proj-alpha1234567890abcdef12345678',
    'GitHub: ghp_AbCdEfGhIjKlMnOpQrStUvWxYz123456',
    'DB: postgres://root:MyDbPass#99@10.0.0.2/prod',
    'Email: alice@example.com Phone: 13812345678',
  ].join('\n');

  const ctx = createPrivacyContext({
    enabled: true,
    maskApiKeys: true,
    maskPrivateKeys: true,
    maskCredentials: true,
    maskEmails: true,
    maskPhones: true,
  });

  const masked = ctx.maskText(sample);
  assert.ok(!masked.includes('sk-proj-alpha1234567890abcdef12345678'));
  assert.ok(!masked.includes('ghp_AbCdEfGhIjKlMnOpQrStUvWxYz123456'));
  assert.ok(!masked.includes('MyDbPass#99'));
  assert.ok(!masked.includes('alice@example.com'));
  assert.ok(!masked.includes('13812345678'));
  // 同一密钥应映射为同一个占位符
  const keyMatches = masked.match(/__MH_KEY_1__/g) || [];
  assert.equal(keyMatches.length, 2);

  // 非流式还原
  assert.equal(ctx.unmaskText(masked), sample);

  // 极端流式切分还原：故意每 2 个字符切一片喂入 StreamUnmasker
  const um = ctx.createStreamUnmasker();
  let restored = '';
  for (let i = 0; i < masked.length; i += 2) {
    restored += um.push(masked.slice(i, i + 2));
  }
  restored += um.flush();
  assert.equal(restored, sample);

  // previewPrivacyMask 辅助函数
  const prev = previewPrivacyMask(sample, { maskEmails: true, maskPhones: true });
  assert.equal(prev.roundTripOk, true);
  assert.equal(prev.uniqueSecrets, 5);
});

test('Anthropic 请求/响应纯函数协议转换（system / tools / tool_use / tool_result / thinking）', () => {
  const anthReq = {
    model: 'chat-fast',
    max_tokens: 1024,
    system: [{ type: 'text', text: '你是资深架构师' }],
    messages: [
      { role: 'user', content: [{ type: 'text', text: '查一下天气' }] },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: '我来查询' },
          { type: 'tool_use', id: 'toolu_01', name: 'get_weather', input: { city: 'Shanghai' } },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'toolu_01', content: '晴 25C' },
          { type: 'text', text: '顺便给穿衣建议' },
        ],
      },
    ],
    tools: [
      {
        name: 'get_weather',
        description: '查询城市天气',
        input_schema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
      },
    ],
    tool_choice: { type: 'auto' },
  };

  const oa = anthropicToOpenAiRequest(anthReq, 'deepseek-chat');
  assert.equal(oa.model, 'deepseek-chat');
  assert.equal(oa.messages[0].role, 'system');
  assert.equal(oa.messages[0].content, '你是资深架构师');
  assert.equal(oa.messages[2].tool_calls[0].function.name, 'get_weather');
  assert.equal(oa.messages[3].role, 'tool');
  assert.equal(oa.messages[3].tool_call_id, 'toolu_01');
  assert.equal(oa.messages[4].role, 'user');
  assert.equal(oa.tools[0].function.parameters.required[0], 'city');

  const anthResp = openAiToAnthropicResponse({
    choices: [
      {
        finish_reason: 'tool_calls',
        message: {
          reasoning_content: '需要先查天气',
          content: '好的',
          tool_calls: [
            { id: 'call_99', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Beijing"}' } },
          ],
        },
      },
    ],
    usage: { prompt_tokens: 120, completion_tokens: 45 },
  }, 'chat-fast', 'mh_abc123');

  assert.equal(anthResp.type, 'message');
  assert.equal(anthResp.stop_reason, 'tool_use');
  assert.equal(anthResp.content[0].type, 'thinking');
  assert.equal(anthResp.content[1].type, 'text');
  assert.equal(anthResp.content[2].type, 'tool_use');
  assert.deepEqual(anthResp.content[2].input, { city: 'Beijing' });
  assert.equal(anthResp.usage.input_tokens, 120);
  assert.equal(anthResp.usage.output_tokens, 45);
});

test('端到端集成：OpenAI 流式/非流式脱敏还原 + Anthropic /v1/messages 双向流式与非流式桥接', async () => {
  const receivedBodies = [];
  const secretKey = 'sk-secret-prod-99887766554433221100';

  const mock = await startMockUpstream(async (req, res, body) => {
    receivedBodies.push(body);
    const userText = body.messages.map((m) => (typeof m.content === 'string' ? m.content : '')).join(' ');

    if (body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      // 刻意把占位符拆成多段流式返回，验证流式无缝还原与 Anthropic SSE 状态机
      const placeholder = (userText.match(/__MH_KEY_\d+__/) || [''])[0];
      const chunks = [
        { choices: [{ index: 0, delta: { reasoning_content: '正在分析密钥 ' }, finish_reason: null }] },
        { choices: [{ index: 0, delta: { content: '收到你的密钥：' }, finish_reason: null }] },
      ];
      if (placeholder) {
        chunks.push({ choices: [{ index: 0, delta: { content: placeholder.slice(0, 5) }, finish_reason: null }] });
        chunks.push({ choices: [{ index: 0, delta: { content: placeholder.slice(5) }, finish_reason: null }] });
      }
      if (Array.isArray(body.tools) && body.tools.length) {
        chunks.push({
          choices: [{
            index: 0,
            delta: { tool_calls: [{ index: 0, id: 'call_stream_1', type: 'function', function: { name: 'check_key', arguments: '{"k":"' } }] },
            finish_reason: null,
          }],
        });
        chunks.push({
          choices: [{
            index: 0,
            delta: { tool_calls: [{ index: 0, function: { arguments: `${placeholder}"}` } }] },
            finish_reason: null,
          }],
        });
      }
      chunks.push({
        choices: [{ index: 0, delta: {}, finish_reason: body.tools?.length ? 'tool_calls' : 'stop' }],
        usage: { prompt_tokens: 30, completion_tokens: 20, total_tokens: 50 },
      });
      for (const ch of chunks) {
        res.write(`data: ${JSON.stringify(ch)}\n\n`);
      }
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    // 非流式回显收到的 userText（若脱敏生效，这里拿到的是占位符，下游客户端拿到应是还原后的真密钥）
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: 'chatcmpl-mock',
      object: 'chat.completion',
      model: body.model,
      choices: [{
        index: 0,
        finish_reason: 'stop',
        message: { role: 'assistant', content: `回显: ${userText}` },
      }],
      usage: { prompt_tokens: 25, completion_tokens: 15, total_tokens: 40 },
    }));
  });

  const dir = mkdtempSync(join(tmpdir(), 'modelhub-v030-'));
  const srv = createModelHubServer({ host: '127.0.0.1', port: 0, dataDir: dir });
  const { port } = await srv.start();

  try {
    upsertProvider(dir, {
      id: 'mock-up',
      name: 'Mock 上游',
      baseUrl: mock.url,
      apiKey: 'up-key',
      enabled: true,
      models: ['mock-model'],
    });
    upsertAlias(dir, {
      id: 'demo-alias',
      name: '演示别名',
      enabled: true,
      targets: [{ providerId: 'mock-up', model: 'mock-model', enabled: true }],
    });
    updateSettings(dir, {
      privacyMask: { enabled: true, maskApiKeys: true, maskPrivateKeys: true, maskCredentials: true },
    });

    const base = `http://127.0.0.1:${port}`;

    // 1. OpenAI 非流式 + 隐私脱敏还原
    const r1 = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer mh-test-openai' },
      body: JSON.stringify({
        model: 'demo-alias',
        messages: [{ role: 'user', content: `帮我检查 ${secretKey}` }],
      }),
    });
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get('x-modelhub-privacy-masked'), '1');
    const j1 = await r1.json();
    assert.ok(j1.choices[0].message.content.includes(secretKey), '客户端应收到完整还原的原始密钥');
    assert.ok(!JSON.stringify(receivedBodies[0]).includes(secretKey), '发往上游的请求体绝不能包含原始密钥');

    // 2. OpenAI 流式 SSE + 分片占位符还原
    const r2 = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer mh-test-stream' },
      body: JSON.stringify({
        model: 'demo-alias',
        stream: true,
        messages: [{ role: 'user', content: `流式测试 ${secretKey}` }],
      }),
    });
    assert.equal(r2.status, 200);
    const sseText2 = await r2.text();
    let streamedContent = '';
    for (const line of sseText2.split(/\r?\n/)) {
      if (!line.startsWith('data:')) continue;
      const d = line.slice(5).trim();
      if (!d || d === '[DONE]') continue;
      const obj = JSON.parse(d);
      streamedContent += obj?.choices?.[0]?.delta?.content || '';
    }
    assert.ok(streamedContent.includes(secretKey), `流式还原失败，实际拿到: ${streamedContent}`);

    // 3. Anthropic /v1/messages 非流式 + 隐私脱敏还原
    const r3 = await fetch(`${base}/v1/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': 'mh-claude-code',
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: 'demo-alias',
        max_tokens: 256,
        system: '系统指令',
        messages: [{ role: 'user', content: `Claude Code 发来 ${secretKey}` }],
      }),
    });
    assert.equal(r3.status, 200);
    assert.equal(r3.headers.get('x-modelhub-protocol-bridge'), 'anthropic-to-openai');
    const j3 = await r3.json();
    assert.equal(j3.type, 'message');
    assert.equal(j3.role, 'assistant');
    assert.ok(j3.content[0].text.includes(secretKey), 'Anthropic 非流式响应应还原密钥');
    assert.equal(j3.usage.input_tokens, 25);
    assert.equal(j3.usage.output_tokens, 15);

    // 4. Anthropic /v1/messages 流式 SSE（含 thinking + text + tool_use + 分片脱敏还原）
    const r4 = await fetch(`${base}/v1/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': 'mh-claude-code',
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: 'demo-alias',
        max_tokens: 512,
        stream: true,
        messages: [{ role: 'user', content: `工具流式测试 ${secretKey}` }],
        tools: [{ name: 'check_key', description: '检查密钥', input_schema: { type: 'object', properties: { k: { type: 'string' } } } }],
      }),
    });
    assert.equal(r4.status, 200);
    const anthSse = await r4.text();
    const events = [];
    for (const block of anthSse.split('\n\n')) {
      const evLine = block.split('\n').find((l) => l.startsWith('event: '));
      const dataLine = block.split('\n').find((l) => l.startsWith('data: '));
      if (evLine && dataLine) {
        events.push({ event: evLine.slice(7).trim(), data: JSON.parse(dataLine.slice(6)) });
      }
    }
    assert.equal(events[0].event, 'message_start');
    assert.equal(events[events.length - 1].event, 'message_stop');

    const thinkingText = events
      .filter((e) => e.data?.delta?.type === 'thinking_delta')
      .map((e) => e.data.delta.thinking)
      .join('');
    const plainText = events
      .filter((e) => e.data?.delta?.type === 'text_delta')
      .map((e) => e.data.delta.text)
      .join('');
    const toolJson = events
      .filter((e) => e.data?.delta?.type === 'input_json_delta')
      .map((e) => e.data.delta.partial_json)
      .join('');
    const msgDelta = events.find((e) => e.event === 'message_delta');

    assert.ok(thinkingText.includes('正在分析密钥'));
    assert.ok(plainText.includes(secretKey), `Anthropic 流式正文应还原密钥，实际: ${plainText}`);
    assert.deepEqual(JSON.parse(toolJson), { k: secretKey }, 'Anthropic 流式 tool_use JSON 参数也应还原密钥');
    assert.equal(msgDelta.data.delta.stop_reason, 'tool_use');
    assert.equal(msgDelta.data.usage.output_tokens, 20);

    // 5. /v1/messages/count_tokens
    const r5 = await fetch(`${base}/v1/messages/count_tokens`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'demo-alias', messages: [{ role: 'user', content: 'hello world 你好世界' }] }),
    });
    assert.equal(r5.status, 200);
    const j5 = await r5.json();
    assert.ok(j5.input_tokens > 0);

    // 6. 验证用量账本记录了 maskedCount 且不包含明文密钥
    const ledger = queryLedger(dir, { range: 'today', limit: 20 });
    assert.equal(ledger.recent.length, 4);
    assert.ok(ledger.recent.every((row) => row.maskedCount === 1));
    assert.ok(!JSON.stringify(ledger).includes(secretKey), '账本绝不能包含任何敏感正文');
  } finally {
    await srv.stop();
    await mock.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
