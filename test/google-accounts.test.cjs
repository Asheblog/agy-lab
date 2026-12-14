'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AICODE_SCOPE, exchangeGoogleRefreshToken } = require('../lab/google-oauth.cjs');
const { payload, encoded, value, legacy, fixture } = require('./helpers/google-accounts.cjs');

test('a Linux slot without Secret Service reports unsupported without touching stored accounts', async t => {
  const { accounts, slot, restart, storageFile } = fixture(t);
  slot.isAvailable = async () => false;
  slot.read = async () => { assert.fail('unavailable slots must not be read'); };
  assert.deepEqual(await accounts.list(), { supported: false, accounts: [] });
  await assert.rejects(accounts.prepareAdd(), /Secret Service.*暂不支持/);
  assert.equal(restart.count, 0);
  assert.equal(fs.existsSync(storageFile), false);
  slot.isAvailable = async () => true;
  slot.read = async () => undefined;
  assert.deepEqual(await accounts.list(), { supported: true, accounts: [] });
});

test('lists an empty slot without writing a store', async t => {
  const { accounts, storageFile } = fixture(t);
  assert.deepEqual(await accounts.list(), { supported: true, accounts: [] });
  assert.equal(fs.existsSync(storageFile), false);
});

test('automatic renewal skips an empty backup store without consulting native credentials', async t => {
  const { accounts, slot, storageFile } = fixture(t, { refresh: () => assert.fail('nothing to renew') });
  slot.isAvailable = () => assert.fail('no need to check the native store');
  slot.read = () => assert.fail('no need to read the native account');
  await accounts.renewSavedAccounts();
  assert.equal(fs.existsSync(storageFile), false);
});

test('prepares backup credentials before the manual threshold and leaves the current login alone', async t => {
  const now = Date.parse('2026-12-01T00:00:00Z');
  t.mock.method(Date, 'now', () => now);
  const expiring = payload('soon@example.test', 'soon');
  expiring.token.expiry = new Date(now + 7 * 60 * 1000).toISOString();
  const calls = [];
  const { accounts, seedStore, slot, restart } = fixture(t, { refresh: async token => {
    calls.push(token);
    return payload(`${token}@example.test`, `${token}-renewed`);
  } });
  const current = payload('current@example.test', 'current');
  current.token.expiry = new Date(now).toISOString();
  const undated = payload('undated@example.test', 'undated');
  delete undated.token.expiry;
  seedStore({ accounts: [
    { email: current.id_token_email, value: encoded(current) },
    { email: expiring.id_token_email, value: encoded(expiring) },
    legacy('expired@example.test', 'expired'),
    { email: undated.id_token_email, value: encoded(undated) },
    { email: 'ready@example.test', value: value('ready@example.test') },
  ] });
  slot.value = encoded(current);

  assert.equal((await accounts.list()).accounts[1].needsRefresh, undefined);
  await accounts.renewSavedAccounts();
  assert.deepEqual(calls, ['soon', 'expired', 'undated']);
  assert.equal(slot.value, encoded(current));
  assert.equal(slot.writes, 0);
  assert.equal(restart.count, 0);

  await accounts.switchTo(expiring.id_token_email);
  assert.equal(slot.value, value(expiring.id_token_email, 'soon-renewed'));
  assert.deepEqual(calls, ['soon', 'expired', 'undated']);
});

test('switches to other accounts while a background request runs and shares a request for its target', async t => {
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const calls = [];
  const first = legacy('first@example.test', 'first');
  const second = legacy('second@example.test', 'second');
  const ready = { email: 'ready@example.test', value: value('ready@example.test') };
  const { accounts, seedStore, slot } = fixture(t, { refresh: async token => {
    calls.push(token);
    if (token === 'first') {
      started.resolve();
      await finish.promise;
    }
    return payload(`${token}@example.test`, `${token}-renewed`);
  } });
  seedStore({ accounts: [first, second, ready] });
  let notifications = 0;
  const unsubscribe = accounts.onRenewalChange(() => { notifications++; });
  const background = accounts.renewSavedAccounts();
  assert.equal(accounts.renewSavedAccounts(), background);
  await started.promise;
  assert.equal((await accounts.list()).accounts[0].refreshing, true);
  await accounts.switchTo(ready.email);
  assert.equal(slot.value, ready.value);
  await accounts.switchTo(second.email);
  assert.equal(slot.value, value(second.email, 'second-renewed'));

  const switchFirst = accounts.switchTo(first.email);
  finish.resolve();
  await Promise.all([switchFirst, background]);
  unsubscribe();
  assert.deepEqual(calls, ['first', 'second']);
  assert.equal(slot.value, value(first.email, 'first-renewed'));
  assert.ok(notifications >= 2);
});

test('an in-flight background renewal cannot overwrite a removed and newly imported account', async t => {
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const saved = payload('saved@example.test', 'saved');
  saved.token.expiry = '2000-01-01T00:00:00Z';
  const { accounts, seedStore, stored } = fixture(t, { refresh: async (token, { onRotation }) => {
    started.resolve();
    await resume.promise;
    await onRotation('obsolete-rotation');
    return payload(saved.id_token_email, 'obsolete-rotation');
  } });
  seedStore({ accounts: [{ email: saved.id_token_email, value: encoded(saved) }] });

  const round = accounts.renewSavedAccounts();
  await started.promise;
  await accounts.remove(saved.id_token_email);
  await accounts.restore(saved);
  resume.resolve();
  await round;
  assert.deepEqual(stored().accounts, [{ email: saved.id_token_email, value: encoded(saved) }]);
});

test('switches a removed and re-added email using its new authorization while the old request is pending', async t => {
  const oldStarted = Promise.withResolvers();
  const finishOld = Promise.withResolvers();
  const newStarted = Promise.withResolvers();
  const finishNew = Promise.withResolvers();
  const email = 'saved@example.test';
  const replacement = payload(email, 'new-authorization');
  replacement.token.expiry = '2000-01-01T00:00:00Z';
  const { accounts, seedStore, slot } = fixture(t, { refresh: async (token, { onRotation }) => {
    if (token === 'old') {
      oldStarted.resolve();
      await finishOld.promise;
      await onRotation('obsolete-rotation');
      throw Object.assign(new Error('obsolete failure'), { code: 'GOOGLE_REAUTH_REQUIRED' });
    }
    assert.equal(token, 'new-authorization');
    newStarted.resolve();
    await finishNew.promise;
    return payload(email, 'new-rotation');
  } });
  seedStore({ accounts: [legacy(email, 'old')] });

  const background = accounts.renewSavedAccounts();
  await oldStarted.promise;
  await accounts.remove(email);
  await accounts.restore(replacement);
  const switching = accounts.switchTo(email);
  await newStarted.promise;
  finishOld.resolve();
  await background;
  assert.equal((await accounts.list()).accounts[0].refreshing, true);
  finishNew.resolve();
  await switching;
  assert.equal(slot.value, value(email, 'new-rotation'));
});

test('an obsolete successful renewal leaves the new authorization failure visible', async t => {
  const oldStarted = Promise.withResolvers();
  const finishOld = Promise.withResolvers();
  const email = 'saved@example.test';
  const replacement = payload(email, 'replacement');
  replacement.token.expiry = '2000-01-01T00:00:00Z';
  const { accounts, seedStore, stored } = fixture(t, { refresh: async token => {
    if (token === 'old') {
      oldStarted.resolve();
      await finishOld.promise;
      return payload(email, 'obsolete');
    }
    assert.equal(token, 'replacement');
    throw Object.assign(new Error('replacement revoked'), { code: 'GOOGLE_REAUTH_REQUIRED' });
  } });
  seedStore({ accounts: [legacy(email, 'old')] });

  const background = accounts.renewSavedAccounts();
  await oldStarted.promise;
  await accounts.restore(replacement);
  await assert.rejects(accounts.switchTo(email), /replacement revoked/);
  finishOld.resolve();
  await background;
  assert.equal((await accounts.list()).accounts[0].refreshError, '请重新登录这个 Google 账号。');
  assert.equal(stored().accounts[0].value, encoded(replacement));
});

test('retains a rotated token when a same-token reimport replaces the saved access token', async t => {
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const saved = payload('saved@example.test', 'saved');
  saved.token.expiry = '2000-01-01T00:00:00Z';
  const reimport = payload(saved.id_token_email, 'saved');
  reimport.token.access_token = 'reimported-access';
  const { accounts, seedStore, stored } = fixture(t, { refresh: async (token, { onRotation }) => {
    started.resolve();
    await resume.promise;
    await onRotation('rotated');
    return payload(saved.id_token_email, 'rotated');
  } });
  seedStore({ accounts: [{ email: saved.id_token_email, value: encoded(saved) }] });

  const round = accounts.renewSavedAccounts();
  await started.promise;
  await accounts.restore(reimport);
  resume.resolve();
  await round;
  assert.deepEqual(stored().accounts, [{ email: saved.id_token_email, value: encoded(reimport), pendingRefreshToken: 'rotated' }]);
});

test('switching a reimport with the same authorization waits and then uses the rotated token', async t => {
  const started = Promise.withResolvers();
  const finishOld = Promise.withResolvers();
  const calls = [];
  const email = 'saved@example.test';
  const reimport = payload(email, 'same-token');
  const { accounts, seedStore, slot } = fixture(t, { refresh: async (token, { onRotation }) => {
    calls.push(token);
    if (token === 'same-token') {
      started.resolve();
      await finishOld.promise;
      await onRotation('rotated');
      throw new Error('verification interrupted after rotation');
    }
    assert.equal(token, 'rotated');
    return payload(email, token);
  } });
  seedStore({ accounts: [legacy(email, 'same-token')] });

  const background = accounts.renewSavedAccounts();
  await started.promise;
  await accounts.restore(reimport);
  const switching = accounts.switchTo(email);
  await new Promise(setImmediate);
  assert.equal(slot.writes, 0);
  assert.deepEqual(calls, ['same-token']);
  finishOld.resolve();
  await Promise.all([switching, background]);
  assert.deepEqual(calls, ['same-token', 'rotated']);
  assert.equal(slot.value, value(email, 'rotated'));
});

test('backs off transient failures and pauses revoked credentials until they are replaced', async t => {
  let now = Date.parse('2026-12-01T00:00:00Z');
  t.mock.method(Date, 'now', () => now);
  const calls = [];
  const { accounts, seedStore, slot } = fixture(t, { refresh: async token => {
    calls.push(token);
    if (token === 'transient') throw new Error('offline');
    if (token === 'revoked') throw Object.assign(new Error('revoked'), { code: 'GOOGLE_REAUTH_REQUIRED' });
    return payload('revoked@example.test', 'renewed');
  } });
  const transient = legacy('transient@example.test', 'transient');
  const revoked = legacy('revoked@example.test', 'revoked');
  seedStore({ accounts: [transient, revoked] });

  await accounts.renewSavedAccounts();
  await accounts.renewSavedAccounts();
  assert.deepEqual(calls, ['transient', 'revoked']);
  assert.deepEqual((await accounts.list()).accounts.map(row => row.refreshError), [
    '自动续期未成功，点「切换」可重试。', '请重新登录这个 Google 账号。',
  ]);
  await assert.rejects(accounts.switchTo(revoked.email), /revoked/);
  assert.equal(slot.writes, 0);
  now += 16 * 60 * 1000;
  const replacement = payload(revoked.email, 'replacement');
  replacement.token.expiry = new Date(now + 60 * 1000).toISOString();
  await accounts.restore(replacement);
  assert.equal((await accounts.list()).accounts[1].refreshError, undefined);

  await accounts.renewSavedAccounts();
  assert.deepEqual(calls, ['transient', 'revoked', 'revoked', 'transient', 'replacement']);
  assert.equal((await accounts.list()).accounts[1].needsRefresh, undefined);
});

test('captures current login encrypted and updates refreshed credentials', async t => {
  const { accounts, slot, storageFile, stored, writes } = fixture(t);
  slot.value = value('a@example.test', 'original-secret');
  assert.deepEqual(await accounts.list(), { supported: true, accounts: [{ email: 'a@example.test', current: true }] });
  const contents = fs.readFileSync(storageFile, 'utf8');
  assert.doesNotMatch(contents, /a@example\.test|original-secret/);
  if (process.platform !== 'win32') assert.equal(fs.statSync(storageFile).mode & 0o777, 0o600);
  assert.equal(writes(), 1);
  await accounts.list();
  assert.equal(writes(), 1);
  slot.value = value('a@example.test', 'refreshed-secret');
  await accounts.list();
  assert.deepEqual(stored(), { accounts: [{ email: 'a@example.test', value: slot.value }] });
  assert.equal(writes(), 2);
});

test('prepares another login and switches to the saved account through restart', async t => {
  const { accounts, slot, restart } = fixture(t);
  const first = value('a@example.test', 'first');
  slot.value = first;
  await accounts.list();
  assert.deepEqual(await accounts.prepareAdd(), { supported: true, accounts: [{ email: 'a@example.test', current: false }] });
  assert.equal(slot.value, undefined);
  assert.equal(restart.count, 1);
  slot.value = value('b@example.test', 'second');
  assert.deepEqual((await accounts.list()).accounts, [
    { email: 'a@example.test', current: false }, { email: 'b@example.test', current: true },
  ]);
  await accounts.switchTo('a@example.test');
  assert.equal(slot.value, first);
  assert.equal(restart.count, 2);
  assert.deepEqual((await accounts.list()).accounts, [
    { email: 'a@example.test', current: true }, { email: 'b@example.test', current: false },
  ]);
  await accounts.switchTo('a@example.test');
  assert.equal(restart.count, 2);
});

test('removes non-current and current accounts without revocation', async t => {
  const { accounts, slot, restart } = fixture(t);
  slot.value = value('a@example.test', 'first');
  await accounts.prepareAdd();
  slot.value = value('b@example.test', 'second');
  await accounts.list();
  const current = slot.value;
  await accounts.remove('a@example.test');
  assert.equal(slot.value, current);
  assert.equal(restart.count, 1);
  assert.deepEqual(await accounts.remove('b@example.test'), { supported: true, accounts: [] });
  assert.equal(slot.value, undefined);
  assert.equal(slot.removals, 2);
  assert.equal(restart.count, 2);
});

test('rejects missing accounts and does not restart', async t => {
  const { accounts, restart } = fixture(t);
  await assert.rejects(accounts.switchTo('missing'), { message: '该 Google 账号已移除。' });
  await assert.rejects(accounts.remove('missing'), { message: '该 Google 账号已移除。' });
  assert.equal(restart.count, 0);
});

test('does not overwrite the store when the slot value is malformed', async t => {
  const { accounts, slot, storageFile } = fixture(t);
  slot.value = value('a@example.test');
  await accounts.list();
  const original = fs.readFileSync(storageFile, 'utf8');
  for (const invalid of ['bad', 'go-keyring-base64:abc', encoded({ token: {} }), value('b@example.test', '')]) {
    slot.value = invalid;
    await assert.rejects(accounts.list(), { message: '无法识别 Lab 的 Google 登录格式。' });
    assert.equal(fs.readFileSync(storageFile, 'utf8'), original);
  }
});

test('rejects concurrent mutations and waits to list until the mutation finishes', async t => {
  const { accounts, slot, restart } = fixture(t);
  slot.value = value('a@example.test');
  await accounts.list();
  let release;
  restart.gate = new Promise(resolve => { release = resolve; });
  const removing = accounts.remove('a@example.test');
  await assert.rejects(accounts.prepareAdd(), { message: '正在切换 Google 账号。' });
  const listing = accounts.list();
  release();
  assert.deepEqual(await removing, { supported: true, accounts: [] });
  assert.deepEqual(await listing, { supported: true, accounts: [] });
});

test('reports a corrupt store without changing it', async t => {
  const { accounts, storageFile } = fixture(t);
  fs.writeFileSync(storageFile, '{broken');
  await assert.rejects(accounts.list(), { message: '无法读取已保存的 Google 账号，原文件未更改。' });
  assert.equal(fs.readFileSync(storageFile, 'utf8'), '{broken');
});

test('stores and switches raw JSON credentials with a Windows-style slot', async t => {
  const { accounts, slot, stored } = fixture(t);
  slot.payloadOf = text => {
    if (typeof text !== 'string' || !text) throw new Error('invalid');
    return text;
  };
  const first = JSON.stringify(payload('一@example.test', 'one'));
  const second = JSON.stringify(payload('two@example.test', 'two'));
  slot.value = first;
  await accounts.prepareAdd();
  slot.value = second;
  await accounts.list();
  assert.deepEqual(stored().accounts, [
    { email: '一@example.test', value: first }, { email: 'two@example.test', value: second },
  ]);
  await accounts.switchTo('一@example.test');
  assert.equal(slot.value, first);
});

test('the default Windows manager checks WSL status on every call', async t => {
  const Module = require('node:module');
  const credential = require('../lab/google-credential-slot.cjs');
  const wsl = require('../lab/wsl.cjs');
  const modulePath = require.resolve('../lab/google-accounts.cjs');
  const originalCache = require.cache[modulePath];
  const originalLoad = Module._load;
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-google-wsl-'));
  t.after(() => {
    Object.defineProperty(process, 'platform', platform);
    Module._load = originalLoad;
    require.cache[modulePath] = originalCache;
    fs.rmSync(directory, { recursive: true, force: true });
  });
  let active = false;
  t.mock.method(wsl, 'isActive', () => active);
  t.mock.method(credential, 'labSlot', () => ({ async read() { return undefined; } }));
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  Module._load = function(request, ...args) {
    if (request === 'electron') return { app: { getPath: () => directory }, safeStorage: { isEncryptionAvailable: () => true } };
    return originalLoad.call(this, request, ...args);
  };
  delete require.cache[modulePath];
  const defaults = require(modulePath);
  assert.deepEqual(await defaults.list(), { supported: true, accounts: [] });
  active = true;
  assert.deepEqual(await defaults.list(), { supported: false, accounts: [] });
  for (const action of [() => defaults.switchTo('a'), () => defaults.prepareAdd(), () => defaults.restore({}), () => defaults.remove('a')]) {
    await assert.rejects(action(), { message: 'WSL 工作区暂不支持切换 Google 账号。' });
  }
  active = false;
  assert.deepEqual(await defaults.list(), { supported: true, accounts: [] });
});

test('keeps the current account when an incomplete account cannot be renewed', async t => {
  let attempts = 0;
  const { accounts, slot, seedStore, stored, restart } = fixture(t, { refresh: async token => {
    attempts++;
    assert.equal(token, 'old');
    throw new Error('Google 未接受 Refresh Token，授权可能已撤销或需要重新登录。');
  } });
  const old = legacy('old@example.test', 'old');
  const current = { email: 'current@example.test', value: value('current@example.test', 'current') };
  seedStore({ accounts: [old, current] });
  slot.value = current.value;

  assert.deepEqual((await accounts.list()).accounts, [
    { email: old.email, current: false, needsRefresh: true },
    { email: current.email, current: true },
  ]);
  await assert.rejects(accounts.switchTo(old.email), /已撤销/);
  assert.equal(attempts, 1);
  assert.equal(slot.value, current.value);
  assert.equal(restart.count, 0);
  assert.deepEqual(stored().accounts, [old, current]);

  await accounts.remove(old.email);
  assert.equal(slot.value, current.value);
  assert.deepEqual(stored().accounts, [current]);
});

test('renews a saved refresh-only account before switching to it', async t => {
  const profile = payload('old@example.test', 'old');
  const { accounts, slot, seedStore, stored, restart } = fixture(t, { refresh: async token => {
    assert.equal(token, 'old');
    return profile;
  } });
  const old = legacy('old@example.test', 'old');
  const current = { email: 'current@example.test', value: value('current@example.test', 'current') };
  seedStore({ accounts: [old, current] });
  slot.value = current.value;

  assert.deepEqual((await accounts.list()).accounts, [
    { email: old.email, current: false, needsRefresh: true },
    { email: current.email, current: true },
  ]);
  await accounts.switchTo(old.email);
  assert.equal(restart.count, 1);
  assert.equal(slot.value, encoded(profile));
  assert.deepEqual(stored().accounts, [
    { email: old.email, value: encoded(profile) },
    { email: current.email, value: current.value },
  ]);
  assert.deepEqual((await accounts.list()).accounts, [
    { email: old.email, current: true },
    { email: current.email, current: false },
  ]);
});

test('keeps the background away from an incomplete native login while allowing manual repair', async t => {
  const login = legacy('saved@example.test', 'saved');
  let renewals = 0;
  const { accounts, seedStore, slot, restart } = fixture(t, { refresh: async () => {
    renewals++;
    return payload(login.email, 'repaired');
  } });
  seedStore({ accounts: [login] });
  slot.value = login.value;

  await accounts.renewSavedAccounts();
  assert.equal(renewals, 0);
  await accounts.switchTo(login.email);
  assert.equal(renewals, 1);
  assert.equal(slot.value, value(login.email, 'repaired'));
  assert.equal(restart.count, 1);
});

test('renews an expiring saved account before switching', async t => {
  const expiring = payload('old@example.test', 'old');
  expiring.token.expiry = '2000-01-01T00:00:00Z';
  const renewed = payload('old@example.test', 'old');
  const { accounts, slot, seedStore, restart } = fixture(t, { refresh: async token => {
    assert.equal(token, 'old');
    return renewed;
  } });
  const current = { email: 'current@example.test', value: value('current@example.test', 'current') };
  seedStore({ accounts: [{ email: expiring.id_token_email, value: encoded(expiring) }, current] });
  slot.value = current.value;

  assert.deepEqual((await accounts.list()).accounts, [
    { email: 'old@example.test', current: false, needsRefresh: true },
    { email: 'current@example.test', current: true },
  ]);
  await accounts.switchTo('old@example.test');
  assert.equal(slot.value, encoded(renewed));
  assert.equal(restart.count, 1);
});

test('repairs a previously saved case-only email mismatch while renewing', async t => {
  const current = value('current@example.test', 'current');
  const expired = payload('old@example.test', 'expired');
  expired.token.expiry = '2000-01-01T00:00:00Z';
  const { accounts, slot, seedStore, stored, restart } = fixture(t, {
    refresh: async () => payload('old@example.test', 'renewed'),
  });
  seedStore({ accounts: [
    { email: 'Old@example.test', value: encoded(expired) },
    { email: 'current@example.test', value: current },
  ] });
  slot.value = current;

  assert.equal((await accounts.list()).accounts[0].email, 'Old@example.test');
  await accounts.switchTo('Old@example.test');
  assert.equal(restart.count, 1);
  assert.equal(stored().accounts[0].email, 'old@example.test');
  assert.equal((await accounts.list()).accounts[0].current, true);
});

test('still rejects account records with a different email', async t => {
  const { accounts, seedStore, storageFile } = fixture(t);
  seedStore({ accounts: [{ email: 'alice@example.test', value: value('other@example.test') }] });
  const original = fs.readFileSync(storageFile);
  await assert.rejects(accounts.list(), /无法读取已保存的 Google 账号/);
  assert.deepEqual(fs.readFileSync(storageFile), original);
});

test('retains a rotated token across an interrupted renewal and retries before switching', async t => {
  const current = value('current@example.test', 'current');
  const saved = payload('old@example.test', 'old');
  saved.token.expiry = '2000-01-01T00:00:00Z';
  const old = { email: saved.id_token_email, value: encoded(saved) };
  const refresh = (token, options) => exchangeGoogleRefreshToken(token, {
    ...options, client: { client_id: 'fixture' },
    fetchImpl: async url => {
      if (url.endsWith('/token')) return Response.json({
        access_token: 'fixture-access', refresh_token: 'rotated', token_type: 'Bearer', expires_in: 3600, scope: AICODE_SCOPE,
      });
      throw new Error('offline');
    },
  });
  const { accounts, slot, seedStore, stored, reopen, restart } = fixture(t, { refresh });
  seedStore({ accounts: [old, { email: 'current@example.test', value: current }] });
  slot.value = current;

  await assert.rejects(accounts.switchTo(old.email), /无法连接 Google/);
  assert.equal(slot.value, current);
  assert.equal(restart.count, 0);
  assert.equal(stored().accounts[0].pendingRefreshToken, 'rotated');
  assert.deepEqual((await accounts.list()).accounts[0], { email: old.email, current: false, needsRefresh: true });

  const resumed = reopen(async token => {
    assert.equal(token, 'rotated');
    return payload(old.email, 'rotated');
  });
  await resumed.switchTo(old.email);
  assert.equal(slot.value, value(old.email, 'rotated'));
  assert.equal(restart.count, 1);
  assert.equal(stored().accounts[0].pendingRefreshToken, undefined);
});

test('does not activate a rotated token that resolves to a different account', async t => {
  const current = value('current@example.test', 'current');
  const old = legacy('old@example.test', 'old');
  const { accounts, slot, seedStore, stored, restart } = fixture(t, { refresh: async (token, { onRotation }) => {
    await onRotation('rotated');
    return payload('other@example.test', 'rotated');
  } });
  seedStore({ accounts: [old, { email: 'current@example.test', value: current }] });
  slot.value = current;

  await assert.rejects(accounts.switchTo(old.email), /账号与已保存的账号不一致/);
  assert.equal(slot.value, current);
  assert.equal(restart.count, 0);
  assert.equal(stored().accounts[0].pendingRefreshToken, 'rotated');
  assert.deepEqual((await accounts.list()).accounts[0], { email: old.email, current: false, needsRefresh: true });
});

test('reimporting the old token retains a pending rotation for the next switch', async t => {
  const { accounts, slot, seedStore, stored } = fixture(t, { refresh: async token => {
    assert.equal(token, 'rotated');
    return payload('saved@example.test', token);
  } });
  const saved = value('saved@example.test', 'original');
  seedStore({ accounts: [{ email: 'saved@example.test', value: saved, pendingRefreshToken: 'rotated' }] });
  const reimport = payload('Saved@example.test', 'original');
  reimport.token.access_token = 'newer-access-fixture';
  await accounts.restore(reimport);
  assert.equal(stored().accounts[0].pendingRefreshToken, 'rotated');
  await accounts.switchTo('Saved@example.test');
  assert.equal(slot.value, value('saved@example.test', 'rotated'));
  assert.equal(stored().accounts[0].pendingRefreshToken, undefined);
});

test('a fresh reimport supersedes a saved pending rotation', async t => {
  const { accounts, seedStore, stored } = fixture(t);
  const saved = value('saved@example.test', 'original');
  seedStore({ accounts: [{ email: 'saved@example.test', value: saved, pendingRefreshToken: 'rotated' }] });
  await accounts.restore(payload('saved@example.test', 'verified-new'));
  assert.equal(stored().accounts[0].pendingRefreshToken, undefined);
});

test('a new native login replaces an incomplete credential for the same account', async t => {
  const { accounts, slot, seedStore, stored } = fixture(t);
  const old = legacy('old@example.test', 'old');
  seedStore({ accounts: [old] });
  slot.value = old.value;

  assert.deepEqual((await accounts.list()).accounts, [{ email: old.email, current: false, needsRefresh: true }]);
  await accounts.prepareAdd();
  const current = value(old.email, 'new');
  slot.value = current;
  assert.deepEqual((await accounts.list()).accounts, [{ email: old.email, current: true }]);
  assert.deepEqual(stored().accounts, [{ email: old.email, value: current }]);
});

test('switches a previously saved complete account', async t => {
  const { accounts, slot, seedStore } = fixture(t);
  const saved = { email: 'saved@example.test', value: value('saved@example.test'), imported: true };
  seedStore({ accounts: [saved] });
  await accounts.switchTo(saved.email);
  assert.equal(slot.value, saved.value);
  assert.deepEqual((await accounts.list()).accounts, [{ email: saved.email, current: true }]);
});

test('cleans up duplicate token aliases saved by an earlier version', async t => {
  const { accounts, slot, seedStore, stored, writes } = fixture(t);
  slot.value = value('alice@example.test', 'shared');
  const other = value('other@example.test', 'other');
  seedStore({ accounts: [
    { email: 'alice@example.test', value: slot.value },
    { email: 'wrong@example.test', value: value('wrong@example.test', 'shared') },
    { email: 'other@example.test', value: other },
  ] });

  assert.deepEqual((await accounts.list()).accounts, [
    { email: 'alice@example.test', current: true }, { email: 'other@example.test', current: false },
  ]);
  assert.deepEqual(stored().accounts, [
    { email: 'alice@example.test', value: slot.value }, { email: 'other@example.test', value: other },
  ]);
  const saved = writes();
  await accounts.list();
  assert.equal(writes(), saved);
});

test('restores an encrypted backup and switches only on request', async t => {
  const { accounts, slot, restart, storageFile, stored } = fixture(t);
  const profile = { ...payload('imported@example.test', 'imported-refresh'), auth_method: 'consumer' };

  assert.deepEqual(await accounts.restore(profile), { email: 'imported@example.test', current: false });
  assert.equal(slot.value, undefined);
  assert.equal(slot.writes, 0);
  assert.equal(restart.count, 0);
  assert.doesNotMatch(fs.readFileSync(storageFile, 'utf8'), /imported@example\.test|imported-refresh/);
  assert.deepEqual(stored().accounts, [{ email: 'imported@example.test', value: encoded(profile) }]);
  assert.deepEqual((await accounts.list()).accounts, [{ email: 'imported@example.test', current: false }]);

  await accounts.switchTo('imported@example.test');
  assert.equal(slot.value, encoded(profile));
  assert.equal(restart.count, 1);
});

test('restoring replaces a saved incomplete account and removes matching token aliases', async t => {
  const { accounts, slot, restart, seedStore, stored } = fixture(t);
  slot.value = value('current@example.test', 'current');
  seedStore({ accounts: [
    legacy('saved@example.test', 'old'),
    legacy('alias@example.test', 'shared'),
  ] });
  const profile = { ...payload('saved@example.test', 'shared'), auth_method: 'consumer' };

  assert.deepEqual(await accounts.restore(profile), { email: 'saved@example.test', current: false });
  assert.deepEqual(stored().accounts, [
    { email: 'saved@example.test', value: encoded(profile) },
    { email: 'current@example.test', value: slot.value },
  ]);
  assert.equal(slot.writes, 0);
  assert.equal(restart.count, 0);
});

test('restoring preserves the current native credential and rejects credentials mixed across accounts', async t => {
  const { accounts, slot, stored, restart } = fixture(t);
  const current = value('current@example.test', 'current-token');
  slot.value = current;
  await accounts.list();

  assert.deepEqual(await accounts.restore(payload('current@example.test', 'other-token')),
    { email: 'current@example.test', current: true });
  await assert.rejects(accounts.restore(payload('alias@example.test', 'current-token')), /另一个已保存/);
  assert.deepEqual(stored().accounts, [{ email: 'current@example.test', value: current }]);
  assert.equal(slot.value, current);
  assert.equal(slot.writes, 0);
  assert.equal(restart.count, 0);
});

test('restores in native JSON format for a Windows-style slot', async t => {
  const { accounts, slot, stored } = fixture(t);
  slot.payloadOf = text => text;
  slot.valueFromPayload = text => text;
  const profile = { ...payload('saved@example.test', 'saved-token'), auth_method: 'consumer' };

  await accounts.restore(profile);
  assert.equal(stored().accounts[0].value, JSON.stringify(profile));
  await accounts.switchTo('saved@example.test');
  assert.equal(slot.value, JSON.stringify(profile));
});


test('lists and switches a native login with email in its ID token', async t => {
  const { accounts, slot, stored } = fixture(t);
  const first = payload('first@example.test', 'fixture-first');
  first.id_token = `header.${Buffer.from(JSON.stringify({ email: first.id_token_email })).toString('base64url')}.signature`;
  delete first.id_token_email;
  const original = encoded(first);
  slot.value = original;
  assert.deepEqual((await accounts.list()).accounts, [{ email: 'first@example.test', current: true }]);
  assert.equal(stored().accounts[0].value, original);
  await accounts.prepareAdd();
  slot.value = value('second@example.test', 'fixture-second');
  await accounts.list();
  const switched = await accounts.switchTo('first@example.test');
  assert.equal(switched.accounts.find(row => row.current).email, 'first@example.test');
  assert.equal(slot.value, original);
});

test('passes the ID-token email to renewal without modifying the stored login before it succeeds', async t => {
  const first = payload('first@example.test', 'fixture-first');
  first.token.expiry = '2000-01-01T00:00:00Z';
  first.id_token = `header.${Buffer.from(JSON.stringify({ email: first.id_token_email })).toString('base64url')}.signature`;
  delete first.id_token_email;
  const original = encoded(first);
  const { accounts, slot, seedStore, stored } = fixture(t, { refresh: async (_token, { savedProfile }) => {
    assert.equal(savedProfile.id_token_email, 'first@example.test');
    assert.equal(stored().accounts[0].value, original);
    return { ...savedProfile, token: { ...savedProfile.token, expiry: '2030-01-01T00:00:00Z' } };
  } });
  seedStore({ accounts: [{ email: 'first@example.test', value: original }] });
  slot.value = value('second@example.test', 'fixture-second');
  const switched = await accounts.switchTo('first@example.test');
  assert.equal(switched.accounts.find(row => row.current).email, 'first@example.test');
  assert.equal(JSON.parse(slot.payloadOf(slot.value)).id_token_email, 'first@example.test');
});
