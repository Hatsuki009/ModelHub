// @ts-check

import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const BRIDGE_DIR = dirname(fileURLToPath(import.meta.url));

export const GOVERNOR_ENABLED_ENV = 'MODELHUB_GOVERNOR_ENABLED';
export const GOVERNOR_MODULE_ENV = 'MODELHUB_GOVERNOR_MODULE';
export const GOVERNOR_REQUEST_HEADER = 'x-mh-governor';
export const DEFAULT_GOVERNOR_MODULE_PATH = resolve(
  BRIDGE_DIR,
  '../../context-governor/src/window.mjs',
);

/** @type {Map<string, Promise<Record<string, any>>>} */
const moduleCache = new Map();

/**
 * @param {Record<string, any> | undefined} req
 * @param {Record<string, any> | undefined} [env]
 * @returns {boolean}
 */
export function isGovernorEnabled(req, env = process.env) {
  const rawHeader = req?.headers?.[GOVERNOR_REQUEST_HEADER];
  const header = String(Array.isArray(rawHeader) ? rawHeader[0] : (rawHeader ?? '')).trim().toLowerCase();
  if (header === '0' || header === 'false' || header === 'off') return false;
  if (header === '1' || header === 'true' || header === 'on') return true;
  return String(env?.[GOVERNOR_ENABLED_ENV] ?? '').trim() === '1';
}

/**
 * @param {any} content
 * @returns {string}
 */
function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : ''))
    .filter(Boolean)
    .join('\n');
}

/**
 * @param {any} content
 * @returns {string}
 */
function meaningfulUserText(content) {
  const cleaned = contentText(content)
    .replace(/<system[-_]reminder\b[^>]*>[\s\S]*?<\/system[-_]reminder>/gi, '')
    .trim();
  if (!cleaned || /^Time sampled while preparing turn\b[\s\S]*$/i.test(cleaned)) return '';
  return cleaned;
}

/**
 * @param {Array<Record<string, any>>} messages
 * @returns {number}
 */
function lastUserIndex(messages) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === 'user' && meaningfulUserText(messages[index].content)) return index;
  }
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === 'user') return index;
  }
  return -1;
}

/**
 * @param {Array<Record<string, any>>} messages
 * @returns {Array<Array<Record<string, any>>>}
 */
function groupAtomicUnits(messages) {
  /** @type {Array<Array<Record<string, any>>>} */
  const units = [];
  let index = 0;
  while (index < messages.length) {
    const message = messages[index];
    if (message?.role === 'assistant' && Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
      const unit = [message];
      index += 1;
      while (index < messages.length && messages[index]?.role === 'tool') {
        unit.push(messages[index]);
        index += 1;
      }
      units.push(unit);
    } else {
      units.push([message]);
      index += 1;
    }
  }
  return units;
}

/**
 * @param {Array<Record<string, any>>} messages
 * @returns {Set<Record<string, any>>}
 */
function pinnedMessages(messages) {
  const units = groupAtomicUnits(messages);
  const currentUser = lastUserIndex(messages);
  const pinned = new Set(messages.filter((message) =>
    message?.role === 'system' || message?.role === 'developer'));
  if (currentUser >= 0) pinned.add(messages[currentUser]);

  let awaitingAnswer = true;
  for (let index = units.length - 1; index >= 0; index -= 1) {
    const unit = units[index];
    const first = unit[0];
    if (first === messages[currentUser] || (first?.role === 'assistant' && !first.tool_calls?.length)) {
      awaitingAnswer = false;
    }
    if (first?.role !== 'assistant' || !Array.isArray(first.tool_calls) || first.tool_calls.length === 0) continue;
    const resultIds = new Set(unit.slice(1).map((message) => message.tool_call_id));
    if (awaitingAnswer || first.tool_calls.some((call) => !resultIds.has(call?.id))) {
      for (const message of unit) pinned.add(message);
    }
  }
  return pinned;
}

/**
 * @param {Array<Record<string, any>>} input
 * @param {Array<Record<string, any>>} output
 * @param {Set<Record<string, any>>} pinned
 * @param {Map<Record<string, any>, string>} snapshots
 * @returns {boolean}
 */
function preservesP0Invariants(input, output, pinned, snapshots) {
  if (!Array.isArray(output)) return false;
  const expectedPinned = input.filter((message) => pinned.has(message));
  const actualPinned = output.filter((message) => pinned.has(message));
  if (expectedPinned.length !== actualPinned.length
    || expectedPinned.some((message, index) => actualPinned[index] !== message)) return false;

  /** @type {Map<Record<string, any>, Set<string>>} */
  const expectedResults = new Map();
  for (const unit of groupAtomicUnits(input)) {
    const assistant = unit[0];
    if (assistant?.role !== 'assistant' || !Array.isArray(assistant.tool_calls) || assistant.tool_calls.length === 0) continue;
    expectedResults.set(assistant, new Set(unit.slice(1).map((message) => String(message.tool_call_id ?? ''))));
  }

  for (let index = 0; index < output.length; index += 1) {
    const message = output[index];
    if (message?.role === 'tool') {
      let parentIndex = index - 1;
      while (parentIndex >= 0 && output[parentIndex]?.role === 'tool') parentIndex -= 1;
      const parent = output[parentIndex];
      if (parent?.role !== 'assistant'
        || !Array.isArray(parent.tool_calls)
        || !parent.tool_calls.some((call) => call?.id === message.tool_call_id)) return false;
    }
    if (message?.role !== 'assistant' || !Array.isArray(message.tool_calls) || message.tool_calls.length === 0) continue;
    const callIds = new Set(message.tool_calls.map((call) => String(call?.id ?? '')));
    const followingIds = new Set();
    for (let next = index + 1; next < output.length && output[next]?.role === 'tool'; next += 1) {
      const toolId = String(output[next].tool_call_id ?? '');
      if (!callIds.has(toolId)) return false;
      followingIds.add(toolId);
    }
    for (const expectedId of expectedResults.get(message) ?? []) {
      if (!followingIds.has(expectedId)) return false;
    }
  }

  for (const [message, snapshot] of snapshots) {
    const index = output.indexOf(message);
    if (index < 0 || JSON.stringify(output[index]) !== snapshot) return false;
  }
  return true;
}

/**
 * @param {any} messages
 * @returns {number}
 */
function estimateFallbackTokens(messages) {
  if (!Array.isArray(messages)) return 0;
  let total = 0;
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue;
    total += 4;
    const text = contentText(message.content) || JSON.stringify(message.content ?? '');
    total += Math.ceil(String(text).length * 0.28);
    if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
      total += Math.ceil(JSON.stringify(message.tool_calls).length * 0.28);
    }
  }
  return total;
}

/**
 * @param {number} originalTokens
 * @param {number} governedTokens
 * @param {number} dropped
 * @param {boolean} degraded
 * @returns {Record<string, string>}
 */
function responseHeaders(originalTokens, governedTokens, dropped, degraded) {
  return {
    'x-mh-gov-enabled': 'true',
    'x-mh-gov-original-tokens': String(originalTokens),
    'x-mh-gov-governed-tokens': String(governedTokens),
    'x-mh-gov-saved-tokens': String(originalTokens - governedTokens),
    'x-mh-gov-dropped': String(dropped),
    'x-mh-gov-degraded': degraded ? 'true' : 'false',
  };
}

const MAX_RECENT_EVENTS = 50;
const governorStartedAt = new Date().toISOString();

/** @type {{ totalRequests: number, governedRequests: number, degradedRequests: number, totalOriginalTokens: number, totalGovernedTokens: number, totalSavedTokens: number, totalDropped: number, totalPrunedTools: number, totalDedupedTools: number, totalSanitizedTools: number }} */
const governorTotals = {
  totalRequests: 0,
  governedRequests: 0,
  degradedRequests: 0,
  totalOriginalTokens: 0,
  totalGovernedTokens: 0,
  totalSavedTokens: 0,
  totalDropped: 0,
  totalPrunedTools: 0,
  totalDedupedTools: 0,
  totalSanitizedTools: 0,
};

/** @type {Array<{ ts: string, source: string, model: string, originalTokens: number, governedTokens: number, savedTokens: number, savedPct: number, prefixCount: number, keptCount: number, dropped: number, prunedTools: number, dedupedTools: number, sanitizedTools: number, maxTotalTokens: number, budgetLevel: string, budgetSatisfied: boolean, degraded: boolean }>} */
const recentGovernorEvents = [];

/**
 * @param {{ source?: string, model?: string, originalTokens: number, governedTokens: number, savedTokens: number, prefixCount?: number, keptCount?: number, dropped: number, prunedTools?: number, dedupedTools?: number, sanitizedTools?: number, maxTotalTokens?: number, budgetLevel: string, budgetSatisfied?: boolean, degraded: boolean }} entry
 */
function recordGovernorEvent(entry) {
  governorTotals.totalRequests += 1;
  const prunedTools = Number(entry.prunedTools || 0);
  const dedupedTools = Number(entry.dedupedTools || 0);
  const sanitizedTools = Number(entry.sanitizedTools || 0);
  if (entry.degraded) {
    governorTotals.degradedRequests += 1;
  } else {
    governorTotals.governedRequests += 1;
    governorTotals.totalOriginalTokens += entry.originalTokens;
    governorTotals.totalGovernedTokens += entry.governedTokens;
    governorTotals.totalSavedTokens += entry.savedTokens;
    governorTotals.totalDropped += entry.dropped;
    governorTotals.totalPrunedTools += prunedTools;
    governorTotals.totalDedupedTools += dedupedTools;
    governorTotals.totalSanitizedTools += sanitizedTools;
  }
  const savedPct = entry.originalTokens > 0
    ? Number(((entry.savedTokens / entry.originalTokens) * 100).toFixed(1))
    : 0;
  recentGovernorEvents.unshift({
    ts: new Date().toISOString(),
    source: String(entry.source || 'unknown'),
    model: String(entry.model || 'unknown'),
    originalTokens: entry.originalTokens,
    governedTokens: entry.governedTokens,
    savedTokens: entry.savedTokens,
    savedPct,
    prefixCount: Number(entry.prefixCount || 0),
    keptCount: Number(entry.keptCount || 0),
    dropped: entry.dropped,
    prunedTools,
    dedupedTools,
    sanitizedTools,
    maxTotalTokens: Number(entry.maxTotalTokens || 0),
    budgetLevel: entry.budgetLevel,
    budgetSatisfied: Boolean(entry.budgetSatisfied),
    degraded: entry.degraded,
  });
  if (recentGovernorEvents.length > MAX_RECENT_EVENTS) {
    recentGovernorEvents.length = MAX_RECENT_EVENTS;
  }
}

/**
 * @param {Record<string, any>} [env]
 */
export function getGovernorStats(env = process.env) {
  const avgSavedPct = governorTotals.totalOriginalTokens > 0
    ? Number(((governorTotals.totalSavedTokens / governorTotals.totalOriginalTokens) * 100).toFixed(1))
    : 0;
  /** @type {Map<string, { source: string, requests: number, governed: number, degraded: number, originalTokens: number, governedTokens: number, savedTokens: number }>} */
  const bySourceMap = new Map();
  for (const ev of recentGovernorEvents) {
    const key = ev.source || 'unknown';
    let item = bySourceMap.get(key);
    if (!item) {
      item = { source: key, requests: 0, governed: 0, degraded: 0, originalTokens: 0, governedTokens: 0, savedTokens: 0 };
      bySourceMap.set(key, item);
    }
    item.requests += 1;
    if (ev.degraded) {
      item.degraded += 1;
    } else {
      item.governed += 1;
      item.originalTokens += ev.originalTokens;
      item.governedTokens += ev.governedTokens;
      item.savedTokens += ev.savedTokens;
    }
  }
  const bySource = [...bySourceMap.values()].map((item) => ({
    ...item,
    savedPct: item.originalTokens > 0 ? Number(((item.savedTokens / item.originalTokens) * 100).toFixed(1)) : 0,
  })).sort((a, b) => b.requests - a.requests);

  return {
    enabled: isGovernorEnabled(undefined, env),
    startedAt: governorStartedAt,
    ...governorTotals,
    avgSavedPct,
    bySource,
    recent: recentGovernorEvents.slice(),
  };
}

export function resetGovernorStats() {
  governorTotals.totalRequests = 0;
  governorTotals.governedRequests = 0;
  governorTotals.degradedRequests = 0;
  governorTotals.totalOriginalTokens = 0;
  governorTotals.totalGovernedTokens = 0;
  governorTotals.totalSavedTokens = 0;
  governorTotals.totalDropped = 0;
  governorTotals.totalPrunedTools = 0;
  governorTotals.totalDedupedTools = 0;
  governorTotals.totalSanitizedTools = 0;
  recentGovernorEvents.length = 0;
}

/**
 * @param {any} body
 * @returns {{
 *   body: any,
 *   enabled: boolean,
 *   degraded: boolean,
 *   originalTokens: number,
 *   governedTokens: number,
 *   savedTokens: number,
 *   dropped: number,
 *   headers: Record<string, string>,
 *   budgetLevel: string,
 *   budgetSatisfied: boolean,
 * }}
 */
function degradedOutcome(body) {
  const originalTokens = estimateFallbackTokens(body?.messages);
  recordGovernorEvent({
    model: body?.model,
    originalTokens,
    governedTokens: originalTokens,
    savedTokens: 0,
    dropped: 0,
    budgetLevel: 'degraded',
    degraded: true,
  });
  return {
    body,
    enabled: true,
    degraded: true,
    originalTokens,
    governedTokens: originalTokens,
    savedTokens: 0,
    dropped: 0,
    headers: responseHeaders(originalTokens, originalTokens, 0, true),
    budgetLevel: 'degraded',
    budgetSatisfied: false,
  };
}

/**
 * @param {string} modulePath
 * @returns {Promise<Record<string, any>>}
 */
async function loadGovernorModule(modulePath) {
  let pending = moduleCache.get(modulePath);
  if (!pending) {
    pending = import(pathToFileURL(modulePath).href).then((namespace) => {
      if (typeof namespace.governMessages !== 'function') {
        throw new TypeError('governor module does not export governMessages');
      }
      return namespace;
    });
    moduleCache.set(modulePath, pending);
  }
  try {
    return await pending;
  } catch (error) {
    moduleCache.delete(modulePath);
    throw error;
  }
}

/**
 * @param {any} body
 * @param {{ env?: Record<string, any>, modulePath?: string, governOptions?: Record<string, any>, source?: string }} [options]
 * @returns {Promise<{
 *   body: any,
 *   enabled: boolean,
 *   degraded: boolean,
 *   originalTokens: number,
 *   governedTokens: number,
 *   savedTokens: number,
 *   dropped: number,
 *   headers: Record<string, string>,
 *   budgetLevel: string,
 *   budgetSatisfied: boolean,
 * }>}
 */
export async function governChatRequest(body, options = {}) {
  if (!body || typeof body !== 'object' || !Array.isArray(body.messages)) return degradedOutcome(body);
  try {
    const env = options.env ?? process.env;
    const configuredPath = String(options.modulePath ?? env[GOVERNOR_MODULE_ENV] ?? '').trim();
    const modulePath = configuredPath ? resolve(BRIDGE_DIR, configuredPath) : DEFAULT_GOVERNOR_MODULE_PATH;
    const governor = await loadGovernorModule(modulePath);
    const messages = body.messages;
    const originalTokens = typeof governor.estimateMessagesTokens === 'function'
      ? Number(governor.estimateMessagesTokens(messages))
      : estimateFallbackTokens(messages);
    const result = await governor.governMessages(messages, options.governOptions ?? {});
    const governedTokens = Number(result?.governedTokens);
    const dropped = Array.isArray(result?.dropped)
      ? result.dropped.length
      : Number(result?.droppedCount);
    if (!Number.isFinite(originalTokens) || originalTokens < 0
      || !Number.isFinite(governedTokens) || governedTokens < 0
      || !Number.isFinite(dropped) || dropped < 0
      || !Array.isArray(result?.messages)) return degradedOutcome(body);
    const savedTokens = originalTokens - governedTokens;

    const pinned = pinnedMessages(messages);
    /** @type {Map<Record<string, any>, string>} */
    const snapshots = new Map();
    for (const message of pinned) snapshots.set(message, JSON.stringify(message));
    if (!preservesP0Invariants(messages, result.messages, pinned, snapshots)) return degradedOutcome(body);

    const governedBody = { ...body, messages: result.messages };
    const budgetLevel = typeof result?.budgetLevel === 'string' ? result.budgetLevel : 'none';
    recordGovernorEvent({
      source: options.source,
      model: body?.model,
      originalTokens,
      governedTokens,
      savedTokens,
      prefixCount: Number(result?.prefixCount || 0),
      keptCount: Number(result?.keptCount || 0),
      dropped,
      prunedTools: Number(result?.prunedTools || 0),
      dedupedTools: Number(result?.dedupedTools || 0),
      sanitizedTools: Number(result?.sanitizedTools || 0),
      maxTotalTokens: Number(result?.maxTotalTokens || 0),
      budgetLevel,
      budgetSatisfied: Boolean(result?.budgetSatisfied),
      degraded: false,
    });
    return {
      body: governedBody,
      enabled: true,
      degraded: false,
      originalTokens,
      governedTokens,
      savedTokens,
      dropped,
      headers: responseHeaders(originalTokens, governedTokens, dropped, false),
      budgetLevel,
      budgetSatisfied: Boolean(result?.budgetSatisfied),
    };
  } catch {
    return degradedOutcome(body);
  }
}
