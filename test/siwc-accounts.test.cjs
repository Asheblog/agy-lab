'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createSiwcAccounts } = require('../lab/siwc-accounts.cjs');
const { UNREADABLE_LOGIN } = require('../lab/siwc.cjs');
const { withCliLock } = require('../lab/cli-lock.cjs');

function fixture(t, legacy, lock) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-siwc-accounts-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const indexFile = path.join(directory, 'chatgpt-accounts.json');
  const legacyFile = path.join(directory, 'chatgpt-siwc.json');
  const instances = new Map();
  if (legacy) fs.writeFileSync(legacyFile, JSON.stringify(legacy));
  function createAuth({ storageFile }) {
    assert.equal(instances.has(storageFile), false);
    let state = fs.existsSync(storageFile) ? JSON.parse(fs.readFileSync(storageFile)) : {};
    const instance = {
      storageFile,
      signOutCalls: 0,
      async signIn(options = {}) {
        fs.writeFileSync(storageFile, 'pending');
        if (options.error) throw options.error;
        await options.gate;
        state = { status: 'connected', subject: options.subject, email: options.email || `${options.subject}@example.test` };
        fs.writeFileSync(storageFile, JSON.stringify(state));
      },
      async signOut() {
        instance.signOutCalls++;
        state = {};
        fs.writeFileSync(storageFile, JSON.stringify(state));
        return { remoteRevoked: false, warning: '撤销警告' };
      },
      getStatus: () => ({ status: state.status || 'disconnected', sharing: state.status === 'connected',
        ...(state.email ? { account: { email: state.email } } : {}) }),
      getSubject: () => state.subject,
      getAccessToken: async signal => { signal?.throwIfAborted(); return `token-${state.subject}`; },
    };
    instances.set(storageFile, instance);
    return instance;
  }
  const accounts = createSiwcAccounts({ directory, encryption: {}, createAuth, lock });
  return { accounts, directory, indexFile, legacyFile, instances };
}

test('starts empty without an index or legacy account', async t => {
  const { accounts, indexFile } = fixture(t);
  assert.deepEqual(accounts.list(), []);
  await assert.rejects(accounts.getAccessToken(), { message: '请登录 ChatGPT。' });
  assert.equal(fs.existsSync(indexFile), false);
});

test('uses a connected legacy account in place without writing an index', async t => {
  const { accounts, indexFile, legacyFile } = fixture(t, { status: 'connected', subject: 'legacy', email: 'legacy@example.test' });
  assert.deepEqual(accounts.list(), [{ id: 'default', active: true, status: 'connected', sharing: true, account: { email: 'legacy@example.test' } }]);
  assert.equal(await accounts.getAccessToken(), 'token-legacy');
  assert.equal(fs.existsSync(legacyFile), true);
  assert.equal(fs.existsSync(indexFile), false);
});

test('removes a legacy account before its index has been created', async t => {
  const { accounts, indexFile, legacyFile } = fixture(t, { status: 'connected', subject: 'legacy' });
  assert.deepEqual(await accounts.remove('default'), { accounts: [], remoteRevoked: false, warning: '撤销警告' });
  assert.equal(fs.existsSync(legacyFile), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(indexFile)), { version: 1, active: null, ids: [] });
});

test('adds accounts without switching and activates explicitly', async t => {
  const { accounts, indexFile } = fixture(t);
  const [first] = await accounts.add({ subject: 'one' });
  const [same, second] = await accounts.add({ subject: 'two' });
  assert.equal(first.active, true);
  assert.equal(same.active, true);
  assert.equal(second.active, false);
  assert.equal(await accounts.getAccessToken(), 'token-one');
  assert.deepEqual(accounts.setActive(second.id).map(row => row.active), [false, true]);
  assert.equal(await accounts.getAccessToken(), 'token-two');
  assert.deepEqual(JSON.parse(fs.readFileSync(indexFile)), { version: 1, active: second.id, ids: [first.id, second.id] });
  if (process.platform !== 'win32') assert.equal(fs.statSync(indexFile).mode & 0o777, 0o600);
  assert.deepEqual((await accounts.signIn(first.id, { subject: 'one' })).map(row => row.active), [false, true]);
});

test('rejects duplicate subjects and revokes and deletes the temporary account', async t => {
  const { accounts, directory, indexFile, instances } = fixture(t);
  const before = await accounts.add({ subject: 'one' });
  const index = fs.readFileSync(indexFile, 'utf8');
  await assert.rejects(accounts.add({ subject: 'one', email: 'different@example.test' }),
    { message: '该 ChatGPT 账号已添加。请先在浏览器里切换到另一个 ChatGPT 账号，再添加。' });
  const added = [...instances.values()].find(instance => instance.signOutCalls);
  assert.equal(added.signOutCalls, 1);
  assert.equal(fs.existsSync(added.storageFile), false);
  assert.deepEqual(accounts.list(), before);
  assert.equal(fs.readFileSync(indexFile, 'utf8'), index);
  assert.equal(fs.readdirSync(directory).length, 2);
});

test('failed sign-in cleans up its file without changing the index', async t => {
  const { accounts, indexFile, instances } = fixture(t);
  const before = await accounts.add({ subject: 'one' });
  const index = fs.readFileSync(indexFile, 'utf8');
  await assert.rejects(accounts.add({ error: new Error('cancelled') }), { message: 'cancelled' });
  const failed = [...instances.values()].at(-1);
  assert.equal(fs.existsSync(failed.storageFile), false);
  assert.equal(fs.readFileSync(indexFile, 'utf8'), index);
  assert.deepEqual(accounts.list(), before);
});

test('removing the active account selects the next and propagates revocation result', async t => {
  const { accounts, indexFile, instances } = fixture(t);
  const [first] = await accounts.add({ subject: 'one' });
  const [, second] = await accounts.add({ subject: 'two' });
  const result = await accounts.remove(first.id);
  assert.deepEqual(result, { accounts: [{ ...second, active: true }], remoteRevoked: false, warning: '撤销警告' });
  assert.equal(await accounts.getAccessToken(), 'token-two');
  assert.equal(fs.existsSync([...instances.values()][0].storageFile), false);
  assert.deepEqual(await accounts.remove(second.id), { accounts: [], remoteRevoked: false, warning: '撤销警告' });
  assert.deepEqual(JSON.parse(fs.readFileSync(indexFile)), { version: 1, active: null, ids: [] });
});

test('rejects unknown account ids and preserves invalid indexes', async t => {
  const { accounts, indexFile } = fixture(t);
  assert.throws(() => accounts.setActive('missing'), { message: '该 ChatGPT 账号已移除。' });
  await assert.rejects(accounts.remove('missing'), { message: '该 ChatGPT 账号已移除。' });
  await assert.rejects(accounts.signIn('missing'), { message: '该 ChatGPT 账号已移除。' });
  for (const value of ['{bad', JSON.stringify({ version: 1, active: null, ids: ['../unsafe'] }),
    JSON.stringify({ version: 1, active: 'missing', ids: [] })]) {
    fs.writeFileSync(indexFile, value);
    assert.throws(() => accounts.list(), { message: '无法读取已保存的 ChatGPT 账号列表，原文件未更改。' });
    assert.equal(fs.readFileSync(indexFile, 'utf8'), value);
  }
});

test('preserves other changes made while an add is waiting for sign-in', async t => {
  const { accounts } = fixture(t);
  const [first] = await accounts.add({ subject: 'one' });
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const pending = accounts.add({ subject: 'two', gate });
  await accounts.remove(first.id);
  release();
  const result = await pending;
  assert.equal(result.length, 1);
  assert.equal(result[0].active, true);
  assert.equal(await accounts.getAccessToken(), 'token-two');
});

test('cancelling a new login while waiting for the CLI index lock discards the temporary account', async t => {
  const waiting = Promise.withResolvers();
  const controller = new AbortController();
  const lock = (...args) => {
    waiting.resolve();
    return withCliLock(...args);
  };
  const { accounts, indexFile, directory } = fixture(t, undefined, lock);
  let pending;
  await withCliLock(indexFile, async () => {
    pending = accounts.add({ subject: 'new', signal: controller.signal });
    // Attach the rejection handler before releasing the competing process's lock.
    pending.catch(() => {});
    await waiting.promise;
    assert.equal(fs.existsSync(indexFile), false);
    controller.abort();
  });
  await assert.rejects(pending, { name: 'AbortError' });
  assert.deepEqual(accounts.list(), []);
  assert.deepEqual(fs.readdirSync(directory), []);
});

test('an unreadable account is listed, skipped and removable without affecting the others', async t => {
  const { accounts, instances } = fixture(t);
  const [good] = await accounts.add({ subject: 'good' });
  const broken = (await accounts.add({ subject: 'broken' }))[1];
  const other = (await accounts.add({ subject: 'other' }))[2];
  const damaged = [...instances.values()][1];
  const unreadable = () => { throw Object.assign(new Error('unreadable'), { code: UNREADABLE_LOGIN }); };
  Object.assign(damaged, { getStatus: unreadable, getSubject: unreadable, signOut: unreadable });

  assert.deepEqual(accounts.list().map(row => row.status), ['connected', 'unreadable', 'connected']);
  const { accounts: remaining } = await accounts.remove(good.id);
  assert.deepEqual(remaining.map(row => [row.id, row.active]), [[broken.id, false], [other.id, true]]);
  const result = await accounts.remove(broken.id);
  assert.match(result.warning, /未能撤销远端授权/);
  assert.equal(fs.existsSync(damaged.storageFile), false);
  assert.deepEqual(result.accounts.map(row => row.id), [other.id]);
});

test('switching during a refresh keeps the account identity and token together', async t => {
  const { accounts, instances } = fixture(t);
  const [first] = await accounts.add({ subject: 'one' });
  const [, second] = await accounts.add({ subject: 'two' });
  const gate = Promise.withResolvers();
  const refreshing = [...instances.values()][0];
  refreshing.getAccessToken = () => gate.promise;
  const pending = accounts.getActiveCredentials();
  accounts.setActive(second.id);
  gate.resolve('refreshed-one');
  assert.deepEqual(await pending, { accountId: first.id, email: 'one@example.test', accessToken: 'refreshed-one' });
  assert.deepEqual(await accounts.getActiveCredentials(), {
    accountId: second.id, email: 'two@example.test', accessToken: 'token-two',
  });
});
