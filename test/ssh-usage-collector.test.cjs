'use strict';

const assert = require('node:assert/strict');
const Module = require('node:module');
const { addAbortSignal, PassThrough } = require('node:stream');
const { test } = require('node:test');
const { setImmediate: tick } = require('node:timers/promises');
const { watchErrorBackends, setLocalErrorBackend, setSshErrorBackend } = require('../lab/error-backends.cjs');
const { startErrorCollector } = require('../lab/error-collector.cjs');
const { watchSshUsage } = require('../lab/ssh-usage-collector.cjs');

const now = Date.now() - 60_000;
const createdAt = new Date(now).toISOString();
const generationMethod = 'GetCascadeTrajectoryGeneratorMetadata';
const stepMethod = 'GetCascadeTrajectorySteps';

function summary(stepCount = 4, fields = {}) {
  return { stepCount, lastModifiedTime: new Date(now + stepCount).toISOString(), trajectoryId: 'track',
    status: 'CASCADE_RUN_STATUS_IDLE', summary: 'private', ...fields };
}

function generation(index, start = {}) {
  return { stepIndices: [index], chatModel: { systemPrompt: 'private', responseModel: 'gemini',
    usage: { inputTokens: 501, outputTokens: 30 }, chatStartMetadata: { createdAt, ...start } } };
}

function fixture(context, unary) {
  const streams = [];
  const calls = [];
  const failures = [];
  const saved = [];
  const removed = [];
  const file = require.resolve('../lab/error-backends.cjs');
  const original = Module._load;
  const modules = {
    '@bufbuild/protobuf': { fromJson: (_, input) => input, toJson: (_, data) => data },
    '@bufbuild/protobuf/wkt': { StructSchema: {} },
    '@connectrpc/connect-node': { compressionGzip: {} },
    '@connectrpc/connect/protocol-connect': { createTransport: options => ({
      async stream(method, signal) {
        assert.equal(method.name, 'JetboxSubscribeToSummaries');
        const stream = addAbortSignal(signal, new PassThrough({ objectMode: true }));
        streams.push(stream);
        return { message: stream };
      },
      async unary(method, signal, timeout, header, request) {
        const call = { method: method.name, signal, timeout, header, request, options };
        calls.push(call);
        return { message: await unary(call) };
      },
    }) },
  };
  Module._load = function (request, parent, isMain) {
    if (parent?.filename === file && Object.hasOwn(modules, request)) return modules[request];
    return original.call(this, request, parent, isMain);
  };
  context.after(() => { Module._load = original; });
  function connect(host = 'server') {
    const controller = new AbortController();
    setSshErrorBackend(host, { closedSignal: controller.signal, transport: {} }, { httpPort: 3300, csrfToken: 'private' });
    context.after(() => controller.abort());
    return controller;
  }
  function watch(options = {}) {
    const stop = watchSshUsage({
      onError: e => failures.push(e), onRemove: key => removed.push(key),
      ...options, record: value => { saved.push(value); options.record?.(value); },
    });
    context.after(stop);
    return stop;
  }
  return { streams, calls, failures, saved, removed, connect, watch };
}

test('SSH usage and errors share one native stream, fetch only signalled steps and ignore private fields',
  { timeout: 5000 }, async context => {
    const complete = Promise.withResolvers();
    const second = Promise.withResolvers();
    const error = Promise.withResolvers();
    const f = fixture(context, ({ method, request }) => {
      if (method === generationMethod) {
        const generations = [generation(0), generation(2, { checkpointIndex: 1 }), generation(3), generation(4)];
        return { generatorMetadata: request.generatorMetadataOffset ? generations.slice(2) : generations.slice(0, 3) };
      }
      if (!request.disableRehydration) return { steps: [{ error: { shortError: 'native failure' } }] };
      return { steps: [{ type: 23, checkpoint: { sessionSummary: 'private' },
        metadata: { createdAt, modelUsage: { outputTokens: 80 } } }, { toolCall: 'private' }] };
    });
    const stopErrors = watchErrorBackends(backend => startErrorCollector({
      ...backend, record: error.resolve, onError: error.reject,
    }).stop);
    context.after(stopErrors);
    f.watch({ record: row => (f.saved.length === 1 ? complete : second).resolve(row) });
    f.connect();
    await tick();
    assert.equal(f.streams.length, 1);
    const first = summary(4, { trajectoryMetadata: { rootConversationId: 'root', workspace: 'private' } });
    f.streams[0].write({ updates: { child: first, expired: summary(1, { lastModifiedTime: '2001-01-01T12:00:00Z' }),
      '/invalid': summary(3), invalid: summary(1, { trajectoryId: '../../private' }) } });
    const result = await complete.promise;
    assert.equal(result.hostId, 'server');
    assert.equal(result.conversationId, 'child');
    assert.deepEqual(result.summary.trajectoryMetadata, { rootConversationId: 'root' });
    assert.equal(result.records.length, 4);
    assert.deepEqual(result.cursor, { stepOffset: 4, generatorOffset: 3, lastModifiedTime: first.lastModifiedTime, checkpointIndex: 1 });
    assert.doesNotMatch(JSON.stringify(result), /private/);
    assert.deepEqual(f.calls.map(c => c.method), [generationMethod, stepMethod]);
    assert.equal(f.calls[0].header.get('x-codeium-csrf-token'), 'private');
    assert.equal(f.calls[0].options.baseUrl, 'http://127.0.0.1:3300');
    assert.deepEqual(f.calls[0].request, { cascadeId: 'child', generatorMetadataOffset: 0, includeMessages: false });
    assert.deepEqual(f.calls[1].request, { cascadeId: 'child', stepOffset: 1,
      trajectoryVerbosity: 'CLIENT_TRAJECTORY_VERBOSITY_PROD_UI', disableRehydration: true });
    f.streams[0].write({ updates: { child: first } });
    f.streams[0].write({ updates: { child: summary(5, { latestExecutorTerminationReason: 1 }) } });
    assert.equal((await error.promise).shortError, 'native failure');
    assert.equal((await second.promise).cursor.generatorOffset, 4);
    assert.deepEqual(f.calls.map(c => c.method), [generationMethod, stepMethod, stepMethod, generationMethod]);
    assert.equal(f.calls.at(-1).request.generatorMetadataOffset, 2);
    assert.deepEqual(f.failures, []);
  });

test('late activation restores unchanged sessions without reads, leaves local and disabled backends alone',
  { timeout: 5000 }, async context => {
    const f = fixture(context, () => { throw new Error('unexpected read'); });
    const stopErrors = watchErrorBackends(backend => {
      if (backend.id !== 'local') return startErrorCollector({ ...backend, record: assert.fail, onError: assert.fail }).stop;
    });
    context.after(stopErrors);
    setLocalErrorBackend(3041, 'token', 'http://127.0.0.1');
    context.after(() => setLocalErrorBackend(0));
    const connection = f.connect();
    await tick();
    const batch = { updates: { child: summary() } };
    f.streams[0].write(batch);
    await tick();
    for (let i = 0; i < 2; i++) {
      const ready = Promise.withResolvers();
      const stop = f.watch({
        readCursor: key => {
          assert.deepEqual(key, { hostId: 'server', conversationId: 'child', trajectoryId: 'track' });
          return { stepOffset: 4, generatorOffset: 3, lastModifiedTime: summary().lastModifiedTime };
        },
        record: ready.resolve,
      });
      await tick();
      assert.equal(f.streams.length, i + 2);
      const stream = f.streams.at(-1);
      stream.write(batch);
      const restored = await ready.promise;
      assert.equal(restored.restored, true);
      assert.deepEqual(restored.records, []);
      stream.write({ deletes: ['child'] });
      await tick();
      assert.deepEqual(f.removed.at(-1), { hostId: 'server', conversationId: 'child' });
      stop();
      assert.equal(stream.destroyed, false);
      assert.deepEqual(f.removed.at(-1), { hostId: 'server' });
      stream.write({ updates: { other: summary(5) } });
      await tick();
    }
    connection.abort();
    assert.equal(f.streams.at(-1).destroyed, true);
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.failures, []);
  });

test('updates during a read coalesce and reuse the resulting cursor; disconnect cancels pending reads',
  { timeout: 5000 }, async context => {
    const pending = Promise.withResolvers();
    const started = Promise.withResolvers();
    const next = Promise.withResolvers();
    const late = Promise.withResolvers();
    const f = fixture(context, call => {
      if (f.calls.length === 1) { started.resolve(); return pending.promise; }
      next.resolve(call);
      return late.promise;
    });
    f.watch();
    const connection = f.connect();
    await tick();
    const stream = f.streams[0];
    stream.write({ updates: { main: summary(4, { status: 'CASCADE_RUN_STATUS_RUNNING' }) } });
    await started.promise;
    for (let i = 5; i < 20; i++) stream.write({ updates: { main: summary(i) } });
    await tick();
    pending.resolve({ generatorMetadata: [generation(0), generation(1), generation(2)] });
    const second = await next.promise;
    assert.equal(second.request.generatorMetadataOffset, 2);
    connection.abort();
    assert.equal(second.signal.aborted, true);
    late.resolve({ generatorMetadata: [generation(3)] });
    await tick();
    assert.equal(f.saved.length, 1);
    assert.equal(f.calls.length, 2);
    assert.deepEqual(f.failures, []);
    assert.deepEqual(f.removed, [{ hostId: 'server' }]);
  });

test('stale replies from replaced connections are discarded, and step failure preserves recoverable generation usage',
  { timeout: 5000 }, async context => {
    const pending = Promise.withResolvers();
    const started = Promise.withResolvers();
    const ready = Promise.withResolvers();
    const f = fixture(context, call => {
      if (f.calls.length === 1) { started.resolve(); return pending.promise; }
      if (call.request.generatorMetadataOffset) return {};
      if (call.method === stepMethod) throw Object.assign(new Error('private'), { code: 7 });
      return { generatorMetadata: [generation(1, { checkpointIndex: 0, stepsCoveredByCheckpoint: [0] }), generation(2)] };
    });
    f.watch({ record: ready.resolve });
    const first = f.connect();
    await tick();
    f.streams[0].write({ updates: { old: summary() } });
    await started.promise;
    f.connect();
    await tick();
    first.abort();
    pending.resolve({ generatorMetadata: [generation(0)] });
    f.streams[1].write({ updates: { active: summary() } });
    const result = await ready.promise;
    assert.equal(result.conversationId, 'active');
    assert.equal(result.records.length, 2);
    assert.equal(result.cursor.lastModifiedTime, '');
    assert.equal(result.cursor.generatorOffset, 2);
    assert.equal(result.cursor.pendingStepOffset, 0);
    assert.deepEqual(f.failures, [{ hostId: 'server', code: 7, stage: 'usage-steps' }]);
    assert.equal(f.saved.length, 1);
  });

for (const [scenario, previous] of [
  ['on first connection', undefined],
  ['after an offline generation', { stepOffset: 3, generatorOffset: 0, lastModifiedTime: summary(3).lastModifiedTime }],
  ['without another generation', { stepOffset: 4, generatorOffset: 1, lastModifiedTime: summary(4).lastModifiedTime }],
]) test('standalone compaction is counted ' + scenario,
  { timeout: 5000 }, async context => {
    const ready = Promise.withResolvers();
    const f = fixture(context, ({ method, request }) => {
      if (method === generationMethod) return { generatorMetadata: [generation(3)].slice(request.generatorMetadataOffset) };
      return { steps: [{ type: 'CORTEX_STEP_TYPE_CHECKPOINT', checkpoint: { sessionSummary: 'private' },
        metadata: { createdAt, modelUsage: { inputTokens: 400, outputTokens: 30 } } }] };
    });
    f.watch({
      readCursor: () => previous,
      record: ready.resolve,
    });
    f.connect();
    await tick();
    f.streams[0].write({ updates: { chat: summary(5) } });
    const { records } = await ready.promise;
    assert.equal(f.calls.at(-1).request.stepOffset, 4);
    assert.equal(records.find(r => r.role === 'compaction').inputTokens, 400);
    assert.doesNotMatch(JSON.stringify(records), /private/);
  });

test('an incomplete timestamp lookup resumes at the affected generation and keeps valid samples',
  { timeout: 5000 }, async context => {
    const first = Promise.withResolvers();
    const second = Promise.withResolvers();
    const all = [generation(0), generation(1), generation(2, { createdAt: undefined }), generation(3)];
    const f = fixture(context, ({ method, request }) => {
      if (method === generationMethod) return { generatorMetadata: all.slice(request.generatorMetadataOffset) };
      assert.equal(request.stepOffset, 2);
      return f.saved.length ? { steps: [{ metadata: { startedAt: createdAt } }] } : {};
    });
    f.watch({
      readCursor: () => f.saved[0]?.cursor,
      record: row => (f.saved.length === 1 ? first : second).resolve(row),
    });
    const update = { updates: { session: summary(4) } };
    const initial = f.connect();
    await tick();
    f.streams[0].write(update);
    const partial = await first.promise;
    assert.equal(partial.cursor.generatorOffset, 4);
    assert.equal(partial.cursor.lastModifiedTime, '');
    assert.equal(partial.cursor.retryGeneratorOffset, 2);
    assert.deepEqual(partial.records.map(row => row.generatorIndex), [0, 1, 3]);
    initial.abort();
    f.connect();
    await tick();
    f.streams[1].write(update);
    const complete = await second.promise;
    assert.equal(f.calls[2].request.generatorMetadataOffset, 2);
    assert.deepEqual(complete.records.map(row => row.generatorIndex), [2, 3]);
    assert.equal(complete.cursor.lastModifiedTime, summary(4).lastModifiedTime);
    assert.equal(complete.cursor.pendingStepOffset, undefined);
    assert.equal(complete.cursor.retryGeneratorOffset, undefined);
  });

test('an incomplete steps tail defers recovery during live updates without reloading all generations',
  { timeout: 5000 }, async context => {
    const done = [Promise.withResolvers(), Promise.withResolvers(), Promise.withResolvers()];
    const all = [generation(0), generation(2, { checkpointIndex: 1 }), generation(3), generation(4), generation(5)];
    const f = fixture(context, ({ method, request }) => {
      if (method === generationMethod) return { generatorMetadata: all.slice(request.generatorMetadataOffset, 4 + f.saved.length) };
      if (!f.saved.length) return { steps: [{}] };
      return { steps: [{ type: 23, metadata: { createdAt, modelUsage: { outputTokens: 10 } } }] };
    });
    f.watch({ record: row => done[f.saved.length - 1].resolve(row) });
    f.connect();
    await tick();
    const send = (n, status) => f.streams[0].write({ updates: { session: summary(n, { status }) } });
    send(5, 1);
    const partial = await done[0].promise;
    assert.equal(partial.cursor.pendingStepOffset, 1);
    assert.equal(partial.cursor.lastModifiedTime, '');
    assert.equal(partial.cursor.generatorOffset, 4);
    send(6, 2);
    const live = await done[1].promise;
    assert.equal(live.cursor.pendingStepOffset, 1);
    assert.equal(live.records.at(-1).generatorIndex, 4);
    send(6, 1);
    const complete = await done[2].promise;
    assert.equal(complete.cursor.pendingStepOffset, undefined);
    assert.equal(complete.cursor.lastModifiedTime, summary(6).lastModifiedTime);
    assert.equal(complete.records.find(r => r.kind === 'checkpoint').stepIndex, 1);
    assert.deepEqual(f.calls.filter(c => c.method === generationMethod).map(c => c.request.generatorMetadataOffset), [0, 3, 4]);
    assert.deepEqual(f.calls.filter(c => c.method === stepMethod).map(c => c.request.stepOffset), [1, 1]);
  });

test('an unfinished terminal checkpoint remains pending until metadata arrives', { timeout: 5000 }, async context => {
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const f = fixture(context, ({ method, request }) => {
    if (method === generationMethod) return { generatorMetadata: [generation(1)].slice(request.generatorMetadataOffset) };
    const metadata = f.saved.length ? { createdAt, modelUsage: { outputTokens: 20 } } : {};
    return { steps: [{ type: 'CORTEX_STEP_TYPE_CHECKPOINT', metadata }] };
  });
  f.watch({ record: row => (f.saved.length === 1 ? first : second).resolve(row) });
  f.connect();
  await tick();
  const update = { updates: { session: summary(3) } };
  f.streams[0].write(update);
  const partial = await first.promise;
  assert.equal(partial.cursor.pendingStepOffset, 2);
  assert.equal(partial.cursor.lastModifiedTime, '');
  const complete = await second.promise;
  assert.equal(complete.cursor.pendingStepOffset, undefined);
  assert.equal(complete.records.find(r => r.kind === 'checkpoint').outputTokens, 20);
});

test('a settled SSH conversation reads the buffered generator pages and skips unrelated step pages',
  { timeout: 5000 }, async context => {
    const done = Promise.withResolvers();
    const f = fixture(context, ({ method, request }) => {
      if (method === generationMethod) {
        const offset = request.generatorMetadataOffset;
        if (offset === 0) return { generatorMetadata: [generation(0, { createdAt: undefined }), generation(2)] };
        if (offset === 2) return { generatorMetadata: [generation(86, { checkpointIndex: 84 })] };
        return {};
      }
      if (request.stepOffset === 0) return { steps: [{ metadata: { createdAt } }, { toolCall: 'private' }] };
      if (request.stepOffset === 84) return { steps: [{ type: 23, metadata: { createdAt, modelUsage: { inputTokens: 20 } } }] };
      throw new Error('unexpected step page');
    });
    f.watch({ record: done.resolve });
    f.connect();
    await tick();
    f.streams[0].write({ updates: { session: summary(87) } });
    const result = await done.promise;
    assert.deepEqual(f.calls.map(c => c.request.generatorMetadataOffset ?? c.request.stepOffset), [0, 2, 0, 84]);
    assert.equal(result.cursor.generatorOffset, 3);
    assert.equal(result.cursor.lastModifiedTime, summary(87).lastModifiedTime);
    assert.deepEqual(result.records.map(r => r.stepIndex), [0, 2, 86, 84]);
    assert.doesNotMatch(JSON.stringify(result), /private/);
    assert.deepEqual(f.failures, []);
  });

test('an oversized set of pages leaves a bounded, resumable SSH usage cursor',
  { timeout: 5000 }, async context => {
    const first = Promise.withResolvers();
    const next = Promise.withResolvers();
    const f = fixture(context, ({ method, request }) => {
      if (method === generationMethod) return { generatorMetadata: [generation(request.generatorMetadataOffset)] };
      return { steps: [{ type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE' }] };
    });
    f.watch({ readCursor: () => f.saved.at(-1)?.cursor,
      record: row => (f.saved.length === 1 ? first : next).resolve(row) });
    const connection = f.connect();
    await tick();
    const update = { updates: { session: summary(10) } };
    f.streams[0].write(update);
    const partial = await first.promise;
    assert.equal(partial.cursor.generatorOffset, 8);
    assert.equal(partial.cursor.lastModifiedTime, '');
    assert.equal(f.failures[0].stage, 'usage-limit');
    connection.abort();
    f.connect();
    await tick();
    f.streams[1].write(update);
    const complete = await next.promise;
    assert.deepEqual(complete.records.map(r => r.generatorIndex), [7, 8, 9]);
    assert.equal(complete.cursor.lastModifiedTime, summary(10).lastModifiedTime);
  });

test('a failed generator continuation keeps the first page and does not mark the summary complete',
  { timeout: 5000 }, async context => {
    const done = Promise.withResolvers();
    const f = fixture(context, ({ method, request }) => {
      if (method === stepMethod) return { steps: [{ type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE' }] };
      if (request.generatorMetadataOffset) throw Object.assign(new Error('private'), { code: 7 });
      return { generatorMetadata: [generation(0), generation(1)] };
    });
    f.watch({ record: done.resolve });
    f.connect();
    await tick();
    f.streams[0].write({ updates: { session: summary(5) } });
    const result = await done.promise;
    assert.equal(result.records.length, 2);
    assert.equal(result.cursor.generatorOffset, 2);
    assert.equal(result.cursor.lastModifiedTime, '');
    assert.deepEqual(f.failures, [{ hostId: 'server', stage: 'usage-page', code: 7 }]);
  });

test('a failed page during timestamp recovery does not roll back already collected generations',
  { timeout: 5000 }, async context => {
    const first = Promise.withResolvers();
    const next = Promise.withResolvers();
    const previous = { stepOffset: 4, generatorOffset: 4, checkpointIndex: -1,
      pendingStepOffset: 0, retryGeneratorOffset: 0, lastModifiedTime: '' };
    const all = [generation(0, { createdAt: undefined }), generation(1), generation(2), generation(3)];
    const f = fixture(context, ({ method, request }) => {
      if (method === stepMethod) return { steps: [{ metadata: { createdAt } }] };
      const offset = request.generatorMetadataOffset;
      if (!f.saved.length && offset === 1) throw Object.assign(new Error('private'), { code: 7 });
      return { generatorMetadata: all.slice(offset, offset + 1) };
    });
    f.watch({ readCursor: () => f.saved.at(-1)?.cursor ?? previous,
      record: row => (f.saved.length === 1 ? first : next).resolve(row) });
    f.connect();
    await tick();
    const update = { updates: { session: summary(4) } };
    f.streams[0].write(update);
    const partial = await first.promise;
    assert.equal(partial.cursor.generatorOffset, 4);
    assert.equal(partial.cursor.lastModifiedTime, '');
    assert.deepEqual(partial.records.map(row => row.generatorIndex), [0]);
    f.streams[0].write(update);
    const complete = await next.promise;
    assert.deepEqual(complete.records.map(row => row.generatorIndex), [1, 2, 3]);
    assert.equal(complete.cursor.lastModifiedTime, summary(4).lastModifiedTime);
  });

test('an idle history continues once without a new message when the first batch fills',
  { timeout: 5000 }, async context => {
    const complete = Promise.withResolvers();
    const f = fixture(context, ({ method, request }) => {
      if (method === generationMethod) return { generatorMetadata: [generation(request.generatorMetadataOffset)] };
      return { steps: [{ type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE' }] };
    });
    f.watch({ record: batch => { if (batch.cursor.lastModifiedTime) complete.resolve(batch); } });
    f.connect();
    await tick();
    f.streams[0].write({ updates: { session: summary(11) } });
    const { cursor } = await complete.promise;
    assert.equal(cursor.generatorOffset, 11);
    assert.equal(f.saved.length, 2);
    assert.equal(new Set(f.saved.flatMap(batch => batch.records.map(r => r.generatorIndex))).size, 11);
  });

test('step pagination keeps every pending checkpoint, including those between the first and last',
  { timeout: 5000 }, async context => {
    const complete = Promise.withResolvers();
    const generations = Array.from({ length: 12 }, (_, i) => generation(i * 2 + 2, { checkpointIndex: i * 2 + 1 }));
    const f = fixture(context, ({ method, request }) => {
      if (method === generationMethod) return { generatorMetadata: generations.slice(request.generatorMetadataOffset) };
      return { steps: [{ type: 23, metadata: { createdAt, modelUsage: { inputTokens: 20 } } }] };
    });
    f.watch({ record: batch => { if (batch.cursor.lastModifiedTime) complete.resolve(batch); } });
    f.connect();
    await tick();
    f.streams[0].write({ updates: { session: summary(25) } });
    const { cursor } = await complete.promise;
    assert.equal(cursor.pendingStepOffset, undefined);
    assert.equal(cursor.pendingSteps, undefined);
    assert.deepEqual(f.saved[0].cursor.pendingSteps, [17, 19, 21, 23]);
    assert.deepEqual(f.saved.flatMap(b => b.records.filter(r => r.kind === 'checkpoint').map(r => r.stepIndex)),
      generations.map((_, i) => i * 2 + 1));
  });
