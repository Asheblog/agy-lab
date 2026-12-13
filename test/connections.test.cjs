'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { mockUpstream } = require('./helpers/upstream-http.cjs');
const { speedsFor, supportsSpeed } = require('../lab/subscription-speed.cjs');
const { REASONING_EFFORTS } = require('../lab/model-discovery.cjs');
const { variantsFor } = require('../lab/native-models.cjs');

test('offers API Fast based on model codes, including relay prefixes, not the endpoint', () => {
  const eligible = [
    'gpt-4o', 'gpt-5.4', 'gpt-6.2-sol', 'gpt5.4', 'gpt6.2sol', 'openai/gpt-6.2-sol', '[官]gpt-6.2-sol',
    '【官】gpt-5.4', 'vip-gpt-5.4', 'ft:gpt-4.1:org', 'o3', 'o4-mini', '[官]o4-mini', 'codex-mini-latest',
  ];
  for (const model of eligible) {
    const connection = { model, baseUrl: 'https://proxy.example/v1' };
    assert.deepEqual(speedsFor(connection).map(speed => speed.id), ['fast'], model);
    assert.equal(supportsSpeed(connection, 'ultrafast'), false, model);
  }
  for (const model of ['gpt-oss-120b', 'openai/gpt-oss-20b', 'gpt-image-1', 'gpt-3.5-turbo',
    'autogpt-5', 'foo-o3', 'glm-5.3', 'claude-opus-4', 'deepseek-v4']) {
    for (const baseUrl of ['https://proxy.example/v1', 'https://api.openai.com/v1']) {
      assert.deepEqual(speedsFor({ model, baseUrl }), [], `${baseUrl} ${model}`);
    }
  }
  assert.deepEqual(speedsFor({ authType: 'siwc', model: 'alias' }).map(speed => speed.id), ['fast', 'ultrafast']);
});

function desktopConnections(context) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-connection-test-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const electron = {
    app: { getPath: () => directory },
    safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: value => Buffer.from('encrypted:' + value),
      decryptString: value => value.toString().slice('encrypted:'.length),
    },
  };
  const originalLoad = Module._load;
  let connections;
  try {
    Module._load = function(request, ...args) {
      return request === 'electron' ? electron : originalLoad.call(this, request, ...args);
    };
    const modulePath = require.resolve('../lab/connections.cjs');
    delete require.cache[modulePath];
    connections = require(modulePath);
    delete require.cache[modulePath];
  } finally {
    Module._load = originalLoad;
  }
  return { connections, directory, electron };
}

test('new desktop models start with every effort selected without resetting earlier choices', context => {
  const { connections, directory } = desktopConnections(context);
  const baseUrl = 'https://gateway.test/v1';
  const previous = { id: 'existing', baseUrl, model: 'custom', reasoningEfforts: ['low'] };
  fs.writeFileSync(path.join(directory, 'model-connections.json'), JSON.stringify([previous]));
  const models = [{ id: 'custom', reasoningEfforts: ['high'] }, { id: 'new' }];
  const [existing, added] = connections.saveDiscoveredModels({ baseUrl, models });
  const [subscription] = connections.saveDiscoveredModels({ authType: 'siwc', models });
  const describe = id => connections.describeConnections().find(row => row.id === id);
  assert.deepEqual(describe(existing.id).efforts, ['high']);
  assert.equal(describe(existing.id).customEfforts, false);
  for (const row of [added, subscription]) {
    assert.deepEqual(describe(row.id).efforts, REASONING_EFFORTS);
    assert.deepEqual(variantsFor(row).map(variant => variant.effort), REASONING_EFFORTS);
  }
  connections.setReasoningEfforts(added.id, []);
  connections.saveDiscoveredModels({ baseUrl, models });
  assert.deepEqual(describe(added.id).efforts, []);
  connections.setReasoningEfforts(subscription.id, null);
  connections.saveDiscoveredModels({ authType: 'siwc', models });
  assert.deepEqual(describe(subscription.id).efforts, ['high']);
});

test('same-host GPT connections remain separately selectable in normal and Gemini key catalogues', context => {
  const { connections } = desktopConnections(context);
  const { SlotTable } = require('../lab/native-models.cjs');
  const { createNativeRoute } = require('../lab/native-route.cjs');
  const { desktopGemini } = require('../lab/desktop-gemini.cjs');
  const slotTable = new SlotTable();
  const { listConnections } = connections;
  const route = createNativeRoute({ listConnections, slotTable, includeOrchestratorExec: true });
  const gemini = desktopGemini({ route, slotTable, listConnections });
  const add = segment => {
    const [row] = connections.saveDiscoveredModels({
      baseUrl: 'https://gateway.test/' + segment + '/v1', apiKey: segment,
      models: [{ id: 'gpt-6.2-sol', reasoningEfforts: ['high'] }],
    });
    connections.setReasoningEfforts(row.id, ['high']);
    connections.setSubscriptionSpeed(row.id, 'fast', true);
    return row.id;
  };
  const first = add('private-a');
  const before = gemini.models().models[0];
  const second = add('private-b');
  const { models, roleModels } = gemini.models();
  assert.equal(new Set(models.map(item => item.displayName)).size, 4);
  assert.deepEqual(models.map(item => item.displayName), roleModels.map(item => item.displayName));
  assert.equal(models[0].model, before.model);
  const normal = route.rewriteCatalogue({ agentModelSorts: [{ groups: [] }] });
  const settings = connections.describeConnections();
  for (const [i, id] of [first, second].entries()) {
    const { label } = settings.find(row => row.id === id);
    assert.match(label, /^gpt-6\.2-sol · gateway\.test /);
    assert.doesNotMatch(label, /private/);
    assert.equal(models[2 * i].displayName, label + ' (High)');
    assert.equal(models[2 * i + 1].displayName, label + ' Fast (High)');
    assert.equal(normal.models[models[2 * i].id].displayName, models[2 * i].displayName);
  }
  connections.setOrchestratorOnly(second, true);
  assert.equal(gemini.models().models.length, 2);
  assert.equal(gemini.models().roleModels.length, 6);
  connections.removeConnection(second);
  assert.deepEqual(gemini.models().models[0], before);
});

test('execution overrides stay independent and clearing them leaves the window up to the planner', context => {
  const { connections, directory } = desktopConnections(context);
  const file = path.join(directory, 'model-connections.json');
  const baseUrl = 'https://example.test/v1';
  fs.writeFileSync(file, JSON.stringify([
    { id: 'auto', model: 'one', baseUrl, contextTokens: 720000 },
    { id: 'custom', model: 'two', baseUrl, contextTokens: 512000, orchestratorContextTokens: 353000 },
  ]));
  const settings = () => connections.describeConnections().map(row =>
    [row.contextTokens, row.orchestratorContextTokens]);
  assert.deepEqual(settings(), [[720000, undefined], [512000, 353000]]);
  connections.setContextTokens('auto', 1000000);
  connections.setContextTokens('custom', 1000000);
  assert.deepEqual(settings(), [[1000000, undefined], [1000000, 353000]]);
  // An explicit value stays fixed even if the ordinary window happens to match it.
  connections.setOrchestratorContextTokens('auto', 1000000);
  connections.setContextTokens('auto', 640000);
  assert.deepEqual(settings(), [[640000, 1000000], [1000000, 353000]]);
  assert.equal(Object.hasOwn(connections.setOrchestratorContextTokens('custom', null), 'orchestratorContextTokens'), false);
  assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(file))[1], 'orchestratorContextTokens'), false);
  assert.throws(() => connections.setContextTokens('custom', null), /8K/);
  connections.setContextTokens('custom', 128000);
  assert.deepEqual(settings(), [[640000, 1000000], [128000, undefined]]);
});

test('adds discovered models with an existing connection credential', context => {
  const { connections, directory, electron } = desktopConnections(context);

  const source = { id: 'existing-connection', baseUrl: 'https://example.test/v1', model: 'existing' };
  const key = electron.safeStorage.encryptString('test-provider-key').toString('base64');
  fs.writeFileSync(path.join(directory, 'model-connections.json'), JSON.stringify([{ ...source, key }]));
  const [added] = connections.saveDiscoveredModels({
    connectionId: source.id,
    models: [{ id: 'new-model', reasoningEfforts: ['high', 'unknown', 'high'] }],
  });
  assert.deepEqual(added.reasoningEfforts, ['high']);
  assert.equal(connections.getConnection(added.id).apiKey, 'test-provider-key');
  assert.equal(connections.getConnection(source.id).model, 'existing');
  assert.equal('apiKey' in added, false);

  const [same] = connections.saveDiscoveredModels({
    connectionId: source.id,
    models: [{ id: 'new-model' }],
  });
  assert.equal(same.id, added.id);
  assert.equal(same.reasoningEfforts, undefined);
  assert.equal(connections.listConnections().length, 2);
  assert.equal(connections.getConnection(same.id).apiKey, 'test-provider-key');

  // A reported context size fills an unset one; the user's own size survives a refetch.
  assert.equal(same.contextTokens, 512000);
  assert.equal(same.orchestratorContextTokens, undefined);
  assert.equal(same.providerContextTokens, undefined);
  const [reported] = connections.saveDiscoveredModels({ connectionId: source.id, models: [{ id: 'new-model', contextTokens: 400000 }] });
  assert.equal(reported.contextTokens, 400000);
  assert.equal(reported.orchestratorContextTokens, undefined);
  assert.equal(connections.setContextTokens(same.id, 128000).contextTokens, 128000);
  assert.equal(connections.listConnections().find(row => row.id === same.id).orchestratorContextTokens, undefined);
  assert.equal(connections.saveDiscoveredModels({ connectionId: source.id, models: [{ id: 'new-model', contextTokens: 400000 }] })[0].contextTokens, 128000);
  assert.throws(() => connections.setContextTokens(same.id, 100), /8K/);
  assert.equal(connections.listConnections().find(row => row.id === same.id).contextTokens, 128000);
  assert.equal(connections.setOrchestratorContextTokens(same.id, 300000).orchestratorContextTokens, 300000);
  assert.equal(connections.saveDiscoveredModels({ connectionId: source.id, models: [{ id: 'new-model', contextTokens: 400000 }] })[0].orchestratorContextTokens, 300000);
  assert.throws(() => connections.setOrchestratorContextTokens(same.id, 100), /8K/);
  assert.equal(connections.listConnections().find(row => row.id === same.id).orchestratorContextTokens, 300000);

  // The user's own reasoning levels are kept in the standard order and survive a refetch.
  const described = () => connections.describeConnections().find(row => row.id === same.id);
  assert.deepEqual([described().efforts, described().customEfforts], [REASONING_EFFORTS, true]);
  assert.deepEqual(connections.setReasoningEfforts(same.id, ['max', 'low']).effortOverride, ['low', 'max']);
  connections.saveDiscoveredModels({ connectionId: source.id, models: [{ id: 'new-model', reasoningEfforts: ['high'] }] });
  assert.deepEqual([described().efforts, described().customEfforts], [['low', 'max'], true]);
  assert.deepEqual(connections.setReasoningEfforts(same.id, []).effortOverride, []);
  assert.deepEqual(described().efforts, []);
  assert.throws(() => connections.setReasoningEfforts(same.id, ['extreme']), /推理档位无效/);
  connections.setReasoningEfforts(same.id, null);
  assert.deepEqual([described().efforts, described().customEfforts], [['high'], false]);
  // The request format is the user's choice and survives a refetch.
  assert.equal(described().wireApiChoosable, true);
  assert.equal(connections.setWireApi(same.id, 'responses').wireApi, 'responses');
  connections.saveDiscoveredModels({ connectionId: source.id, models: [{ id: 'new-model' }] });
  assert.equal(connections.getConnection(same.id).wireApi, 'responses');
  assert.equal(connections.setWireApi(same.id, 'chat').wireApi, undefined);
  assert.throws(() => connections.setWireApi(same.id, 'messages'), /接口格式无效/);
  // Where a model is listed is the user's choice and survives a refetch.
  assert.equal(connections.setOrchestratorOnly(same.id, true).orchestratorOnly, true);
  connections.saveDiscoveredModels({ connectionId: source.id, models: [{ id: 'new-model' }] });
  assert.equal(described().orchestratorOnly, true);
  assert.equal(connections.setOrchestratorOnly(same.id, false).orchestratorOnly, undefined);
  assert.throws(() => connections.setOrchestratorOnly(same.id, 'yes'), /显示位置无效/);

  assert.equal(connections.listConnections().find(row => row.id === same.id).supportsImages, undefined);
  const rediscover = supportsImages => connections.saveDiscoveredModels({
    connectionId: source.id, models: [{ id: 'new-model', supportsImages }],
  })[0];
  assert.equal(rediscover(true).supportsImages, true);
  assert.equal(connections.setImageSupport(same.id, false).supportsImages, false);
  assert.equal(rediscover(true).supportsImages, false);
  assert.equal(connections.getConnection(same.id).supportsImages, false);
  assert.throws(() => connections.setImageSupport(same.id, 'yes'), /图片支持设置无效/);
});

test('refreshing provider capacity preserves manual ordinary and execution windows', context => {
  const { connections } = desktopConnections(context);
  const baseUrl = 'https://example.test/v1';
  const save = (metadata = {}) => connections.saveDiscoveredModels({ baseUrl, models: [{ id: 'model', ...metadata }] })[0];
  const { id } = save({ contextTokens: 500000, providerContextTokens: 872000 });
  assert.equal(connections.listConnections()[0].providerContextTokens, 872000);
  assert.equal(connections.describeConnections()[0].providerContextTokens, 872000);
  connections.setContextTokens(id, 600000);
  connections.setOrchestratorContextTokens(id, 353000);
  assert.equal(save({ providerContextTokens: '900000' }).providerContextTokens, 872000);
  const refreshed = save({ contextTokens: 500000, providerContextTokens: 1000000 });
  assert.equal(refreshed.providerContextTokens, 1000000);
  assert.equal(refreshed.contextTokens, 600000);
  assert.equal(refreshed.orchestratorContextTokens, 353000);
});

test('refreshing the same API model preserves credentials and rejects any conflicting batch', context => {
  const { connections, directory, electron } = desktopConnections(context);
  let nonce = 0;
  electron.safeStorage.encryptString = value => Buffer.from(`${++nonce}:${value}`);
  electron.safeStorage.decryptString = value => value.toString().split(':')[1];
  const baseUrl = 'https://example.test/v1';
  const [existing] = connections.saveDiscoveredModels({ baseUrl, apiKey: 'original', models: [{ id: 'gpt' }] });
  const file = path.join(directory, 'model-connections.json');
  const original = fs.readFileSync(file, 'utf8');

  for (const apiKey of ['different', '']) {
    assert.throws(() => connections.saveDiscoveredModels({ baseUrl, apiKey, models: [{ id: 'other' }, { id: 'gpt' }] }),
      /另一套 API 凭据/);
    assert.equal(fs.readFileSync(file, 'utf8'), original);
  }
  const [refreshed] = connections.saveDiscoveredModels({
    baseUrl, apiKey: 'original', models: [{ id: 'gpt', supportsImages: true }],
  });
  assert.equal(refreshed.id, existing.id);
  assert.equal(refreshed.supportsImages, true);
  assert.equal(connections.getConnection(existing.id).apiKey, 'original');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8'))[0].key, JSON.parse(original)[0].key);
});

test('explicit API key rotation confirms only changed models and commits the batch together', async context => {
  const { connections } = desktopConnections(context);
  const baseUrl = 'https://example.test/private-path/v1';
  const models = [{ id: 'gpt' }, { id: 'other' }];
  const [gpt, other] = connections.saveDiscoveredModels({ baseUrl, apiKey: 'first', models });
  connections.setContextTokens(gpt.id, 123000);
  connections.setImageSupport(gpt.id, false);
  connections.setReasoningEfforts(gpt.id, ['high']);
  const original = connections.listConnections();
  const input = { baseUrl, apiKey: 'second', models: [{ id: 'new' }, { id: 'gpt', supportsImages: true }] };
  const cancel = await connections.saveDiscoveredModels(input, async prompt => {
    assert.deepEqual(prompt, { host: 'example.test', models: ['gpt'] });
    return false;
  });
  assert.equal(cancel, null);
  assert.deepEqual(connections.listConnections(), original);
  const [added, rotated] = await connections.saveDiscoveredModels(input, async () => true);
  assert.deepEqual(rotated, original[0]);
  assert.equal(connections.getConnection(gpt.id).apiKey, 'second');
  assert.equal(connections.getConnection(added.id).apiKey, 'second');
  assert.equal(connections.getConnection(other.id).apiKey, 'first');
  const unexpected = () => assert.fail('No replacement should be offered');
  connections.saveDiscoveredModels(input, unexpected);
  for (const source of [{ connectionId: other.id }, { baseUrl, apiKey: '   ' }]) {
    assert.throws(() => connections.saveDiscoveredModels({ ...source, models: [models[0]] }, unexpected), /另一套 API 凭据/);
  }
  assert.equal(connections.getConnection(gpt.id).apiKey, 'second');
});

test('approval cannot overwrite a competing change to a connection', async context => {
  const { connections } = desktopConnections(context);
  const input = { baseUrl: 'https://example.test/v1', models: [{ id: 'gpt' }] };
  const [gpt] = connections.saveDiscoveredModels({ ...input, apiKey: 'first' });
  await assert.rejects(connections.saveDiscoveredModels({ ...input, apiKey: 'second' }, async () => {
    connections.setImageSupport(gpt.id, true);
    return true;
  }), /确认期间模型连接已变更/);
  assert.equal(connections.getConnection(gpt.id).apiKey, 'first');
  assert.equal(connections.getConnection(gpt.id).supportsImages, true);
});

test('a fresh key can replace an unreadable saved key after approval', async context => {
  const { connections, directory, electron } = desktopConnections(context);
  const input = { baseUrl: 'https://example.test/v1', models: [{ id: 'gpt' }] };
  const [gpt] = connections.saveDiscoveredModels({ ...input, apiKey: 'old' });
  connections.setContextTokens(gpt.id, 128000);
  const file = path.join(directory, 'model-connections.json');
  const original = fs.readFileSync(file, 'utf8');
  const decrypt = electron.safeStorage.decryptString;
  electron.safeStorage.decryptString = value => {
    const decoded = decrypt(value);
    if (decoded === 'old') throw new Error('Saved key cannot be decrypted');
    return decoded;
  };
  assert.throws(() => connections.getConnection(gpt.id), /cannot be decrypted/);
  const replacement = { ...input, apiKey: 'new' };
  assert.equal(await connections.saveDiscoveredModels(replacement, async ({ models }) => {
    assert.deepEqual(models, ['gpt']);
    return false;
  }), null);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  const [saved] = await connections.saveDiscoveredModels(replacement, async () => true);
  assert.equal(saved.id, gpt.id);
  assert.equal(saved.contextTokens, 128000);
  assert.equal(connections.getConnection(gpt.id).apiKey, 'new');
});

test('keeps SIWC and API key connections separate for the same model', async context => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-siwc-connections-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const modulePath = require.resolve('../lab/connections.cjs');
  delete require.cache[modulePath];
  const originalLoad = Module._load;
  let connections;
  try {
    Module._load = function(request, ...args) {
      if (request !== 'electron') return originalLoad.call(this, request, ...args);
      return { app: { getPath: () => directory }, safeStorage: {
        isEncryptionAvailable: () => true, encryptString: value => Buffer.from(value), decryptString: value => value.toString(),
      } };
    };
    connections = require(modulePath);
  } finally { Module._load = originalLoad; delete require.cache[modulePath]; }
  const accounts = require('../lab/siwc-desktop.cjs');
  const baseUrl = 'https://api.openai.com/v1';
  const models = [{ id: 'gpt-5.4' }];
  const [key] = connections.saveDiscoveredModels({ baseUrl, apiKey: 'test-key', models });
  const [subscription] = connections.saveDiscoveredModels({ authType: 'siwc', baseUrl: 'https://example.test', apiKey: 'ignored-key', models });
  assert.notEqual(subscription.id, key.id);
  assert.equal(connections.listConnections().length, 2);
  assert.equal(connections.getConnection(key.id).apiKey, 'test-key');
  assert.throws(() => connections.getConnection(subscription.id), /异步/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(directory, 'model-connections.json'))).find(row => row.id === subscription.id).key, undefined);
  const signal = new AbortController().signal;
  context.mock.method(accounts, 'getActiveCredentials', async current => {
    assert.equal(current, signal);
    return { accountId: 'account-a', accessToken: 'test-oauth-token' };
  });
  assert.deepEqual(await connections.resolveConnection(subscription.id, signal), {
    siwcAccountId: 'account-a', effortOverride: REASONING_EFFORTS,
    id: subscription.id, model: 'gpt-5.4', authType: 'siwc', baseUrl, contextTokens: 512000, apiKey: 'test-oauth-token',
  });
  let discoveryWait;
  mockUpstream(context, async (url, init) => {
    assert.equal(url, baseUrl + '/models');
    assert.equal(init.headers.authorization, 'Bearer test-oauth-token');
    if (discoveryWait) {
      discoveryWait.started.resolve();
      await discoveryWait.finish.promise;
    }
    return Response.json({ models: [{ slug: 'gpt-5.4', visibility: 'list', context_window: 500000, max_context_window: 872000 }] });
  });
  let activeId = 'account-a';
  context.mock.method(accounts, 'getActiveAccount', () => ({ id: activeId }));
  const picked = await connections.discoverModels({ authType: 'siwc' }, signal);
  assert.deepEqual(picked, [
    { id: 'gpt-5.4', contextTokens: 500000, providerContextTokens: 872000, siwcAccountId: activeId },
  ]);
  assert.equal(connections.saveDiscoveredModels({ authType: 'siwc', models: picked })[0].id, subscription.id);
  assert.ok(!fs.readFileSync(path.join(directory, 'model-connections.json'), 'utf8').includes(activeId));
  discoveryWait = { started: Promise.withResolvers(), finish: Promise.withResolvers() };
  const pending = connections.discoverModels({ authType: 'siwc' }, signal);
  await discoveryWait.started.promise;
  activeId = 'account-b';
  discoveryWait.finish.resolve();
  await assert.rejects(pending, /当前 ChatGPT 账号已变更/);
  // The standalone settings window only sends the chosen rows. Another window
  // can switch accounts after discovery completes and before these are saved.
  assert.throws(() => connections.saveDiscoveredModels({ authType: 'siwc', models: picked }),
    /当前 ChatGPT 账号已变更/);
  assert.throws(() => connections.saveDiscoveredModels({ authType: 'siwc', models: picked, siwcAccountId: activeId }),
    /当前 ChatGPT 账号已变更/);
  assert.throws(() => connections.saveDiscoveredModels({ authType: 'siwc', models, siwcAccountId: 'account-a' }),
    /当前 ChatGPT 账号已变更/);
  assert.equal(connections.saveDiscoveredModels({ authType: 'siwc', models, siwcAccountId: 'account-b' })[0].id, subscription.id);

  const pendingDiscoveries = [];
  const coordinator = connections.createDiscoveryCoordinator((input, currentSignal) => new Promise((resolve, reject) => {
    pendingDiscoveries.push({ input, signal: currentSignal, resolve });
    currentSignal.addEventListener('abort', () => reject(currentSignal.reason), { once: true });
  }));
  const firstApi = coordinator.run({ baseUrl: 'https://one.example/v1' });
  const firstApiRejected = assert.rejects(firstApi, { name: 'AbortError' });
  const subscriptionQuery = coordinator.run({ authType: 'siwc' });
  const subscriptionRejected = assert.rejects(subscriptionQuery, { name: 'AbortError' });
  assert.equal(pendingDiscoveries[0].signal.aborted, false);
  assert.equal(pendingDiscoveries[1].signal.aborted, false);
  const secondApi = coordinator.run({ baseUrl: 'https://two.example/v1' });
  await firstApiRejected;
  assert.equal(pendingDiscoveries[1].signal.aborted, false);
  assert.equal(pendingDiscoveries[2].signal.aborted, false);
  coordinator.abort('siwc');
  await subscriptionRejected;
  assert.equal(pendingDiscoveries[2].signal.aborted, false);
  pendingDiscoveries[2].resolve([{ id: 'fixture' }]);
  assert.deepEqual(await secondApi, [{ id: 'fixture' }]);

  const speeds = () => connections.describeConnections().find(row => row.id === subscription.id).speedOptions;
  assert.deepEqual(speeds().map(({ enabled }) => enabled), [false, false]);
  assert.throws(() => connections.setSubscriptionSpeed(key.id, 'ultrafast', true), /不支持 Ultra Fast/);
  assert.throws(() => connections.setSubscriptionSpeed(subscription.id, 'fast', 'true'), /设置无效/);
  assert.throws(() => connections.setSubscriptionSpeed(subscription.id, 'priority', true), /设置无效/);
  assert.equal(connections.setSubscriptionSpeed(subscription.id, 'fast', true).fastMode, true);
  assert.equal(connections.setSubscriptionSpeed(subscription.id, 'ultrafast', true).ultraFastMode, true);
  const [refreshed, sibling] = connections.saveDiscoveredModels({
    connectionId: subscription.id, models: [{ id: 'gpt-5.4' }, { id: 'gpt-6-luna' }],
  });
  assert.equal(refreshed.fastMode, true);
  assert.equal(refreshed.ultraFastMode, true);
  assert.equal(sibling.fastMode, undefined);
  assert.equal(sibling.ultraFastMode, undefined);
  const resolved = await connections.resolveConnection(subscription.id, signal);
  assert.equal(resolved.fastMode, true);
  assert.equal(resolved.ultraFastMode, true);
  assert.equal(connections.setSubscriptionSpeed(subscription.id, 'fast', false).fastMode, undefined);
  assert.deepEqual(speeds(), [
    { id: 'fast', label: 'Fast', enabled: false }, { id: 'ultrafast', label: 'Ultra Fast', enabled: true },
  ]);
  assert.equal((await connections.resolveConnection(subscription.id, signal)).ultraFastMode, true);
  assert.equal(connections.setSubscriptionSpeed(subscription.id, 'ultrafast', false).ultraFastMode, undefined);
  assert.equal((await connections.resolveConnection(subscription.id, signal)).ultraFastMode, undefined);

  const [compatible, unsupported] = connections.saveDiscoveredModels({
    baseUrl: 'https://example.test/v1', models: [{ id: 'openai/gpt-5.4' }, { id: 'other-model' }],
  });
  const describe = id => connections.describeConnections().find(row => row.id === id);
  assert.deepEqual(describe(key.id).speedOptions, [{ id: 'fast', label: 'Fast', enabled: false }]);
  assert.deepEqual(describe(compatible.id).speedOptions, [{ id: 'fast', label: 'Fast', enabled: false }]);
  assert.equal(describe(unsupported.id).speedOptions, undefined);
  assert.throws(() => connections.setSubscriptionSpeed(unsupported.id, 'fast', true), /不支持 Fast/);
  assert.equal(connections.setSubscriptionSpeed(compatible.id, 'fast', true).fastMode, true);
  const [refetched, newModel] = connections.saveDiscoveredModels({
    connectionId: compatible.id, models: [{ id: 'openai/gpt-5.4' }, { id: 'openai/gpt-6' }],
  });
  assert.equal(refetched.fastMode, true);
  assert.equal(newModel.fastMode, undefined);
  assert.equal((await connections.resolveConnection(compatible.id, signal)).fastMode, true);
  assert.deepEqual(describe(compatible.id).speedOptions, [{ id: 'fast', label: 'Fast', enabled: true }]);
  assert.equal(connections.setSubscriptionSpeed(compatible.id, 'fast', false).fastMode, undefined);
  assert.equal((await connections.resolveConnection(compatible.id, signal)).fastMode, undefined);
});
