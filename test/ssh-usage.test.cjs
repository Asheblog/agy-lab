'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { openUsageStore } = require('../lab/ssh-usage-store.cjs');
const { createSshUsage } = require('../lab/ssh-usage.cjs');
const { registerMeter } = require('../lab/ssh-usage-display.cjs');
const { usageRecords } = require('../lab/ssh-usage-records.cjs');

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lab-ssh-usage-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const conversationId = 'private-session';
const trajectoryId = 'private-trajectory';
const hostId = 'private-host';
const target = { hostId, conversationId, trajectoryId };
const timestampMs = Date.now() - 60000;
function batch(id, index = 0, options = {}) {
  const createdAt = new Date(timestampMs + index).toISOString();
  const generations = [{
    stepIndices: [index], chatModel: {
      modelDisplayName: 'GPT · ChatGPT', systemPrompt: 'private-prompt', customMetadata: { request_id: id },
      chatStartMetadata: { createdAt }, timeToFirstToken: '1s', streamingDuration: '2s',
      usage: { inputTokens: 50, cacheReadTokens: 150, outputTokens: 100, thinkingOutputTokens: 30 },
    },
  }];
  const identity = { ...target, ...options };
  return {
    ...identity, summary: { title: 'private-title' },
    records: usageRecords({ ...identity, generations, generatorOffset: index }),
    cursor: { generatorOffset: index + 1, stepOffset: index + 1, checkpointIndex: -1, lastModifiedTime: createdAt },
  };
}

test('SSH stores only statistics and resumes the correct host, generation and checkpoint once', t => {
  const dir = temp(t);
  let now = Date.now();
  let store = openUsageStore(dir, () => now);
  try {
    assert.equal(store.record(batch(undefined)), true);
    const updated = batch('private-id');
    assert.equal(store.record(updated), true);
    assert.equal(store.record(updated), false);
    store.record(batch('private-id', 0, { hostId: 'alias' }));
    store.record(batch('private-id', 0, { conversationId: 'fork' }));
    store.record(batch('private-2', 1));
    store.record(batch('child', 0, { conversationId: 'child' }));
    assert.equal(store.list().length, 3);
    assert.equal(store.session(target).length, 2);
    assert.equal(store.session({ ...target, hostId: 'alias' }).length, 1);
    assert.equal(store.session({ ...target, trajectoryId: 'new' }).length, 0);
    store.close();
    const file = fs.readFileSync(path.join(dir, 'ssh-usage.sqlite'));
    assert.equal(file.includes('private-'), false);
    store = openUsageStore(dir, () => now);
    assert.equal(store.list().length, 3);
    assert.deepEqual(store.readCursor(target), batch('private-2', 1).cursor);
    assert.equal(store.readCursor({ ...target, hostId: 'other' }), undefined);
    now += 31 * 86400000;
    assert.equal(store.readCursor(target), undefined);
    assert.deepEqual(store.list(), []);
  } finally {
    store.close();
  }
});

async function setup(t) {
  const { sessionMeterStats } = await import('../scripts/powertools_speed_session.mjs');
  const state = { enabled: true, speedStats: true, language: 'zh-CN' };
  let listener;
  const usage = createSshUsage({
    directory: temp(t), sessionStats: rows => sessionMeterStats(rows, id => ({ id })),
    resolveRequestSpeed: r => ({ tps: r.outputTokens / r.streamingMs * 1000 }),
    summarizeDaysAndErrors: requests => ({ days: [{ requests: requests.length }] }),
    settings: { get: () => state, set: patch => Object.assign(state, patch) },
    watch: config => { listener = config; return () => { listener = null; }; },
    log: message => assert.fail(message),
  });
  t.after(() => usage.close());
  return { usage, get listener() { return listener; } };
}

test('SSH dashboard merges without mutating local rows, double counting or assigning a local login', async t => {
  const f = await setup(t);
  const local = {
    requests: [{ id: 'same-request', timestampMs, accountEmail: 'local@example.com' }],
    errors: [], devices: [], localDevice: null,
  };
  assert.equal(f.usage.dashboard(local), local);
  f.listener.record(batch('same-request'));
  assert.equal(f.usage.dashboard(local), local);
  f.listener.record(batch('another-request', 1));
  const dashboard = f.usage.dashboard(local);
  assert.equal(dashboard.totalRequests, 2);
  assert.deepEqual(dashboard.days, [{ requests: 2 }]);
  assert.deepEqual(dashboard.devices.map(d => d.deviceId), ['local', 'ssh']);
  const [remoteRow, localRow] = dashboard.requests;
  assert.equal(remoteRow.deviceName, 'SSH');
  assert.equal(remoteRow.isSshPeer, true);
  assert.equal(remoteRow.isRemotePeer, true);
  assert.equal(remoteRow.accountEmail, undefined);
  assert.equal(remoteRow.tps, 50);
  assert.equal(localRow.deviceName, 'Lab');
  assert.equal(local.requests[0].deviceId, undefined);
  assert.equal(f.usage.dashboard(local).requests, dashboard.requests);
  f.listener.onRemove({ hostId });
  assert.equal(f.usage.dashboard(local).totalRequests, 2);
  f.usage.settings.set({ enabled: false });
  assert.equal(f.listener, null);
  assert.equal(f.usage.dashboard(local), local);
  f.usage.settings.set({ enabled: true });
  assert.equal(f.usage.dashboard(local).totalRequests, 2);
});

function windowStub(t, host, origin) {
  const contents = new EventEmitter();
  const messages = [];
  contents.url = 'https://127.0.0.1:32001/c/' + conversationId;
  contents.isDestroyed = () => false;
  contents.getURL = () => contents.url;
  contents.executeJavaScriptInIsolatedWorld = async (world, [{ code }]) => {
    assert.ok(world > 999);
    assert.doesNotMatch(code, /private-(?:title|id|host|trajectory|prompt)|ChatGPT|ipcRenderer|process\./);
    messages.push(JSON.parse(code.slice(code.lastIndexOf(')(...') + 5, code.indexOf(');void 0')))[1]);
  };
  registerMeter(contents, host, () => origin);
  t.after(() => contents.emit('destroyed'));
  return { contents, messages };
}

test('meter sends only numbers to the matching active SSH conversation and clears them on navigation and disconnect', async t => {
  const f = await setup(t);
  const origin = 'https://127.0.0.1:32001';
  const allowed = windowStub(t, hostId, origin);
  const other = windowStub(t, 'another-host', origin);
  const wrongOrigin = windowStub(t, hostId, 'https://127.0.0.1:32002');
  f.listener.record(batch('private-id'));
  const stats = { tps: 50, mode: 'streaming', input: 200, output: 100, count: 1, cache: 75, zh: true };
  assert.deepEqual(allowed.messages, [stats]);
  assert.deepEqual(other.messages, []);
  assert.deepEqual(wrongOrigin.messages, []);
  f.listener.record(batch('private-id'));
  assert.equal(allowed.messages.length, 1);
  allowed.contents.url = origin + '/c/another';
  allowed.contents.emit('did-navigate-in-page', {}, allowed.contents.url, true);
  assert.equal(allowed.messages.at(-1), null);
  allowed.contents.url = origin + '/c/' + conversationId;
  allowed.contents.emit('did-finish-load');
  assert.deepEqual(allowed.messages.at(-1), stats);
  f.usage.settings.set({ speedStats: false });
  assert.equal(allowed.messages.at(-1), null);
  f.usage.settings.set({ speedStats: true });
  assert.deepEqual(allowed.messages.at(-1), stats);
  f.listener.onRemove({ hostId });
  assert.equal(allowed.messages.at(-1), null);
  f.listener.record({ ...batch('private-id'), restored: true, records: [] });
  assert.deepEqual(allowed.messages.at(-1), stats);
});
