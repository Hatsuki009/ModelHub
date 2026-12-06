import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  extractIncomingPrompt,
  extractLatestUserMessage,
  fetchAgyCliUpstream,
  hasTobsSendTool,
  isAgyCliProvider,
  isPostToolFinishTurn,
  loadAgySessions,
  parseAgyCommand,
  parseTobsInboxEvent,
  probeAgyCliProvider,
} from '../src/agy-upstream.mjs';
import { upsertProvider } from '../src/store.mjs';

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'modelhub-agy-test-'));
}

function makeFakeAgyWrapper(dir) {
  const scriptPath = join(dir, 'fake-agy.mjs');
  writeFileSync(
    scriptPath,
    `
const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('1.5.25-mock\\n');
  process.exit(0);
}
if (args[0] === 'models') {
  process.stdout.write('gemini-4-neon-medium\\tGemini 4 Neon (Medium)\\nclaude-sonnet-5-5-medium\\tClaude Sonnet 5.5 (Medium)\\n');
  process.exit(0);
}
const convIdx = args.indexOf('--conversation');
const convId = convIdx >= 0 ? args[convIdx + 1] : '11111111-2222-3333-4444-555555555555';
const pIdx = args.indexOf('-p');
const prompt = pIdx >= 0 ? args[pIdx + 1] : '';
const fmtIdx = args.indexOf('--output-format');
const fmt = fmtIdx >= 0 ? args[fmtIdx + 1] : 'json';

if (fmt === 'stream-json') {
  process.stdout.write(JSON.stringify({ event: 'init', conversation_id: convId }) + '\\n');
  process.stdout.write(JSON.stringify({
    event: 'step_update',
    step_update: { conversation_id: convId, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command' },
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    event: 'step_update',
    step_update: { conversation_id: convId, state: 'DONE', step_type: 'agent_response', text_delta: '流式回声:' + prompt },
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    event: 'result',
    result: {
      conversation_id: convId,
      status: 'SUCCESS',
      response: '流式回声:' + prompt,
      num_turns: convIdx >= 0 ? 2 : 1,
      usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
    },
  }) + '\\n');
  process.exit(0);
}

process.stdout.write(JSON.stringify({
  conversation_id: convId,
  status: 'SUCCESS',
  response: (convIdx >= 0 ? '续接[' + convId + ']:' : '新建:') + prompt,
  num_turns: convIdx >= 0 ? 2 : 1,
  usage: { input_tokens: 80, output_tokens: 15, total_tokens: 95 },
}) + '\\n');
`,
    'utf8',
  );

  return scriptPath;
}

test('isAgyCliProvider 正确识别 protocol 与 agy:// baseUrl', () => {
  assert.equal(isAgyCliProvider({ protocol: 'agy-cli', baseUrl: 'agy://local' }), true);
  assert.equal(isAgyCliProvider({ protocol: 'openai-compat', baseUrl: 'agy://local' }), true);
  assert.equal(isAgyCliProvider({ protocol: 'openai-compat', baseUrl: 'https://api.deepseek.com/v1' }), false);
});

test('extractLatestUserMessage 只提取最后一条 user 正文', () => {
  const msg = extractLatestUserMessage([
    { role: 'system', content: '你是 Tobs Bot' },
    { role: 'user', content: '上一条旧消息' },
    { role: 'assistant', content: '上一条回复' },
    { role: 'user', content: [{ type: 'text', text: '最新一条QQ消息' }] },
  ]);
  assert.equal(msg, '最新一条QQ消息');
});

test('parseAgyCommand 兼容纯指令与带 Tobs 前缀的指令', () => {
  assert.deepEqual(parseAgyCommand('/agy status'), { cmd: 'status', arg: '' });
  assert.deepEqual(parseAgyCommand('[QQ] 主人: /agy use abc-123'), { cmd: 'use', arg: 'abc-123' });
  assert.deepEqual(parseAgyCommand('来源: QQ\n/agy new'), { cmd: 'new', arg: '' });
  assert.equal(parseAgyCommand('帮我看一下 modelhub 的测试'), null);
});

test('store.upsertProvider 允许 agy://local 作为合法 Base URL', () => {
  const dir = makeTempDir();
  try {
    const saved = upsertProvider(dir, {
      id: 'agy-local',
      name: 'Antigravity 本机 CLI',
      baseUrl: 'agy://local',
      protocol: 'agy-cli',
      models: ['default', 'maomao'],
    });
    assert.equal(saved.id, 'agy-local');
    assert.equal(saved.baseUrl, 'agy://local');
    assert.equal(saved.protocol, 'agy-cli');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('fetchAgyCliUpstream 完整支持内置指令、非流式续接与流式 SSE', async () => {
  const dir = makeTempDir();
  try {
    const fakeBin = makeFakeAgyWrapper(dir);
    const provider = {
      id: 'agy-local',
      baseUrl: 'agy://local',
      protocol: 'agy-cli',
      timeoutMs: 60000,
      extraHeaders: {
        'x-agy-bin': fakeBin,
        'x-agy-cwd': dir,
      },
      models: ['maomao'],
    };

    // 1. 探测版本号
    const probe = await probeAgyCliProvider(provider, 5000);
    assert.equal(probe.ok, true);
    assert.match(probe.replyPreview, /1\.5\.25-mock/);

    // 2. 非流式首轮自动创建并持久化会话 ID
    const res1 = await fetchAgyCliUpstream(
      provider,
      {
        model: 'maomao',
        messages: [
          { role: 'system', content: '忽略我' },
          { role: 'user', content: '第一句测试' },
        ],
      },
      { isStream: false, dataDir: dir },
    );
    assert.equal(res1.status, 200);
    const json1 = await res1.json();
    assert.equal(json1.choices[0].message.content, '新建:第一句测试');
    assert.equal(json1.usage.total_tokens, 95);

    const saved = loadAgySessions(dir);
    assert.equal(saved.slots['agy-local/maomao'].conversationId, '11111111-2222-3333-4444-555555555555');

    // 3. 非流式第二轮自动携带 --conversation 续接
    const res2 = await fetchAgyCliUpstream(
      provider,
      {
        model: 'maomao',
        messages: [{ role: 'user', content: '第二句续接' }],
      },
      { isStream: false, dataDir: dir },
    );
    const json2 = await res2.json();
    assert.equal(json2.choices[0].message.content, '续接[11111111-2222-3333-4444-555555555555]:第二句续接');

    // 4. 流式 SSE 正常输出工具进度与正文
    const resStream = await fetchAgyCliUpstream(
      provider,
      {
        model: 'maomao',
        stream: true,
        stream_options: { include_usage: true },
        messages: [{ role: 'user', content: '流式问候' }],
      },
      { isStream: true, dataDir: dir },
    );
    assert.equal(resStream.status, 200);
    const sseText = await resStream.text();
    assert.match(sseText, /\[agy工具\] run_command/);
    assert.match(sseText, /流式回声:流式问候/);
    assert.match(sseText, /data: \[DONE\]/);

    // 5. 内置 /agy use 切换指定会话 ID
    const resCmd = await fetchAgyCliUpstream(
      provider,
      {
        model: 'maomao',
        messages: [{ role: 'user', content: '[QQ] 主人: /agy use custom-conv-999' }],
      },
      { isStream: false, dataDir: dir },
    );
    const jsonCmd = await resCmd.json();
    assert.match(jsonCmd.choices[0].message.content, /custom-conv-999/);
    assert.equal(loadAgySessions(dir).slots['agy-local/maomao'].conversationId, 'custom-conv-999');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Tobs 闭环：跳过 system-reminder、抽出 Inbox 正文、流式返回 bot_send_message 且收尾回调不重入', async () => {
  const dir = makeTempDir();
  try {
    const fakeBin = makeFakeAgyWrapper(dir);
    const provider = {
      id: 'agy-local',
      baseUrl: 'agy://local',
      protocol: 'agy-cli',
      timeoutMs: 60000,
      extraHeaders: { 'x-agy-bin': fakeBin, 'x-agy-cwd': dir },
      models: ['c-maomao'],
    };

    const inboxMsg = [
      '[Open Inbox] 2 items',
      '- [Source Event 7f9e3951] memory-change, 2026-12-06T02:52:34.263Z: Memory changed',
      '- [Source Event im-de4a7c41] bridge-message, 2026-12-06T03:01:58.000Z: 连通测试',
    ].join('\n');

    const extracted = extractIncomingPrompt([
      { role: 'user', content: inboxMsg },
      { role: 'user', content: '<system-reminder>\nCurrent working directory: ...\n</system-reminder>' },
    ]);
    assert.equal(extracted.prompt, '连通测试');
    assert.equal(extracted.sourceEventId, 'im-de4a7c41');
    assert.deepEqual(parseAgyCommand('#agy status'), { cmd: 'status', arg: '' });

    const tools = [{ type: 'function', function: { name: 'bot_send_message', parameters: {} } }];
    assert.equal(hasTobsSendTool({ tools }), true);

    // 1. 流式请求命中 Tobs 模式：应把 agy 回复打包成 bot_send_message tool_calls
    const res1 = await fetchAgyCliUpstream(
      provider,
      {
        model: 'c-maomao',
        stream: true,
        tools,
        messages: [
          { role: 'user', content: inboxMsg },
          { role: 'user', content: '<system-reminder>\nContext...\n</system-reminder>' },
        ],
      },
      { isStream: true, dataDir: dir },
    );
    const sse1 = await res1.text();
    assert.match(sse1, /"name":"bot_send_message"/);
    assert.match(sse1, /"finish_reason":"tool_calls"/);
    assert.match(sse1, /流式回声:连通测试/);
    assert.match(sse1, /im-de4a7c41/);

    // 2. Tobs 执行完 bot_send_message 后的收尾回调：0ms 结束，不重复调用 agy
    const postMessages = [
      { role: 'user', content: inboxMsg },
      { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'bot_send_message', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: '{"ok":true}' },
      { role: 'user', content: '<system-reminder>\nContext...\n</system-reminder>' },
    ];
    assert.equal(isPostToolFinishTurn(postMessages), true);
    const res2 = await fetchAgyCliUpstream(
      provider,
      { model: 'c-maomao', stream: true, tools, messages: postMessages },
      { isStream: true, dataDir: dir },
    );
    const sse2 = await res2.text();
    assert.match(sse2, /"finish_reason":"stop"/);
    assert.doesNotMatch(sse2, /"name":"bot_send_message"/);

    // 3. 群聊 @ 单条实时格式（Source Event ID + Message）+ #agy models / #agy model
    const groupMentionMsg = [
      'Source Event ID: im-ebc46b97',
      '[Bot Inbox: direct Group mention from Human]',
      'Channel: group-cf863921',
      'Message ID: im-ebc46b97',
      'Message: /agy models',
      '[Host Group mention reminder]',
      'Decide whether a reply would be useful.',
    ].join('\n');

    const gParsed = parseTobsInboxEvent(groupMentionMsg);
    assert.equal(gParsed.sourceEventId, 'im-ebc46b97');
    assert.equal(gParsed.message, '/agy models');

    const resModels = await fetchAgyCliUpstream(
      provider,
      {
        model: 'c-maomao',
        stream: true,
        tools,
        messages: [
          { role: 'user', content: groupMentionMsg },
          { role: 'user', content: '<system-reminder>\nContext\n</system-reminder>' },
        ],
      },
      { isStream: true, dataDir: dir },
    );
    const sseModels = await resModels.text();
    assert.match(sseModels, /"name":"bot_send_message"/);
    assert.match(sseModels, /im-ebc46b97/);
    assert.match(sseModels, /gemini-4-neon-medium/);

    const resSetModel = await fetchAgyCliUpstream(
      provider,
      {
        model: 'c-maomao',
        stream: false,
        tools,
        messages: [
          { role: 'user', content: groupMentionMsg.replace('/agy models', '#agy model gemini-4-neon-medium') },
        ],
      },
      { isStream: false, dataDir: dir },
    );
    const jSetModel = await resSetModel.json();
    assert.equal(jSetModel.choices[0].finish_reason, 'tool_calls');
    assert.equal(loadAgySessions(dir).slots['agy-local/c-maomao'].agyModel, 'gemini-4-neon-medium');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
