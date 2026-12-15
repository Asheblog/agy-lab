'use strict';

const { setTimeout: delay } = require('node:timers/promises');
const { watchErrorBackends } = require('./error-backends.cjs');
const { usageRecords, isCheckpointStep, timestamp } = require('./ssh-usage-records.cjs');

const LOOKBACK_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_PENDING = 4096;
const INTERVAL_MS = 250;
const MAX_PAGES = 8;
const TRANSIENT = new Set([4, 14, 'ECONNRESET', 'ETIMEDOUT', 'EPIPE']);

function validId(value) {
  return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(value);
}

// A summary can contain the user prompt, workspace and recent steps. Don't
// retain it in the queue or send it to the usage store.
function targetFor(conversationId, update, cutoff) {
  if (!validId(conversationId) || !validId(update?.trajectoryId)) return;
  const { trajectoryId, stepCount, lastModifiedTime, status } = update;
  if (!Number.isSafeInteger(stepCount) || stepCount < 1) return;
  if (typeof lastModifiedTime !== 'string' || !/^\d{4}-\d\d-\d\dT[\d:.+-]{8,25}Z?$/.test(lastModifiedTime)) return;
  const time = Date.parse(lastModifiedTime);
  if (!(time >= cutoff)) return;
  const trajectoryMetadata = {};
  for (const key of ['rootConversationId', 'parentConversationId']) {
    const id = update.trajectoryMetadata?.[key];
    if (validId(id)) trajectoryMetadata[key] = id;
  }
  const idle = status === 1 || status === 'CASCADE_RUN_STATUS_IDLE';
  return { conversationId, trajectoryId, time, idle, summary: { stepCount, lastModifiedTime, trajectoryMetadata } };
}

// A request can need an older checkpoint or a step timestamp. Track these
// separately so a failed step read never rewinds all successful generations.
function stepRange(target, previous, generations, generatorOffset) {
  const { stepCount } = target.summary;
  const required = new Set();
  const timestamps = new Map();
  let checkpointIndex = previous?.checkpointIndex ?? -1;
  let tailCovered = false;
  if (previous?.pendingStepOffset != null) {
    required.add(previous.pendingStepOffset);
    // An interrupted page can leave several non-contiguous checkpoints behind.
    if (previous.pendingSteps) {
      for (const index of previous.pendingSteps) required.add(index);
    } else if (checkpointIndex >= previous.pendingStepOffset) required.add(checkpointIndex);
  }
  for (const [i, generation] of generations.entries()) {
    const { chatModel, stepIndices } = generation ?? {};
    const start = chatModel?.chatStartMetadata;
    const checkpoint = start?.checkpointIndex ?? 0;
    if (Number.isSafeInteger(checkpoint) && checkpoint > checkpointIndex && checkpoint < stepCount &&
        (checkpoint > 0 || (checkpoint === 0 && start?.stepsCoveredByCheckpoint?.length))) {
      required.add(checkpoint);
      checkpointIndex = checkpoint;
    }
    if (!Array.isArray(stepIndices)) continue;
    let first = stepCount;
    for (const index of stepIndices) {
      if (index === stepCount - 1) tailCovered = true;
      if (Number.isSafeInteger(index) && index >= 0) first = Math.min(first, index);
    }
    if (chatModel?.usage && !timestamp(start?.createdAt) && first < stepCount && !timestamps.has(first)) {
      timestamps.set(first, generatorOffset + i);
      required.add(first);
    }
  }
  // An idle conversation can end in manual compaction, even on first connect
  // or if a generation and compaction both occurred while disconnected.
  if (target.idle && !tailCovered) required.add(stepCount - 1);
  let stepOffset = stepCount;
  for (const index of required) stepOffset = Math.min(stepOffset, index);
  return { stepOffset, checkpointIndex, required, timestamps };
}

function missingSteps(plan, steps = new Map()) {
  const pending = {};
  const missing = [];
  for (const index of plan.required) {
    const step = steps.get(index - plan.stepOffset);
    const metadata = step?.metadata;
    const generator = plan.timestamps.get(index);
    const time = timestamp(metadata?.createdAt) ?? timestamp(metadata?.startedAt);
    if (time || (generator == null && step?.type && !isCheckpointStep(step))) continue;
    missing.push(index);
    pending.pendingStepOffset = Math.min(pending.pendingStepOffset ?? index, index);
    if (generator != null) pending.retryGeneratorOffset = Math.min(pending.retryGeneratorOffset ?? generator, generator);
  }
  if (missing.length > 1) pending.pendingSteps = missing;
  return pending;
}

async function readArray(read, params, key) {
  let reply;
  try {
    reply = await read(params);
  } catch (error) {
    if (!TRANSIENT.has(error.code) && !TRANSIENT.has(error.cause?.code)) throw error;
    await delay(500, undefined, { signal: params.signal });
    reply = await read(params);
  }
  params.signal.throwIfAborted();
  // ProtoJSON omits empty repeated fields.
  if (!reply || typeof reply !== 'object' || Array.isArray(reply) || (key in reply && !Array.isArray(reply[key]))) {
    throw new TypeError('Invalid SSH usage response');
  }
  return reply[key] ?? [];
}

// The native service truncates both RPCs by encoded size, not row count.
// A settled turn whose final step is covered needs no extra page probe.
async function readGenerations(backend, target, signal, report) {
  let previous = target.previous;
  const { conversationId: cascadeId, summary } = target;
  let generatorOffset = Math.max(0, (previous?.generatorOffset ?? 0) - 1);
  if (target.idle && previous?.retryGeneratorOffset != null) {
    generatorOffset = Math.min(generatorOffset, previous.retryGeneratorOffset);
  }
  const read = generatorMetadataOffset => readArray(backend.getGeneratorMetadata,
    { cascadeId, generatorMetadataOffset, signal }, 'generatorMetadata');
  let page = await read(generatorOffset);
  if (generatorOffset > 0 && !page.length) {
    // A rollback may truncate the generations without changing trajectoryId.
    generatorOffset = 0;
    previous = undefined;
    page = await read(0);
  }
  const generations = [];
  for (let n = 1; page.length; n++) {
    for (const row of page) generations.push(row);
    if (!target.idle || page.some(g => Array.isArray(g?.stepIndices) &&
        g.stepIndices.includes(summary.stepCount - 1))) break;
    if (n >= MAX_PAGES) {
      report('usage-limit');
      return { previous, generations, generatorOffset, partial: true, morePages: true };
    }
    try {
      page = await read(generatorOffset + generations.length);
    } catch (error) {
      signal.throwIfAborted();
      report('usage-page', error);
      return { previous, generations, generatorOffset, partial: true };
    }
  }
  return { previous, generations, generatorOffset, partial: false };
}

async function readSteps(backend, cascadeId, plan, signal, steps) {
  let end = plan.stepOffset;
  let pages = 0;
  for (const stepOffset of [...plan.required].sort((a, b) => a - b)) {
    if (stepOffset < end) continue;
    if (++pages > MAX_PAGES) break;
    const page = await readArray(backend.getTrajectorySteps,
      { cascadeId, stepOffset, disableRehydration: true, signal }, 'steps');
    if (!page.length) break;
    end = stepOffset + page.length;
    // Skip straight to the next required index. Do not retain pages of tool output.
    page.forEach((step, i) => {
      const index = stepOffset + i;
      if (plan.required.has(index) || isCheckpointStep(step)) steps.set(index - plan.stepOffset, step);
    });
  }
}

async function readUsage(backend, target, signal, report) {
  const { conversationId: cascadeId, summary } = target;
  const { previous, generations, generatorOffset, partial, morePages } =
    await readGenerations(backend, target, signal, report);
  const plan = stepRange(target, previous, generations, generatorOffset);
  const { stepOffset, checkpointIndex } = plan;
  const steps = new Map();
  let pending = {};
  let resume = morePages && !target.retried;
  if (!target.idle && previous?.pendingStepOffset != null) {
    // During a burst of updates defer a failed tail read until the turn settles.
    pending = missingSteps(plan);
  } else if (stepOffset < summary.stepCount) {
    try {
      await readSteps(backend, cascadeId, plan, signal, steps);
      pending = missingSteps(plan, steps);
      if (pending.pendingStepOffset != null) {
        resume = target.idle && !target.retried;
        if (!resume) report('usage-steps', new RangeError('Incomplete SSH steps'));
      }
    } catch (error) {
      signal.throwIfAborted();
      report('usage-steps', error);
      pending = missingSteps(plan, steps);
    }
  }
  const records = usageRecords({ ...target, generations, generatorOffset, steps, stepOffset });
  // An incomplete reread is not evidence of rollback. Keep the stored tail
  // visible while remembering where to continue when the conversation settles.
  let next = generatorOffset + generations.length;
  if (partial && previous?.generatorOffset > next) {
    pending.retryGeneratorOffset = Math.min(next, pending.retryGeneratorOffset ?? next);
    next = previous.generatorOffset;
  }
  if (!target.idle && previous?.retryGeneratorOffset != null) {
    pending.retryGeneratorOffset = previous.retryGeneratorOffset;
  }
  const cursor = {
    stepOffset: summary.stepCount, checkpointIndex, generatorOffset: next, ...pending,
    lastModifiedTime: target.idle && !partial && pending.pendingStepOffset == null ? summary.lastModifiedTime : '',
  };
  return { records, cursor, resume };
}

function matches(target, cursor) {
  return target.idle && cursor?.lastModifiedTime === target.summary.lastModifiedTime &&
    cursor.stepOffset === target.summary.stepCount;
}

// Each SSH backend owns a serial queue. Only the most recent summary of a
// conversation can wait behind its active read. Disconnect cancels both.
class SshCollector {
  controller = new AbortController();
  queue = new Map();
  cursors = new Map();
  nextRead = 0;

  constructor(backend, options) {
    this.backend = backend;
    this.options = options;
    this.hostId = backend.id.slice('ssh:'.length);
    void backend.follow({
      signal: this.controller.signal,
      handleBatch: batch => this.handleBatch(batch),
      onError: error => this.report('usage-summaries', error),
    });
  }

  report(stage, error) {
    const code = error?.code;
    const safeCode = Number.isInteger(code) || TRANSIENT.has(code) ? code : undefined;
    try { this.options.onError({ hostId: this.hostId, stage, code: safeCode }); }
    catch { console.warn('[agy-lab] SSH 用量记录暂不可用', stage, safeCode ?? ''); }
  }

  save(target, result) {
    const { conversationId, trajectoryId, summary } = target;
    this.options.record({ hostId: this.hostId, conversationId, trajectoryId, summary, ...result });
    this.cursors.delete(conversationId);
    if (this.cursors.size >= MAX_PENDING) this.cursors.delete(this.cursors.keys().next().value);
    this.cursors.set(conversationId, { trajectoryId, cursor: result.cursor });
    const pending = this.queue.get(conversationId);
    if (pending?.trajectoryId !== trajectoryId || pending.summary.stepCount < summary.stepCount) return;
    if (matches(pending, result.cursor)) this.queue.delete(conversationId);
    else pending.previous = result.cursor;
  }

  schedule() {
    if (this.current || this.timer || this.controller.signal.aborted || !this.queue.size) return;
    this.timer = setTimeout(() => this.drain(), Math.max(0, this.nextRead - Date.now()));
  }

  async drain() {
    this.timer = undefined;
    const target = this.queue.get(this.priority) ?? this.queue.values().next().value;
    this.priority = undefined;
    if (!target) return;
    this.queue.delete(target.conversationId);
    const controller = new AbortController();
    this.current = { target, controller };
    this.nextRead = Date.now() + INTERVAL_MS;
    try {
      const { resume, ...result } = await readUsage(this.backend, target, controller.signal,
        (stage, error) => this.report(stage, error));
      if (controller.signal.aborted) return;
      this.save(target, result);
      // Resume once at the back of the queue for late steps or oversized histories.
      if (resume && !this.queue.has(target.conversationId)) {
        this.queue.set(target.conversationId, { ...target, previous: result.cursor, retried: true });
      }
    } catch (error) {
      if (!controller.signal.aborted) this.report('usage', error);
    } finally {
      this.current = undefined;
      this.schedule();
    }
  }

  remove(id) {
    this.queue.delete(id);
    this.cursors.delete(id);
    if (this.current?.target.conversationId === id) this.current.controller.abort();
    this.options.onRemove?.({ hostId: this.hostId, conversationId: id });
  }

  enqueue(target) {
    const { conversationId, trajectoryId, summary } = target;
    const active = this.current?.target.conversationId === conversationId ? this.current.target : undefined;
    const saved = this.cursors.get(conversationId);
    if ((active && (active.trajectoryId !== trajectoryId || active.summary.stepCount > summary.stepCount)) ||
        (saved && saved.trajectoryId !== trajectoryId)) this.remove(conversationId);
    const known = this.cursors.get(conversationId);
    const previous = known?.cursor ?? this.options.readCursor?.({ hostId: this.hostId, conversationId, trajectoryId });
    if (matches(target, previous)) {
      if (!known) this.save(target, { records: [], cursor: previous, restored: true });
      return;
    }
    if (previous?.stepOffset <= summary.stepCount) target.previous = previous;
    this.queue.set(conversationId, target);
  }

  handleBatch({ updates = {}, deletes = [] }) {
    for (const id of deletes) if (validId(id)) this.remove(id);
    const cutoff = Date.now() - LOOKBACK_MS;
    const targets = Object.entries(updates).map(([id, update]) => targetFor(id, update, cutoff))
      .filter(Boolean).sort((a, b) => b.time - a.time);
    for (const target of targets.slice(0, MAX_PENDING)) {
      try { this.enqueue(target); }
      catch (error) { this.report('usage-cursor', error); }
    }
    if (targets.length > MAX_PENDING || this.queue.size > MAX_PENDING) this.report('usage-limit');
    if (this.queue.size > MAX_PENDING) {
      const oldest = [...this.queue.values()].sort((a, b) => a.time - b.time).slice(0, this.queue.size - MAX_PENDING);
      for (const target of oldest) this.queue.delete(target.conversationId);
    }
    // Let an active conversation jump ahead of the initial history backfill.
    if (targets.length && this.queue.has(targets[0].conversationId)) this.priority = targets[0].conversationId;
    this.schedule();
  }

  stop() {
    this.controller.abort();
    this.current?.controller.abort();
    clearTimeout(this.timer);
    this.queue.clear();
    this.cursors.clear();
    this.options.onRemove?.({ hostId: this.hostId });
  }
}

function watchSshUsage(options) {
  return watchErrorBackends(backend => {
    if (!backend.id.startsWith('ssh:')) return;
    const collector = new SshCollector(backend, options);
    return () => collector.stop();
  });
}

module.exports = { watchSshUsage };
