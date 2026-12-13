'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { buffer } = require('node:stream/consumers');
const { listCliInventories } = require('../lab/cli-inventories.cjs');
const { startCliCloudProxy, startCliRuntime } = require('../lab/cli-runtime.cjs');
const { startCloudProxy } = require('../lab/cloud-proxy.cjs');
const { desktopGemini } = require('../lab/desktop-gemini.cjs');
const { SlotTable } = require('../lab/native-models.cjs');
const { createNativeRoute } = require('../lab/native-route.cjs');
const { SignatureStore } = require('../lab/native-signatures.cjs');
const { generate } = require('../lab/provider.cjs');

const CATALOGUE = '/v1internal:fetchAvailableModels';
const SEARCH = '/v1internal:generateContent';
const CHAT = '/v1internal:streamGenerateContent';
const LAB_MODEL = 'agy-ext-work';
const SEARCH_MODEL = 'gemini-search-fixture';
const GOOGLE_AUTH = 'Bearer fixture-google-token';
const PROVIDER_KEY = 'fixture-provider-key';
const PROJECT = 'fixture-google-project';
const QUERY = 'Fixture search query — 雨天';
const SUMMARY = 'Fixture search summary';
const SOURCE = { uri: 'https://example.invalid/source', title: 'Fixture source' };

async function loopback(t, reply) {
  const calls = [];
  const server = http.createServer(async (request, response) => {
    calls.push({ method: request.method, url: request.url, headers: request.headers, body: await buffer(request) });
    reply(calls.at(-1), response, calls.length);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  });
  return { calls, url: `http://127.0.0.1:${server.address().port}` };
}

function googleReply(url, response, searchResult) {
  const catalogue = {
    models: { [SEARCH_MODEL]: { model: 'MODEL_SEARCH_FIXTURE', displayName: 'Google Search Fixture' } },
    webSearchModelIds: [SEARCH_MODEL],
    agentModelSorts: [{ groups: [{ modelIds: [] }] }],
  };
  if (url === CATALOGUE) {
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(catalogue));
  } else if (url === SEARCH) {
    response.writeHead(200, { 'content-type': 'application/json' }).end(searchResult);
  } else {
    response.writeHead(404).end('Unexpected Google endpoint');
  }
}

function modelReply(call, response, count) {
  if (call.url === '/v1/responses') {
    const output = count === 1 ? [{
      type: 'function_call', call_id: 'fixture-call', name: 'search_web', arguments: JSON.stringify({ query: QUERY }),
    }] : [];
    const events = count === 1 ? [] : [{ type: 'response.output_text.delta', delta: 'Finished using the sources' }];
    events.push({ type: 'response.completed', response: { status: 'completed', output } });
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n');
    return;
  }
  const delta = count === 1
    ? { tool_calls: [{ index: 0, id: 'fixture-call', function: { name: 'search_web', arguments: JSON.stringify({ query: QUERY }) } }] }
    : { content: 'Finished using the sources' };
  const event = { choices: [{ index: 0, delta, finish_reason: count === 1 ? 'tool_calls' : 'stop' }] };
  response.writeHead(200, { 'content-type': 'text/event-stream' }).end(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`);
}

async function startProxy(desktop, state, upstream, connections) {
  if (!desktop) return startCliCloudProxy(connections, state, upstream);
  const slotTable = new SlotTable(path.join(state, 'slots.json'));
  const route = createNativeRoute({ ...connections, slotTable, generate, signatures: new SignatureStore(),
    includeOrchestratorExec: true });
  const gemini = desktopGemini({ ...connections, route, slotTable, appDataDir: state });
  const proxy = await startCloudProxy({
    upstream, inventoryFile: path.join(state, 'cloud-request-inventory.json'), external: { ...route, gemini },
  });
  return { ...proxy, localKey: gemini.environment(proxy.url).AGY_LAB_GM_KEY };
}

async function fixture(t, desktop, searchResult, wireApi = 'chat') {
  const google = await loopback(t, ({ url }, res) => googleReply(url, res, searchResult));
  const provider = await loopback(t, modelReply);
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lab-web-search-'));
  const connection = { id: 'work', model: 'gpt-6-luna', wireApi, effortOverride: [], baseUrl: provider.url + '/v1', apiKey: PROVIDER_KEY };
  const connections = { listConnections: () => [connection], getConnection: async () => connection };
  let proxy;
  t.after(async () => {
    await proxy?.close();
    fs.rmSync(state, { recursive: true, force: true });
  });
  proxy = await startProxy(desktop, state, google.url, connections);
  return { google, provider, state, proxy, connection, connections };
}

async function callModel(url, contents) {
  const tools = [{ functionDeclarations: [{ name: 'search_web', parameters: {
    type: 'OBJECT', properties: { query: { type: 'STRING' } }, required: ['query'],
  } }] }];
  const response = await googlePost(url, CHAT + '?alt=sse', JSON.stringify({
    model: LAB_MODEL, project: PROJECT, requestType: 'agent', request: { sessionId: 'session', contents, tools },
  }));
  assert.equal(response.status, 200);
  return (await response.text()).trim().split(/\r?\n\r?\n/)
    .map(line => JSON.parse(line.slice(6)))
    .flatMap(event => event.response.candidates?.[0]?.content?.parts || []);
}

function googlePost(url, endpoint, body) {
  return fetch(url + endpoint, { method: 'POST', body, headers: {
    'content-type': 'application/json', authorization: GOOGLE_AUTH,
  } });
}

for (const desktop of [true, false]) {
  test(`${desktop ? 'Desktop' : 'CLI'} keeps the GPT model and forwards native Google WebSearch`, async t => {
    const searchResult = ` ${JSON.stringify({ response: { candidates: [{
      content: { role: 'model', parts: [{ text: SUMMARY }] }, finishReason: 'STOP',
      groundingMetadata: { groundingChunks: [{ web: SOURCE }] },
    }] } })} \n`;
    const { google, provider, state, connection, proxy } = await fixture(t, desktop, searchResult);
    const catalogueResponse = await googlePost(proxy.url, CATALOGUE, JSON.stringify({ project: PROJECT }));
    assert.equal(catalogueResponse.status, 200);
    const catalogue = await catalogueResponse.json();
    assert.deepEqual(catalogue.webSearchModelIds, [SEARCH_MODEL]);
    assert.ok(catalogue.models[LAB_MODEL]);

    const user = { role: 'user', parts: [{ text: 'Use the search tool' }] };
    const [part] = await callModel(proxy.url, [user]);
    assert.deepEqual(part.functionCall, { id: 'fixture-call', name: 'search_web', args: { query: QUERY } });

    // The host executes the native tool after receiving the GPT function call.
    const body = `  ${JSON.stringify({ model: SEARCH_MODEL, project: PROJECT, requestType: 'web_search', request: {
      contents: [{ role: 'user', parts: [{ text: part.functionCall.args.query }] }], tools: [{ googleSearch: {} }],
    } })}\n`;
    const response = await googlePost(proxy.url, SEARCH, body);
    assert.equal(response.status, 200);
    const received = await response.text();
    assert.equal(received, searchResult);
    const [candidate] = JSON.parse(received).response.candidates;
    const [chunk] = candidate.groundingMetadata.groundingChunks;
    const output = `${candidate.content.parts[0].text}\n[${chunk.web.title}](${chunk.web.uri})`;
    const { id, name } = part.functionCall;
    const [answer] = await callModel(proxy.url, [user, { role: 'model', parts: [part] },
      { role: 'model', parts: [{ functionResponse: { id, name, response: { output } } }] }]);
    assert.equal(answer.text, 'Finished using the sources');
    assert.deepEqual(google.calls.map(call => call.url), [CATALOGUE, SEARCH]);
    assert.equal(google.calls[1].headers.authorization, GOOGLE_AUTH);
    assert.deepEqual(google.calls[1].body, Buffer.from(body));
    assert.equal(google.calls[1].headers['x-goog-api-key'], undefined);
    assert.deepEqual(provider.calls.map(call => call.url), ['/v1/chat/completions', '/v1/chat/completions']);
    for (const call of provider.calls) {
      assert.equal(call.headers.authorization, `Bearer ${PROVIDER_KEY}`);
      assert.equal(JSON.parse(call.body).model, connection.model);
      assert.equal(call.body.includes(PROJECT), false);
      assert.equal(call.body.includes(GOOGLE_AUTH), false);
    }
    assert.deepEqual(JSON.parse(provider.calls[1].body).messages.at(-1), {
      role: 'tool', tool_call_id: id, content: JSON.stringify({ output }),
    });

    await proxy.close();
    const inventoryDir = desktop ? state : listCliInventories(state)[0].directory;
    const inventory = fs.readFileSync(path.join(inventoryDir, 'cloud-request-inventory.json'), 'utf8');
    const details = fs.readFileSync(path.join(inventoryDir, 'external-calls.jsonl'), 'utf8');
    const rows = Object.fromEntries(JSON.parse(inventory).requests.map(row => [row.path, row]));
    assert.deepEqual(rows[SEARCH].statuses, { 200: 1 });
    assert.equal(rows[SEARCH].webSearchRecoveries, undefined);
    assert.deepEqual(rows['/agy-lab-external' + CHAT].statuses, { 200: 2 });
    for (const value of [GOOGLE_AUTH, PROVIDER_KEY, PROJECT, QUERY, SUMMARY, SOURCE.uri]) {
      assert.equal((inventory + details).includes(value), false);
    }
  });
}

const ROUTE_ERROR = 'Encountered error in tool execution: GenerateContent failed: Error 404, Message: Unknown CLI model or request, Status: , Details: []';

// The host hands the tool result back to the signed-in agent. The CLI
// loopback service belongs to a separate runtime, never to the Google proxy.
async function localMiss({ proxy, connections, state }, query) {
  const local = proxy.localKey ? undefined : await startCliRuntime(connections, path.join(state, 'local'));
  try {
    const base = local ? 'http://127.0.0.1:' + local.port : proxy.url;
    const response = await fetch(base + '/v1beta/models/gemini-3.1-flash-lite:generateContent', {
      method: 'POST', headers: { 'x-goog-api-key': local?.key ?? proxy.localKey },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: query }] }], tools: [{ googleSearch: {} }] }),
    });
    const { error } = await response.json();
    assert.equal(error.code, 400);
    return `Encountered error in tool execution: GenerateContent failed: Error ${error.code}, Message: ${error.message}, Status: , Details: []`;
  } finally {
    await local?.close();
  }
}

for (const [desktop, legacy] of [[true, false], [false, false], [true, true], [false, true]]) {
  test(`${desktop ? 'Desktop' : 'CLI'} recovers a failed search once for the signed-in GPT turn (${legacy ? 'legacy 404' : 'local endpoint'})`, async t => {
    const searchResult = JSON.stringify({ traceId: 'private-trace', response: { candidates: [{
      content: { role: 'model', parts: [{ thought: true, text: 'private-thought' }, { text: SUMMARY }] },
      finishReason: 'STOP', groundingMetadata: { groundingChunks: [{ web: SOURCE }] },
    }] } });
    const setup = await fixture(t, desktop, searchResult, legacy ? 'chat' : 'responses');
    const { google, provider, connection, proxy } = setup;
    const prompt = { role: 'user', parts: [{ text: 'Private GPT conversation' }] };
    const [call] = await callModel(proxy.url, [prompt]);
    const { id, name } = call.functionCall;
    const error = legacy ? ROUTE_ERROR : await localMiss(setup, call.functionCall.args.query);
    const failure = { role: 'model', parts: [{ functionResponse: { id, name, response: { error } } }] };
    if (!legacy) {
      delete call.functionCall.id;
      delete failure.parts[0].functionResponse.id;
    }
    const contents = [prompt, { role: 'model', parts: [call] }, failure];
    const [answer] = await callModel(proxy.url, contents);
    assert.equal(answer.text, 'Finished using the sources');
    assert.match(provider.calls[1].body.toString(), /Fixture search summary/);
    await callModel(proxy.url, [...contents, { role: 'model', parts: [answer] }, prompt]);
    assert.deepEqual(google.calls.map(call => call.url), [CATALOGUE, SEARCH]);
    assert.deepEqual(JSON.parse(google.calls[0].body), { project: PROJECT });
    const body = JSON.parse(google.calls[1].body);
    assert.equal(body.project, PROJECT);
    assert.equal(body.model, SEARCH_MODEL);
    assert.equal(body.requestType, 'web_search');
    assert.deepEqual(body.request.contents, [{ role: 'user', parts: [{ text: QUERY }] }]);
    assert.deepEqual(body.request.tools, [{ googleSearch: {} }]);
    for (const call of google.calls) {
      assert.equal(call.headers.authorization, GOOGLE_AUTH);
      assert.equal(call.body.includes('Private GPT conversation'), false);
      assert.equal(call.body.includes(PROVIDER_KEY), false);
    }
    for (const call of provider.calls.slice(1)) {
      assert.equal(call.headers.authorization, 'Bearer ' + PROVIDER_KEY);
      const { model, messages, input } = JSON.parse(call.body);
      assert.equal(model, connection.model);
      const tool = messages?.find(m => m.role === 'tool') ?? input.find(m => m.type === 'function_call_output');
      assert.equal(tool.tool_call_id ?? tool.call_id, id);
      assert.ok((tool.content ?? tool.output).includes(SOURCE.uri));
      assert.doesNotMatch(call.body.toString(), /private-trace|private-thought|fixture-google-token|Unknown CLI/);
    }
    assert.equal(failure.parts[0].functionResponse.response.error, error);
    await proxy.close();
    const inventoryDir = desktop ? setup.state : listCliInventories(setup.state)[0].directory;
    const inventory = fs.readFileSync(path.join(inventoryDir, 'cloud-request-inventory.json'), 'utf8');
    assert.equal(JSON.parse(inventory).requests.find(row => row.path === SEARCH).webSearchRecoveries, 1);
    for (const secret of [GOOGLE_AUTH, PROVIDER_KEY, PROJECT, QUERY, SUMMARY, SOURCE.uri]) {
      assert.equal(inventory.includes(secret), false);
    }
  });
}
