'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createNativeRoute } = require('../lab/native-route.cjs');

const baseConnection = {
  id: 'dfb4a5f4-bb10-497b-a4a4-89440c342b55',
  model: 'deepseek-v4.1-flash',
  baseUrl: 'https://example.test/v1',
  effortOverride: ['high', 'max'],
  contextTokens: 500000,
};

function fakeResponse() {
  const res = new EventEmitter();
  res.headersSent = false;
  res.writableEnded = false;
  res.destroyed = false;
  res.writableFinished = false;
  res.statusCode = 200;
  res.writeHead = code => { res.statusCode = code; res.headersSent = true; return res; };
  res.write = () => true;
  res.end = () => { res.writableEnded = true; res.writableFinished = true; return res; };
  return res;
}

function makeRoute(generateImpl, connection = baseConnection) {
  const seen = [];
  const route = createNativeRoute({
    listConnections: () => [connection],
    getConnection: async () => ({ ...connection, apiKey: 'test' }),
    generate: async opts => {
      seen.push(structuredClone(opts.request));
      return generateImpl ? generateImpl(opts) : {};
    },
    slotTable: undefined,
    signatures: { track: async () => ({ conceal: async () => {} }) },
    stability: undefined,
    onCatalogueSkipped: undefined,
    activity: undefined,
    onSiwcGeneration: undefined,
  });
  return { route, seen };
}

function envelope(lastParts, endingContents) {
  const contents = endingContents || [
    { role: 'user', parts: [{ text: '帮我规划' }] },
    { role: 'model', parts: [{ text: '我来调用。' }, { functionCall: { id: 'call_plan_123', name: 'exit_plan_mode', args: { plan: 'x' } } }] },
    { role: 'model', parts: lastParts },
  ];
  return {
    model: 'agy-ext-dfb4a5f4bb10-max',
    request: { systemInstruction: { parts: [{ text: 'sys' }] }, generationConfig: { maxOutputTokens: 100 }, contents },
  };
}

const lastMessage = request => request.contents[request.contents.length - 1];
const passbackError = (field = 'reasoning_text') => Object.assign(
  new Error(`Model provider returned HTTP 400 · type=invalid_request_error · The \`${field}\` in the thinking mode must be passed back to the API.`),
  { code: 'FAILED_PRECONDITION' },
);

test('a foreign tool result gets a trailing neutral user nudge', async () => {
  const { route, seen } = makeRoute();
  await route.handle(envelope([{ functionResponse: { id: 'call_plan_123', name: 'exit_plan_mode', response: { ok: true } } }]), fakeResponse());
  assert.equal(seen[0].contents.length, 4);
  assert.equal(lastMessage(seen[0]).role, 'user');
  assert.match(lastMessage(seen[0]).parts[0].text, /请根据以上工具结果继续完成任务/);
});

test('an own external call id is recognized from streamed chunks and is not nudged', async () => {
  const { route, seen } = makeRoute(async opts => {
    await opts.onChunk({ candidates: [{ content: { parts: [{ functionCall: { id: 'call_own_1', name: 'run_command', args: {} } }] } }] });
    return {};
  });
  await route.handle(envelope([{ text: 'first' }]), fakeResponse());
  await route.handle(envelope([{ functionResponse: { id: 'call_own_1', name: 'run_command', response: { ok: true } } }]), fakeResponse());
  assert.equal(seen[1].contents.length, 3);
  assert.equal(lastMessage(seen[1]).role, 'model');
});

test('an already-ending user message is left unchanged', async () => {
  const { route, seen } = makeRoute();
  await route.handle(envelope([{ functionResponse: { id: 'call_plan_123', name: 'exit_plan_mode', response: { ok: true } } }], [
    { role: 'user', parts: [{ text: '帮我规划' }] },
    { role: 'model', parts: [{ functionCall: { id: 'call_plan_123', name: 'exit_plan_mode', args: {} } }, { functionResponse: { id: 'call_plan_123', name: 'exit_plan_mode', response: {} } }] },
    { role: 'user', parts: [{ text: '请继续' }] },
  ]), fakeResponse());
  assert.equal(seen[0].contents.length, 3);
});

test('non-DeepSeek models are never nudged', async () => {
  const other = { ...baseConnection, model: 'glm-5.3' };
  const { route, seen } = makeRoute(undefined, other);
  await route.handle(envelope([{ functionResponse: { id: 'call_plan_123', name: 'exit_plan_mode', response: { ok: true } } }]), fakeResponse());
  assert.equal(seen[0].contents.length, 3);
});

test('a bare functionCall without a function result is left unchanged', async () => {
  const { route, seen } = makeRoute();
  await route.handle(envelope([{ functionCall: { id: 'call_plan_456', name: 'exit_plan_mode', args: {} } }]), fakeResponse());
  assert.equal(seen[0].contents.length, 3);
});

test('a reasoning_text 400 triggers one nudge retry and then succeeds', async () => {
  let attempt = 0;
  const { route, seen } = makeRoute(async opts => {
    attempt++;
    if (attempt === 1) {
      await opts.onChunk({ candidates: [{ content: { parts: [{ functionCall: { id: 'call_own_2', name: 'ping', args: {} } }] } }] });
      return {};
    }
    if (attempt === 2) throw passbackError();
    return {};
  });
  await route.handle(envelope([{ text: 'first' }]), fakeResponse());
  const res = fakeResponse();
  const result = await route.handle(envelope([{ functionResponse: { id: 'call_own_2', name: 'ping', response: { ok: true } } }]), res);
  assert.equal(seen.length, 3, 'one initial + one failed + one retry');
  assert.equal(seen[1].contents.length, 3, 'first attempt has no nudge yet');
  assert.equal(seen[2].contents.length, 4, 'retry has a trailing nudge');
  assert.equal(seen[2].contents[3].role, 'user');
  assert.match(seen[2].contents[3].parts[0].text, /请根据以上工具结果继续完成任务/);
  assert.equal(result.reasoningRecovery, true);
  assert.equal(res.writableEnded, true);
  assert.equal(res.statusCode, 200, 'the client sees only the successful retry');
});

test('a reasoning_content 400 also triggers the retry path', async () => {
  let attempt = 0;
  const { route, seen } = makeRoute(async opts => {
    attempt++;
    if (attempt === 1) {
      await opts.onChunk({ candidates: [{ content: { parts: [{ functionCall: { id: 'call_own_3', name: 'ping', args: {} } }] } }] });
      return {};
    }
    if (attempt === 2) throw passbackError('reasoning_content');
    return {};
  });
  await route.handle(envelope([{ text: 'first' }]), fakeResponse());
  const res = fakeResponse();
  const result = await route.handle(envelope([{ functionResponse: { id: 'call_own_3', name: 'ping', response: { ok: true } } }]), res);
  assert.equal(seen.length, 3);
  assert.equal(result.reasoningRecovery, true);
  assert.equal(res.statusCode, 200);
});

test('a persistent 400 stops after one retry and surfaces the error', async () => {
  let attempt = 0;
  const { route, seen } = makeRoute(async opts => {
    attempt++;
    if (attempt === 1) {
      await opts.onChunk({ candidates: [{ content: { parts: [{ functionCall: { id: 'call_own_4', name: 'ping', args: {} } }] } }] });
      return {};
    }
    throw passbackError();
  });
  await route.handle(envelope([{ text: 'first' }]), fakeResponse());
  const res = fakeResponse();
  const result = await route.handle(envelope([{ functionResponse: { id: 'call_own_4', name: 'ping', response: { ok: true } } }]), res);
  assert.equal(seen.length, 3, 'must attempt at most twice for one handle');
  assert.equal(result.failed, true);
  assert.equal(res.statusCode, 400);
});

test('non-DeepSeek models do not get the retry', async () => {
  const other = { ...baseConnection, model: 'glm-5.3' };
  let attempt = 0;
  const { route, seen } = makeRoute(async opts => {
    attempt++;
    if (attempt === 1) {
      await opts.onChunk({ candidates: [{ content: { parts: [{ functionCall: { id: 'call_own_5', name: 'ping', args: {} } }] } }] });
      return {};
    }
    throw passbackError();
  }, other);
  await route.handle(envelope([{ text: 'first' }]), fakeResponse());
  const res = fakeResponse();
  const result = await route.handle(envelope([{ functionResponse: { id: 'call_own_5', name: 'ping', response: { ok: true } } }]), res);
  assert.equal(seen.length, 2);
  assert.equal(result.failed, true);
  assert.equal(res.statusCode, 400);
});