'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const vm = require('node:vm');
const { once } = require('node:events');
const { startCloudProxy } = require('../lab/cloud-proxy.cjs');
const { desktopGemini } = require('../lab/desktop-gemini.cjs');
const { createNativeRoute } = require('../lab/native-route.cjs');
const { SlotTable } = require('../lab/native-models.cjs');
const { SignatureStore } = require('../lab/native-signatures.cjs');

function setup(generate) {
  const first = { id: 'abc', label: 'GPT', model: 'gpt-5', baseUrl: 'https://example.org/v1',
    contextTokens: 512000, reasoningEfforts: ['medium', 'high'] };
  const hidden = { ...first, id: 'def', label: 'Hidden', orchestratorOnly: true, orchestratorContextTokens: 353000 };
  const listConnections = () => [first, hidden];
  const slotTable = new SlotTable();
  const route = createNativeRoute({
    listConnections, getConnection: async () => ({ ...first, apiKey: 'external-only' }),
    slotTable, includeOrchestratorExec: true, generate, signatures: new SignatureStore(),
  });
  const gemini = desktopGemini({ route, slotTable, listConnections, appDataDir: '/tmp/fixture' });
  return { route, gemini };
}

test('Gemini key mode keeps the local picker, visibility, slots and grouping without changing remote models', async () => {
  const { gemini, route } = setup();
  const regular = route.rewriteCatalogue({ agentModelSorts: [{ groups: [] }] });
  const lab = gemini.models();
  assert.deepEqual(lab.models.map(m => m.id), ['agy-ext-abc-medium', 'agy-ext-abc-high']);
  assert.deepEqual(lab.models.map(m => m.model), lab.models.map(m => regular.models[m.id].model));
  assert.deepEqual(lab.roleModels.map(m => m.id), [
    'agy-ext-def-medium', 'agy-ext-def-high', 'agy-ext--exec-abc-medium', 'agy-ext--exec-abc-high',
    'agy-ext--exec-def-medium', 'agy-ext--exec-def-high',
  ]);
  assert.equal(lab.orchestrator.model, 'MODEL_PLACEHOLDER_M1204');
  assert.deepEqual(gemini.models(), lab);
  const source = ['orchestrator_picks.js', 'renderer_gemini.js']
    .map(file => fs.readFileSync(path.join(__dirname, '../scripts', file), 'utf8')).join('\n');
  let calls = 0;
  const bridge = { invoke: async command => {
    assert.equal(command, 'gemini-external-models');
    calls++;
    return lab;
  } };
  const merge = vm.runInNewContext(source + '\nagyLabGeminiStatus', { window: { __agyLabBridge: bridge } });
  const create = (_, input) => ({ ...input });
  const proto = { Model: { GOOGLE_GEMINI_INTERNAL_BYOM: 326 } };
  for (let i = 1196; i <= 1204; i++) proto.Model['PLACEHOLDER_M' + i] = 1000 + i;
  const original = {
    cascadeModelConfigData: {
      clientModelConfigs: [{ label: 'Gemini', modelId: 'gemini', modelOrAlias: { choice: { value: 7 } } }],
      clientModelSorts: [{ name: 'Recommended', groups: [{ modelLabels: ['Gemini'] }] }],
      groupedModels: { gemini: { displayName: 'Gemini' } },
    },
    remoteCascadeModelConfigOverride: { clientModelConfigs: [{ label: 'Remote' }] },
  };
  assert.equal(await merge(original, create, proto), original);
  assert.equal(calls, 0);
  const active = { ...original, isUsingLocalGeminiApiKey: true };
  const status = await merge(active, create, proto);
  const config = status.cascadeModelConfigData;
  assert.equal(status.remoteCascadeModelConfigOverride, original.remoteCascadeModelConfigOverride);
  assert.equal(original.cascadeModelConfigData.clientModelConfigs.length, 1);
  assert.deepEqual([...config.clientModelSorts[0].groups[0].modelLabels], ['Gemini', 'Orchestrator', 'GPT (Medium)', 'GPT (High)']);
  assert.equal(config.groupedModels['agy-ext-abc'].supportedThinkingLevels.length, 2);
  assert.equal(config.groupedModels.gemini.displayName, 'Gemini');
  const [native, row, medium, high, hidden] = config.clientModelConfigs;
  assert.equal(row.modelOrAlias.choice.value, 2204);
  assert.equal(native.agyLabKeyNative, true);
  assert.equal(hidden.agyLabByok.modelName, 'gemini-api://127.0.0.1/models/agy-ext-def-medium');
  assert.equal(config.clientModelConfigs.length, 10);
  const options = config.clientModelConfigs.map(item => ({ ...item, value: item.modelOrAlias.choice.value }));
  const resolve = vm.runInNewContext(source + '\n(options, create, proto) => agyLabKeyRequest(' +
    'agyLabExecutionPair({planModel:2201,executionModel:2202},options),options,create,proto)');
  const roles = resolve(options, create, proto);
  assert.equal(roles.executionModel, 0x4c410146);
  assert.equal(roles.agyLabByok.modelName, 'gemini-api://127.0.0.1/models/agy-ext-abc-high');
  assert.equal(roles.agyLabByok.maxTokens, 640000);
  const executionBudget = lab.roleModels.find(m => m.id === 'agy-ext--exec-def-medium').maxTokens;
  assert.equal(executionBudget, 353000 + 128000);
  assert.equal(lab.roleModels.find(m => m.id === 'agy-ext--exec-abc-medium').maxTokens, 512000 + 128000);
  assert.equal(roles.agyLabByok.vertexModelId,
    'gemini-api://127.0.0.1/models/agy-ext--exec-def-medium0048100000128000');
  assert.equal(native.agyLabByok, undefined);
  assert.equal(medium.modelOrAlias.choice.value, 2200);
  assert.equal(high.modelOrAlias.choice.value, 2201);
  assert.equal(high.agyLabByok.modelId, 326);
  assert.equal(high.agyLabByok.modelName, 'gemini-api://127.0.0.1/models/agy-ext-abc-high');
  assert.equal(high.agyLabByok.maxTokens, regular.models['agy-ext-abc-high'].maxTokens);
  assert.equal(await merge(status, create, proto), status);
  const remote = { modelId: 'gemini-pro-coordinator', modelOrAlias: { choice: { case: 'model', value: 1469 } } };
  const withRemote = await merge({ ...active, remoteCascadeModelConfigOverride: { clientModelConfigs: [remote] } }, create, proto);
  const localRow = withRemote.cascadeModelConfigData.clientModelConfigs[1];
  assert.equal(localRow.modelOrAlias.choice.value, 1469);
  assert.equal(localRow.modelId, 'gemini-pro-orchestrator-lab');
  assert.equal(remote.modelId, 'gemini-pro-coordinator');
});

test('Gemini key planner metadata selects the executor budget without touching the review configuration', async () => {
  const { gemini } = setup();
  const source = ['orchestrator_picks.js', 'renderer_gemini.js']
    .map(file => fs.readFileSync(path.join(__dirname, '../scripts', file), 'utf8')).join('\n');
  const native = { modelId: 'gemini', label: 'Gemini', modelOrAlias: { choice: { value: 7 } } };
  const active = { isUsingLocalGeminiApiKey: true, cascadeModelConfigData: {
    clientModelConfigs: [native], clientModelSorts: [], groupedModels: {},
  } };
  const service = { agyLabLocalCatalogue: async () => ({ response: { models: {
    gemini: { maxTokens: 1048576, maxOutputTokens: 65536, account: 'private' },
  } } }) };
  const bridge = { invoke: async (command, planners) => {
    assert.equal(command, 'gemini-external-models');
    assert.equal(JSON.stringify(planners), '[{"id":"gemini","maxTokens":1048576,"maxOutputTokens":65536}]');
    return gemini.models(planners);
  } };
  const create = (_, input) => ({ ...input });
  const proto = { Model: { GOOGLE_GEMINI_INTERNAL_BYOM: 326 } };
  for (let i = 1180; i < 1220; i++) proto.Model['PLACEHOLDER_M' + i] = 1000 + i;
  const merge = vm.runInNewContext(source + '\nagyLabGeminiStatus', { window: { __agyLabBridge: bridge } });
  const status = await merge(active, create, proto, service);
  const options = status.cascadeModelConfigData.clientModelConfigs
    .map(item => ({ ...item, value: item.modelOrAlias.choice.value }));
  const resolve = vm.runInNewContext(source + '\n(pair,options,create,proto)=>agyLabKeyRequest(' +
    'agyLabExecutionPair(pair,options),options,create,proto)');
  const pair = Object.freeze({ planModel: 7, executionModel: 2201 });
  const handoff = resolve(pair, options, create, proto);
  assert.equal(handoff.planModel, 7);
  assert.equal(handoff.executionModel, 0x4c410146);
  assert.equal(handoff.agyLabByok.vertexModelId, 'gemini-api://127.0.0.1/models/agy-ext--exec-abc-high--ctx9830400111104000128000');
  assert.equal(resolve({ planModel: 7 }, options, create, proto).agyLabByok, undefined);
  assert.equal(options.find(item => item.value === 2201).agyLabByok.maxTokens, 640000);
  assert.equal(native.agyLabByok, undefined);
});

test('local Gemini keeps native slots free even for disabled models or missing planner metadata', async () => {
  const { gemini } = setup();
  const source = fs.readFileSync(path.join(__dirname, '../scripts/renderer_gemini.js'), 'utf8');
  const planners = vm.runInNewContext(source + '\nagyLabLocalPlannerModels');
  const option = (modelId, value) => ({ modelId, modelOrAlias: { choice: { case: 'model', value } } });
  const native = await planners(null, [
    option('local', 2200), { ...option('disabled', 2199), disabled: true },
    { ...option('agy-ext-abc-high', 2201), agyLabByok: {} }, option('gemini-pro-orchestrator-lab', 2202),
  ]);
  assert.deepEqual(JSON.parse(JSON.stringify(native)), [{ id: 'local', model: 2200 }, { id: 'disabled', model: 2199 }]);
  const result = gemini.models(native);
  assert.equal(result.models[0].model, 'MODEL_PLACEHOLDER_M1201');
  assert.equal(result.roleModels.find(m => m.id === 'agy-ext--exec-abc-medium').model, 'MODEL_PLACEHOLDER_M1198');
  assert.deepEqual(gemini.models(), result);
});

test('Gemini key mode reserves unnamed native choices and the reused Orchestrator enum before assigning Lab models', async () => {
  const { gemini } = setup();
  const source = ['orchestrator_picks.js', 'renderer_gemini.js']
    .map(file => fs.readFileSync(path.join(__dirname, '../scripts', file), 'utf8')).join('\n');
  const bridge = { invoke: async (_command, planners) => gemini.models(planners) };
  const merge = vm.runInNewContext(source + '\nagyLabGeminiStatus', { window: { __agyLabBridge: bridge } });
  const choice = value => ({ choice: { case: 'model', value } });
  const native = [
    { modelId: '', label: 'Gemini', modelOrAlias: choice(2200) },
    { modelId: 'other', label: 'Other', modelOrAlias: choice(2199), disabled: true },
  ];
  const remote = { modelId: 'gemini-pro-coordinator', modelOrAlias: choice(2201) };
  const proto = { Model: { GOOGLE_GEMINI_INTERNAL_BYOM: 326 } };
  for (let i = 1190; i < 1210; i++) proto.Model['PLACEHOLDER_M' + i] = i + 1000;
  const result = await merge({
    isUsingLocalGeminiApiKey: true,
    cascadeModelConfigData: { clientModelConfigs: native, clientModelSorts: [] },
    remoteCascadeModelConfigOverride: { clientModelConfigs: [remote] },
  }, (_, value) => ({ ...value }), proto);
  const all = result.cascadeModelConfigData.clientModelConfigs;
  const assigned = id => all.find(entry => entry.modelId === id)?.modelOrAlias.choice.value;
  assert.equal(assigned('gemini-pro-orchestrator-lab'), 2201);
  assert.equal(assigned('agy-ext-abc-medium'), 2202);
  assert.equal(assigned('agy-ext-abc-high'), 2203);
  assert.equal(assigned('agy-ext--exec-abc-medium'), 2198);
  assert.equal(new Set(all.map(item => item.modelOrAlias.choice.value)).size, all.length);
});

test('desktop Gemini REST cannot leak its key or malformed requests to Cloud Code or an external provider', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lab-key-test-'));
  const inventoryFile = path.join(dir, 'inventory.json');
  const upstreamHits = [], calls = [];
  const server = http.createServer((req, res) => { upstreamHits.push(req.url); res.end('{}'); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); fs.rmSync(dir, { recursive: true, force: true }); });
  const { route, gemini } = setup(async options => {
    calls.push(options);
    await options.onChunk({ candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] });
  });
  const proxy = await startCloudProxy({
    upstream: 'http://127.0.0.1:' + server.address().port, external: { ...route, gemini },
    allowLoopback: true, inventoryFile,
  });
  t.after(() => proxy.close());
  const env = gemini.environment(proxy.url);
  assert.equal(env.GEMINI_API_KEY, undefined);
  assert.equal(env.GOOGLE_GEMINI_BASE_URL, undefined);
  const endpoint = '/v1beta/models/127.0.0.1/models/agy-ext-abc-high:streamGenerateContent?alt=sse';
  const send = (url, key) => fetch(env.AGY_LAB_GEMINI_API_URL + url, {
    method: 'POST', headers: key === undefined ? {} : { 'x-goog-api-key': key },
    body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hello' }] }] }),
  });
  assert.equal((await send('/unknown', env.AGY_LAB_GM_KEY)).status, 404);
  assert.equal((await send('/v1beta/models/gemini:streamGenerateContent', env.AGY_LAB_GM_KEY)).status, 404);
  for (const url of [
    endpoint,
    '/v1/models/agy-ext-abc-high:streamGenerateContent',
    '/v1alpha/models/agy-ext-abc-high:streamGenerateContent',
    '/v1beta/models/127.0.0.1/models/agy-ext--exec-abc-high--ctx983040:streamGenerateContent',
  ]) {
    assert.equal((await send(url)).status, 401);
    assert.equal((await send(url, 'not-the-local-key')).status, 401);
    const accepted = await send(url, env.AGY_LAB_GM_KEY);
    assert.equal(accepted.status, 200);
    assert.match(await accepted.text(), /"text":"ok"/);
  }
  assert.equal((await send('/v99/models/agy-ext-abc-high:streamGenerateContent', env.AGY_LAB_GM_KEY)).status, 404);
  assert.equal(calls.length, 4);
  assert.ok(calls.every(call => call.connection.apiKey === 'external-only'));
  assert.equal(JSON.stringify(calls).includes(env.AGY_LAB_GM_KEY), false);
  assert.equal((await send('/v1internal:ordinary', 'native-header')).status, 200);
  assert.deepEqual(upstreamHits, ['/v1internal:ordinary']);
  await proxy.close();
  assert.equal(fs.readFileSync(inventoryFile, 'utf8').includes(env.AGY_LAB_GM_KEY), false);
});

test('Gemini key handoff keeps visible history but isolates subscription state after account switches', async t => {
  const { signatureFor } = require('../lab/responses-output.cjs');
  const { requestFor } = require('../lab/responses.cjs');
  const { PromptStability } = require('../lab/prompt-stability.cjs');
  const connection = { id: 'abc', model: 'gpt-5.4', authType: 'siwc', baseUrl: 'https://api.openai.com/v1' };
  const listConnections = () => [connection];
  const slotTable = new SlotTable();
  const sent = [];
  let account = 'A';
  const route = createNativeRoute({
    listConnections, slotTable, signatures: new SignatureStore(), stability: new PromptStability(),
    getConnection: async () => ({ ...connection, siwcAccountId: account, apiKey: 'test-' + account }),
    async generate({ connection, request, cache, onChunk }) {
      const payload = requestFor(connection, request, 'high', cache);
      sent.push({ payload, session: cache.session, credential: connection.apiKey });
      const call = { type: 'function_call', name: 'exit_plan_mode', call_id: 'handoff', arguments: '{}' };
      const parts = sent.length === 1 ? [{
        functionCall: { name: call.name, id: call.call_id, args: {} },
        thoughtSignature: signatureFor(call, [{ type: 'reasoning', encrypted_content: 'private-A' }]),
      }] : [{ text: 'done' }];
      await onChunk({ candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP' }] });
    },
  });
  const bridge = desktopGemini({ route, slotTable, listConnections });
  const server = http.createServer(bridge.handler());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const env = bridge.environment('http://127.0.0.1:' + server.address().port);
  const contents = [{ role: 'user', parts: [{ text: 'shared task' }] }];
  async function send(name) {
    const response = await fetch(env.AGY_LAB_GEMINI_API_URL + '/v1beta/models/agy-ext-abc-high:streamGenerateContent', {
      method: 'POST', headers: { 'x-goog-api-key': env.AGY_LAB_GM_KEY },
      body: JSON.stringify({ sessionId: '42', contents, tools: [{ functionDeclarations: [{ name }] }] }),
    });
    const data = await response.text();
    assert.equal(response.status, 200, data);
    return JSON.parse(data.trim().slice(6)).candidates[0].content;
  }
  contents.push(await send('exit_plan_mode'));
  contents.push({ role: 'model', parts: [{ functionResponse: { id: 'handoff', name: 'exit_plan_mode', response: { ok: true } } }] });
  account = 'B';
  await send('enter_plan_mode');
  account = 'A';
  await send('exit_plan_mode');
  const [first, switched, resumed] = sent;
  assert.equal(switched.credential, 'test-B');
  assert.match(JSON.stringify(switched.payload.input), /shared task/);
  assert.doesNotMatch(JSON.stringify(switched.payload), /private-A/);
  assert.deepEqual(switched.payload.tools.map(tool => tool.name), ['enter_plan_mode']);
  assert.match(JSON.stringify(resumed.payload.input), /private-A/);
  for (const get of [s => s.session, s => s.payload.prompt_cache_key]) {
    assert.ok(get(first));
    assert.notEqual(get(switched), get(first));
    assert.equal(get(resumed), get(first));
  }
});
