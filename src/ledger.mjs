// modelhub/src/ledger.mjs —— 按月 JSONL 实测用量账本与多维度统计聚合（不落盘对话正文）

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  unlinkSync,
} from 'node:fs';
import { join } from 'node:path';
import { localIsoNow } from './store.mjs';

function monthKeyFromDate(d = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
}

export function ledgerFilePath(dataDir, date = new Date()) {
  return join(dataDir, `ledger-${monthKeyFromDate(date)}.jsonl`);
}

/**
 * 追加一条请求账本记录（仅元数据与实测 token/耗时，绝不存正文）。
 * @param {string} dataDir
 * @param {object} entry
 */
export function appendLedger(dataDir, entry) {
  mkdirSync(dataDir, { recursive: true });
  const now = entry?.ts ? new Date(entry.ts) : new Date();
  const safeDate = Number.isNaN(now.getTime()) ? new Date() : now;
  const record = {
    ts: entry?.ts || localIsoNow(safeDate),
    requestId: String(entry?.requestId ?? ''),
    endpoint: String(entry?.endpoint ?? '/v1/chat/completions'),
    source: String(entry?.source ?? 'unknown') || 'unknown',
    requestedModel: String(entry?.requestedModel ?? ''),
    resolvedVia: String(entry?.resolvedVia ?? ''),
    providerId: String(entry?.providerId ?? ''),
    providerName: String(entry?.providerName ?? ''),
    upstreamModel: String(entry?.upstreamModel ?? ''),
    stream: Boolean(entry?.stream),
    ok: Boolean(entry?.ok),
    status: Number.isFinite(Number(entry?.status)) ? Number(entry.status) : 0,
    ttftMs: Number.isFinite(Number(entry?.ttftMs)) ? Math.round(Number(entry.ttftMs)) : null,
    latencyMs: Number.isFinite(Number(entry?.latencyMs)) ? Math.round(Number(entry.latencyMs)) : 0,
    promptTokens: Number.isFinite(Number(entry?.promptTokens)) ? Math.max(0, Math.round(Number(entry.promptTokens))) : 0,
    completionTokens: Number.isFinite(Number(entry?.completionTokens)) ? Math.max(0, Math.round(Number(entry.completionTokens))) : 0,
    totalTokens: Number.isFinite(Number(entry?.totalTokens)) ? Math.max(0, Math.round(Number(entry.totalTokens))) : 0,
    usageSource: String(entry?.usageSource ?? 'none'), // 'upstream' | 'estimated' | 'none'
    maskedCount: Number.isFinite(Number(entry?.maskedCount)) ? Math.max(0, Math.round(Number(entry.maskedCount))) : 0,
    fallbackUsed: Boolean(entry?.fallbackUsed),
    attempts: Number.isFinite(Number(entry?.attempts)) ? Math.max(1, Math.round(Number(entry.attempts))) : 1,
    error: entry?.error ? String(entry.error).slice(0, 300) : '',
  };
  if (!record.totalTokens && (record.promptTokens || record.completionTokens)) {
    record.totalTokens = record.promptTokens + record.completionTokens;
  }
  const fp = ledgerFilePath(dataDir, safeDate);
  appendFileSync(fp, `${JSON.stringify(record)}\n`, 'utf8');
  return record;
}

function listLedgerFiles(dataDir) {
  if (!existsSync(dataDir)) return [];
  return readdirSync(dataDir)
    .filter((name) => /^ledger-\d{4}-\d{2}\.jsonl$/.test(name))
    .sort()
    .map((name) => join(dataDir, name));
}

function cutoffMsForRange(range, now = new Date()) {
  if (range === 'all') return 0;
  if (range === 'today') {
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
    return start.getTime();
  }
  if (range === '30d') {
    return now.getTime() - 30 * 24 * 3600 * 1000;
  }
  // 默认 7d
  return now.getTime() - 7 * 24 * 3600 * 1000;
}

export function queryLedger(dataDir, opts = {}) {
  const range = String(opts.range ?? '7d');
  const sourceFilter = String(opts.source ?? '').trim();
  const providerFilter = String(opts.providerId ?? '').trim();
  const modelFilter = String(opts.model ?? '').trim();
  const statusFilter = String(opts.status ?? '').trim(); // 'ok' | 'error' | ''
  const limit = Number.isFinite(Number(opts.limit)) ? Math.min(2000, Math.max(1, Number(opts.limit))) : 100;
  const now = opts.now instanceof Date ? opts.now : new Date();
  const cutoffMs = cutoffMsForRange(range, now);

  const files = listLedgerFiles(dataDir);
  const matched = [];
  for (const fp of files) {
    let raw = '';
    try {
      raw = readFileSync(fp, 'utf8');
    } catch {
      continue;
    }
    const lines = raw.split(/\r?\n/);
    for (const line of lines) {
      if (!line.trim()) continue;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        continue;
      }
      const tsMs = Date.parse(rec.ts);
      if (cutoffMs && (!Number.isFinite(tsMs) || tsMs < cutoffMs)) continue;
      if (sourceFilter && rec.source !== sourceFilter) continue;
      if (providerFilter && rec.providerId !== providerFilter) continue;
      if (modelFilter && rec.requestedModel !== modelFilter && rec.upstreamModel !== modelFilter) continue;
      if (statusFilter === 'ok' && !rec.ok) continue;
      if (statusFilter === 'error' && rec.ok) continue;
      matched.push(rec);
    }
  }

  matched.sort((a, b) => String(b.ts ?? '').localeCompare(String(a.ts ?? '')));

  const stats = summarizeLedger(matched);
  return {
    range,
    totalMatched: matched.length,
    ...stats,
    recent: matched.slice(0, limit),
  };
}

function initBucket(key, label = key) {
  return {
    key,
    label,
    requests: 0,
    okRequests: 0,
    errorRequests: 0,
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    latencySum: 0,
    ttftSum: 0,
    ttftCount: 0,
    fallbackRequests: 0,
  };
}

function finalizeBucket(b) {
  return {
    key: b.key,
    label: b.label,
    requests: b.requests,
    okRequests: b.okRequests,
    errorRequests: b.errorRequests,
    successRate: b.requests ? Number(((b.okRequests / b.requests) * 100).toFixed(1)) : 0,
    promptTokens: b.promptTokens,
    completionTokens: b.completionTokens,
    totalTokens: b.totalTokens,
    avgLatencyMs: b.requests ? Math.round(b.latencySum / b.requests) : 0,
    avgTtftMs: b.ttftCount ? Math.round(b.ttftSum / b.ttftCount) : null,
    fallbackRequests: b.fallbackRequests,
  };
}

function accumulate(bucket, rec) {
  bucket.requests += 1;
  if (rec.ok) bucket.okRequests += 1;
  else bucket.errorRequests += 1;
  bucket.promptTokens += Number(rec.promptTokens) || 0;
  bucket.completionTokens += Number(rec.completionTokens) || 0;
  bucket.totalTokens += Number(rec.totalTokens) || 0;
  bucket.latencySum += Number(rec.latencyMs) || 0;
  if (Number.isFinite(Number(rec.ttftMs)) && rec.ttftMs !== null) {
    bucket.ttftSum += Number(rec.ttftMs);
    bucket.ttftCount += 1;
  }
  if (rec.fallbackUsed) bucket.fallbackRequests += 1;
}

export function summarizeLedger(entries) {
  const total = initBucket('all', '总计');
  const bySourceMap = new Map();
  const byProviderMap = new Map();
  const byModelMap = new Map();
  const byDayMap = new Map();

  for (const rec of entries) {
    accumulate(total, rec);

    const srcKey = rec.source || 'unknown';
    if (!bySourceMap.has(srcKey)) bySourceMap.set(srcKey, initBucket(srcKey, srcKey));
    accumulate(bySourceMap.get(srcKey), rec);

    const provKey = rec.providerId || 'unrouted';
    const provLabel = rec.providerName || provKey;
    if (!byProviderMap.has(provKey)) byProviderMap.set(provKey, initBucket(provKey, provLabel));
    accumulate(byProviderMap.get(provKey), rec);

    const modelKey = rec.requestedModel || rec.upstreamModel || 'unknown';
    if (!byModelMap.has(modelKey)) byModelMap.set(modelKey, initBucket(modelKey, modelKey));
    accumulate(byModelMap.get(modelKey), rec);

    const dayKey = String(rec.ts ?? '').slice(0, 10) || 'unknown';
    if (!byDayMap.has(dayKey)) byDayMap.set(dayKey, initBucket(dayKey, dayKey));
    accumulate(byDayMap.get(dayKey), rec);
  }

  const sortByTokensThenReq = (a, b) => (b.totalTokens - a.totalTokens) || (b.requests - a.requests);

  return {
    summary: finalizeBucket(total),
    bySource: [...bySourceMap.values()].map(finalizeBucket).sort(sortByTokensThenReq),
    byProvider: [...byProviderMap.values()].map(finalizeBucket).sort(sortByTokensThenReq),
    byModel: [...byModelMap.values()].map(finalizeBucket).sort(sortByTokensThenReq),
    byDay: [...byDayMap.values()].map(finalizeBucket).sort((a, b) => a.key.localeCompare(b.key)),
  };
}

export function clearLedger(dataDir) {
  const files = listLedgerFiles(dataDir);
  let removed = 0;
  for (const fp of files) {
    try {
      unlinkSync(fp);
      removed += 1;
    } catch {
      // ignore
    }
  }
  return removed;
}
