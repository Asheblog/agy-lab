'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough } = require('node:stream');
const { performance } = require('node:perf_hooks');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { createNativeRoute } = require('../lab/native-route.cjs');
const { variantsFor } = require('../lab/native-models.cjs');
const { SignatureStore } = require('../lab/native-signatures.cjs');
const { generate } = require('../lab/provider.cjs');
const { mockUpstream } = require('./helpers/upstream-http.cjs');

const MINUTE = 60_000;
const chat = { model: 'fixture', baseUrl: 'https://model.example.test/v1' };
const subscription = { model: 'gpt-6.3-astra', authType: 'siwc' };

async function start(t, settings, geminiRest = false, paused = false) {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'] });
  t.mock.method(performance, 'now', () => Date.now());
  const connection = { id: '0f1e2d3c-4b5a-4968-8776-655443322110', apiKey: 'test-key', ...settings };
  const { id: model } = variantsFor(connection)[0];
  let source;
  let cancelled = false;
  const post = mockUpstream(t, () => new Response(new ReadableStream({
    start(controller) { source = controller; },
    cancel() { cancelled = true; },
  }), { headers: { 'content-type': 'text/event-stream' } }));
  const route = createNativeRoute({
    listConnections: () => [connection], getConnection: () => connection, signatures: new SignatureStore(), generate,
  });
  const response = new PassThrough(paused ? { highWaterMark: 1 } : {});
  response.writeHead = status => {
    assert.equal(status, 200);
    response.headersSent = true;
  };
  const blocks = [];
  response.on('data', bytes => blocks.push(bytes.toString()));
  if (paused) response.pause();
  const request = { contents: [{ role: 'user', parts: [{ text: 'hello' }] }] };
  const result = route.handle({ model, request }, response, { geminiRest });
  await nextTurn();
  assert.equal(post.mock.callCount(), 1);
  async function send(event) {
    const data = event === '[DONE]' ? event : JSON.stringify(event);
    source.enqueue(Buffer.from('data: ' + data + '\n\n'));
    await nextTurn();
  }
  return { blocks, post, response, result, send, get cancelled() { return cancelled; } };
}

for (const heartbeat of [false, true]) {
  test(`a blocked host ${heartbeat ? 'heartbeat' : 'chunk'} cancels the provider after fifteen minutes without replay`, async t => {
    const run = await start(t, chat, heartbeat, true);
    if (heartbeat) t.mock.timers.tick(MINUTE);
    await run.send({ choices: [{ delta: { content: 'partial' } }] });
    assert.equal(run.response.writableNeedDrain, true);
    assert.equal(run.response.listenerCount('drain'), 1);
    if (heartbeat) assert.equal(run.response.writableLength, 4, 'no payload queued after a blocked heartbeat');
    t.mock.timers.tick(15 * MINUTE - 1);
    await nextTurn();
    assert.equal(run.response.destroyed, false);
    t.mock.timers.tick(1);
    await nextTurn();
    const call = await run.result;
    assert.equal(run.response.destroyed, true);
    assert.equal(run.response.listenerCount('drain'), 0);
    assert.equal(run.cancelled, true);
    assert.equal(run.post.mock.callCount(), 1);
    assert.equal(call.failed, true);
    assert.equal(call.cancelled, undefined);
    assert.equal(call.hostRetryHint, undefined);
    assert.deepEqual(call.transportFailures, [
      { attempt: 1, stage: 'host_write', code: 'HOST_WRITE_TIMEOUT', elapsedMs: 15 * MINUTE },
    ]);
  });
}

test('a host that resumes reading receives the pending payload once and clears its write deadline', async t => {
  const run = await start(t, chat, false, true);
  t.mock.timers.tick(MINUTE);
  t.mock.timers.tick(2 * MINUTE);
  await run.send({ choices: [{ delta: { content: 'partial' } }] });
  t.mock.timers.tick(12 * MINUTE);
  run.response.resume();
  await nextTurn();
  assert.equal(run.response.listenerCount('drain'), 0);
  t.mock.timers.tick(MINUTE);
  await run.send({ choices: [{ delta: { content: 'last' }, finish_reason: 'stop' }] });
  await run.send('[DONE]');
  const call = await run.result;
  assert.equal(call.failed, undefined);
  assert.equal(run.post.mock.callCount(), 1);
  assert.equal(run.blocks.filter(block => block.includes('partial')).length, 1);
  assert.match(run.blocks.join(''), /partial.*last.*STOP/s);
});

test('closing a blocked host immediately releases the drain wait and remains a cancellation', async t => {
  const run = await start(t, chat, false, true);
  await run.send({ choices: [{ delta: { content: 'partial' } }] });
  run.response.destroy();
  await nextTurn();
  const call = await run.result;
  assert.equal(run.cancelled, true);
  assert.equal(run.response.listenerCount('drain'), 0);
  t.mock.timers.tick(16 * MINUTE);
  assert.equal(call.cancelled, true);
  assert.equal(call.failed, undefined);
  assert.equal(call.transportFailures, undefined);
});

for (const [label, settings, geminiRest] of [
  ['Chat before first event', chat, false],
  ['ChatGPT subscription after partial output', subscription, true],
]) {
  test(`${label}: host keepalives cannot extend the fifteen-minute provider deadline`, async t => {
    const { blocks, post, response, result, send } = await start(t, settings, geminiRest);
    if (settings === subscription) {
      t.mock.timers.tick(6 * MINUTE);
      await send({ type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'partial' });
      assert.match(blocks.at(-1), /partial/);
    }
    t.mock.timers.tick(15 * MINUTE - 1);
    await nextTurn();
    assert.ok(blocks.includes('\r\n\r\n'));
    assert.equal(response.writableEnded, false);
    t.mock.timers.tick(1);
    await nextTurn();
    assert.equal(response.writableEnded, true);
    const call = await result;
    assert.equal(post.mock.callCount(), 1);
    assert.equal(call.failed, true);
    assert.equal(call.cancelled, undefined);
    assert.equal(call.hostRetryHint, undefined);
    assert.equal(call.durationMs, (settings === subscription ? 21 : 15) * MINUTE);
    assert.deepEqual(call.transportFailures.map(f => [f.stage, f.code, f.retry]),
      [['response_stream', 'MODEL_STREAM_IDLE_TIMEOUT', undefined]]);
    const block = blocks.at(-1);
    assert.match(block, geminiRest ? /^data: \{/ : /^\{/);
    const { error } = JSON.parse(geminiRest ? block.slice(6) : block);
    assert.equal(error.code, 400);
    assert.equal(error.status, 'FAILED_PRECONDITION');
    assert.match(error.message, /MODEL_STREAM_IDLE_TIMEOUT/);
  });
}

test('provider activity lets a single generation exceed fifteen minutes', async t => {
  const { blocks, post, result, send } = await start(t, chat);
  t.mock.timers.tick(14 * MINUTE);
  await send({ choices: [{ delta: { content: 'first' } }] });
  t.mock.timers.tick(14 * MINUTE);
  await send({ choices: [{ delta: { content: 'second' }, finish_reason: 'stop' }] });
  await send('[DONE]');
  const call = await result;
  assert.equal(post.mock.callCount(), 1);
  assert.equal(call.failed, undefined);
  assert.equal(call.cancelled, undefined);
  assert.match(blocks.join(''), /first.*second.*STOP/s);
});

for (const [label, settings, snapshot, empty] of [
  ['Chat', chat, usage => ({ choices: [], usage }),
    { choices: [{ delta: { tool_calls: [{ index: 0, function: {} }] } }] }],
  ['Responses', subscription, usage => ({ type: 'response.in_progress', response: { usage } }),
    { type: 'ping', delta: {}, part: {}, item: {} }],
]) {
  test(`${label} renews the wait for increasing usage but not repeated counts or empty events`, async t => {
    const { response, send, post, result } = await start(t, settings);
    await send(snapshot({ input_tokens: 1500, output_tokens: 0 }));
    t.mock.timers.tick(14 * MINUTE);
    await send(snapshot({ output_tokens: 12 }));
    t.mock.timers.tick(14 * MINUTE);
    await send(snapshot({ input_tokens: 1500, output_tokens: 12 }));
    await send(snapshot({ output_tokens: 0 }));
    await send(snapshot({ output_tokens: 12 }));
    await send(snapshot({ output_tokens: 10 }));
    await send(empty);
    t.mock.timers.tick(MINUTE - 1);
    await nextTurn();
    assert.equal(response.writableEnded, false);
    t.mock.timers.tick(1);
    await nextTurn();
    assert.equal(response.writableEnded, true);
    const call = await result;
    assert.equal(call.transportFailures[0].code, 'MODEL_STREAM_IDLE_TIMEOUT');
    assert.equal(call.durationMs, 29 * MINUTE);
    assert.equal(call.usage.promptTokenCount, 1500);
    assert.equal(call.usage.outputTokenCount, 10, 'accounting keeps the corrected value');
    assert.equal(call.usageReports, 1);
    assert.equal(post.mock.callCount(), 1);
    assert.equal(call.hostRetryHint, undefined);
  });
}
