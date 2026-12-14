import { analyzePureStreamSpeed, isAuxRequest } from './lab_speed_core.mjs';

const RECENT_CALLS = 50;
const ROLE_ORDER = { planner: 0, executor: 1 };
function roleOf({ role }) {
  if (role === 'execution' || role === 'executor') return 'executor';
  return role === 'planner' ? role : null;
}
const tokenCount = value => Number.isFinite(value) && value > 0 ? value : 0;
const cachePercent = (input, cached) => input + cached > 0 ? Number((100 * cached / (input + cached)).toFixed(1)) : null;

export function isExternalModelLabel(label) {
  return /^(?:agy-ext-|MODEL_PLACEHOLDER_)|·/i.test(label || '');
}

export function extractExternalSource(label) {
  const separator = label.indexOf('·');
  if (separator < 0) return '';
  return label.slice(separator + 1).trim().replace(/\s+\([^)]*\)$/, '')
    .replace(/^(ChatGPT 订阅) (?:Ultra Fast|Fast)$/i, '$1');
}

export function labSpeedModelKey(call, modelIdentity) {
  const label = call.model?.trim();
  if (!label) return '';
  const { id, effort } = modelIdentity(label);
  return JSON.stringify([call.modelEnum ?? null, id || label.toLowerCase(), effort || '', roleOf(call)]);
}

function speedView(requests, options) {
  // The sample may carry caller-owned data; only send the public history and summary.
  const { sample, ...summary } = analyzePureStreamSpeed(requests, options);
  return summary;
}

function countRequestTokens(requests) {
  let inputTokens = 0, cacheReadTokens = 0, outputTokens = 0, thinkingTokens = 0;
  let errorCount = 0, retryCount = 0;
  for (const call of requests) {
    inputTokens += tokenCount(call.inputTokens);
    cacheReadTokens += tokenCount(call.cacheReadTokens);
    outputTokens += tokenCount(call.outputTokens);
    thinkingTokens += tokenCount(call.thinkingTokens);
    errorCount += Number(Boolean(call.error || call.status === 'error'));
    retryCount += tokenCount(call.retries);
  }
  return {
    inputTokens, cacheReadTokens, outputTokens, thinkingTokens, errorCount, retryCount,
    requestCount: requests.length, totalTokens: inputTokens + cacheReadTokens + outputTokens,
    cacheHitPercent: cachePercent(inputTokens, cacheReadTokens),
  };
}

// Keep the SSH window's one-way view free of model labels, IDs and history.
export function sessionMeterStats(requests, modelIdentity) {
  if (!requests.length) return null;
  const { tps, mode } = analyzePureStreamSpeed(requests, { peakGroup: row => labSpeedModelKey(row, modelIdentity) });
  const totals = countRequestTokens(requests);
  return {
    tps, mode, input: totals.inputTokens + totals.cacheReadTokens, output: totals.outputTokens,
    count: totals.requestCount, cache: totals.cacheHitPercent,
  };
}

function summarizeCost(requests, price) {
  let totalUsd = null, nativeUsd = null, externalUsd = null, pricedCalls = 0;
  for (const call of requests) {
    const cost = price(call);
    if (cost == null) continue;
    if (isExternalModelLabel(call.model)) externalUsd = (externalUsd ?? 0) + cost;
    else nativeUsd = (nativeUsd ?? 0) + cost;
    totalUsd = (totalUsd ?? 0) + cost;
    pricedCalls++;
  }
  return { totalUsd, nativeUsd, externalUsd, pricedCalls, unpricedCalls: requests.length - pricedCalls };
}

function modelGroups(requests, keyOf) {
  const groups = new Map();
  for (const call of requests) {
    const key = keyOf(call);
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(call);
  }
  return groups;
}

function modelViews(groups, contexts, activeModelKey, helpers) {
  const { shortModelName, price } = helpers;
  const views = Array.from(groups, ([key, calls]) => {
    const last = calls.at(-1);
    const fullName = last.model;
    const cost = summarizeCost(calls, price);
    return {
      key, fullName, shortName: shortModelName(fullName), active: key === activeModelKey,
      role: roleOf(last), isExternal: isExternalModelLabel(fullName),
      recentCalls: [],
      source: extractExternalSource(fullName), calls: calls.length, speed: speedView(calls),
      totals: countRequestTokens(calls), costUsd: cost.totalUsd, pricedCalls: cost.pricedCalls, unpricedCalls: cost.unpricedCalls,
      context: contexts.get(key) ?? { usedTokens: tokenCount(last.inputTokens) + tokenCount(last.cacheReadTokens) },
    };
  });
  const counts = new Map();
  for (const model of views) counts.set(model.shortName, (counts.get(model.shortName) ?? 0) + 1);
  for (const model of views) if (counts.get(model.shortName) > 1) model.shortName = model.fullName;
  return views.sort((a, b) => (ROLE_ORDER[a.role] ?? 2) - (ROLE_ORDER[b.role] ?? 2));
}

function recentCall(call, idx, modelKey, shortName) {
  const { timestampMs, inputTokens, cacheReadTokens, outputTokens, tps, tpsMode, ttftMs } = call;
  return {
    idx, timestampMs, modelKey, shortName, isExternal: isExternalModelLabel(call.model),
    inputTokens, cacheReadTokens, outputTokens,
    cacheHitPercent: cachePercent(tokenCount(inputTokens), tokenCount(cacheReadTokens)), tps, mode: tpsMode, ttftMs,
  };
}

function collectRecentCalls(requests, models, keyOf) {
  const byKey = new Map(models.map(model => [model.key, model]));
  const recentCalls = [];
  for (let i = requests.length - 1; i >= 0; i--) {
    const call = requests[i];
    const key = keyOf(call);
    const model = byKey.get(key);
    const includeOverall = recentCalls.length < RECENT_CALLS;
    const includeModel = model && model.recentCalls.length < RECENT_CALLS;
    if (!includeOverall && !includeModel) continue;
    const row = recentCall(call, i + 1, key, model?.shortName ?? call.model);
    if (includeOverall) recentCalls.push(row);
    if (includeModel) model.recentCalls.push(row);
  }
  return recentCalls;
}

function breakdownRow(model) {
  const { key, shortName, fullName, source, isExternal, role, calls, costUsd, unpricedCalls } = model;
  return { key, shortName, fullName, source, isExternal, role, calls, costUsd, unpricedCalls,
    totalTokens: model.totals.totalTokens, tps: model.speed.tps, mode: model.speed.mode };
}

export function buildLabSpeedSession(parsed, { estimateCost, shortModelName, modelIdentity, rates, pricingOptions, cacheSavingsUsd }) {
  const allRequests = parsed.requests || [];
  const requests = allRequests.filter(call => !isAuxRequest(call));
  const keyOf = call => labSpeedModelKey(call, modelIdentity);
  const activeCall = requests.findLast(call => keyOf(call));
  const activeModelKey = activeCall ? keyOf(activeCall) : null;
  const contexts = new Map((parsed.contextWindow?.models || []).map(entry => [
    entry.key || keyOf({ ...entry, model: entry.fullName }), entry,
  ]));
  const costs = new Map(allRequests.map(call => [call, estimateCost(call, rates, pricingOptions)]));
  const price = call => costs.get(call);
  const models = modelViews(modelGroups(requests, keyOf), contexts, activeModelKey, { shortModelName, price });
  return {
    activeModelKey, models, recentCalls: collectRecentCalls(requests, models, keyOf),
    overall: {
      speed: speedView(requests, { peakGroup: keyOf }), context: parsed.contextWindow,
      totals: { ...countRequestTokens(allRequests), ...parsed.telemetry },
      cost: { ...summarizeCost(allRequests, price), cacheSavingsUsd },
      breakdown: models.map(breakdownRow),
    },
  };
}
