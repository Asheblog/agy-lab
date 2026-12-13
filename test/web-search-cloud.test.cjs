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
const { startCliCloudProxy } = require('../lab/cli-runtime.cjs');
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
  return startCloudProxy({
    upstream, inventoryFile: path.join(state, 'cloud-request-inventory.json'), external: { ...route, gemini },
  });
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
  return { google, provider, state, proxy, connection };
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

for (const [desktop, wire] of [[true, 'chat'], [true, 'responses'], [false, 'chat'], [false, 'responses']]) {
  test(`${desktop ? 'Desktop' : 'CLI'} forwards a single host-initiated WebSearch with GPT (${wire})`, async t => {
    const searchResult = ` ${JSON.stringify({ response: { candidates: [{
      content: { role: 'model', parts: [{ text: SUMMARY }] }, finishReason: 'STOP',
      groundingMetadata: { groundingChunks: [{ web: SOURCE }] },
    }] } })} \n`;
    const { google, provider, state, connection, proxy } = await fixture(t, desktop, searchResult, wire);
    const catalogueResponse = await googlePost(proxy.url, CATALOGUE, JSON.stringify({ project: PROJECT }));
    assert.equal(catalogueResponse.status, 200);
    const catalogue = await catalogueResponse.json();
    assert.deepEqual(catalogue.webSearchModelIds, [SEARCH_MODEL]);
    assert.ok(catalogue.models[LAB_MODEL]);

    const user = { role: 'user', parts: [{ text: 'Use the search tool' }] };
    const [part] = await callModel(proxy.url, [user]);
    assert.deepEqual(part.functionCall, { id: 'fixture-call', name: 'search_web', args: { query: QUERY } });

    const firstPayload = JSON.parse(provider.calls[0].body);
    assert.deepEqual(firstPayload.tools.map(tool => [tool.type, (tool.function ?? tool).name]),
      [['function', 'search_web']]);
    // Until AGY executes its tool (including any approval), Lab cannot start a search.
    assert.deepEqual(google.calls.map(call => call.url), [CATALOGUE]);

    // Replay the host's request with the model it picks from the original Google catalogue.
    const body = `  ${JSON.stringify({ model: catalogue.webSearchModelIds[0], project: PROJECT, requestType: 'web_search', request: {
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
    if (wire === 'responses') delete part.functionCall.id;
    const resultId = wire === 'responses' ? undefined : id;
    const [answer] = await callModel(proxy.url, [user, { role: 'model', parts: [part] },
      { role: 'model', parts: [{ functionResponse: { id: resultId, name, response: { output } } }] }]);
    assert.equal(answer.text, 'Finished using the sources');
    assert.deepEqual(google.calls.map(call => call.url), [CATALOGUE, SEARCH]);
    assert.equal(google.calls[1].headers.authorization, GOOGLE_AUTH);
    assert.deepEqual(google.calls[1].body, Buffer.from(body));
    assert.equal(google.calls[1].headers['x-goog-api-key'], undefined);
    const endpoint = wire === 'responses' ? '/v1/responses' : '/v1/chat/completions';
    assert.deepEqual(provider.calls.map(call => call.url), [endpoint, endpoint]);
    for (const call of provider.calls) {
      assert.equal(call.headers.authorization, `Bearer ${PROVIDER_KEY}`);
      assert.equal(JSON.parse(call.body).model, connection.model);
      assert.equal(call.body.includes(PROJECT), false);
      assert.equal(call.body.includes(GOOGLE_AUTH), false);
    }
    const payload = JSON.parse(provider.calls[1].body);
    const result = (payload.messages ?? payload.input).at(-1);
    assert.equal(result.tool_call_id ?? result.call_id, id);
    assert.equal(result.content ?? result.output, JSON.stringify({ output }));

    await proxy.close();
    const inventoryDir = desktop ? state : listCliInventories(state)[0].directory;
    const inventory = fs.readFileSync(path.join(inventoryDir, 'cloud-request-inventory.json'), 'utf8');
    const details = fs.readFileSync(path.join(inventoryDir, 'external-calls.jsonl'), 'utf8');
    const rows = Object.fromEntries(JSON.parse(inventory).requests.map(row => [row.path, row]));
    assert.deepEqual(rows[SEARCH].statuses, { 200: 1 });
    assert.equal(rows[SEARCH].nativeWebSearchCalls, 1);
    assert.deepEqual(rows['/agy-lab-external' + CHAT].statuses, { 200: 2 });
    for (const value of [GOOGLE_AUTH, PROVIDER_KEY, PROJECT, QUERY, SUMMARY, SOURCE.uri]) {
      assert.equal((inventory + details).includes(value), false);
    }
  });
}

const ROUTE_ERROR = 'Encountered error in tool execution: GenerateContent failed: Error 404, Message: Unknown CLI model or request, Status: , Details: []';

for (const desktop of [true, false]) {
  test(`${desktop ? 'Desktop' : 'CLI'} never reissues a search when history contains a routing error`, async t => {
    const { google, provider, proxy } = await fixture(t, desktop, '{}');
    const user = { role: 'user', parts: [{ text: 'Use the search tool' }] };
    const [part] = await callModel(proxy.url, [user]);
    const { id, name } = part.functionCall;
    const result = { functionResponse: { id, name, response: { error: ROUTE_ERROR } } };
    await callModel(proxy.url, [user, { role: 'model', parts: [part] }, { role: 'model', parts: [result] }]);
    assert.equal(google.calls.length, 0);
    assert.equal(JSON.parse(provider.calls[1].body).messages.at(-1).content, JSON.stringify(result.functionResponse.response));
  });
}
