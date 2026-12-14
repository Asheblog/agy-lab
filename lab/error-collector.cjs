'use strict';

const { setTimeout: delay } = require('node:timers/promises');

const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const RECONNECT_MS = 1000;
const MAX_STEP_READS = 3;
const MAX_STEP_ATTEMPTS = 3;
const STEP_RETRY_DELAY_MS = 250;
// Connect's DeadlineExceeded and Unavailable, or a broken Node transport under a Connect error.
const TRANSIENT_STEP_CODES = new Set([
  4, 14, 'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', 'ERR_HTTP2_INVALID_STREAM', 'ERR_STREAM_DESTROYED',
]);

function failureTarget(conversationId, summary, cutoff) {
  const reason = summary.latestExecutorTerminationReason;
  if (reason !== 1 && reason !== 'EXECUTOR_TERMINATION_REASON_ERROR') return;
  const status = summary.status;
  if (status && status !== 1 && status !== 'CASCADE_RUN_STATUS_IDLE') return;
  const { trajectoryId, stepCount, trajectoryMetadata } = summary;
  const summaryTime = Date.parse(summary.lastModifiedTime);
  if (!trajectoryId || !Number.isInteger(stepCount) || stepCount < 1 ||
      !Number.isFinite(summaryTime) || summaryTime < cutoff) return;
  const stepIndex = stepCount - 1;
  const key = JSON.stringify([conversationId, trajectoryId, stepIndex, summaryTime]);
  return {
    key, conversationId, trajectoryId, stepIndex, summaryTime,
    parentConversationId: trajectoryMetadata?.parentConversationId,
    rootConversationId: trajectoryMetadata?.rootConversationId,
  };
}

function failedStep(target, step, cutoff) {
  const error = step?.error ?? step?.errorMessage?.error;
  if (!error || error.isBenign) return;
  const metadata = step.metadata;
  const stepTime = [metadata?.completedAt, metadata?.finishedGeneratingAt, metadata?.createdAt]
    .map(value => Date.parse(value)).find(Number.isFinite);
  const occurred = stepTime ?? target.summaryTime;
  if (occurred < cutoff) return;
  const { conversationId, trajectoryId, parentConversationId, rootConversationId, stepIndex } = target;
  return {
    occurredAt: new Date(occurred).toISOString(),
    ...(stepTime === undefined && { timeSource: 'summary' }),
    conversationId, trajectoryId, parentConversationId, rootConversationId, stepIndex,
    model: metadata?.modelInfo?.modelName ?? metadata?.modelInfo?.displayName ??
      metadata?.generatorModel ?? metadata?.requestedModel?.model ?? metadata?.requestedModel?.alias,
    errorId: error.errorId, errorCode: error.errorCode, userErrorMessage: error.userErrorMessage,
    shortError: error.shortError, fullError: error.fullError,
  };
}

function notifyError(onError, stage, error) {
  const code = error?.code ?? error?.name;
  const knownCode = Number.isInteger(code) || (typeof code === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,47}$/.test(code));
  onError({ stage, code: knownCode ? code : undefined });
}

function isTransientStepError(error) {
  for (let cause = error; cause; cause = cause.cause) {
    if (TRANSIENT_STEP_CODES.has(cause.code)) return true;
  }
  return false;
}

function updateTarget(watch, { trajectoryId, stepCount }) {
  if (watch.trajectoryId !== trajectoryId || watch.stepCount > stepCount) watch.revision++;
  watch.trajectoryId = trajectoryId;
  watch.stepCount = stepCount;
}

async function followSummaries({ subscribeSummaries, signal, handleBatch, onError }) {
  let reconnectDelay = RECONNECT_MS;
  while (!signal.aborted) {
    try {
      for await (const batch of await subscribeSummaries({ signal })) {
        if (signal.aborted) break;
        reconnectDelay = RECONNECT_MS;
        handleBatch(batch);
      }
    } catch (error) {
      if (!signal.aborted) notifyError(onError, 'summaries', error);
    }
    if (signal.aborted) return;
    try {
      await delay(reconnectDelay, undefined, { signal });
      reconnectDelay = Math.min(reconnectDelay * 2, 30000);
    } catch (error) {
      if (!signal.aborted) throw error;
    }
  }
}

function startErrorCollector({ subscribeSummaries, follow = followSummaries, getTrajectorySteps, record, onError, now = Date.now }) {
  const controller = new AbortController();
  const { signal } = controller;
  const queue = new Map();
  const active = new Map();
  const processed = new Map();
  const outstanding = new Map();
  let pruneAt = 0;

  function handleBatch({ updates = {}, deletes = [] }) {
    const current = now();
    const cutoff = current - RETENTION_MS;
    if (current >= pruneAt) {
      for (const [key, time] of processed) if (time < cutoff) processed.delete(key);
      pruneAt = current + 60 * 60 * 1000;
    }
    for (const id of deletes) {
      const watch = outstanding.get(id);
      if (watch) watch.revision++;
    }
    for (const [id, summary] of Object.entries(updates)) {
      let watch = outstanding.get(id);
      if (watch) updateTarget(watch, summary);
      const target = failureTarget(id, summary, cutoff);
      if (!target || processed.has(target.key) || active.has(target.key) || queue.has(target.key)) continue;
      if (!watch) {
        watch = { trajectoryId: target.trajectoryId, stepCount: summary.stepCount, revision: 0, count: 0 };
        outstanding.set(id, watch);
      }
      watch.count++;
      queue.set(target.key, { ...target, watch, revision: watch.revision });
    }
    drain();
  }

  function isCurrent({ watch, revision, summaryTime }) {
    return !signal.aborted && watch.revision === revision && summaryTime >= now() - RETENTION_MS;
  }

  async function readFailedStep(target) {
    const { conversationId, stepIndex } = target;
    for (let attempt = 1; isCurrent(target); attempt++) {
      try {
        const { steps } = await getTrajectorySteps({ cascadeId: conversationId, stepOffset: stepIndex, signal });
        return steps?.[0];
      } catch (error) {
        if (attempt === MAX_STEP_ATTEMPTS || !isTransientStepError(error)) throw error;
      }
      await delay(STEP_RETRY_DELAY_MS, undefined, { signal });
    }
  }

  async function capture(target) {
    try {
      const step = await readFailedStep(target);
      if (!isCurrent(target)) return;
      // The first result is the requested failed step. The trajectory may already have moved on.
      const report = failedStep(target, step, now() - RETENTION_MS);
      if (report) record(report);
      if (step?.error || step?.errorMessage?.error) processed.set(target.key, target.summaryTime);
    } catch (error) {
      if (!signal.aborted) notifyError(onError, 'step', error);
    }
  }

  function drain() {
    while (!signal.aborted && active.size < MAX_STEP_READS && queue.size) {
      const [key, target] = queue.entries().next().value;
      queue.delete(key);
      const reading = capture(target).finally(() => {
        active.delete(key);
        if (--target.watch.count === 0) outstanding.delete(target.conversationId);
        drain();
      });
      active.set(key, reading);
    }
  }

  const done = (async () => {
    await follow({ subscribeSummaries, signal, handleBatch, onError });
    queue.clear();
    await Promise.all(active.values());
  })();

  return { stop: () => controller.abort(), done };
}

module.exports = { startErrorCollector, followSummaries };
