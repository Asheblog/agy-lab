'use strict';

const { setTimeout: delay } = require('node:timers/promises');
const { watchErrorBackends } = require('./error-backends.cjs');
const { usageRecords } = require('./ssh-usage-records.cjs');

const LOOKBACK_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_PENDING = 4096;
const INTERVAL_MS = 250;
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

// Query the steps tail only for a checkpoint or a missing timestamp.
function stepRange(generations, stepCount, checkpointIndex) {
  let stepOffset = stepCount;
  for (const generation of generations) {
    if (!generation) continue;
    const { chatModel, stepIndices } = generation;
    const start = chatModel?.chatStartMetadata;
    const checkpoint = start?.checkpointIndex ?? 0;
    if (Number.isSafeInteger(checkpoint) && checkpoint > checkpointIndex && checkpoint < stepCount &&
        (checkpoint > 0 || (checkpoint === 0 && start?.stepsCoveredByCheckpoint?.length))) {
      stepOffset = Math.min(stepOffset, checkpoint);
      checkpointIndex = checkpoint;
    }
    if (!chatModel?.usage || start?.createdAt || !Array.isArray(stepIndices)) continue;
    for (const index of stepIndices) {
      if (Number.isSafeInteger(index) && index >= 0) stepOffset = Math.min(stepOffset, index);
    }
  }
  return { stepOffset, checkpointIndex };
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

async function readUsage(backend, target, signal, report) {
  let previous = target.previous;
  const { conversationId: cascadeId, summary } = target;
  // The last item can still be streaming when the summary first changes.
  let generatorOffset = Math.max(0, (previous?.generatorOffset ?? 0) - 1);
  const generators = () => readArray(backend.getGeneratorMetadata,
    { cascadeId, generatorMetadataOffset: generatorOffset, signal }, 'generatorMetadata');
  let generations = await generators();
  if (generatorOffset > 0 && !generations.length) {
    // A rollback may truncate the generations without changing trajectoryId.
    generatorOffset = 0;
    previous = undefined;
    generations = await generators();
  }
  const lastCheckpoint = previous?.checkpointIndex ?? -1;
  let { stepOffset, checkpointIndex } = stepRange(generations, summary.stepCount, lastCheckpoint);
  // Manual compaction can end a turn without a subsequent generation pointing
  // at it. Inspect just the new trailing step once that conversation settles.
  if (target.idle && previous && generatorOffset + generations.length === previous.generatorOffset &&
      (!previous.lastModifiedTime || previous.stepOffset < summary.stepCount) &&
      !generations.some(g => g?.stepIndices?.includes?.(summary.stepCount - 1))) {
    stepOffset = Math.min(stepOffset, summary.stepCount - 1);
  }
  let steps = [];
  let complete = true;
  if (stepOffset < summary.stepCount) {
    try {
      steps = await readArray(backend.getTrajectorySteps,
        { cascadeId, stepOffset, disableRehydration: true, signal }, 'steps');
      if (checkpointIndex >= stepOffset + steps.length) throw new RangeError('Missing SSH checkpoint');
    } catch (error) {
      signal.throwIfAborted();
      report('usage-steps', error);
      checkpointIndex = lastCheckpoint;
      complete = false;
    }
  }
  const records = usageRecords({ ...target, generations, generatorOffset, steps, stepOffset });
  const cursor = {
    stepOffset: summary.stepCount, checkpointIndex,
    generatorOffset: complete ? generatorOffset + generations.length : (previous?.generatorOffset ?? 0),
    lastModifiedTime: target.idle && complete ? summary.lastModifiedTime : '',
  };
  return { records, cursor };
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
      const result = await readUsage(this.backend, target, controller.signal, (stage, error) => this.report(stage, error));
      if (!controller.signal.aborted) this.save(target, result);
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
