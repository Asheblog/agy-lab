'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const Module = require('node:module');
const path = require('node:path');
const { test } = require('node:test');
const { createGoogleAccounts } = require('../lab/google-accounts.cjs');
const { verifyRenewedGoogleProfile } = require('../lab/google-backup.cjs');
const { clearPreviousRenewal, createNativeRenewal, refreshWithLanguageServer } = require('../lab/google-native-refresh.cjs');
const { AICODE_SCOPE } = require('../lab/google-oauth.cjs');

const readyLog = 'Using file-based token storage because AGY_CLI_FORCE_FILE_TOKEN_STORAGE is set';
const legacyReadyLog = 'Using file-based token storage because SSH session detected';

function profile(name, expiry, refreshToken = `fixture-${name}`) {
  return { auth_method: 'consumer', id_token_email: `${name}@example.test`, token: {
    access_token: 'fixture-access', refresh_token: refreshToken, expiry: new Date(expiry).toISOString(),
  } };
}

function setup(t, { outcome = 'success', legacyFileMode = false, respond, requestUserStatus } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-native-renew-fixture-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const worker = path.join(directory, 'worker.cjs');
  fs.writeFileSync(worker, `
    const fs = require('node:fs');
    const path = require('node:path');
    const root = process.cwd();
    const file = path.join(root, '.agy-lab', 'jetski-standalone-oauth-token');
    const gemini = process.argv[process.argv.indexOf('--gemini_dir') + 1];
    const observation = path.join(process.argv[2], 'observation-' + process.env.ANTIGRAVITY_SERVER_CSRF_TOKEN + '.json');
    fs.writeFileSync(observation, JSON.stringify({ root, beforeReady: fs.existsSync(file),
      profile: fs.realpathSync(process.env.USERPROFILE), home: fs.realpathSync(process.env.HOME),
      arg: path.join(fs.realpathSync(path.dirname(gemini)), path.basename(gemini)),
      forceFiles: process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, sshTerminal: process.env.SSH_TTY }));
    console.log('Listening on random port at 10001 for HTTPS');
    if (process.argv[3] !== 'no-file-mode') {
      console.error(${JSON.stringify(legacyFileMode ? legacyReadyLog : readyLog)});
      console.log('Listening on random port at 10002 for HTTP');
    }
    process.stdin.resume();
  `);
  const observations = csrf => {
    const name = csrf ? `observation-${csrf}.json` : fs.readdirSync(directory).find(name => name.startsWith('observation-'));
    return JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8'));
  };
  const probes = [];
  const refresh = createNativeRenewal({
    userData: directory, executable: process.execPath, args: [worker, directory, outcome], legacyFileMode,
    requestUserStatus,
    ...(outcome === 'no-file-mode' && { timeoutMs: 1500 }),
    async requestStatus(port, csrf, signal) {
      signal.throwIfAborted();
      assert.equal(port, 10001);
      assert.ok(csrf);
      const { root } = observations(csrf);
      const flag = path.join(root, '.agy-lab', 'agy-lab-001-unified-session');
      const unified = fs.existsSync(flag);
      const file = path.join(root, '.agy-lab', `jetski-standalone-oauth-token${unified ? '-unified' : ''}`);
      const candidate = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.ok(Date.parse(candidate.token.expiry) < Date.now());
      probes.push(candidate.token.refresh_token);
      if (respond) return respond({ root, candidate, file, flag, unified, save: next => fs.writeFileSync(file, JSON.stringify(next)) });
      assert.equal(candidate.id_token_email, 'old@example.test');
      candidate.token.refresh_token = 'fixture-rotated';
      candidate.token.expiry = new Date(Date.now() + 3600000).toISOString();
      candidate.native_metadata = { fixture: true };
      fs.writeFileSync(file, JSON.stringify(candidate));
      return { authResult: { hasValidAuth: outcome !== 'reject-first' || probes.length > 1 } };
    },
    verifyProfile: (profile, email, { signal }) => verifyRenewedGoogleProfile(profile, email, {
      signal,
      fetchImpl: async (url, options) => {
        assert.equal(url, 'https://oauth2.googleapis.com/tokeninfo');
        assert.equal(options.headers.authorization, 'Bearer fixture-access');
        return Response.json({ email: outcome === 'different-email' ? 'another@example.test' : email,
          email_verified: true, sub: 'fixture-sub', scope: AICODE_SCOPE, expires_in: 3600 });
      },
    }),
  });
  const slot = { value: undefined, read: async () => slot.value,
    write: async value => { slot.value = value; }, payloadOf: value => value, valueFromPayload: value => value };
  const encryption = { isAvailable: () => true, encrypt: text => Buffer.from(text), decrypt: bytes => bytes.toString() };
  const restarts = [];
  const accounts = createGoogleAccounts({ storageFile: path.join(directory, 'accounts.json'), slot, encryption, refresh,
    restartWith: async action => { restarts.push(slot.value); return action(); } });
  return { accounts, slot, restarts, observations, probes, refresh };
}

async function nativeSignIns({ accounts, slot }, expiry, metadata = {}) {
  slot.value = JSON.stringify({ ...profile('old', expiry), ...metadata });
  await accounts.list();
  const current = JSON.stringify(profile('current', Date.now() + 3600000));
  slot.value = current;
  await accounts.list();
  return current;
}

test('isolated renewal requests the verified native transport for each host version', () => {
  const modulePath = require.resolve('../lab/google-native-refresh.cjs');
  const originalLoad = Module._load;
  const sentinel = new Error('isolated renewal entry verified');
  let version = '2.40.0';
  let received;
  Module._load = function (request, parent, isMain) {
    if (parent?.filename === modulePath) {
      if (request === 'electron') return { app: { getVersion: () => version } };
      if (request === '../languageServer.js') return { LS_BINARY: 'fixture-language-server' };
      if (request === '../lsDefaults.js') return { baseLsArgs: options => { received = options; throw sentinel; } };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    assert.throws(() => refreshWithLanguageServer('fixture', {}), error => error === sentinel);
    assert.deepEqual(received, { ideVersion: '2.40.0', httpsServerPort: 0, appDataDir: 'agy-lab' });
    version = '2.41.1';
    assert.throws(() => refreshWithLanguageServer('fixture', {}), error => error === sentinel);
    assert.deepEqual(received, { ideVersion: version, httpsServerPort: 0, httpServerPort: 0, appDataDir: 'agy-lab' });
    version = '2.41.0';
    assert.throws(() => refreshWithLanguageServer('fixture', {}), /不支持隔离续期/);
  } finally {
    Module._load = originalLoad;
  }
});

test('2.41.1 checks both account endpoints on the isolated HTTP/2 loopback port', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-renew-h2c-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const worker = path.join(directory, 'worker.cjs');
  fs.writeFileSync(worker, `
    const assert = require('node:assert/strict');
    const server = require('node:http2').createServer();
    const paths = [];
    server.on('stream', (stream, headers) => {
      assert.equal(headers[':method'], 'POST');
      assert.equal(headers['x-codeium-csrf-token'], process.env.ANTIGRAVITY_SERVER_CSRF_TOKEN);
      paths.push(headers[':path']);
      stream.resume();
      stream.respond({ ':status': 200, 'content-type': 'application/json' });
      if (paths.length === 1) return stream.end(JSON.stringify({ authResult: { hasValidAuth: true } }));
      assert.deepEqual(paths, ['GetAuthStatus', 'GetUserStatus'].map(name =>
        '/exa.language_server_pb.LanguageServerService/' + name));
      stream.end(JSON.stringify({ userStatus: { email: 'old@example.test' } }));
    });
    server.listen(0, '127.0.0.1', () => {
      console.log('${readyLog}');
      console.log('Listening on random port at 0 for HTTPS');
      console.log('Listening on random port at ' + server.address().port + ' for HTTP');
    });
    process.stdin.on('end', () => server.close()).resume();
  `);
  const refresh = createNativeRenewal({ userData: directory, executable: process.execPath,
    args: [worker], useH2c: true, timeoutMs: 5000 });
  const savedProfile = profile('old', Date.now() - 60000);
  const result = await refresh(savedProfile.token.refresh_token, { savedProfile });
  assert.deepEqual(result, { kind: 'verified-native-session', profile: savedProfile });
});

test('renews expired and near-expiry native Google accounts before replacing the current slot', async t => {
  for (const remaining of [-60000, 120000]) {
    await t.test(`expiry offset ${remaining}ms`, async t => {
      const state = setup(t);
      const current = await nativeSignIns(state, Date.now() + remaining);
      await state.accounts.switchTo('old@example.test');
      assert.deepEqual(state.probes, ['fixture-old']);
      assert.deepEqual(state.restarts, [current]);
      assert.equal(JSON.parse(state.slot.value).token.refresh_token, 'fixture-rotated');
      assert.deepEqual(JSON.parse(state.slot.value).native_metadata, { fixture: true });
      const { root, home, profile, beforeReady, arg, forceFiles } = state.observations();
      assert.equal(beforeReady, false);
      assert.equal(forceFiles, '1');
      assert.equal(home, root);
      assert.equal(profile, root);
      assert.equal(arg, path.join(root, 'gemini'));
      assert.equal(fs.existsSync(root), false);
    });
  }
});

test('removes native writer IDs from the staged and renewed profiles without dropping metadata', async t => {
  const nativeMetadata = { fixture: true };
  const savedProfile = {
    ...profile('old', Date.now() - 60000), native_metadata: nativeMetadata, writer_id: 'previous-writer-fixture',
  };
  let staged;
  const { refresh } = setup(t, { respond({ candidate, save }) {
    staged = candidate;
    save({
      ...candidate,
      writer_id: 'worker-writer-fixture',
      token: { ...candidate.token, expiry: new Date(Date.now() + 3600000).toISOString() },
    });
    return { authResult: { hasValidAuth: true } };
  } });

  const renewed = await refresh('fixture-old', { savedProfile });
  assert.equal(Object.hasOwn(staged, 'writer_id'), false);
  assert.equal(Object.hasOwn(renewed, 'writer_id'), false);
  assert.deepEqual(staged.native_metadata, nativeMetadata);
  assert.deepEqual(renewed.native_metadata, nativeMetadata);
});

test('keeps the current session and saves a rotation when native verification fails', async t => {
  const state = setup(t, { outcome: 'reject-first' });
  const current = await nativeSignIns(state, Date.now() - 60000);
  await assert.rejects(state.accounts.switchTo('old@example.test'), /凭据已续期，但 Antigravity 未能验证/);
  assert.equal(state.slot.value, current);
  assert.deepEqual(state.restarts, []);
  assert.equal(fs.existsSync(state.observations().root), false);

  await state.accounts.switchTo('old@example.test');
  assert.deepEqual(state.probes, ['fixture-old', 'fixture-rotated']);
  assert.deepEqual(state.restarts, [current]);
});

test('switches back to an expired saved login that the native service verified without rewriting its file', async t => {
  const checked = [];
  const state = setup(t, {
    respond: () => ({ authResult: { hasValidAuth: true } }),
    requestUserStatus: async (port, csrf, signal) => {
      signal.throwIfAborted();
      assert.equal(port, 10001);
      assert.ok(csrf);
      checked.push('old@example.test');
      return { userStatus: { email: 'Old@Example.Test' } };
    },
  });
  const expiry = Date.now() - 60000;
  const current = await nativeSignIns(state, expiry, { writer_id: 'previous-writer-fixture' });
  await state.accounts.renewSavedAccounts();
  assert.equal(state.slot.value, current);
  assert.deepEqual(state.restarts, []);
  await state.accounts.switchTo('old@example.test');
  assert.deepEqual(checked, ['old@example.test']);
  assert.deepEqual(state.probes, ['fixture-old']);
  assert.deepEqual(JSON.parse(state.slot.value), profile('old', expiry));
});

test('requires a positive native login and matching signed-in user before activating an unwritten session', async t => {
  const cases = [
    [{ hasValidAuth: true }, 'other@example.test', /邮箱与已保存的账号不一致/],
    [{ hasValidAuth: true }, undefined, /未能返回可核对的账号资料/],
    [{ hasValidAuth: true, grantedScopes: ['openid'] }, 'old@example.test', /缺少 Antigravity 桌面权限/],
    [{ hasValidAuth: true, verificationRequired: {} }, undefined, /再次验证身份/],
    [{ hasValidAuth: true, licenseRequired: {} }, undefined, /没有 Antigravity 桌面权限/],
  ];
  for (const [authResult, email, expected] of cases) {
    await t.test(expected.source, async t => {
      const state = setup(t, {
        respond: () => ({ authResult }),
        requestUserStatus: async () => {
          assert.ok(!authResult.verificationRequired && !authResult.licenseRequired);
          return { userStatus: { email } };
        },
      });
      const current = await nativeSignIns(state, Date.now() - 60000);
      await state.accounts.renewSavedAccounts();
      const target = (await state.accounts.list()).accounts.find(account => !account.current);
      assert.match(target.refreshError, expected);
      await assert.rejects(state.accounts.switchTo('old@example.test'), expected);
      assert.deepEqual(state.restarts, []);
      assert.equal(state.slot.value, current);
    });
  }
});

test('2.35 native renewal uses the worker-only SSH marker and confirms its file storage message', async t => {
  const state = setup(t, { legacyFileMode: true });
  const current = await nativeSignIns(state, Date.now() - 60000);
  await state.accounts.switchTo('old@example.test');
  const { beforeReady, forceFiles, sshTerminal } = state.observations();
  assert.equal(beforeReady, false);
  assert.equal(forceFiles, undefined);
  assert.equal(sshTerminal, 'agy-lab-google-renewal');
  assert.deepEqual(state.restarts, [current]);
});

test('times out and never stages a credential when the worker does not confirm file-only storage', async t => {
  const state = setup(t, { outcome: 'no-file-mode' });
  await nativeSignIns(state, Date.now() - 60000);
  await assert.rejects(state.accounts.switchTo('old@example.test'), /续期超时/);
  assert.deepEqual(state.probes, []);
  assert.deepEqual(state.restarts, []);
  assert.equal(state.observations().beforeReady, false);
  assert.equal(fs.existsSync(state.observations().root), false);
});

test('rejects a renewed access token whose Google identity differs from the stored account', async t => {
  const state = setup(t, { outcome: 'different-email' });
  const current = await nativeSignIns(state, Date.now() - 60000);
  await assert.rejects(state.accounts.switchTo('old@example.test'), /邮箱与 Google 确认的账号不一致/);
  assert.equal(state.slot.value, current);
  assert.deepEqual(state.restarts, []);
  await assert.rejects(state.accounts.switchTo('old@example.test'), /邮箱与 Google 确认的账号不一致/);
  assert.deepEqual(state.probes, ['fixture-old', 'fixture-rotated']);
});

test('classifies native Google failures with fixed messages and never changes the current account', async t => {
  const examples = [
    ['oauth2: "invalid_grant" "Bad Request"', /授权已失效/, 'GOOGLE_REAUTH_REQUIRED'],
    ['Post "https://oauth2.googleapis.com/token": proxyconnect tcp: connect: connection refused', /连接失败/],
    ['Post "https://oauth2.googleapis.com/token": context deadline exceeded', /续期超时/],
    ['An unexpected error; contact invalid_grant@example.test', /Antigravity 验证该账号时返回了错误/],
  ];
  for (const [nativeMessage, expected, code] of examples) {
    await t.test(expected.source, async t => {
      const state = setup(t, { respond: () => ({ authResult: {
        uiMessage: `${nativeMessage}; old@example.test; fixture-old`, generalError: {},
      } }) });
      const current = await nativeSignIns(state, Date.now() - 60000);
      await assert.rejects(state.accounts.switchTo('old@example.test'), error => {
        assert.match(error.message, expected);
        assert.doesNotMatch(error.message, /old@example\.test|fixture-old/);
        assert.equal(error.code, code);
        return true;
      });
      assert.equal(state.slot.value, current);
      assert.deepEqual(state.restarts, []);
    });
  }
});

test('overlapping renewals isolate staged files and each worker cleans up only its own directory', async t => {
  const ready = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const roots = new Map();
  const { refresh } = setup(t, { async respond({ root, candidate, save }) {
    const token = candidate.token.refresh_token;
    roots.set(token, root);
    if (token === 'first-fixture') {
      ready.resolve();
      await resume.promise;
    }
    candidate.token.refresh_token = `${token}-rotated`;
    candidate.token.expiry = new Date(Date.now() + 3600000).toISOString();
    save(candidate);
    return { authResult: { hasValidAuth: true } };
  } });
  const expiry = Date.now() - 60000;
  const rotations = [];
  const first = refresh('first-fixture', { savedProfile: profile('first', expiry), onRotation: token => rotations.push(token) });
  try {
    await Promise.race([ready.promise, first]);
    const second = await refresh('second-fixture', {
      savedProfile: profile('second', expiry), onRotation: token => rotations.push(token),
    });
    assert.equal(second.id_token_email, 'second@example.test');
    assert.notEqual(roots.get('first-fixture'), roots.get('second-fixture'));
    assert.equal(fs.existsSync(roots.get('first-fixture')), true);
    assert.equal(fs.existsSync(roots.get('second-fixture')), false);
  } finally {
    resume.resolve();
    await first;
  }
  assert.equal((await first).id_token_email, 'first@example.test');
  assert.equal(fs.existsSync(roots.get('first-fixture')), false);
  assert.deepEqual(rotations, ['second-fixture-rotated', 'first-fixture-rotated']);
});

test('startup cleans only the private directory left by an interrupted renewal', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-native-renew-fixture-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const interrupted = path.join(directory, 'google-renewal');
  const other = path.join(directory, 'unrelated');
  fs.mkdirSync(path.join(interrupted, 'attempt-interrupted'), { recursive: true });
  fs.writeFileSync(path.join(interrupted, 'attempt-interrupted', 'fixture'), 'candidate');
  fs.writeFileSync(other, 'unrelated');
  clearPreviousRenewal(directory);
  assert.equal(fs.existsSync(interrupted), false);
  assert.equal(fs.readFileSync(other, 'utf8'), 'unrelated');
});

test('keeps a successful renewal when its private directory cannot be removed yet', async t => {
  const { refresh } = setup(t);
  const warnings = t.mock.method(console, 'warn', () => {});
  t.mock.method(require('node:fs/promises'), 'rm', async () => {
    throw Object.assign(new Error('busy /private/path'), { code: 'EBUSY' });
  });
  const renewed = await refresh('fixture-old', { savedProfile: profile('old', Date.now() - 60000), onRotation() {} });
  assert.equal(renewed.token.refresh_token, 'fixture-rotated');
  assert.doesNotMatch(warnings.mock.calls[0].arguments.join(' '), /private/);
});


test('native renewal identifies profiles whose email is present only in the ID token', async t => {
  for (const fresh of [true, false]) {
    await t.test(fresh ? 'renewed access' : 'verified native session', async t => {
      const savedProfile = profile('old', Date.now() - 60000);
      savedProfile.id_token = `header.${Buffer.from(JSON.stringify({
        email: savedProfile.id_token_email, sub: 'fixture-sub', iss: 'accounts.google.com',
      })).toString('base64url')}.signature`;
      delete savedProfile.id_token_email;
      const { refresh } = setup(t, {
        respond({ candidate, save }) {
          assert.equal(candidate.id_token_email, undefined);
          if (fresh) {
            candidate.token.expiry = new Date(Date.now() + 3600000).toISOString();
            save(candidate);
          }
          return { authResult: { hasValidAuth: true } };
        },
        requestUserStatus: async () => ({ userStatus: { email: 'old@example.test' } }),
      });
      const renewed = await refresh('fixture-old', { savedProfile });
      if (fresh) assert.equal(renewed.id_token_email, 'old@example.test');
      else assert.equal(renewed.kind, 'verified-native-session');
    });
  }
});

test('native renewal stages a unified account in the unified file with its session flag', async t => {
  const savedProfile = { ...profile('old', Date.now() - 60000), unified: true };
  const { refresh } = setup(t, { respond({ root, candidate, file, flag, unified, save }) {
    assert.equal(unified, true);
    assert.equal(path.basename(file), 'jetski-standalone-oauth-token-unified');
    assert.equal(fs.existsSync(path.join(root, '.agy-lab', 'jetski-standalone-oauth-token')), false);
    if (process.platform !== 'win32') assert.equal(fs.statSync(flag).mode & 0o777, 0o600);
    candidate.token.expiry = new Date(Date.now() + 3600000).toISOString();
    save(candidate);
    return { authResult: { hasValidAuth: true } };
  } });
  const renewed = await refresh('fixture-old', { savedProfile });
  assert.equal(renewed.unified, true);
  assert.equal(renewed.id_token_email, 'old@example.test');
});
