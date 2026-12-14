'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createNativeRoute } = require('../lab/native-route.cjs');
const { variantsFor } = require('../lab/native-models.cjs');
const { SignatureStore } = require('../lab/native-signatures.cjs');
const { Inventory } = require('../lab/cloud-inventory.cjs');
const { requestProviderStream } = require('../lab/provider-wire.cjs');
const { setImmediate: nextTurn } = require('node:timers/promises');

const MINUTE = 60_000;
const connection = { id: '0f1e2d3c-4b5a-4968-8776-655443322110', model: 'gpt-6.3-astra', authType: 'siwc' };
const model = variantsFor(connection)[0].id;
const chunk = { candidates: [{ content: { role: 'model', parts: [{ text: 'answer' }] } }] };

async function pendingGeneration(t, geminiRest = false) {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const started = Promise.withResolvers();
  const provider = Promise.withResolvers();
  const route = createNativeRoute({
    listConnections: () => [connection], getConnection: () => connection, signatures: new SignatureStore(),
    async generate(options) {
      options.onPost();
      started.resolve(options);
      return provider.promise;
    },
  });
  const writes = [];
  const response = Object.assign(new EventEmitter(), {
    writeHead(status, headers) {
      assert.ok(!this.headersSent);
      this.headersSent = true;
      this.statusCode = status;
      this.headers = headers;
    },
    write(block) { writes.push(block); return true; },
    end(block) { if (block) writes.push(block); this.writableEnded = true; },
  });
  const result = route.handle({ model, request: { contents: [] } }, response, { geminiRest });
  return { options: await started.promise, provider, response, writes, result };
}

for (const geminiRest of [false, true]) {
  const protocol = geminiRest ? 'Gemini REST' : 'Cloud Code';
  test(`${protocol} receives only empty SSE blocks during long waits before and between replies`, async t => {
    const { options, provider, response, writes, result } = await pendingGeneration(t, geminiRest);
    t.mock.timers.tick(MINUTE - 1);
    assert.equal(response.headersSent, undefined);
    t.mock.timers.tick(1);
    assert.deepEqual(writes, ['\r\n\r\n']);
    assert.equal(response.statusCode, 200);
    assert.match(response.headers['content-type'], /^text\/event-stream/);
    t.mock.timers.tick(19 * MINUTE);
    assert.equal(options.canRetryStream(), true);
    assert.equal(writes.length, 20);
    await options.onChunk(structuredClone(chunk));
    assert.equal(options.canRetryStream(), false);
    t.mock.timers.tick(MINUTE);
    assert.equal(writes.length, 21, 'active streams need no heartbeat');
    t.mock.timers.tick(19 * MINUTE);
    assert.equal(writes.length, 40);
    assert.ok(writes.every((block, i) => i === 20 || block === '\r\n\r\n'));
    assert.deepEqual(JSON.parse(writes[20].slice(6)), geminiRest ? chunk : { response: chunk });
    provider.resolve();
    const call = await result;
    assert.equal(call.postAttempts, 1);
    assert.equal(call.usageReports, 0);
    assert.equal(call.hostKeepalives, 39);
    assert.equal(options.signal.aborted, false);
    t.mock.timers.tick(10 * MINUTE);
    assert.equal(writes.length, 40);
  });

  test(`${protocol} reports a late failure after only heartbeats without inviting another generation`, async t => {
    const { provider, writes, result } = await pendingGeneration(t, geminiRest);
    t.mock.timers.tick(MINUTE);
    provider.reject(Object.assign(new Error('provider interrupted'), { transientStreamFailure: true }));
    const call = await result;
    assert.equal(call.failed, true);
    assert.equal(call.hostRetryHint, undefined);
    assert.equal(writes.length, 2);
    const [heartbeat, block] = writes;
    assert.equal(heartbeat, '\r\n\r\n');
    assert.match(block, geminiRest ? /^data: \{/ : /^\{/);
    const { error } = JSON.parse(geminiRest ? block.slice(6) : block);
    assert.equal(error.status, 'FAILED_PRECONDITION');
    assert.match(error.message, /provider interrupted/);
  });
}

test('a blocked or cancelled host stops keepalives and records the cancellation separately', async t => {
  const { options, provider, response, writes, result } = await pendingGeneration(t);
  t.mock.timers.tick(MINUTE);
  response.writableNeedDrain = true;
  t.mock.timers.tick(2 * MINUTE);
  assert.equal(writes.length, 1);
  response.writableNeedDrain = false;
  t.mock.timers.tick(MINUTE);
  response.emit('close');
  assert.equal(options.signal.aborted, true);
  t.mock.timers.tick(10 * MINUTE);
  assert.equal(writes.length, 2);
  provider.reject(options.signal.reason);
  const inventory = new Inventory();
  inventory.externalCall('/agy-lab-external/generate', { model, ...await result });
  const [call] = inventory.snapshot()[0].recentCalls;
  assert.equal(call.cancelled, true);
  assert.equal(call.failed, undefined);
  assert.equal(call.hostKeepalives, 2);
  assert.ok(Number.isInteger(call.durationMs));
  inventory.close();
});

for (const blocked of [true, false]) {
  test(`a ${blocked ? 'blocked' : 'delivered'} heartbeat gates a billable replay before headers`, async t => {
    const { options, response, provider, result } = await pendingGeneration(t);
    if (blocked) response.write = () => false;
    t.mock.timers.tick(MINUTE);
    let posts = 0;
    const reset = new TypeError('fetch failed', { cause: Object.assign(new Error('read ECONNRESET'),
      { code: 'ECONNRESET', syscall: 'read' }) });
    const task = requestProviderStream('https://fixture.invalid', { signal: options.signal }, {
      canRetryStream: options.canRetryStream, streamRetryDelay: 0,
      fetch: async () => {
        if (++posts === 1) throw reset;
        return new Response('ok');
      },
    }, upstream => upstream.text());
    if (blocked) {
      await assert.rejects(task, /ECONNRESET/);
      assert.equal(posts, 1);
      response.emit('drain');
      await nextTurn();
      assert.equal(options.canRetryStream(), true);
    } else {
      await nextTurn();
      t.mock.timers.tick(1);
      assert.equal(await task, 'ok');
      assert.equal(posts, 2);
    }
    provider.resolve();
    await result;
  });
}
