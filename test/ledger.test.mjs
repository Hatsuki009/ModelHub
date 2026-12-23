import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendLedger, clearLedger, queryLedger } from '../src/ledger.mjs';

test('账本追加、筛选与多维聚合统计', () => {
  const dir = mkdtempSync(join(tmpdir(), 'modelhub-ledger-'));
  try {
    appendLedger(dir, {
      requestId: 'r1',
      source: 'memorycore-studio',
      requestedModel: 'chat-fast',
      providerId: 'deepseek',
      providerName: 'DeepSeek',
      upstreamModel: 'deepseek-chat',
      stream: true,
      ok: true,
      status: 200,
      ttftMs: 180,
      latencyMs: 620,
      promptTokens: 100,
      completionTokens: 50,
      totalTokens: 150,
      usageSource: 'upstream',
      fallbackUsed: false,
    });
    appendLedger(dir, {
      requestId: 'r2',
      source: 'cursor',
      requestedModel: 'chat-fast',
      providerId: 'glm',
      providerName: 'GLM',
      upstreamModel: 'glm-4-flash',
      stream: false,
      ok: true,
      status: 200,
      latencyMs: 420,
      promptTokens: 200,
      completionTokens: 100,
      totalTokens: 300,
      usageSource: 'upstream',
      fallbackUsed: true,
      attempts: 2,
    });
    appendLedger(dir, {
      requestId: 'r3',
      source: 'cursor',
      requestedModel: 'chat-pro',
      providerId: 'deepseek',
      providerName: 'DeepSeek',
      upstreamModel: 'deepseek-reasoner',
      stream: false,
      ok: false,
      status: 503,
      latencyMs: 900,
      error: 'HTTP 503: overloaded',
    });

    const all = queryLedger(dir, { range: 'all', limit: 50 });
    assert.equal(all.summary.requests, 3);
    assert.equal(all.summary.okRequests, 2);
    assert.equal(all.summary.errorRequests, 1);
    assert.equal(all.summary.totalTokens, 450);
    assert.equal(all.summary.fallbackRequests, 1);
    assert.equal(all.summary.avgTtftMs, 180);
    assert.equal(all.bySource.length, 2);

    const onlyCursorOk = queryLedger(dir, { range: 'all', source: 'cursor', status: 'ok' });
    assert.equal(onlyCursorOk.totalMatched, 1);
    assert.equal(onlyCursorOk.recent[0].requestId, 'r2');

    const removed = clearLedger(dir);
    assert.equal(removed, 1);
    assert.equal(queryLedger(dir, { range: 'all' }).totalMatched, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
