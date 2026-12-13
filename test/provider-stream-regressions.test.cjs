'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { MAX_BODY } = require('../lab/http-body.cjs');
const { generate } = require('../lab/provider.cjs');
const { responseFrames } = require('../lab/provider-stream.cjs');
const { requestProviderStream } = require('../lab/provider-wire.cjs');
const { mockUpstream } = require('./helpers/upstream-http.cjs');

const sseHeaders = { 'content-type': 'text/event-stream' };

function chunkedResponse(chunks) {
  const stream = new ReadableStream({
    pull(controller) {
      if (chunks.length) controller.enqueue(Buffer.from(chunks.shift()));
      else controller.close();
    },
  });
  return new Response(stream, { headers: sseHeaders });
}

test('SSE accepts mixed line endings and a CRLF split between chunks', async () => {
  const body = chunkedResponse(['data: {"one":1}\n\r', 'event: next\r', '\ndata: {"two":\r\n', 'data: 2}\r\n\r', '\n']);
  const frames = await Array.fromAsync(responseFrames(body));
  assert.deepEqual(frames.map(frame => JSON.parse(frame.data)), [{ one: 1 }, { two: 2 }]);
  assert.equal(frames[1].event, 'next');
});

test('SSE caps one unterminated event and cancels the source', async () => {
  const block = Buffer.alloc(1024 * 1024, 'a');
  let remaining = MAX_BODY / block.length + 2;
  let cancelled = false;
  const stream = new ReadableStream({
    start(controller) { controller.enqueue(Buffer.from('data: ')); },
    pull(controller) {
      if (remaining--) controller.enqueue(block);
      else controller.close();
    },
    cancel() { cancelled = true; },
  });
  const frames = responseFrames(new Response(stream, { headers: sseHeaders }));
  await assert.rejects(frames.next(), /proxy size limit.*SSE/);
  assert.equal(cancelled, true);
});

test('SSE has an idle deadline, with a fresh allowance for each read', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  let controller;
  let cancelled = false;
  const stream = new ReadableStream({
    start(source) { controller = source; },
    cancel() { cancelled = true; },
  });
  const frames = responseFrames(new Response(stream, { headers: sseHeaders }), { idleTimeoutMs: 10 });
  for (const value of ['1', '2', '3']) {
    const result = frames.next();
    await nextTurn();
    context.mock.timers.tick(9);
    controller.enqueue(Buffer.from(`data: ${value}\n\n`));
    assert.equal((await result).value.data, value);
  }
  const stuck = assert.rejects(frames.next(), { code: 'MODEL_STREAM_IDLE_TIMEOUT' });
  await nextTurn();
  context.mock.timers.tick(10);
  await stuck;
  assert.equal(cancelled, true);
});

test('a native turn can wait for long reasoning before headers and between events without replay', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const { signal } = new AbortController();
  const provider = Promise.withResolvers();
  const headers = Promise.withResolvers();
  let sends = 0;
  let source;
  const result = requestProviderStream('https://example.invalid/', { signal }, {
    fetch: (_url, init) => { sends++; assert.equal(init.signal, signal); return provider.promise; },
    onResponseHeaders: headers.resolve,
  }, async response => Array.fromAsync(responseFrames(response, { signal })));
  context.mock.timers.tick(20 * 60_000);
  provider.resolve(new Response(new ReadableStream({
    start(controller) { source = controller; source.enqueue(Buffer.from('data: thinking\n\n')); },
  }), { headers: sseHeaders }));
  await headers.promise;
  await nextTurn();
  context.mock.timers.tick(20 * 60_000);
  source.enqueue(Buffer.from('data: complete\n\n'));
  source.close();
  assert.deepEqual((await result).map(frame => frame.data), ['thinking', 'complete']);
  assert.equal(sends, 1);
});

test('cancelling a native turn releases a silent stream even if its source ignores the signal', async () => {
  const controller = new AbortController();
  let cancelled = false;
  const stream = new ReadableStream({ cancel() { cancelled = true; } });
  const frames = responseFrames(new Response(stream, { headers: sseHeaders }), { signal: controller.signal });
  const read = assert.rejects(frames.next(), /caller left/);
  await nextTurn();
  controller.abort(new Error('caller left'));
  await read;
  assert.equal(cancelled, true);
});

test('a stalled 429 body is cancelled and the response status and request ID are kept', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  let cancelled = false;
  const body = new ReadableStream({ cancel() { cancelled = true; } });
  const received = Promise.withResolvers();
  const response = new Response(body, { status: 429, headers: {
    'content-type': 'application/json', 'x-request-id': 'fixture-429',
  } });
  let sends = 0;
  const result = assert.rejects(requestProviderStream('https://example.invalid/', {}, {
    fetch: async () => { sends++; return response; },
    onResponseHeaders: received.resolve,
  }, () => assert.fail('An error response must not enter generation handling')), /HTTP 429.*request_id=fixture-429/);
  await received.promise;
  context.mock.timers.tick(750);
  await result;
  assert.equal(cancelled, true);
  assert.equal(sends, 1);
});

test('an upstream response header timeout aborts the fetch without replaying it', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  let sends = 0;
  const result = assert.rejects(requestProviderStream('https://example.invalid/', { method: 'POST' }, {
    headersTimeoutMs: 10,
    fetch: (_url, { signal }) => {
      sends++;
      return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    },
  }, () => assert.fail('A stalled request has no response to consume')), { code: 'MODEL_HEADERS_TIMEOUT' });
  context.mock.timers.tick(10);
  await result;
  assert.equal(sends, 1);
});

for (const tail of ['reset', 'stalled trailer', 'service error', 'service error before reset', 'cancel']) {
  test(`Chat Completions handles ${tail} after forwarding a complete tool call`, async context => {
    let source;
    let sends = 0;
    const controller = new AbortController();
    if (tail === 'stalled trailer') context.mock.timers.enable({ apis: ['setTimeout'] });
    mockUpstream(context, () => {
      sends++;
      return new Response(new ReadableStream({
        start(stream) {
          source = stream;
          const choice = { index: 0, finish_reason: 'tool_calls', delta: { tool_calls: [{
            index: 0, id: 'call_fixture', function: { name: 'read_file', arguments: '{"path":"fixture"}' },
          }] } };
          stream.enqueue(Buffer.from(`data: ${JSON.stringify({ choices: [choice] })}\n\n`));
        },
      }), { headers: sseHeaders });
    });
    const chunks = [];
    const generation = generate({
      connection: { baseUrl: 'https://provider.example/v1', model: 'fixture', wireApi: 'chat' },
      request: { contents: [{ role: 'user', parts: [{ text: 'fixture' }] }] }, signal: controller.signal,
      onChunk(chunk) {
        chunks.push(chunk);
        if (chunk.candidates?.[0]?.finishReason !== 'STOP') return;
        if (tail === 'reset') source.error(Object.assign(new Error('synthetic disconnect'), { code: 'ECONNRESET' }));
        if (tail.startsWith('service error')) {
          const errorFrame = 'data: {"error":{"message":"explicit fixture error"}}';
          if (tail.endsWith('reset')) {
            source.enqueue(Buffer.from(errorFrame));
            setImmediate(() => source.error(Object.assign(new Error('synthetic disconnect'), { code: 'ECONNRESET' })));
          } else {
            source.enqueue(Buffer.from(errorFrame + '\n\n'));
            source.close();
          }
        }
        if (tail === 'cancel') controller.abort(new Error('fixture cancelled'));
      },
    });
    if (tail === 'stalled trailer') {
      await nextTurn();
      assert.equal(chunks.length, 1);
      context.mock.timers.tick(10_000);
      await generation;
    } else if (tail === 'reset') await generation;
    else await assert.rejects(generation, tail.startsWith('service error') ? /explicit fixture error/ : /fixture cancelled/);
    assert.equal(chunks.length, 1);
    assert.deepEqual(chunks[0].candidates[0].content.parts[0].functionCall.args, { path: 'fixture' });
    assert.equal(sends, 1);
  });
}
