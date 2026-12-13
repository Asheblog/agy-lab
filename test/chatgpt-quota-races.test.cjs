'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createChatgptQuotaStore, QUOTA_STORAGE_UNREADABLE } = require('../lab/chatgpt-quota.cjs');
const { createDesktopChatgptQuota } = require('../lab/chatgpt-quota-desktop.cjs');
const { createCodexQuotaBridge } = require('../lab/codex-quota-bridge.cjs');
const { runChatgptCommand } = require('../lab/cli-chatgpt.cjs');

const at = Date.UTC(2026, 11, 9);
const account = (id, active = true) => ({
  id, active, status: 'connected', sharing: true, account: { email: `${id}@example.com` },
});
const quota = (id, remainingFraction) => ({
  email: `${id}@example.com`, observedAt: at,
  weekly: { remainingFraction, resetsAt: at / 1000 + 24 * 3600 },
});
const wham = (snapshots = {}, authStates = { alice: { status: 'connected' } }) => ({ snapshots, authStates });
const idle = { status: 'idle', snapshot: null };
const idleBridge = { peek: () => idle, read: async () => idle };

function makeStore(t, now = () => at) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-quota-races-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'quota.json');
  return { file, store: createChatgptQuotaStore({ file, now }) };
}

function makeBridge(queryServer) {
  return createCodexQuotaBridge({
    now: () => at, env: {}, queryServer,
    detectBinary: async () => ({ available: true, path: '/synthetic/codex' }),
  });
}

test('a temporary read failure preserves tracked usage and a disabled bridge', t => {
  const { file, store } = makeStore(t);
  store.setCodexBridgeEnabled(false);
  store.recordGeneration({ accountId: 'alice', usage: { promptTokenCount: 12 } });
  const read = fs.readFileSync;
  const original = read(file, 'utf8');
  const readMock = t.mock.method(fs, 'readFileSync', (target, ...args) => {
    if (target === file) throw Object.assign(new Error('fixture read error'), { code: 'EIO' });
    return read(target, ...args);
  });
  assert.throws(() => store.recordGeneration({ accountId: 'bob' }), { code: QUOTA_STORAGE_UNREADABLE });
  readMock.mock.restore();
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  assert.equal(store.getSettings().codexBridgeEnabled, false);
  assert.equal(store.summarizeAccount(account('alice')).localUsage.window5h.inputTokens, 12);
});

test('an unreadable quota file blocks Codex reads, reports the problem and stays intact', async t => {
  const { file, store } = makeStore(t);
  const original = JSON.stringify({ version: 2, codexBridgeEnabled: false, accounts: {} });
  fs.writeFileSync(file, original);
  const read = t.mock.fn(async () => idle);
  const peek = t.mock.fn(() => idle);
  const coordinator = createDesktopChatgptQuota({ store, bridge: { read, peek }, listAccounts: () => [account('alice')] });
  const published = [];
  coordinator.subscribe(({ snapshot }) => published.push(snapshot));

  const snapshot = await coordinator.getSnapshot({ force: true });
  assert.equal(snapshot.bridgeEnabled, false);
  assert.equal(snapshot.bridgeStatus, 'storage_error');
  assert.match(snapshot.storageError, /无法读取本机 ChatGPT 额度/);
  assert.equal(snapshot.accounts[0].accountId, 'alice');
  await assert.rejects(coordinator.setCodexBridgeEnabled(true), { code: QUOTA_STORAGE_UNREADABLE });
  coordinator.recordGeneration({ accountId: 'alice', usage: { promptTokenCount: 12 } });
  assert.equal(coordinator.peekSnapshot().bridgeStatus, 'storage_error');
  assert.equal(published.at(-1).storageError, snapshot.storageError);
  assert.equal(read.mock.callCount(), 0);
  assert.equal(peek.mock.callCount(), 0);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
});

test('CLI quota reports an unreadable quota file before consulting Codex', async t => {
  const { file, store } = makeStore(t);
  fs.writeFileSync(file, '{broken');
  const read = t.mock.fn(async () => idle);
  const chatgpt = { ready() {}, accounts: { list: () => [account('alice')] }, quotaStore: store, bridge: { read } };
  await assert.rejects(runChatgptCommand(['quota', '--refresh'], chatgpt), { code: QUOTA_STORAGE_UNREADABLE });
  const print = t.mock.fn();
  await runChatgptCommand(['list'], chatgpt, print);
  assert.match(print.mock.calls[0].arguments[0], /alice@example\.com[\s\S]*无法读取本机 ChatGPT 额度/);
  assert.equal(read.mock.callCount(), 0);
  assert.equal(fs.readFileSync(file, 'utf8'), '{broken');
});

test('a delayed WHAM refresh cannot restore the former active account or write its obsolete result', async t => {
  const { store } = makeStore(t);
  let accounts = [account('alice'), account('bob', false)];
  const first = Promise.withResolvers();
  const published = [];
  let reads = 0;
  const coordinator = createDesktopChatgptQuota({ store, bridge: idleBridge, listAccounts: () => accounts,
    quotaOAuth: { fetchAll: () => ++reads === 1 ? first.promise : wham(), peekAll: () => wham() },
  });
  coordinator.subscribe(event => published.push(event.snapshot));

  const old = coordinator.getSnapshot();
  accounts = [account('alice', false), account('bob')];
  coordinator.notifyChanged();
  first.resolve(wham({ alice: quota('alice', 0.25) }));
  const reply = await old;
  assert.equal(reply.accounts.find(a => a.active).accountId, 'bob');
  assert.ok(published.every(snap => snap.accounts.find(a => a.active)?.accountId === 'bob'));
  assert.equal(store.readState().accounts.alice, undefined);
});

test('a removed last account cannot be recreated by a bridge reply or late generation', async t => {
  const { store } = makeStore(t);
  const started = Promise.withResolvers();
  const response = Promise.withResolvers();
  const bridge = makeBridge(() => { started.resolve(); return response.promise; });
  let accounts = [account('alice')];
  const coordinator = createDesktopChatgptQuota({ store, bridge, listAccounts: () => accounts });
  const published = [];
  coordinator.subscribe(event => published.push(event.snapshot));

  const old = coordinator.getSnapshot();
  await started.promise;
  accounts = [];
  // Account storage can change before the completion notification of the remove command.
  response.resolve(quota('alice', 0.3));
  assert.deepEqual((await old).accounts, []);
  coordinator.removeAccount('alice');
  coordinator.recordGeneration({ accountId: 'alice' });
  assert.deepEqual(store.readState().accounts, {});
  assert.ok(published.length > 0);
  assert.ok(published.every(snap => snap.accounts.length === 0));
});

test('disabling Codex immediately publishes disabled state and discards a late result even when re-enabled', async t => {
  const { store } = makeStore(t);
  const started = Promise.withResolvers();
  const obsolete = Promise.withResolvers();
  let reads = 0;
  const bridge = makeBridge(() => {
    if (++reads !== 1) return quota('alice', 0.72);
    started.resolve();
    return obsolete.promise;
  });
  const coordinator = createDesktopChatgptQuota({ store, bridge, listAccounts: () => [account('alice')] });
  const published = [];
  coordinator.subscribe(event => published.push(event.snapshot));
  const beforeDisable = coordinator.getSnapshot();
  await started.promise;
  const disabled = await coordinator.setCodexBridgeEnabled(false);
  assert.equal(disabled.bridgeStatus, 'disabled');
  assert.equal(disabled.accounts[0].weekly, null);
  assert.equal(published.at(-1).revision, disabled.revision);
  const enabled = await coordinator.setCodexBridgeEnabled(true);
  obsolete.resolve(quota('alice', 0.3));
  assert.equal(enabled.accounts[0].weekly.remainingFraction, 0.72);
  assert.equal((await beforeDisable).accounts[0].weekly.remainingFraction, 0.72);
  assert.equal(bridge.peek().snapshot.weekly.remainingFraction, 0.72);
  assert.equal(store.readState().accounts.alice.cachedQuotas['codex-bridge'].weekly.remainingFraction, 0.72);
  assert.ok(published.every(snap => snap.accounts[0].weekly?.remainingFraction !== 0.3));
});

test('a delayed authorized refresh cannot restore a disconnected WHAM account', async t => {
  const { store } = makeStore(t);
  const delayed = Promise.withResolvers();
  let connected = true;
  const coordinator = createDesktopChatgptQuota({ store, bridge: idleBridge, listAccounts: () => [account('alice')],
    quotaOAuth: {
      fetchAll: () => connected ? delayed.promise : wham({}, {}),
      peekAll: () => connected ? wham() : wham({}, {}),
      disconnect: () => { connected = false; },
    },
  });
  const refresh = coordinator.getSnapshot();
  const disconnected = await coordinator.disconnectQuota('alice');
  delayed.resolve(wham({ alice: quota('alice', 0.24) }));
  const reply = await refresh;
  assert.equal(disconnected.accounts[0].quotaAuthStatus, 'disconnected');
  assert.equal(reply.accounts[0].quotaAuthStatus, 'disconnected');
  assert.equal(reply.accounts[0].weekly, null);
  assert.equal(store.readState().accounts.alice, undefined);
});

test('a new WHAM authorization invalidates old quota before its first usage read returns', async t => {
  const { store } = makeStore(t);
  const delayed = Promise.withResolvers();
  const newUsage = Promise.withResolvers();
  store.syncCachedQuotas({ save: [{ ...quota('alice', 0.34), accountId: 'alice', source: 'wham-oauth' }] });
  let result = wham();
  const coordinator = createDesktopChatgptQuota({ store, bridge: idleBridge, listAccounts: () => [account('alice')],
    quotaOAuth: {
      fetchAll: () => result.snapshots.alice ? result : delayed.promise,
      peekAll: () => result,
      authorize: async (_id, { onAuthorized }) => {
        onAuthorized();
        await newUsage.promise;
        result = wham({ alice: quota('alice', 0.50) });
      },
    },
  });
  const refresh = coordinator.getSnapshot();
  const authorize = coordinator.authorizeQuota('alice');
  delayed.resolve(wham({ alice: quota('alice', 0.22) }));
  assert.equal((await refresh).accounts[0].weekly, null);
  assert.equal(store.readState().accounts.alice.cachedQuotas['wham-oauth'], undefined);
  newUsage.resolve();
  assert.equal((await authorize).accounts[0].weekly.remainingFraction, 0.50);
});

test('Codex failure clears last success in bridge memory and on disk, even if a failure carries a snapshot', async t => {
  const { file, store } = makeStore(t);
  const good = quota('alice', 0.62);
  let next = good;
  const bridge = makeBridge(() => {
    if (next instanceof Error) throw next;
    return next;
  });
  const options = { store, bridge, listAccounts: () => [account('alice')] };
  const coordinator = createDesktopChatgptQuota(options);
  for (const [status, failed] of [['no_limits', { email: good.email }], ['error', new Error('synthetic failure')]]) {
    next = good;
    assert.equal((await coordinator.getSnapshot({ force: true })).accounts[0].weekly.remainingFraction, 0.62);
    next = failed;
    assert.deepEqual(await bridge.read({ force: true }), { status, snapshot: null });
    assert.deepEqual(bridge.peek(), { status, snapshot: null });
    const reportsOldSnapshot = { status, snapshot: good };
    const faultyBridge = { peek: () => reportsOldSnapshot, read: async () => reportsOldSnapshot };
    const fallback = createDesktopChatgptQuota({ ...options, bridge: faultyBridge });
    assert.equal((await fallback.getSnapshot()).accounts[0].weekly, null);
    const restarted = createDesktopChatgptQuota({ ...options, store: createChatgptQuotaStore({ file, now: () => at }), bridge: idleBridge });
    assert.equal(restarted.peekSnapshot().accounts[0].weekly, null);
    assert.equal(store.readState().accounts.alice.cachedQuotas['codex-bridge'], undefined);
  }
});

test('v1 quota cache migrates per source; WHAM wins and Codex expires in ten minutes, not at reset', async t => {
  let clock = at;
  const { file, store } = makeStore(t, () => clock);
  fs.writeFileSync(file, JSON.stringify({ version: 1, accounts: {
    alice: { buckets: {}, cachedQuota: { ...quota('alice', 0.78), source: 'wham-oauth' } },
  } }));
  let data = wham(); // Temporary WHAM error / cold in-memory state; existing auth still valid.
  const options = { store, listAccounts: () => [account('alice')],
    quotaOAuth: { fetchAll: async () => data, peekAll: () => data },
  };
  const coordinator = createDesktopChatgptQuota({ ...options, bridge: makeBridge(() => quota('alice', 0.52)) });
  assert.equal(coordinator.peekSnapshot().accounts[0].weekly.remainingFraction, 0.78);
  assert.equal((await coordinator.getSnapshot()).accounts[0].weekly.remainingFraction, 0.78);
  const record = store.readState().accounts.alice;
  assert.equal(record.cachedQuotas['wham-oauth'].weekly.remainingFraction, 0.78);
  assert.equal(record.cachedQuotas['codex-bridge'].weekly.remainingFraction, 0.52);
  assert.equal(record.cachedQuota, undefined);

  data = wham({}, { alice: { status: 'reauth_required' } });
  const restarted = createDesktopChatgptQuota({ ...options, bridge: idleBridge });
  clock = at + 599_999;
  const fresh = restarted.peekSnapshot().accounts[0];
  assert.equal(fresh.weekly.remainingFraction, 0.52);
  assert.equal(fresh.weekly.expiresAt, at + 600_000);
  clock += 1;
  assert.equal(restarted.peekSnapshot().accounts[0].weekly, null);
});

test('renderer deadlines preserve the 15-minute SIWC cutoff and the saved WHAM no-reset cutoff', t => {
  let clock = at;
  const { store } = makeStore(t, () => clock);
  const fiveHour = { remainingFraction: 0.45 };
  const weekly = { remainingFraction: 0.72, resetsAt: at / 1000 + 10 * 86400 };
  store.recordGeneration({ accountId: 'alice', headers: { 'x-codex-primary-used-percent': '25' } });
  store.syncCachedQuotas({ save: [{ ...quota('alice', 0.72), accountId: 'alice', source: 'wham-oauth', fiveHour, weekly }] });
  const coordinator = createDesktopChatgptQuota({ store, bridge: idleBridge, listAccounts: () => [account('alice')],
    quotaOAuth: { peekAll: () => wham() },
  });
  const active = () => coordinator.peekSnapshot().accounts[0];
  assert.equal(active().source, 'siwc-header');
  assert.equal(active().fiveHour.expiresAt, at + 15 * 60_000);
  clock = at + 15 * 60_000;
  assert.equal(active().source, 'wham-oauth');
  assert.equal(active().fiveHour.expiresAt, at + 5 * 3600_000);
  assert.equal(active().weekly.expiresAt, at + 7 * 86400_000);
  clock = at + 5 * 3600_000;
  assert.equal(active().fiveHour, null);
  assert.equal(active().weekly.remainingFraction, 0.72);
  clock = at + 7 * 86400_000;
  assert.equal(active().weekly, null);
});
