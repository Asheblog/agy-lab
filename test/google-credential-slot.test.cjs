'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createLinuxCredentialSlot } = require('../lab/google-credential-slot-linux.cjs');
const crypto = require('node:crypto');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createKeychainSlot, createWindowsCredentialSlot, createCompositeCredentialSlot } = require('../lab/google-credential-slot.cjs');
const { payload: accountPayload, fixture } = require('./helpers/google-accounts.cjs');

test('credential payload encoding follows each platform format', () => {
  const payload = JSON.stringify({ id_token_email: '测试@example.test', token: { refresh_token: 'fixture' } });
  const mac = createKeychainSlot({ service: 'test', account: 'test' });
  const windows = createWindowsCredentialSlot({ target: 'test', user: 'test' });
  const linux = createLinuxCredentialSlot({ service: 'test', account: 'test' });

  assert.equal(mac.payloadOf(mac.valueFromPayload(payload)), payload);
  assert.equal(windows.valueFromPayload(payload), payload);
  assert.equal(linux.valueFromPayload(payload), payload);
});

test('rejects unsafe credential values without starting security', async t => {
  const spawn = t.mock.method(childProcess, 'spawn', () => { throw new Error('unexpected spawn'); });
  const slot = createKeychainSlot({ service: 'agy-lab-test', account: 'invalid-test' });
  for (const value of ['go-keyring-base64:abc def', 'go-keyring-base64:abc"def', 'go-keyring-base64:abc\ndef']) {
    await assert.rejects(slot.write(value), { message: '无法识别 Lab 的 Google 登录格式。' });
  }
  assert.equal(spawn.mock.callCount(), 0);
});

test('round-trips a throwaway keychain item', { skip: process.platform !== 'darwin' }, async t => {
  const slot = createKeychainSlot({ service: 'agy-lab-test', account: `slot-test-${crypto.randomUUID()}` });
  t.after(() => slot.remove());
  const first = 'go-keyring-base64:' + Buffer.from('first fixture').toString('base64');
  const second = 'go-keyring-base64:' + Buffer.from('second fixture').toString('base64');
  assert.equal(await slot.read(), undefined);
  await slot.write(first);
  assert.equal(await slot.read(), first);
  await slot.write(second);
  assert.equal(await slot.read(), second);
  await slot.remove();
  assert.equal(await slot.read(), undefined);
  await slot.remove();
});

test('Windows slot reads, writes and deletes via a script without exposing credentials', async () => {
  const calls = [];
  const responses = [];
  const slot = createWindowsCredentialSlot({ target: 'gemini:test-account', user: 'test-account',
    run: async (script, stdin) => { calls.push({ script, stdin }); return responses.shift(); } });
  const secret = JSON.stringify({ id_token_email: '测试@example.test', token: { refresh_token: 'private-token' } });
  responses.push({ code: 44, stdout: '' });
  assert.equal(await slot.read(), undefined);
  responses.push({ code: 0, stdout: Buffer.from(secret).toString('base64') + '\n' });
  assert.equal(await slot.read(), secret);
  assert.equal(slot.payloadOf(secret), secret);
  responses.push({ code: 0, stdout: '' }, { code: 0, stdout: Buffer.from(secret).toString('base64') });
  await slot.write(secret);
  assert.equal(calls[2].stdin, Buffer.from(secret).toString('base64'));
  responses.push({ code: 44, stdout: '' });
  await slot.remove();
  for (const { script } of calls) {
    assert.match(script, /\n'@\n/);
    assert.match(script, /\$target = 'gemini:test-account'\n\$user = 'test-account'\n/);
    assert.doesNotMatch(script, /private-token|测试@example\.test/);
    assert.equal(script.includes(Buffer.from(secret).toString('base64')), false);
  }
});

test('Windows slot validates inputs and reports operation and verification failures', async () => {
  assert.throws(() => createWindowsCredentialSlot({ target: "bad'target", user: 'user' }), /凭据管理器/);
  assert.throws(() => createWindowsCredentialSlot({ target: 'target', user: 'bad\nuser' }), /凭据管理器/);
  const responses = [];
  const slot = createWindowsCredentialSlot({ target: 'test', user: 'user', run: async () => responses.shift() });
  await assert.rejects(slot.write(''), { message: '无法识别 Lab 的 Google 登录格式。' });
  assert.throws(() => slot.payloadOf(null), { message: '无法识别 Lab 的 Google 登录格式。' });
  responses.push({ code: 1, stdout: '' });
  await assert.rejects(slot.read(), { message: '无法读取凭据管理器中的 Google 登录。' });
  responses.push({ code: 1, stdout: '' });
  await assert.rejects(slot.write('secret'), { message: '无法写入凭据管理器中的 Google 登录。' });
  responses.push({ code: 0, stdout: '' }, { code: 0, stdout: Buffer.from('different').toString('base64') });
  await assert.rejects(slot.write('secret'), { message: '无法写入凭据管理器中的 Google 登录。' });
  responses.push({ code: 1, stdout: '' });
  await assert.rejects(slot.remove(), { message: '无法移除凭据管理器中的 Google 登录。' });
});

test('Linux slot preserves native JSON, writing it to Secret Service only via stdin', async () => {
  const service = 'com.local.agy-lab.test';
  const account = 'fixture';
  const calls = [];
  const responses = [];
  const slot = createLinuxCredentialSlot({ service, account, run: async (...args) => {
    calls.push(args);
    return responses.shift();
  } });
  const value = '{"token":{"refresh_token":"mock-token"},"id_token_email":"测试@example.test"}';
  responses.push('', value);
  assert.equal(await slot.read(), undefined);
  assert.equal(await slot.read(), value);
  assert.equal(slot.payloadOf(value), value);
  responses.push('', value, '');
  await slot.write(value);
  await slot.remove();
  assert.equal(calls[2][0], '/usr/bin/python3');
  assert.deepEqual(calls[2][1].slice(3), ['write', service, account]);
  assert.equal(calls[2][2], value);
  assert.deepEqual(calls[4][1].slice(3), ['remove', service, account]);
  assert.equal(calls[4][2], undefined);
  for (const [, argv] of calls) assert.deepEqual(argv.slice(0, 2), ['-I', '-c']);
  for (const [, argv] of calls) assert.equal(argv.includes(value), false);
});

test('Linux slot distinguishes an unavailable Secret Service and rejects failed writes', async () => {
  const responses = [];
  const run = async () => {
    const result = responses.shift();
    if (result instanceof Error) throw result;
    return result;
  };
  const slot = createLinuxCredentialSlot({ service: 'com.local.agy-lab.test', account: 'fixture', run });
  responses.push(new Error('command not found'));
  assert.equal(await slot.isAvailable(), false);
  responses.push('');
  assert.equal(await slot.isAvailable(), false);
  responses.push('login');
  assert.equal(await slot.isAvailable(), true);
  await assert.rejects(slot.write(''), /无法识别/);
  responses.push('', 'unexpected');
  await assert.rejects(slot.write('{"token":null}'), /无法写入/);
  responses.push(new Error('D-Bus failure'));
  await assert.rejects(slot.read(), /无法读取/);
});


function compositeFixture(t, { mac = false, available } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-google-slot-fixture-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const codec = mac
    ? createKeychainSlot({ service: 'fixture', account: 'fixture' })
    : createWindowsCredentialSlot({ target: 'fixture', user: 'fixture' });
  const makeKeyring = () => ({
    value: undefined,
    writes: 0,
    removals: 0,
    ...codec,
    ...(available !== undefined && { isAvailable: async () => available.current }),
    async read() { return this.value; },
    async write(value) {
      this.writes++;
      if (this.writeError) throw this.writeError;
      this.value = value;
    },
    async remove() {
      this.removals++;
      if (this.removeError) throw this.removeError;
      this.value = undefined;
    },
  });
  const keyring = makeKeyring();
  const unifiedKeyring = makeKeyring();
  const filePath = path.join(directory, 'jetski-standalone-oauth-token');
  const marker = path.join(directory, 'cache', 'agy-lab-001-keyring-unavailable');
  const unifiedFile = `${filePath}-unified`;
  const flag = path.join(directory, 'agy-lab-001-unified-session');
  const env = {};
  const slot = createCompositeCredentialSlot({ keyring, filePath, keyringMarkerPath: marker,
    unifiedKeyring, unifiedFilePath: unifiedFile, unifiedFlagPath: flag, env });
  return { directory, slot, keyring, unifiedKeyring, filePath, marker, unifiedFile, flag, env };
}

function writeFixture(file, value = '') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, value);
}

test('composite slot reads fallback files for missing, signed-out, or unreadable native keyrings', async t => {
  for (const mac of [true, false]) {
    await t.test(mac ? 'macOS encoding' : 'Windows JSON', async t => {
      const { slot, keyring, filePath } = compositeFixture(t, { mac });
      const profile = JSON.stringify(accountPayload('file@example.test', 'fixture-file'));
      writeFixture(filePath, profile);
      assert.equal(await slot.read(), keyring.valueFromPayload(profile));
      keyring.value = keyring.valueFromPayload(JSON.stringify({ token: null }));
      assert.equal(await slot.read(), keyring.valueFromPayload(profile));
      const activeKeyring = keyring.valueFromPayload(JSON.stringify(accountPayload('keyring@example.test', 'fixture-keyring')));
      keyring.value = activeKeyring;
      assert.equal(await slot.read(), activeKeyring);
      const missingIdentity = JSON.stringify({ token: { refresh_token: 'fixture-no-identity' } });
      for (const unreadable of ['invalid-json', '{}', '{"token":"invalid"}', '{"token":{}}', missingIdentity]) {
        keyring.value = keyring.valueFromPayload(unreadable);
        assert.equal(await slot.read(), keyring.valueFromPayload(profile));
      }
      fs.unlinkSync(filePath);
      assert.equal(await slot.read(), keyring.value);
    });
  }
});

test('an active keyring login without an email takes precedence over a stale file', async t => {
  for (const mac of [true, false]) {
    const composite = compositeFixture(t, { mac });
    const { accounts, slot, writes } = fixture(t);
    Object.assign(slot, composite.slot);
    const stale = JSON.stringify(accountPayload('stale@example.test', 'stale'));
    const active = JSON.stringify(accountPayload(undefined, 'active'));
    for (const unified of [false, true]) {
      if (unified) writeFixture(composite.flag);
      const keyring = unified ? composite.unifiedKeyring : composite.keyring;
      const file = unified ? composite.unifiedFile : composite.filePath;
      keyring.value = keyring.valueFromPayload(active);
      writeFixture(file, stale);
      assert.equal(await slot.read(), keyring.value);
      assert.deepEqual(await accounts.list(), { supported: true, identityMissing: true, accounts: [] });
      assert.equal(writes(), 0);
      assert.equal(fs.readFileSync(file, 'utf8'), stale);
    }
  }
});

test('keyring timeout marker selects file until expiry and successful writes clear the marker', async t => {
  const { slot, keyring, filePath, marker } = compositeFixture(t);
  const old = JSON.stringify(accountPayload('old@example.test', 'fixture-old'));
  const fallback = JSON.stringify(accountPayload('fallback@example.test', 'fixture-fallback'));
  const next = JSON.stringify(accountPayload('next@example.test', 'fixture-next'));
  keyring.value = old;
  writeFixture(filePath, fallback);
  writeFixture(marker);
  const active = new Date(Date.now() - 1000);
  fs.utimesSync(marker, active, active);
  assert.equal(await slot.read(), fallback);
  const expired = new Date(Date.now() - 2 * 60 * 60 * 1000);
  fs.utimesSync(marker, expired, expired);
  assert.equal(await slot.read(), old);
  await slot.write(next);
  assert.equal(await slot.read(), next);
  assert.equal(fs.existsSync(filePath), false);
  assert.equal(fs.existsSync(marker), false);
});

test('same-slot switch preserves fallback when removing the login file or its marker fails', async t => {
  for (const file of ['fallback without marker', 'fallback with active marker', 'active marker']) {
    await t.test(file, async t => {
      const { slot, keyring, filePath, marker } = compositeFixture(t);
      const active = JSON.stringify(accountPayload('active@example.test', 'fixture-active'));
      const next = JSON.stringify(accountPayload('next@example.test', 'fixture-next'));
      writeFixture(filePath, active);
      const marked = file !== 'fallback without marker';
      if (marked) {
        writeFixture(marker);
        const timestamp = new Date(Date.now() - 1000);
        fs.utimesSync(marker, timestamp, timestamp);
      }
      const markerTime = marked ? fs.statSync(marker).mtimeMs : undefined;
      const blockedPath = file === 'active marker' ? marker : filePath;
      const locked = Object.assign(new Error('fixture login file is locked'), { code: 'EPERM' });
      const unlink = fs.unlinkSync;
      const blocked = t.mock.method(fs, 'unlinkSync', (path, ...args) => {
        if (path === blockedPath) throw locked;
        return unlink(path, ...args);
      });
      try {
        await assert.rejects(slot.write(next), locked);
        assert.equal(await slot.read(), active);
        assert.equal(keyring.value, undefined, 'the next account must not activate when the marker expires');
        assert.equal(fs.readFileSync(filePath, 'utf8'), active);
        if (marked) assert.equal(fs.statSync(marker).mtimeMs, markerTime);
      } finally {
        blocked.mock.restore();
      }
      await slot.write(next);
      assert.equal(await slot.read(), next);
      assert.equal(fs.existsSync(filePath), false);
      assert.equal(fs.existsSync(marker), false);
    });
  }
});

test('failed keyring writes use an owner-only fallback file and clear the old keyring entry', async t => {
  const { slot, keyring, filePath } = compositeFixture(t);
  keyring.value = JSON.stringify(accountPayload('old@example.test', 'fixture-old'));
  keyring.writeError = new Error('credential write failed');
  const next = JSON.stringify(accountPayload('next@example.test', 'fixture-next'));
  await slot.write(next);
  assert.equal(keyring.value, undefined);
  assert.equal(fs.readFileSync(filePath, 'utf8'), next);
  if (process.platform !== 'win32') assert.equal(fs.statSync(filePath).mode & 0o777, 0o600);
  assert.equal(await slot.read(), next);
});

test('failed keyring cleanup rolls back fallback writes, even with an active marker', async t => {
  for (const hadPrevious of [true, false]) {
    await t.test(hadPrevious ? 'restore previous file' : 'remove new file', async t => {
      const { slot, keyring, filePath, marker } = compositeFixture(t);
      const old = JSON.stringify(accountPayload('old@example.test', 'fixture-old'));
      const previous = JSON.stringify(accountPayload('previous@example.test', 'fixture-previous'));
      keyring.value = old;
      keyring.writeError = new Error('fixture write error');
      keyring.removeError = new Error('fixture remove error');
      if (hadPrevious) writeFixture(filePath, previous);
      writeFixture(marker);
      await assert.rejects(slot.write(JSON.stringify(accountPayload('next@example.test', 'fixture-next'))), /fixture remove error/);
      assert.equal(keyring.value, old);
      assert.equal(fs.existsSync(filePath), hadPrevious);
      if (hadPrevious) assert.equal(fs.readFileSync(filePath, 'utf8'), previous);
    });
  }
});

test('composite slot switches unified and regular credentials and removes all active stores', async t => {
  const { slot, keyring, unifiedKeyring, filePath, unifiedFile, flag } = compositeFixture(t);
  const regular = JSON.stringify(accountPayload('regular@example.test', 'fixture-regular'));
  const unified = JSON.stringify({ ...accountPayload('unified@example.test', 'fixture-unified'), unified: true });
  await slot.write(regular);
  await slot.write(unified);
  assert.equal(await slot.read(), unified);
  assert.equal(keyring.value, undefined);
  assert.equal(unifiedKeyring.value, unified);
  if (process.platform !== 'win32') assert.equal(fs.statSync(flag).mode & 0o777, 0o600);
  await slot.write(regular);
  assert.equal(await slot.read(), regular);
  assert.equal(unifiedKeyring.value, undefined);
  assert.equal(fs.existsSync(flag), false);

  await slot.write(unified);
  writeFixture(filePath, regular);
  writeFixture(unifiedFile, unified);
  keyring.value = regular;
  await slot.remove();
  assert.equal(keyring.value, undefined);
  assert.equal(unifiedKeyring.value, undefined);
  for (const file of [filePath, unifiedFile, flag]) assert.equal(fs.existsSync(file), false);
});

test('Linux keyring unavailability prevents changes unless file-only mode is explicit', async t => {
  const available = { current: false };
  const { slot, keyring, unifiedKeyring, filePath, unifiedFile, flag, env } = compositeFixture(t, { available });
  const regular = JSON.stringify(accountPayload('regular@example.test', 'fixture-regular'));
  const unified = JSON.stringify({ ...accountPayload('unified@example.test', 'fixture-unified'), unified: true });
  const next = JSON.stringify({ ...accountPayload('next@example.test', 'fixture-next'), unified: true });
  writeFixture(filePath, regular);
  writeFixture(unifiedFile, unified);
  writeFixture(flag);
  assert.equal(await slot.isAvailable(), false);
  await assert.rejects(slot.read(), /Secret Service.*暂不支持/);
  await assert.rejects(slot.write(next), /Secret Service.*暂不支持/);
  await assert.rejects(slot.remove(), /Secret Service.*暂不支持/);
  assert.equal(fs.readFileSync(filePath, 'utf8'), regular);
  assert.equal(fs.readFileSync(unifiedFile, 'utf8'), unified);
  assert.equal(fs.existsSync(flag), true);

  env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = 'true';
  assert.equal(await slot.read(), unified);
  await slot.write(next);
  assert.equal(await slot.read(), next);
  await slot.remove();
  assert.equal(keyring.removals, 0);
  assert.equal(unifiedKeyring.removals, 0);
  assert.equal(fs.existsSync(filePath), false);
  assert.equal(fs.existsSync(unifiedFile), false);
  assert.equal(fs.existsSync(flag), false);
  available.current = true;
  delete env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE;
  assert.equal(await slot.isAvailable(), true);
});

test('marker access errors and inactive keyring cleanup failures are reported', async t => {
  const { slot, marker, keyring, flag } = compositeFixture(t);
  const originalStat = fs.statSync;
  const accessError = Object.assign(new Error('fixture marker access error'), { code: 'EACCES' });
  const stat = t.mock.method(fs, 'statSync', (file, ...args) => {
    if (file === marker) throw accessError;
    return originalStat(file, ...args);
  });
  await assert.rejects(slot.read(), accessError);
  stat.mock.restore();
  keyring.removeError = new Error('fixture inactive cleanup error');
  const unified = JSON.stringify({ ...accountPayload('unified@example.test', 'fixture-unified'), unified: true });
  await assert.rejects(slot.write(unified), /fixture inactive cleanup error/);
  assert.equal(fs.existsSync(flag), false);
});

test('failed cross-slot cleanup keeps the timeout marker and previous active file', async t => {
  const { slot, keyring, filePath, marker, flag } = compositeFixture(t);
  const active = JSON.stringify(accountPayload('active@example.test', 'fixture-active'));
  const stale = JSON.stringify(accountPayload('stale@example.test', 'fixture-stale'));
  const target = JSON.stringify({ ...accountPayload('target@example.test', 'fixture-target'), unified: true });
  keyring.value = stale;
  keyring.removeError = new Error('fixture inactive cleanup error');
  writeFixture(filePath, active);
  writeFixture(marker);
  const timestamp = new Date(Date.now() - 1000);
  fs.utimesSync(marker, timestamp, timestamp);
  const markerTime = fs.statSync(marker).mtimeMs;
  assert.equal(await slot.read(), active);
  await assert.rejects(slot.write(target), /fixture inactive cleanup error/);
  assert.equal(fs.statSync(marker).mtimeMs, markerTime);
  assert.equal(fs.existsSync(flag), false);
  assert.equal(fs.readFileSync(filePath, 'utf8'), active);
  assert.equal(await slot.read(), active);
});

test('a locked fallback file keeps the active login when switching storage modes', async t => {
  for (const fileOnly of [false, true]) {
    await t.test(fileOnly ? 'file-only login' : 'system credential fallback', async t => {
      const { slot, keyring, filePath, flag, env } = compositeFixture(t);
      if (fileOnly) env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = '1';
      const active = JSON.stringify(accountPayload('active@example.test', 'fixture-active'));
      const target = JSON.stringify({ ...accountPayload('target@example.test', 'fixture-target'), unified: true });
      writeFixture(filePath, active);
      const unlink = fs.unlinkSync;
      const locked = Object.assign(new Error('fixture login file is locked'), { code: 'EPERM' });
      const blocked = t.mock.method(fs, 'unlinkSync', (file, ...args) => {
        if (file === filePath) throw locked;
        return unlink(file, ...args);
      });
      try {
        await assert.rejects(slot.write(target), locked);
        assert.equal(fs.existsSync(flag), false);
        assert.equal(await slot.read(), active);
        assert.equal(keyring.removals, 0);
      } finally {
        blocked.mock.restore();
      }
      await slot.write(target);
      assert.equal(await slot.read(), target);
      assert.equal(fs.existsSync(filePath), false);
    });
  }
});

test('switching between unified accounts does not touch the inactive regular keyring', async t => {
  const { slot, keyring, unifiedKeyring, flag } = compositeFixture(t);
  const old = JSON.stringify({ ...accountPayload('old@example.test', 'fixture-old'), unified: true });
  const next = JSON.stringify({ ...accountPayload('next@example.test', 'fixture-next'), unified: true });
  writeFixture(flag);
  unifiedKeyring.value = old;
  keyring.removeError = new Error('fixture inactive cleanup error');
  await slot.write(next);
  assert.equal(await slot.read(), next);
  assert.equal(keyring.removals, 0);
});

test('failed keyring removal leaves the active unified session files intact', async t => {
  const { slot, keyring, unifiedFile, flag } = compositeFixture(t);
  const unified = JSON.stringify({ ...accountPayload('unified@example.test', 'fixture-unified'), unified: true });
  writeFixture(flag);
  writeFixture(unifiedFile, unified);
  keyring.removeError = new Error('fixture removal error');
  await assert.rejects(slot.remove(), /fixture removal error/);
  assert.equal(fs.existsSync(flag), true);
  assert.equal(fs.readFileSync(unifiedFile, 'utf8'), unified);
});

test('adding an account keeps the current login when a stale fallback cannot be removed', async t => {
  const composite = compositeFixture(t);
  const { accounts, slot } = fixture(t);
  Object.assign(slot, composite.slot);
  const active = accountPayload('active@example.test', 'fixture-active');
  const stale = accountPayload('stale@example.test', 'fixture-stale');
  composite.keyring.value = JSON.stringify(active);
  writeFixture(composite.filePath, JSON.stringify(stale));
  const locked = Object.assign(new Error('fixture login file is locked'), { code: 'EPERM' });
  const unlink = fs.unlinkSync;
  const blocked = t.mock.method(fs, 'unlinkSync', (file, ...args) => {
    if (file === composite.filePath) throw locked;
    return unlink(file, ...args);
  });
  try {
    await assert.rejects(accounts.prepareAdd(), locked);
    assert.deepEqual((await accounts.list()).accounts, [{ email: active.id_token_email, current: true }]);
  } finally {
    blocked.mock.restore();
  }
  assert.deepEqual((await accounts.prepareAdd()).accounts, [{ email: active.id_token_email, current: false }]);
  assert.equal(await slot.read(), undefined);
});

test('recovers the account list and switching when the native slot falls back from unreadable JSON', async t => {
  const composite = compositeFixture(t);
  const { accounts, slot } = fixture(t);
  Object.assign(slot, composite.slot);
  const first = accountPayload('first@example.test', 'fixture-first');
  const second = accountPayload('second@example.test', 'fixture-second');
  composite.keyring.value = JSON.stringify(first);
  await accounts.prepareAdd();
  composite.keyring.value = '{"token":';
  writeFixture(composite.filePath, JSON.stringify(second));
  assert.deepEqual((await accounts.list()).accounts, [
    { email: first.id_token_email, current: false },
    { email: second.id_token_email, current: true },
  ]);
  const switched = await accounts.switchTo(first.id_token_email);
  assert.equal(switched.accounts.find(account => account.current).email, first.id_token_email);
  assert.equal((await accounts.switchTo(second.id_token_email)).accounts.find(account => account.current).email, second.id_token_email);
});

test('account manager adds and switches accounts when the second login exists only in fallback storage', async t => {
  for (const fallbackWrite of [false, true]) {
    await t.test(fallbackWrite ? 'switch with fallback write' : 'switch with keyring write', async t => {
      const composite = compositeFixture(t, { mac: true });
      const { accounts, slot, restart } = fixture(t);
      Object.assign(slot, composite.slot);
      const first = accountPayload('first@example.test', 'fixture-first');
      const second = accountPayload('second@example.test', 'fixture-second');
      composite.keyring.value = composite.keyring.valueFromPayload(JSON.stringify(first));
      await accounts.list();
      await accounts.prepareAdd();
      assert.equal(restart.count, 1);
      writeFixture(composite.filePath, JSON.stringify(second));
      assert.deepEqual((await accounts.list()).accounts, [
        { email: first.id_token_email, current: false },
        { email: second.id_token_email, current: true },
      ]);
      await accounts.prepareAdd();
      assert.equal(restart.count, 2);
      assert.equal(fs.existsSync(composite.filePath), false);
      if (fallbackWrite) composite.keyring.writeError = new Error('fixture write error');
      const switched = await accounts.switchTo(first.id_token_email);
      assert.equal(restart.count, 3);
      assert.equal(switched.accounts.find(account => account.current).email, first.id_token_email);
      assert.equal(composite.slot.payloadOf(await composite.slot.read()), JSON.stringify(first));
      assert.equal(fs.existsSync(composite.filePath), fallbackWrite);
    });
  }
});
