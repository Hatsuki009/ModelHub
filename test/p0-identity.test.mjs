import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createModelHubServer } from '../src/server.mjs';
import { saveProviders, saveAliases } from '../src/store.mjs';
import { getGovernorStats } from '../src/governor-bridge.mjs';

test('IM identity, one embedded governance pass and no web fallback', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'mh-p0-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const calls = [];
  const mock = createServer(async (req, res) => {
    req.setEncoding('utf8');
    let payload = '';
    for await (const chunk of req) payload += chunk;
    calls.push({ headers: req.headers, body: JSON.parse(payload) });
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' } }] }));
  });
  await new Promise(resolve => mock.listen(0, '127.0.0.1', resolve));
  t.after(() => mock.close());
  const hub = createModelHubServer({ host: '127.0.0.1', port: 0, dataDir });
  const info = await hub.start();
  t.after(() => hub.stop());
  saveProviders(dataDir, [
    { id: 'local', name: 'Local', baseUrl: 'http://127.0.0.1:' + mock.address().port + '/v1', enabled: true, models: ['mock'] },
    { id: 'web', name: 'Web', baseUrl: 'webchat://gemini?cdp=' + encodeURIComponent(info.url), enabled: true, models: ['browser'] },
  ]);
  saveAliases(dataDir, [{ id: 'web-first', name: 'web-first', enabled: true, targets: [
    { providerId: 'web', model: 'browser', enabled: true },
    { providerId: 'local', model: 'mock', enabled: true },
  ] }]);
  const body = {
    messages: [{ role: 'system', content: 'constraint' }, { role: 'user', content: '任务'.repeat(18000) }],
    tools: [{ type: 'function', function: { name: 'read_example', parameters: { type: 'object', properties: {} } } }],
  };
  async function post(headers, model = 'mock') {
    const response = await fetch(info.gatewayUrl + '/chat/completions', {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ ...body, model }),
    });
    await response.text();
    if (model === 'web-first' && headers['x-session-id']) {
      assert.equal(response.headers.get('x-modelhub-no-replay'), '1');
    }
    return response.status;
  }
  const identity = { 'x-session-id': 'bot1-a-1', 'x-memorycore-persona': 'maomao' };
  for (const invalid of [
    { 'x-memorycore-persona': '../invalid' }, { 'x-cg-session-id': 'other' },
    { 'x-modelhub-session': 'other' }, { 'x-fishmem-persona': 'other' },
  ]) assert.equal(await post({ ...identity, ...invalid }), 400);
  assert.equal(await post({}, 'web-first'), 400);
  assert.equal(calls.length, 0);
  const before = getGovernorStats().governedRequests;
  assert.equal(await post({ ...identity, 'x-cg-session-id': 'bot1-a-1', 'x-mh-governor': '1' }), 200);
  assert.equal(getGovernorStats().governedRequests - before, 1);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].body.messages, body.messages);
  assert.deepEqual(calls[0].body.tools, body.tools);
  for (const name of Object.keys(identity)) assert.equal(calls[0].headers[name], undefined);
  const failedWeb = await post(identity, 'web-first');
  assert.ok(failedWeb >= 400);
  assert.equal(calls.length, 1);
});
