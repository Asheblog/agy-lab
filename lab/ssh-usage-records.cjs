'use strict';

const { createHash } = require('node:crypto');
const { redactErrorText } = require('./error-report.cjs');

// Non-default APIProvider values used by the native dashboard.
const providers = new Map([
  ['API_PROVIDER_INTERNAL', 1], ['API_PROVIDER_GOOGLE_VERTEX', 3],
  ['API_PROVIDER_ANTHROPIC_VERTEX', 26], ['API_PROVIDER_GOOGLE_EVERGREEN', 30],
  ['API_PROVIDER_OPENAI_VERTEX', 31], ['API_PROVIDER_OPENAI_RESPONSES_VERTEX', 32],
]);

// The same ModelUsageStats is embedded in generator metadata and checkpoint steps.
// Neither the enclosing objects nor their headers/error strings may reach disk.
function usageId(requestId) {
  return 'ssh:' + createHash('sha256').update(requestId).digest('hex');
}

function label(value) {
  if (typeof value !== 'string' || value.length > 192) return '';
  const text = value.trim();
  if (!/^[\p{L}\p{N}\p{M} .·_+:()\[\]/-]+$/u.test(text) || text.includes('://')) return '';
  return redactErrorText(text) === text ? text : '';
}

function count(value) {
  if (typeof value === 'string' && /^\d{1,10}$/.test(value)) value = Number(value);
  return Number.isInteger(value) && value >= 0 && value <= 0xffffffff ? value : 0;
}

function tokens(usage) {
  const inputTokens = count(usage?.inputTokens);
  const cacheReadTokens = count(usage?.cacheReadTokens);
  const outputTokens = count(usage?.outputTokens);
  const totalIn = inputTokens + cacheReadTokens;
  if (!totalIn && !outputTokens) return null;
  return {
    inputTokens, cacheReadTokens, outputTokens,
    cacheHitPercent: totalIn ? Number((100 * cacheReadTokens / totalIn).toFixed(1)) : null,
    // Both are details of outputTokens. Never add them to the output total.
    thinkingTokens: count(usage.thinkingOutputTokens), responseTokens: count(usage.responseOutputTokens),
  };
}

function timestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/.test(value)) return null;
  const ms = Date.parse(value);
  return ms > 0 ? ms : null;
}

function duration(value) {
  if (typeof value !== 'string' || !/^\d{1,12}(?:\.\d{1,9})?s$/.test(value)) return null;
  return Number(value.slice(0, -1) + 'e3');
}

function elapsed(start, end) {
  return start != null && end > start ? end - start : null;
}

function timing(chat, metadata, singleStep = true) {
  const start = timestamp(metadata?.createdAt) ?? timestamp(metadata?.startedAt);
  // A single generation can own several tool steps; those individual timings
  // don't measure the entire model response.
  const end = singleStep ? timestamp(metadata?.finishedGeneratingAt) ?? timestamp(metadata?.completedAt) : null;
  const visible = singleStep ? timestamp(metadata?.viewableAt) : null;
  const ttftMs = chat ? duration(chat.timeToFirstToken) ?? elapsed(start, visible) : null;
  const streamingMs = chat ? duration(chat.streamingDuration) ?? elapsed(visible, end) : null;
  const durationMs = ttftMs != null && streamingMs != null ? ttftMs + streamingMs : elapsed(start, end);
  return { timestampMs: timestamp(chat?.chatStartMetadata?.createdAt) ?? start, ttftMs, streamingMs, durationMs };
}

function modelNumber(value) {
  const slot = typeof value === 'string' && /^MODEL_PLACEHOLDER_M(\d{1,6})$/.exec(value);
  return slot ? 1000 + Number(slot[1]) : count(value);
}

function modelKey(value) {
  if (typeof value === 'string' && /^MODEL_[A-Z\d_]{1,100}$/.test(value) && value !== 'MODEL_UNSPECIFIED') {
    return modelNumber(value) || value;
  }
  return modelNumber(value);
}

function identifiers(...values) {
  return values.filter(value => typeof value === 'string' && value.length > 0 && value.length <= 1024);
}

// Provider IDs can arrive after the first usage sample. A fallback includes
// start time because rolling back a turn can reuse both trajectory and index.
function identity(batch, ids, type, index, time) {
  if (!ids.length) {
    return { id: usageId(JSON.stringify([batch.conversationId, batch.trajectoryId, type, index, time])), provisional: true };
  }
  const [id, ...aliases] = [...new Set(ids)].map(usageId);
  return aliases.length ? { id, aliases } : { id };
}

function modelFields(chat, metadata, model) {
  const info = metadata?.modelInfo;
  const responseModel = label(chat.responseModel);
  const responseModelFull = label(chat.responseModelFull);
  const serviceTier = label(chat.usage.serviceTier);
  const apiProvider = providers.get(chat.usage.apiProvider) ?? count(chat.usage.apiProvider);
  const modelEnum = modelNumber(model);
  return {
    model: label(chat.modelDisplayName) || label(info?.displayName) || responseModel || label(info?.modelName),
    ...(modelEnum && { modelEnum }),
    ...(responseModel && { responseModel }),
    ...(responseModelFull && { responseModelFull }),
    ...(apiProvider && apiProvider !== 24 && apiProvider <= 1000 && { apiProvider }),
    ...(/^[A-Za-z0-9_-]{1,64}$/.test(serviceTier) && { serviceTier }),
  };
}

function generationRecord(batch, generation, generatorIndex) {
  const chat = generation?.chatModel;
  const usage = chat?.usage;
  const counts = tokens(usage);
  if (!counts) return;
  const indices = Array.isArray(generation.stepIndices)
    ? generation.stepIndices.filter(index => Number.isSafeInteger(index) && index >= 0) : [];
  const stepIndex = indices.reduce((first, index) => first === null || index < first ? index : first, null);
  const metadata = stepIndex === null ? undefined : batch.steps.get(stepIndex - batch.stepOffset)?.metadata;
  const times = timing(chat, metadata, indices.length === 1);
  if (!times.timestampMs) return;
  const ids = identifiers(chat.customMetadata?.request_id, usage.responseId, usage.messageId);
  const model = modelKey(chat.model) || modelKey(usage.model);
  const executor = modelKey(generation.plannerConfig?.planExecuteConfig?.executionModel) || batch.executor;
  const window = chat.chatStartMetadata?.contextWindowMetadata;
  const maxTokens = count(window?.maxContextTokens);
  let role = '';
  if (model && executor) role = model === executor ? 'execution' : 'planner';
  const row = {
    conversationId: batch.conversationId, generatorIndex, stepIndex,
    ...identity(batch, ids, 'generation', generatorIndex, times.timestampMs), ...times, ...counts,
    ...(indices.length > 1 && { coveredSteps: indices }),
    ...modelFields(chat, metadata, model),
    role,
    ...(maxTokens && { context: { maxTokens, usedTokens: count(window.estimatedTokensUsed) } }),
    retries: count(chat.retries), status: counts.outputTokens ? 'success' : 'recorded',
  };
  if (generation.error) row.status = 'error';
  for (const index of indices) batch.covered.add(index);
  for (const id of ids) batch.ids.add(id);
  if (model && row.model) {
    // Never attribute a checkpoint to an arbitrary label from a reused slot.
    const known = batch.names.get(model);
    batch.names.set(model, known === undefined || known === row.model ? row.model : '');
  }
  batch.records.set(row.id, row);
}

function isCheckpointStep(step) {
  return step?.type === 23 || step?.type === 'CORTEX_STEP_TYPE_CHECKPOINT';
}

function checkpointRecord(batch, step, stepIndex) {
  if (batch.covered.has(stepIndex) || !isCheckpointStep(step)) return;
  const metadata = step.metadata;
  let usage = metadata?.modelUsage;
  if (!tokens(usage) && Array.isArray(metadata?.retryInfos)) {
    usage = metadata.retryInfos.find(retry => tokens(retry?.usage))?.usage;
  }
  const counts = tokens(usage);
  if (!counts) return;
  const times = timing(null, metadata);
  if (!times.timestampMs) return;
  const ids = identifiers(usage.responseId, usage.messageId, metadata.modelApiContentId);
  if (ids.some(id => batch.ids.has(id))) return;
  const info = metadata.modelInfo;
  const model = modelKey(usage.model) || modelKey(metadata.generatorModel);
  const cleared = step.status === 5 || step.status === 'CORTEX_STEP_STATUS_CLEARED';
  const kind = cleared || step.checkpoint?.sessionSummary ? 'compaction' : 'checkpoint';
  const key = identity(batch, ids, 'step', stepIndex, times.timestampMs);
  batch.records.set(key.id, {
    ...key, conversationId: batch.conversationId, stepIndex, ...counts, ...times, kind, role: kind,
    model: label(info?.displayName) || batch.names.get(model) || label(info?.modelName),
    retries: 0, status: counts.outputTokens ? 'success' : 'recorded',
  });
  for (const value of ids) batch.ids.add(value);
}

function usageRecords({ conversationId, trajectoryId, generations = [], generatorOffset = 0, steps = [], stepOffset = 0 }) {
  const executors = new Set(generations.map(g => modelKey(g?.plannerConfig?.planExecuteConfig?.executionModel)).filter(Boolean));
  const batch = {
    conversationId, trajectoryId, stepOffset, steps: steps instanceof Map ? steps : new Map(steps.entries()),
    executor: executors.size === 1 ? executors.values().next().value : null,
    covered: new Set(), ids: new Set(), records: new Map(), names: new Map(),
  };
  generations.forEach((generation, index) => generationRecord(batch, generation, generatorOffset + index));
  steps.forEach((step, index) => checkpointRecord(batch, step, stepOffset + index));
  return [...batch.records.values()].sort((a, b) => a.timestampMs - b.timestampMs);
}

module.exports = { usageId, usageRecords, isCheckpointStep, timestamp };
