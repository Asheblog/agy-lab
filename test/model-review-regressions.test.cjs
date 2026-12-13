'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { ExecutorWindows } = require('../lab/executor-window.cjs');
const { createNativeRoute } = require('../lab/native-route.cjs');
const { SignatureStore } = require('../lab/native-signatures.cjs');
const { PromptStability } = require('../lab/prompt-stability.cjs');
const { requestFor: chatRequest } = require('../lab/provider.cjs');
const { requestFor: responsesRequest } = require('../lab/responses.cjs');
const { signatureFor } = require('../lab/responses-output.cjs');

const connection = { id: 'fixture', model: 'coder', baseUrl: 'https://model.example.test/v1', effortOverride: [] };
const user = { role: 'user', parts: [{ text: 'Read the sample files.' }] };
const modelParts = (...parts) => ({ role: 'model', parts });
const call = (name, id, path) => ({ functionCall: { name, id, args: { path } } });
const toolResult = (name, id, response) => ({ functionResponse: { name, id, response } });
const tools = (...names) => [{ functionDeclarations: names.map(name => ({ name })) }];

function routeResponse() {
  return {
    on() {},
    writeHead(statusCode) { this.statusCode = statusCode; this.headersSent = true; },
    write(chunk) { this.lastEvent = JSON.parse(chunk.slice(6)); return true; },
    end() {},
  };
}

test('keeps the newest tool exchange when an availability update follows it', () => {
  const stability = new PromptStability();
  const send = (contents, names) => stability.apply(connection.id,
    { contents, tools: tools(...names), sessionId: 'executor' }, { describeUnavailable: true });
  send([user], ['read_file', 'write_file']);
  const output = 'start ' + 'abc'.repeat(11000) + ' end';
  const contents = [user, modelParts(call('read_file', 'recent', 'a.txt')),
    modelParts(toolResult('read_file', 'recent', output))];
  const { request, historyUpdates } = send(contents, ['read_file']);
  assert.equal(historyUpdates[0].after, contents.length);

  for (const [build, field, type, content] of [
    [chatRequest, 'messages', item => item.role === 'tool', 'content'],
    [responsesRequest, 'input', item => item.type === 'function_call_output', 'output'],
  ]) {
    const result = {};
    const executorWindow = new ExecutorWindows().bind({ limit: 8000, historyUpdates, result });
    const payload = build(connection, request, undefined, { historyUpdates, executorWindow });
    assert.match(payload[field].find(type)[content], /^start .+shortened.+ end$/s);
    assert.match(payload[field].at(-1).content, /write_file/);
    assert.equal(result.executorWindow.shortened, true);
  }
  assert.equal(contents.at(-1).parts[0].functionResponse.response, output);
});

test('pairs parallel results by ID before using unique tool names', () => {
  const contents = [user, modelParts(call('read_file', 'a', 'a.txt'), call('read_file', 'b', 'b.txt')),
    modelParts(toolResult('read_file', undefined, 'B')), modelParts(toolResult('read_file', 'a', 'A'))];
  const request = { contents, tools: tools('read_file') };
  const chat = chatRequest(connection, request);
  assert.deepEqual(chat.messages.filter(item => item.role === 'tool').map(item => [item.tool_call_id, item.content]),
    [['b', 'B'], ['a', 'A']]);
  assert.equal(chat.parallel_tool_calls, undefined);
  const responses = responsesRequest(connection, request);
  assert.deepEqual(responses.input.filter(item => item.type === 'function_call_output').map(item => [item.call_id, item.output]),
    [['b', 'B'], ['a', 'A']]);
  assert.equal(responses.parallel_tool_calls, undefined);

  delete contents.at(-1).parts[0].functionResponse.id;
  for (const [build, field] of [[chatRequest, 'messages'], [responsesRequest, 'input']]) {
    const official = { ...connection, baseUrl: 'https://api.openai.com/v1' };
    const compatible = { ...connection, ...(field === 'input' && { wireApi: 'responses' }) };
    const payload = build(official, request);
    assert.equal(payload.parallel_tool_calls, false);
    assert.equal(build(compatible, request).parallel_tool_calls, undefined);
    assert.deepEqual(payload[field].map(message => message.role), ['user', 'assistant']);
    assert.match(payload[field][1].content, /Recorded calls:.*b\.txt.*\nRecorded outputs:.*"B".*"A"/);
  }
});

test('a partially paired batch retains supported call IDs and later private reasoning in both interfaces', () => {
  function signedRead(id, path, state) {
    const part = call('read_file', id, path);
    const providerCall = { type: 'function_call', call_id: id, name: 'read_file', arguments: JSON.stringify({ path }) };
    part.thoughtSignature = signatureFor(providerCall, [{ type: 'reasoning', encrypted_content: state }]);
    return part;
  }
  const paired = signedRead('certain', 'paired.txt', 'paired-private');
  const ambiguous = signedRead('older', 'first.txt', 'omitted-private');
  const contents = [user, modelParts(ambiguous, paired, call('read_file', 'other', 'second.txt')),
    modelParts(toolResult('read_file', undefined, 'Unassigned A'), toolResult('read_file', 'certain', 'Paired data.'),
      toolResult('read_file', undefined, 'Unassigned B')),
    modelParts(signedRead('later', 'later.txt', 'later-private')),
    modelParts(toolResult('read_file', 'later', 'Later data.'))];
  const request = { contents, tools: tools('read_file') };
  const chat = chatRequest(connection, request);
  assert.deepEqual(chat.messages.flatMap(message => message.tool_calls?.map(item => item.id) ?? []), ['certain', 'later']);
  assert.deepEqual(chat.messages.filter(item => item.role === 'tool').map(item => item.content), ['Paired data.', 'Later data.']);

  const send = () => responsesRequest({ ...connection, authType: 'siwc' }, request);
  const payload = send();
  assert.equal(payload.parallel_tool_calls, undefined);
  assert.deepEqual(payload.input.filter(item => item.type === 'function_call').map(item => item.call_id), ['certain', 'later']);
  assert.deepEqual(payload.input.filter(item => item.type === 'reasoning').map(item => item.encrypted_content),
    ['paired-private', 'later-private']);
  const note = payload.input.find(item => typeof item.content === 'string' && item.content.includes('Unassigned A'));
  assert.equal(note.role, 'assistant');
  assert.match(note.content, /first\.txt.*second\.txt.*\nRecorded outputs:.*Unassigned A.*Unassigned B/);
  contents[3].parts[0].functionCall.args.path = 'edited.txt';
  assert.deepEqual(send().input.filter(item => item.type === 'reasoning').map(item => item.encrypted_content), ['paired-private']);
});

test('extra results cannot claim an unnamed call by arriving first, including across host messages', () => {
  for (const split of [false, true]) {
    const results = [toolResult('read_file', 'unknown', 'first'), toolResult('read_file', undefined, 'second')];
    const contents = [user, modelParts(call('read_file', undefined, 'one.txt'), call('read_file', 'ok', 'two.txt')),
      modelParts(toolResult('read_file', 'ok', 'verified'), ...(split ? [results[0]] : results))];
    if (split) contents.push(modelParts(results[1]));
    const payload = chatRequest(connection, { contents });
    assert.deepEqual(payload.messages.filter(item => item.role === 'tool').map(item => item.content), ['verified']);
    assert.match(payload.messages.at(-1).content, /one\.txt.*\nRecorded outputs:.*first.*second/);
  }
});

test('unpaired objects and attachments keep their history and do not impersonate the user', () => {
  const result = (id, direction, mimeType, data) => ({ functionResponse: {
    id, name: 'screenshot', response: { content: `${direction} output` },
    parts: [{ text: `${direction}:` }, { inlineData: { mimeType, data } }],
  } });
  const visibleInput = { role: 'user', parts: [{ text: 'Compare the screenshots.' }] };
  const request = { contents: [user, modelParts(call('screenshot'), call('screenshot')),
    modelParts(result('conflict', 'Right', 'image/jpeg', 'cmlnaHQ=')), visibleInput,
    modelParts(result('conflict', 'Left', 'image/png', 'bGVmdA=='), toolResult('screenshot', undefined, 'Unknown output'))] };
  const messages = chatRequest(connection, request).messages;
  assert.deepEqual(messages.map(item => item.role), ['user', 'assistant', 'user']);
  assert.match(messages[1].content, /Recorded outputs:.*Right output.*Left output.*Unknown output/);
  assert.deepEqual(messages[2].content, [
    { type: 'text', text: 'Right:' },
    { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,cmlnaHQ=' } },
    { type: 'text', text: 'Compare the screenshots.' },
    { type: 'text', text: 'Left:' },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,bGVmdA==' } },
  ]);
});

test('a missing-ID history note is retained and its large outputs can be excerpted for execution', () => {
  const contents = [user, modelParts(call('read_file', undefined, 'original a.txt'), call('read_file', undefined, 'original b.txt')),
    modelParts(toolResult('read_file', undefined, 'begin' + 'abc'.repeat(11000)), toolResult('read_file', undefined, 'other output end'))];
  const request = { contents, tools: tools('read_file') };
  for (const [build, field] of [[chatRequest, 'messages'], [responsesRequest, 'input']]) {
    const result = {};
    const executorWindow = new ExecutorWindows().bind({ limit: 8000, result });
    const output = build(connection, request, undefined, { executorWindow })[field];
    const note = output.find(item => typeof item.content === 'string' && item.content.includes('Recorded calls:'));
    assert.match(note.content, /original a\.txt.*original b\.txt.*\nRecorded outputs:.*begin.*shortened.*other output end/s);
    assert.equal(note.role, 'assistant');
    assert.equal(result.executorWindow.shortened, true);
    assert.ok(result.executorWindow.estimatedTokens <= 8000);
  }
});

test('replays private reasoning only for the original API endpoint, model and credential', async () => {
  const signedCall = { type: 'function_call', call_id: 'a', name: 'read_file', arguments: '{"path":"a.txt"}' };
  const reasoning = { type: 'reasoning', encrypted_content: 'opaque fixture' };
  const part = { ...call('read_file', 'a', 'a.txt'), thoughtSignature: signatureFor(signedCall, [reasoning]) };
  const original = { ...connection, apiKey: 'fixture-key' };
  for (const geminiRest of [false, true]) {
    let active = original;
    let lastPayload, cacheKey;
    const route = createNativeRoute({
      listConnections: () => [active], getConnection: () => active, signatures: new SignatureStore(),
      async generate({ connection: provider, request, cache, onChunk }) {
        lastPayload = responsesRequest(provider, request, undefined, cache);
        cacheKey = cache.key;
        const parts = request.contents.length === 1 ? [structuredClone(part)] : [{ text: 'Done.' }];
        await onChunk({ candidates: [{ content: modelParts(...parts), finishReason: 'STOP' }] });
      },
    });
    const options = geminiRest ? { geminiRest, cacheSessionId: 'session' } : undefined;
    async function send(contents) {
      const response = routeResponse();
      await route.handle({ model: 'agy-ext-fixture', request: { contents, ...(!geminiRest && { sessionId: 'session' }) } }, response, options);
      assert.equal(response.statusCode, 200);
      return response.lastEvent.response || response.lastEvent;
    }
    const initial = await send([user]);
    const key = cacheKey;
    const replyPart = initial.candidates[0].content.parts[0];
    if (geminiRest) replyPart.thoughtSignature = Buffer.from(replyPart.thoughtSignature, 'base64').toString();
    const contents = [user, modelParts(replyPart), modelParts(toolResult('read_file', 'a', 'Fixture result.'))];

    active = { ...original, baseUrl: original.baseUrl + '/' };
    await send(contents);
    assert.ok(lastPayload.input.some(item => item.type === 'reasoning'));
    assert.equal(cacheKey, key);

    for (const changed of [
      { baseUrl: 'https://other.example.test/v1' },
      { model: 'another-coder' },
      { apiKey: 'other-fixture-key' },
    ]) {
      active = { ...original, ...changed };
      await send(contents);
      assert.equal(lastPayload.input.some(item => item.type === 'reasoning'), false);
      assert.equal(lastPayload.input.find(item => item.type === 'function_call_output').output, 'Fixture result.');
      assert.notEqual(cacheKey, key);
    }
  }
});

test('subscription quota ignores unsent requests and retains upstream evidence', async () => {
  const subscription = { ...connection, authType: 'siwc', siwcAccountId: 'fixture-account' };
  let generate;
  const entries = [];
  const route = createNativeRoute({
    listConnections: () => [subscription], getConnection: () => subscription, signatures: new SignatureStore(),
    generate: options => generate(options), onSiwcGeneration: entry => entries.push(entry),
  });
  const send = () => route.handle({ model: 'agy-ext-fixture', request: { contents: [user] } }, routeResponse());
  generate = () => { throw new Error('Request validation failed.'); };
  await send();
  generate = ({ onPost, onTransportFailure }) => {
    onPost();
    onTransportFailure({ stage: 'connect', elapsedMs: 1 });
    throw new Error('Connection failed before sending.');
  };
  await send();
  assert.deepEqual(entries, []);

  generate = ({ onPost }) => onPost();
  await send();
  const headers = new Headers({ 'x-test-usage': 'fixture' });
  generate = ({ onResponseHeaders, onUsage }) => {
    onResponseHeaders(headers);
    onUsage({ promptTokenCount: 16 });
  };
  await send();
  generate = () => {
    throw Object.assign(new Error('Fixture limit'), { code: 'subscription_sharing_usage_limit_exceeded' });
  };
  await send();
  assert.equal(entries.length, 3);
  assert.equal(entries[1].usage.promptTokenCount, 16);
  assert.equal(entries[1].headers, headers);
  assert.equal(entries[2].limitHit, true);
});
