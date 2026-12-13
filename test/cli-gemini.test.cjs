'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { createDesktopGeminiHandler, createGeminiRestHandler } = require('../lab/gemini-rest.cjs');
const { createNativeRoute } = require('../lab/native-route.cjs');
const { SignatureStore, CLI_SIGNATURE_PREFIX, PLACEHOLDER_SIGNATURE } = require('../lab/native-signatures.cjs');
const { PromptStability } = require('../lab/prompt-stability.cjs');
const { generate } = require('../lab/provider.cjs');

async function listen(handler) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}

async function fixture(context, {
  toolOnFirst = false, responses = false, maxRequestBody, appDataDir, desktop = false, activity,
} = {}) {
  const calls = [];
  const provider = await listen(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    calls.push({ headers: request.headers, body: JSON.parse(Buffer.concat(chunks)) });
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    if (responses) {
      const output = calls.length === 1 ? [
        { type: 'reasoning', encrypted_content: 'provider-private-reasoning' },
        { type: 'function_call', call_id: 'call_fixture', name: 'read_file', arguments: '{"Path":"fixture.txt"}' },
      ] : [];
      const events = [
        ...(calls.length === 1 ? [] : [{ type: 'response.output_text.delta', delta: 'Hello from Lab' }]),
        { type: 'response.completed', response: { status: 'completed', output } },
      ];
      response.end(events.map(value => `data: ${JSON.stringify(value)}\n\n`).join('') + 'data: [DONE]\n\n');
      return;
    }
    if (toolOnFirst && calls.length === 1) {
      const events = [
        { choices: [{ index: 0, delta: { tool_calls: [{
          index: 0, id: 'call_fixture', function: { name: 'read_file', arguments: '{"Path":"fixture.txt"}' },
        }] } }] },
        { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
      ];
      response.end(events.map(value => `data: ${JSON.stringify(value)}\n\n`).join('') + 'data: [DONE]\n\n');
      return;
    }
    response.end([
      { choices: [{ index: 0, delta: { content: 'Hello from Lab' } }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      { usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } },
    ].map(value => `data: ${JSON.stringify(value)}\n\n`).join('') + 'data: [DONE]\n\n');
  });
  const connection = {
    id: '12345678-abcd-4000-8000-123456789abc', model: 'external-model',
    baseUrl: provider.url + '/v1', contextTokens: 32000, ...(responses ? { wireApi: 'responses' } : {}),
  };
  const otherConnection = { ...connection, id: 'abcdef12-3456-4000-8000-123456789abc', model: 'other-model' };
  const listConnections = () => responses ? [connection, otherConnection] : [connection];
  const route = createNativeRoute({
    listConnections,
    getConnection: async id => ({ ...listConnections().find(item => item.id === id), apiKey: 'provider-test-key' }),
    generate, signatures: new SignatureStore(), stability: new PromptStability(), activity,
  });
  const createHandler = desktop ? createDesktopGeminiHandler : createGeminiRestHandler;
  const token = desktop ? 'local-gemini-capability' : 'cli-test-key';
  const cli = await listen(createHandler({ route, listConnections, token, maxRequestBody, appDataDir }));
  context.after(async () => {
    for (const { server } of [cli, provider]) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  });
  return { ...cli, calls, providerUrl: provider.url, route, token };
}

test('lists only Lab models for the local capability key', async context => {
  const { url, providerUrl } = await fixture(context);
  const headers = { 'x-goog-api-key': 'cli-test-key' };
  const models = await fetch(url + '/models', { headers }).then(response => response.json());
  assert.deepEqual(models.models, [{
    id: 'agy-ext-12345678abcd', label: 'external-model · ' + new URL(providerUrl).host,
    contextTokens: 32000,
  }]);
  assert.equal((await fetch(url + '/models')).status, 401);
  assert.equal((await fetch(url + '/models', { headers: { ...headers, authorization: 'Bearer unrelated' } })).status, 401);
  assert.equal((await fetch(url + '/v1beta/models/gemini:streamGenerateContent', {
    method: 'POST', headers, body: '{}',
  })).status, 404);
});

test('rejects an oversized CLI generation before calling the model route', async context => {
  const { url, route } = await fixture(context, { maxRequestBody: 1024 });
  const handle = context.mock.method(route, 'handle');
  const response = await fetch(url + '/v1beta/models/agy-ext-12345678abcd:streamGenerateContent', {
    method: 'POST', headers: { 'x-goog-api-key': 'cli-test-key', 'content-type': 'application/json' },
    body: JSON.stringify({ contents: [{ parts: [{ text: 'x'.repeat(2048) }] }] }),
  });
  assert.equal(response.status, 413);
  assert.equal(response.headers.get('connection'), 'close');
  assert.deepEqual(await response.json(), { error: { code: 413, message: 'Request body exceeds the proxy limit' } });
  assert.equal(handle.mock.callCount(), 0);
});

test('replays private Responses reasoning only for the matching connection and call history', async context => {
  const { url, calls } = await fixture(context, { responses: true });
  const send = (id, contents) => fetch(url + `/v1beta/models/${id}:streamGenerateContent?alt=sse`, {
    method: 'POST', headers: { 'x-goog-api-key': 'cli-test-key' },
    body: JSON.stringify({ contents }),
  });
  const user = { role: 'user', parts: [{ text: 'Read fixture.txt' }] };
  const first = await send('agy-ext-12345678abcd', [user]);
  const output = await first.text();
  const events = output.trim().split(/\r?\n\r?\n/).map(event => JSON.parse(event.slice('data: '.length)));
  const part = events.flatMap(event => event.candidates?.[0]?.content?.parts || [])
    .find(value => value.functionCall);
  assert.ok(Buffer.from(part.thoughtSignature, 'base64').toString().startsWith(CLI_SIGNATURE_PREFIX));
  assert.doesNotMatch(output, /provider-private-reasoning/);
  const result = { role: 'user', parts: [{
    functionResponse: { id: 'call_fixture', name: 'read_file', response: { text: 'file contents' } },
  }] };
  const history = [user, { role: 'model', parts: [part] }, result];
  assert.equal((await send('agy-ext-12345678abcd', history)).status, 200);
  assert.ok(calls[1].body.input.some(item => item.type === 'reasoning' && item.encrypted_content === 'provider-private-reasoning'));

  const changed = structuredClone(history);
  changed[0].parts[0].text = 'A different conversation';
  assert.equal((await send('agy-ext-12345678abcd', changed)).status, 200);
  assert.equal(calls[2].body.input.some(item => item.type === 'reasoning'), false);
  assert.equal((await send('agy-ext-abcdef123456', history)).status, 200);
  assert.equal(calls[3].body.input.some(item => item.type === 'reasoning'), false);

  const changedCall = structuredClone(history);
  changedCall[1].parts[0].functionCall.args.Path = 'other.txt';
  assert.equal((await send('agy-ext-12345678abcd', changedCall)).status, 200);
  assert.equal(calls[4].body.input.some(item => item.type === 'reasoning'), false);
});

test('keeps CLI and desktop tool catalogues separate for the same connection', async context => {
  const { url, calls, route } = await fixture(context);
  const requestFor = name => ({
    contents: [{ role: 'user', parts: [{ text: 'Hello' }] }],
    tools: [{ functionDeclarations: [{ name, parameters: { type: 'OBJECT', properties: {} } }] }],
  });
  const desktop = await listen((request, response) => route.handle({
    model: 'agy-ext-12345678abcd', request: requestFor('desktop_tool'),
  }, response));
  context.after(async () => {
    desktop.server.closeAllConnections();
    await new Promise(resolve => desktop.server.close(resolve));
  });
  const sendDesktop = () => fetch(desktop.url, { method: 'POST' }).then(response => response.text());
  const sendCli = () => fetch(url + '/v1beta/models/agy-ext-12345678abcd:streamGenerateContent', {
    method: 'POST', headers: { 'x-goog-api-key': 'cli-test-key' },
    body: JSON.stringify(requestFor('cli_tool')),
  }).then(response => response.text());
  await sendDesktop();
  await sendCli();
  await sendDesktop();
  assert.deepEqual(calls.map(call => call.body.tools.map(tool => tool.function.name)), [
    ['desktop_tool'], ['cli_tool'], ['desktop_tool'],
  ]);
});

test('encodes tool signatures for Gemini REST and accepts the returned tool result', async context => {
  const { url, calls } = await fixture(context, { toolOnFirst: true });
  const endpoint = url + '/v1beta/models/agy-ext-12345678abcd:streamGenerateContent?alt=sse';
  const send = body => fetch(endpoint, {
    method: 'POST', headers: { 'x-goog-api-key': 'cli-test-key' }, body: JSON.stringify(body),
  });
  const user = { role: 'user', parts: [{ text: 'Read fixture.txt' }] };
  const first = await send({ contents: [user] });
  const events = (await first.text()).trim().split(/\r?\n\r?\n/)
    .map(event => JSON.parse(event.slice('data: '.length)));
  const toolCall = events.flatMap(event => event.candidates?.[0]?.content?.parts || [])
    .find(part => part.functionCall);
  assert.equal(Buffer.from(toolCall.thoughtSignature, 'base64').toString(), PLACEHOLDER_SIGNATURE);
  const result = { role: 'user', parts: [{
    functionResponse: { id: 'call_fixture', name: 'read_file', response: { text: 'file contents' } },
  }] };
  const second = await send({ contents: [user, { role: 'model', parts: [toolCall] }, result] });
  assert.equal(second.status, 200);
  assert.match(await second.text(), /Hello from Lab/);
  assert.equal(calls[1].body.messages.at(-1).content, '{"text":"file contents"}');
});

test('accepts the CLI Gemini stream and sends an unwrapped response from the selected provider', async context => {
  const { url, calls } = await fixture(context);
  const pathname = '/v1beta/models/127.0.0.1:9876/models/agy-ext-12345678abcd:streamGenerateContent?alt=sse';
  const body = { contents: [{ role: 'user', parts: [{ text: 'Hi' }] }] };
  const response = await fetch(url + pathname, {
    method: 'POST', headers: { 'x-goog-api-key': 'cli-test-key', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  assert.equal(response.status, 200);
  const chunks = (await response.text()).trim().split(/\r?\n\r?\n/)
    .map(event => JSON.parse(event.slice('data: '.length)));
  assert.equal(chunks[0].candidates[0].content.parts[0].text, 'Hello from Lab');
  assert.equal(chunks[0].modelVersion, 'external-model');
  assert.equal(chunks.at(-1).usageMetadata.totalTokenCount, 5);
  assert.equal(chunks.at(-1).modelVersion, 'external-model');
  assert.equal(chunks[0].response, undefined);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.model, 'external-model');
  assert.equal(calls[0].headers.authorization, 'Bearer provider-test-key');
  assert.equal(calls[0].headers['x-goog-api-key'], undefined);
  assert.equal((await fetch(url + pathname, {
    method: 'POST', headers: { 'x-goog-api-key': 'cli-test-key' }, body: 'not json',
  })).status, 400);
  for (const invalid of [
    { contents: [null] },
    { contents: [{ parts: null }] },
    { contents: [{ parts: [null] }] },
    { contents: [{ parts: [{ thoughtSignature: 42 }] }] },
  ]) {
    const invalidResponse = await fetch(url + pathname, {
      method: 'POST', headers: { 'x-goog-api-key': 'cli-test-key' }, body: JSON.stringify(invalid),
    });
    assert.equal(invalidResponse.status, 400);
  }
  assert.equal(calls.length, 1);
});

test('desktop Gemini REST restricts requests to local Lab generations', async context => {
  const { calls, url, token } = await fixture(context, { desktop: true });
  const modelPath = '/v1beta/models/agy-ext-12345678abcd:streamGenerateContent';
  const headers = { 'x-goog-api-key': token };
  const send = (target, requestHeaders = headers, body = '{}', method = 'POST') => new Promise((resolve, reject) => {
    const req = http.request(url, { path: target, headers: requestHeaders, method }, response => {
      response.resume();
      response.on('end', () => resolve(response.statusCode));
    });
    req.on('error', reject);
    req.end(body);
  });
  for (const denied of [
    {},
    { 'x-goog-api-key': 'not-the-local-capability' },
    { ...headers, origin: 'https://example.test' },
    { ...headers, authorization: '' },
    { ...headers, 'proxy-authorization': 'unrelated' },
  ]) {
    assert.equal(await send(modelPath, denied), 401);
  }
  for (const invalid of [
    '/models',
    '/v1beta/models/gemini-4-neon:streamGenerateContent',
    '/v1beta/models/agy-ext-deleted:streamGenerateContent',
    '/v1beta/models/example.test/models/agy-ext-12345678abcd:streamGenerateContent',
    '/unrelated/..' + modelPath,
    'http://127.0.0.1' + modelPath,
    modelPath + '?key=ignored',
  ]) {
    assert.equal(await send(invalid), 404, invalid);
  }
  assert.equal(await send(modelPath, headers, '', 'GET'), 404);
  assert.equal(await send(modelPath, headers, '{"contents":[],"tools":[null]}'), 400);
  assert.equal(await send(modelPath, headers, '{"contents":[],"systemInstruction":{"parts":[null]}}'), 400);
  assert.equal(calls.length, 0);
});

test('desktop Gemini REST preserves scoped reasoning, tools, and conversation activity', async context => {
  const appDataDir = path.resolve('tmp', 'fake-agy', 'gemini', 'agy-lab');
  const activity = {
    begin: context.mock.fn(() => ({ end() {}, update() {} })),
  };
  const { calls, url, token } = await fixture(context, { desktop: true, appDataDir, activity, responses: true });
  const id = 'abcd5678-abcd-4000-8000-123456789abc';
  const modelPath = '/v1beta/models/127.0.0.1:9876/models/agy-ext-12345678abcd:streamGenerateContent?alt=sse';
  const tools = [{ functionDeclarations: [{ name: 'read_file', parameters: { type: 'OBJECT' } }] }];
  const send = async (contents, directory = appDataDir) => {
    const instruction = `Keep the local rules.\nApp Data Directory: ${directory}\nConversation ID: ${id}\n` +
      `Artifact Directory Path: ${path.join(directory, 'brain', id)}`;
    const response = await fetch(url + modelPath, {
      method: 'POST', headers: { 'x-goog-api-key': token, 'x-unused-secret': 'should-stay-local' },
      body: JSON.stringify({ contents, tools, systemInstruction: { parts: [{ text: instruction }] }, sessionId: 'untrusted' }),
    });
    assert.equal(response.status, 200);
    return response.text();
  };
  const user = { role: 'user', parts: [{ text: 'Read fixture.txt' }] };
  const first = await send([user]);
  const events = first.trim().split(/\r?\n\r?\n/).map(event => JSON.parse(event.slice('data: '.length)));
  const part = events.flatMap(event => event.candidates?.[0]?.content?.parts || [])
    .find(value => value.functionCall);
  assert.equal(Buffer.from(part.thoughtSignature, 'base64').toString(), PLACEHOLDER_SIGNATURE);
  assert.doesNotMatch(first, /provider-private-reasoning/);
  const result = { role: 'user', parts: [{
    functionResponse: { id: 'call_fixture', name: 'read_file', response: { text: 'file contents' } },
  }] };
  const history = [user, { role: 'model', parts: [part] }, result];
  assert.match(await send(history), /Hello from Lab/);
  assert.equal(calls[1].body.input.find(item => item.type === 'reasoning')?.encrypted_content, 'provider-private-reasoning');
  assert.match(JSON.stringify(calls[1].body.input), /file contents/);
  assert.equal(calls[1].body.tools[0].name, 'read_file');
  assert.equal(calls[1].headers.authorization, 'Bearer provider-test-key');
  assert.equal(calls[1].headers['x-goog-api-key'], undefined);
  assert.equal(calls[1].headers['x-unused-secret'], undefined);
  assert.match(await send(history, path.dirname(appDataDir)), /Hello from Lab/);
  assert.equal(calls[2].body.input.some(item => item.type === 'reasoning'), false);
  assert.deepEqual(activity.begin.mock.calls.map(call => call.arguments[0].conversationId), [id, id]);
});

test('desktop Gemini REST accepts the native decimal session for private state without attributing activity', async context => {
  const { url, token, route } = await fixture(context, { desktop: true });
  const handle = context.mock.method(route, 'handle', (_, response) => response.end());
  const endpoint = url + '/v1beta/models/agy-ext-12345678abcd:streamGenerateContent?alt=sse';
  for (const sessionId of ['15350946228154031020', '18446744073709551616', '0001', 'xyz', 123]) {
    const response = await fetch(endpoint, {
      method: 'POST', headers: { 'x-goog-api-key': token },
      body: JSON.stringify({ contents: [], sessionId, labels: { conversation_id: 'unverified' } }),
    });
    assert.equal(response.status, 200);
    const [envelope, , options] = handle.mock.calls.at(-1).arguments;
    assert.deepEqual(envelope, { model: 'agy-ext-12345678abcd', request: { contents: [] } });
    assert.deepEqual(options, {
      geminiRest: true, cliReferences: false, cacheSessionId: sessionId === '15350946228154031020' ? sessionId : undefined,
    });
  }
});

test('desktop handoff drops standalone Gemini signatures without losing text or tool pairs', async t => {
  const { url, calls, token } = await fixture(t, { desktop: true });
  const thoughtSignature = Buffer.from('native-only-signature').toString('base64');
  const contents = [
    { role: 'user', parts: [{ text: 'Delegate' }] },
    { role: 'model', parts: [
      { thoughtSignature }, { text: 'Plan', thoughtSignature },
      { functionCall: { name: 'exit_plan_mode', id: 'phase', args: {} }, thoughtSignature },
    ] },
    { role: 'model', parts: [{ functionResponse: { name: 'exit_plan_mode', id: 'phase', response: { ok: true } } }] },
  ];
  const response = await fetch(url + '/v1beta/models/agy-ext-12345678abcd:streamGenerateContent', {
    method: 'POST', headers: { 'x-goog-api-key': token }, body: JSON.stringify({ contents }),
  });
  assert.equal(response.status, 200, await response.text());
  const [, planner, result] = calls[0].body.messages;
  assert.equal(planner.content, 'Plan');
  assert.equal(planner.tool_calls[0].id, 'phase');
  assert.equal(result.tool_call_id, 'phase');
  assert.ok(!JSON.stringify(calls[0]).includes(thoughtSignature));
});

for (const desktop of [false, true]) {
  test(`${desktop ? 'Desktop' : 'CLI'} loopback Gemini capability cannot authorize a Google web search`, async t => {
    const { calls, url, token } = await fixture(t, { desktop });
    const endpoint = url + '/v1beta/models/gemini-3.1-flash-lite:generateContent';
    const send = (key, tool) => fetch(endpoint, {
      method: 'POST', headers: { 'x-goog-api-key': key },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'private query' }] }], tools: [tool] }),
    });
    assert.equal((await send('wrong-key', { googleSearch: {} })).status, 401);
    assert.equal((await send(token, { other: {} })).status, 404);
    const response = await send(token, { googleSearch: {} });
    assert.equal(response.status, 400);
    const { error } = await response.json();
    assert.match(error.message, /^AGY_LAB_SEARCH_REQUIRES_GOOGLE /);
    assert.doesNotMatch(error.message, /private query/);
    assert.equal(calls.length, 0);
  });
}

test('the local CLI never offers the loopback-only search tool to GPT; desktop key mode keeps its native provider', async t => {
  for (const desktop of [false, true]) {
    const { url, token, calls } = await fixture(t, { desktop });
    const send = allowed => fetch(url + '/v1beta/models/agy-ext-12345678abcd:streamGenerateContent', {
      method: 'POST', headers: { 'x-goog-api-key': token },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: 'fixture' }] }],
        tools: [{ functionDeclarations: [{ name: 'search_web' }, { name: 'read_file' }] }],
        ...(allowed ? { toolConfig: { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: allowed } } } : {}),
      }),
    });
    const response = await send();
    assert.equal(response.status, 200);
    await response.text();
    assert.deepEqual(calls[0].body.tools.map(tool => tool.function.name), desktop ? ['search_web', 'read_file'] : ['read_file']);
    if (desktop) continue;
    const required = await send(['search_web']);
    assert.equal(required.status, 400);
    assert.match((await required.json()).error.message, /agy-lab mode google/);
    assert.equal(calls.length, 1);
  }
});
