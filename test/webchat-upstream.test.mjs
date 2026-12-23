import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  buildWebChatPrompt,
  fetchWebChatUpstream,
  isWebChatProvider,
  parseWebChatTarget,
} from '../src/webchat-upstream.mjs';

test('isWebChatProvider 与 parseWebChatTarget 正确解析 webchat://gemini', () => {
  assert.equal(isWebChatProvider({ baseUrl: 'webchat://gemini' }), true);
  assert.equal(isWebChatProvider({ protocol: 'webchat', baseUrl: 'http://unused' }), true);
  assert.equal(isWebChatProvider({ baseUrl: 'https://api.openai.com/v1' }), false);

  const parsed = parseWebChatTarget({ baseUrl: 'webchat://gemini?cdp=http://127.0.0.1:9333' });
  assert.equal(parsed.site, 'gemini');
  assert.equal(parsed.cdpUrl, 'http://127.0.0.1:9333');
});

test('buildWebChatPrompt 保留系统人设与最新用户消息', () => {
  const prompt = buildWebChatPrompt([
    { role: 'system', content: '你是猫猫总工' },
    { role: 'user', content: '今天晚饭吃什么？' },
  ]);
  assert.ok(prompt.includes('猫猫总工'));
  assert.ok(prompt.includes('今天晚饭吃什么'));
});

function mockBrowser(port) {
  const tabs = new Map();
  const calls = [];
  const provider = { id: 'browser', baseUrl: 'webchat://gemini?cdp=http://127.0.0.1:' + port };
  async function fetchFn(url, init) {
    if (url.endsWith('/json/list')) return Response.json([...tabs.values()]);
    assert.equal(init.method, 'PUT');
    const id = String(tabs.size + 1);
    const tab = { id, type: 'page', url: 'https://gemini.google.com/app', webSocketDebuggerUrl: 'ws://localhost/' + id, count: 0 };
    tabs.set(id, tab);
    return Response.json(tab);
  }
  async function evalFn(ws, expression) {
    const tab = tabs.get(ws.split('/').at(-1));
    if (expression.includes('beforeCount')) return { beforeCount: tab.count, url: tab.url };
    if (expression.includes('ok: true')) {
      calls.push(tab.id);
      tab.url = 'https://gemini.google.com/app/' + tab.id;
      tab.count++;
      return { ok: true };
    }
    return { count: tab.count, latest: 'reply-' + tab.id, url: tab.url, generating: false };
  }
  const turn = (sessionId, personaId = 'maomao', text = '你好', extra = {}) => fetchWebChatUpstream({
    provider, sessionId, personaId, fetchFn, evalFn, ...extra,
    body: { messages: [{ role: 'user', content: text }] },
  });
  return { tabs, calls, turn };
}

test('缺少身份、验证码、断连和页面漂移都不能返回成功', async () => {
  const { tabs, calls, turn } = mockBrowser(45121);
  assert.equal((await turn('')).status, 400);
  for (const blocked of ['login', 'captcha']) {
    const response = await turn('blocked', 'maomao', 'hi', { evalFn: async () => ({ blocked }) });
    assert.equal(response.status, 403);
    assert.equal((await response.json()).error.message, blocked);
  }
  assert.equal((await turn('offline', 'maomao', 'hi', { fetchFn: async () => { throw Error(); } })).status, 502);
  assert.equal(calls.length, 0);
  assert.equal((await turn('lost')).status, 200);
  tabs.get(calls[0]).url = 'https://gemini.google.com/app/other';
  assert.equal((await turn('lost')).status, 409);
  assert.equal(calls.length, 1);
});

test('同一会话顺序收发，不同账号、Bot、角色和新会话使用独立标签', async () => {
  const { calls, turn } = mockBrowser(45122);
  const results = await Promise.all([turn('qq-a'), turn('qq-a'), turn('qq-b'), turn('wechat-a'), turn('qq-a', 'other')]);
  for (const [index, response] of results.entries()) {
    const reply = (await response.json()).choices[0].message.content;
    assert.equal(reply, 'reply-' + [1, 1, 2, 3, 4][index]);
  }
  assert.equal((await turn('qq-a', 'maomao', '/new')).status, 200);
  assert.equal((await turn('qq-a')).status, 200);
  assert.deepEqual(calls, ['1', '2', '3', '4', '1', '5']);
});
