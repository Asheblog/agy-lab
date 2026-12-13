'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createCliChatgpt } = require('../lab/cli-chatgpt.cjs');
const { createKeyringEncryption } = require('../lab/cli-keyring.cjs');
const { withCliLock } = require('../lab/cli-lock.cjs');

function temp(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cli-account-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

async function childAccount(t, directory, url) {
  const script = `
    const { mock } = require('node:test');
    const { redirectUpstream } = require(process.env.AGY_AUTH_HELPER);
    redirectUpstream(mock, target => {
      if (target.origin !== 'https://auth.openai.com') throw new Error('Unexpected fixture endpoint');
      return new URL(target.pathname, process.env.AGY_AUTH_FIXTURE);
    });
    const encryption = {
      masterKey() {},
      isAvailable: () => true,
      encrypt: text => Buffer.from(text),
      decrypt: bytes => bytes.toString(),
    };
    const { createCliChatgpt } = require(process.env.AGY_AUTH_MODULE);
    const chatgpt = createCliChatgpt(process.env.AGY_ACCOUNT_DIR, { encryption });
    const controller = new AbortController();
    process.on('message', command => {
      if (command === 'start') {
        process.send('started');
        chatgpt.getAccessToken(controller.signal).then(
          token => process.send(token === 'fixture-new-access' ? 'ok' : 'unexpected-token'),
          error => process.send(error.name === 'AbortError' ? 'aborted' : 'error:' + error.message),
        );
      } else if (command === 'abort') controller.abort();
      else if (command === 'close') process.exit(0);
    });
    process.send('ready');
  `;
  const child = spawn(process.execPath, ['-e', script], {
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    env: {
      PATH: process.env.PATH,
      AGY_AUTH_MODULE: path.resolve(__dirname, '../lab/cli-chatgpt.cjs'),
      AGY_AUTH_HELPER: path.join(__dirname, 'helpers', 'upstream-http.cjs'),
      AGY_ACCOUNT_DIR: directory,
      AGY_AUTH_FIXTURE: url,
    },
  });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const [ready] = await once(child, 'message');
  assert.equal(ready, 'ready');
  return child;
}

test('separate CLIs serialize subscription renewal even when the first request is cancelled', { timeout: 15000 }, async t => {
  const directory = temp(t);
  const accountDirectory = path.join(directory, 'chatgpt');
  fs.mkdirSync(accountDirectory);
  const account = {
    status: 'connected', clientId: 'fixture-client', subject: 'fixture-account',
    scopes: ['chatgpt.tokens.use.direct'],
    credentials: { accessToken: 'fixture-old-access', refreshToken: 'fixture-old-refresh', expiresAt: Date.now() - 1000 },
  };
  fs.writeFileSync(path.join(accountDirectory, 'chatgpt-siwc.json'), JSON.stringify({
    version: 1, encrypted: Buffer.from(JSON.stringify(account)).toString('base64'),
  }));
  let refreshes = 0;
  let releaseRefresh;
  const waiting = new Promise(resolve => { releaseRefresh = resolve; });
  let tokenRequested;
  const requestStarted = new Promise(resolve => { tokenRequested = resolve; });
  const server = http.createServer(async (request, response) => {
    if (request.url === '/.well-known/openid-configuration') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({
        issuer: 'https://auth.openai.com',
        authorization_endpoint: 'https://auth.openai.com/authorize',
        token_endpoint: 'https://auth.openai.com/token',
        jwks_uri: 'https://auth.openai.com/jwks',
      }));
      return;
    }
    assert.equal(request.url, '/token');
    let body = '';
    for await (const chunk of request) body += chunk;
    assert.equal(new URLSearchParams(body).get('refresh_token'), 'fixture-old-refresh');
    refreshes++;
    tokenRequested();
    await waiting;
    response.writeHead(refreshes === 1 ? 200 : 400, { 'content-type': 'application/json' });
    response.end(JSON.stringify(refreshes === 1
      ? { access_token: 'fixture-new-access', refresh_token: 'fixture-new-refresh', token_type: 'Bearer', expires_in: 3600 }
      : { error: 'invalid_grant' }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${server.address().port}`;
  const [first, second] = await Promise.all([
    childAccount(t, directory, url), childAccount(t, directory, url),
  ]);
  first.send('start');
  assert.equal((await once(first, 'message'))[0], 'started');
  await requestStarted;
  const firstCancelled = once(first, 'message');
  first.send('abort');
  assert.equal((await firstCancelled)[0], 'aborted');
  second.send('start');
  assert.equal((await once(second, 'message'))[0], 'started');
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(refreshes, 1);
  const done = once(second, 'message');
  releaseRefresh();
  assert.equal((await done)[0], 'ok');
  assert.equal(refreshes, 1);
  const saved = JSON.parse(fs.readFileSync(path.join(accountDirectory, 'chatgpt-siwc.json')));
  const state = JSON.parse(Buffer.from(saved.encrypted, 'base64').toString());
  assert.equal(state.status, 'connected');
  assert.equal(state.credentials.refreshToken, 'fixture-new-refresh');
  const exits = Promise.all([once(first, 'exit'), once(second, 'exit')]);
  first.send('close');
  second.send('close');
  await exits;
});

test('separate CLIs can finish authorization together without losing either account', { timeout: 15000 }, async t => {
  const directory = temp(t);
  const indexFile = path.join(directory, 'chatgpt', 'chatgpt-accounts.json');
  const script = `
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const [directory, indexFile, subject, moduleFile, authFile] = process.argv.slice(1);
    require(authFile).createSiwcAuth = ({ storageFile }) => {
      const readSubject = () => fs.readFileSync(storageFile, 'utf8');
      return {
        async signIn() {
          fs.mkdirSync(require('node:path').dirname(storageFile), { recursive: true });
          fs.writeFileSync(storageFile, subject);
          process.send('authorized');
        },
        getStatus: () => ({ status: 'connected', sharing: true, account: { email: readSubject() + '@example.test' } }),
        getSubject: readSubject,
      };
    };
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (to === indexFile) {
        const owners = fs.readdirSync(indexFile + '.lock');
        assert.equal(owners.length, 1);
        assert.ok(owners[0].startsWith(process.pid + '-'));
      }
      return rename(from, to);
    };
    const { createCliChatgpt } = require(moduleFile);
    const chatgpt = createCliChatgpt(directory, { encryption: {} });
    process.once('message', async () => {
      try { await chatgpt.accounts.add(); process.send('saved'); }
      catch (error) { process.send(error.message); }
      finally { process.disconnect(); }
    });
  `;
  const children = ['alice', 'bob'].map(subject => {
    const child = spawn(process.execPath, ['-e', script, directory, indexFile, subject,
      require.resolve('../lab/cli-chatgpt.cjs'), require.resolve('../lab/siwc.cjs')], {
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    t.after(() => { if (child.exitCode === null) child.kill(); });
    return child;
  });
  let finished;
  await withCliLock(indexFile, async () => {
    const authorized = children.map(child => once(child, 'message'));
    children.forEach(child => child.send('start'));
    assert.deepEqual((await Promise.all(authorized)).map(([message]) => message), ['authorized', 'authorized']);
    assert.equal(fs.existsSync(indexFile), false);
    finished = Promise.all(children.map(child => once(child, 'message')));
  });
  assert.deepEqual((await finished).map(([message]) => message), ['saved', 'saved']);
  const index = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
  assert.equal(index.ids.length, 2);
  assert.equal(index.active, index.ids[0]);
  assert.deepEqual(index.ids.map(id => fs.readFileSync(path.join(directory, 'chatgpt', `chatgpt-siwc-${id}.json`), 'utf8')).sort(), ['alice', 'bob']);
});

test('keychain initialization can be cancelled while waiting and is reused afterward', async t => {
  const directory = temp(t);
  let release;
  let entered;
  const holding = new Promise(resolve => { release = resolve; });
  const acquired = new Promise(resolve => { entered = resolve; });
  const lock = withCliLock(path.join(directory, 'credential-key'), async () => {
    entered();
    await holding;
  });
  await acquired;
  let initializations = 0;
  const chatgpt = createCliChatgpt(directory, { encryption: { masterKey: () => { initializations++; } } });
  const controller = new AbortController();
  const pending = chatgpt.getAccessToken(controller.signal);
  controller.abort();
  try {
    await assert.rejects(pending, { name: 'AbortError' });
  } finally {
    release();
  }
  await lock;
  await chatgpt.ready();
  await chatgpt.ready();
  assert.equal(initializations, 1);
});

test('keychain initialization is shared across CLI directories on the same backend', { timeout: 10000 }, async t => {
  const directory = temp(t);
  const firstDirectory = path.join(directory, 'first');
  const secondDirectory = path.join(directory, 'second');
  const firstNative = createKeyringEncryption(firstDirectory);
  const secondNative = createKeyringEncryption(secondDirectory);
  if (process.platform === 'win32') {
    assert.equal(firstNative.keyLockResource, path.join(firstDirectory, 'credential-key'));
    assert.notEqual(firstNative.keyLockResource, secondNative.keyLockResource);
  } else {
    assert.equal(firstNative.keyLockResource, path.join(os.userInfo().homedir, '.agy-lab-cli', 'credential-key'));
    assert.equal(firstNative.keyLockResource, secondNative.keyLockResource);
  }
  const fixtureBackend = { read() {}, write() {} };
  assert.equal(createKeyringEncryption(firstDirectory, fixtureBackend).keyLockResource,
    path.join(firstDirectory, 'credential-key'));

  const script = `
    const fs = require('node:fs');
    const path = require('node:path');
    const { createCliChatgpt } = require(process.env.AGY_CHATGPT_MODULE);
    const { createKeyringEncryption } = require(process.env.AGY_KEYRING_MODULE);
    const root = process.env.AGY_KEY_FIXTURE;
    const keyFile = path.join(root, 'key');
    const backend = {
      keyLockResource: path.join(root, 'shared-lock'),
      read() {
        try { return fs.readFileSync(keyFile, 'utf8'); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
      },
      write(value) {
        fs.appendFileSync(path.join(root, 'writes'), 'x');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
        fs.writeFileSync(keyFile, value);
      },
    };
    const directory = path.join(root, process.env.AGY_PROFILE);
    const encryption = createKeyringEncryption(directory, backend);
    const chatgpt = createCliChatgpt(directory, { encryption });
    process.on('message', command => {
      if (command === 'start') chatgpt.ready().then(() => process.send('done'));
      else if (command === 'close') process.exit(0);
    });
    process.send('ready');
  `;
  const children = ['first', 'second'].map(profile => {
    const child = spawn(process.execPath, ['-e', script], {
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      env: {
        PATH: process.env.PATH,
        AGY_CHATGPT_MODULE: path.resolve(__dirname, '../lab/cli-chatgpt.cjs'),
        AGY_KEYRING_MODULE: path.resolve(__dirname, '../lab/cli-keyring.cjs'),
        AGY_KEY_FIXTURE: directory,
        AGY_PROFILE: profile,
      },
    });
    t.after(() => { if (child.exitCode === null) child.kill(); });
    return child;
  });
  const ready = await Promise.all(children.map(child => once(child, 'message')));
  assert.deepEqual(ready.map(([message]) => message), ['ready', 'ready']);
  const finished = Promise.all(children.map(child => once(child, 'message')));
  children.forEach(child => child.send('start'));
  assert.deepEqual((await finished).map(([message]) => message), ['done', 'done']);
  assert.equal(fs.readFileSync(path.join(directory, 'writes'), 'utf8'), 'x');
  const exits = Promise.all(children.map(child => once(child, 'exit')));
  children.forEach(child => child.send('close'));
  await exits;
});
