'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { readProxyConfig, writeProxyConfig, normalizeProxyUrl, parsePacResult, parsePacRoutes, resolveEnvProxy,
  proxyEnvFor, applyProxyEnv } = require('../lab/proxy-config.cjs');
const { initProxy } = require('../lab/proxy-desktop.cjs');
const { createNativeRenewal } = require('../lab/google-native-refresh.cjs');
const { getProxyResolver, resolveProxyForUrl, setProxyResolver } = require('../lab/proxy-transport.cjs');

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lab-proxy-config-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test('normalizes and persists settings without accepting credentials', t => {
  const dir = fixture(t);
  assert.deepEqual(readProxyConfig(dir), { mode: 'system', url: '' });
  assert.equal(normalizeProxyUrl(' [::1]:7890 '), 'http://[::1]:7890');
  assert.equal(normalizeProxyUrl('https://proxy.invalid'), 'https://proxy.invalid:443');
  assert.equal(normalizeProxyUrl('socks5h://proxy.invalid'), 'socks5://proxy.invalid:1080');
  assert.deepEqual(writeProxyConfig(dir, { mode: 'custom', url: 'proxy.invalid:3128' }), {
    mode: 'custom', url: 'http://proxy.invalid:3128',
  });
  for (const url of ['http://fixture:demo@proxy.invalid', 'http://proxy.invalid/?example', 'http://proxy.invalid:0']) {
    assert.throws(() => writeProxyConfig(dir, { mode: 'custom', url }), /代理/);
  }
  assert.equal(readProxyConfig(dir).url, 'http://proxy.invalid:3128');
  assert.deepEqual(fs.readdirSync(dir), ['proxy-config.json']);
  fs.writeFileSync(path.join(dir, 'proxy-config.json'), 'broken');
  assert.throws(() => readProxyConfig(dir), /无法读取/);
});

test('honors explicit PAC directives and rejects unknown or empty routes', () => {
  assert.equal(parsePacResult('SOCKS5 proxy.invalid:1081; DIRECT').url, 'socks5://proxy.invalid:1081');
  assert.equal(parsePacResult('HTTPS proxy.invalid:443').type, 'https');
  assert.equal(parsePacResult('DIRECT; PROXY proxy.invalid:3128').type, 'direct');
  assert.deepEqual(parsePacRoutes('PROXY first.invalid:3128; SOCKS5 fallback.invalid:1081; DIRECT')
    .map(route => route.url ?? route.type), ['http://first.invalid:3128', 'socks5://fallback.invalid:1081', 'direct']);
  assert.deepEqual(parsePacRoutes('HTTPS proxy.invalid:443; SOCKS unsupported.invalid:1080; DIRECT')
    .map(route => route.url ?? route.type), ['https://proxy.invalid:443']);
  for (const value of ['', null, 'SOCKS4 proxy.invalid:1080', 'SOCKS proxy.invalid:1080; DIRECT']) {
    assert.throws(() => parsePacResult(value), /系统代理/);
  }
});

test('honors local bypass and preserves existing proxy environment', () => {
  const env = { HTTPS_PROXY: 'socks5h://proxy.invalid:1081', http_proxy: 'proxy.invalid:3128', NO_PROXY: '.internal.invalid,special.invalid:8443' };
  assert.equal(resolveEnvProxy('https://external.invalid', env).url, 'socks5://proxy.invalid:1081');
  assert.equal(resolveEnvProxy('http://external.invalid', env).url, 'http://proxy.invalid:3128');
  for (const url of ['http://127.2.3.4', 'https://[::1]', 'http://[::ffff:127.23.0.4]', 'https://[::ffff:7fff:ffff]',
    'https://foo.localhost', 'https://team.internal.invalid', 'https://special.invalid:8443']) {
    assert.equal(resolveEnvProxy(url, env).type, 'direct');
  }
  assert.equal(resolveEnvProxy('http://[::ffff:128.1.0.1]', env).type, 'http');
  const descriptor = { env: proxyEnvFor(resolveEnvProxy('https://external.invalid', env)) };
  applyProxyEnv(env, descriptor);
  assert.equal(env.http_proxy, 'proxy.invalid:3128');
  assert.equal(env.HTTPS_PROXY, 'socks5h://proxy.invalid:1081');
  const worker = { NO_PROXY: 'local.invalid,localhost', no_proxy: 'other.invalid' };
  applyProxyEnv(worker, descriptor);
  assert.equal(worker.HTTPS_PROXY, 'socks5://proxy.invalid:1081');
  assert.equal(worker.NO_PROXY, 'local.invalid,localhost,other.invalid,127.0.0.1,::1');
  assert.equal(worker.no_proxy, worker.NO_PROXY);
  const allProxy = { ALL_PROXY: 'http://fallback.invalid:8080', http_proxy: 'http://scheme.invalid:8118' };
  applyProxyEnv(allProxy, { env: {} });
  assert.equal(allProxy.HTTPS_PROXY, 'http://fallback.invalid:8080');
  assert.equal(allProxy.http_proxy, 'http://scheme.invalid:8118');
  assert.equal(allProxy.HTTP_PROXY, undefined);
});

test('NO_PROXY distinguishes dotted subdomain entries from bare domains', () => {
  const env = { HTTPS_PROXY: 'https://proxy.invalid:8443' };
  for (const suffix of ['.internal.invalid', '*.internal.invalid']) {
    env.NO_PROXY = `${suffix}:8443`;
    assert.equal(resolveEnvProxy('https://internal.invalid:8443', env).type, 'https');
    assert.equal(resolveEnvProxy('https://team.internal.invalid:8443', env).type, 'direct');
    assert.equal(resolveEnvProxy('https://team.internal.invalid', env).type, 'https');
  }
  env.NO_PROXY = 'internal.invalid';
  assert.equal(resolveEnvProxy('https://internal.invalid', env).type, 'direct');
  assert.equal(resolveEnvProxy('https://team.internal.invalid', env).type, 'direct');
  assert.equal(resolveEnvProxy('https://otherinternal.invalid', env).type, 'https');
});

test('NO_PROXY matches IPv4 and IPv6 CIDR entries against literal addresses', () => {
  const env = { HTTPS_PROXY: 'https://proxy.invalid:8443', NO_PROXY: '10.2.0.0/16, [2001:db8:8000::]/33, 192.168.0.0/33, ::/129' };
  for (const url of ['https://10.2.15.2:8443', 'https://[2001:db8:807f::a]']) {
    assert.equal(resolveEnvProxy(url, env).type, 'direct');
  }
  for (const url of ['https://10.3.0.1', 'https://192.168.0.5', 'https://[2001:db8:7fff::1]', 'https://10.2.0.0.example.test']) {
    assert.equal(resolveEnvProxy(url, env).type, 'https');
  }
  env.NO_PROXY = '2001:db8:0:0:0:0:0:1';
  assert.equal(resolveEnvProxy('https://[2001:db8::1]', env).type, 'direct');
  env.NO_PROXY = '::/0';
  assert.equal(resolveEnvProxy('https://[2001:db8::1]', env).type, 'direct');
  assert.equal(resolveEnvProxy('https://10.2.15.2:8443', env).type, 'https');
});

test('desktop uses system routing, explicit modes and inherited constraints', async t => {
  const dir = fixture(t);
  const env = process.env;
  process.env = {};
  t.after(() => { process.env = env; setProxyResolver(); });
  const applied = [];
  const destinations = [];
  let resolve = url => url.endsWith('/network-only')
    ? 'PROXY path.invalid:3128; HTTPS fallback.invalid:443; DIRECT'
    : 'PROXY proxy.invalid:3128';
  const settings = initProxy({ getPath: () => dir, isReady: () => true }, { defaultSession: {
    setProxy: async next => { applied.push(next); },
    async resolveProxy(url) { destinations.push(url); return resolve(url); },
  } });
  const target = 'https://cloud.invalid';
  const fixtureTarget = 'user:example@cloud.invalid/network-only?private=fixture#fragment';
  const routes = await getProxyResolver()(new URL(`http://${fixtureTarget}`));
  assert.deepEqual(routes.map(route => route.url ?? route.type), [
    'http://path.invalid:3128', 'https://fallback.invalid:443', 'direct',
  ]);
  assert.equal((await resolveProxyForUrl(`https://${fixtureTarget}`)).url, 'http://proxy.invalid:3128');
  assert.deepEqual(destinations, ['http://cloud.invalid/network-only', 'https://cloud.invalid']);
  assert.equal((await settings.languageServerProxyEnv()).env.HTTPS_PROXY, 'http://proxy.invalid:3128');
  for (const broken of [() => '', () => { throw new Error('mock resolution failure'); }]) {
    resolve = broken;
    await assert.rejects(resolveProxyForUrl(target));
    await assert.rejects(settings.languageServerProxyEnv());
    const priorCount = destinations.length;
    assert.deepEqual(await settings.languageServerProxyEnv({ env: { HTTPS_PROXY: 'http://shell.invalid:8118' } }), { env: {} });
    assert.equal(destinations.length, priorCount);
  }
  await settings.saveProxySettings({ mode: 'custom', url: 'socks5://proxy.invalid' }, { restart: false });
  assert.equal((await resolveProxyForUrl(target)).url, 'socks5://proxy.invalid:1080');
  await settings.saveProxySettings({ mode: 'direct' }, { restart: false });
  assert.equal((await resolveProxyForUrl(target)).type, 'direct');
  assert.deepEqual(applied.map(({ mode }) => mode), ['system', 'fixed_servers', 'direct']);
  process.env.HTTPS_PROXY = 'http://inherited.invalid:8118';
  assert.equal((await resolveProxyForUrl(target)).url, 'http://inherited.invalid:8118');
  assert.deepEqual((await settings.languageServerProxyEnv()).env, {});
});

test('native services use a common fixed route for their own known destinations or fail closed', async t => {
  const dir = fixture(t);
  const env = process.env;
  process.env = {};
  t.after(() => { process.env = env; setProxyResolver(); });
  const destinations = [];
  const alternate = new Map();
  let defaultRoute = 'DIRECT';
  const settings = initProxy({ getPath: () => dir, isReady: () => true }, { defaultSession: {
    async setProxy() {},
    async resolveProxy(url) { destinations.push(url); return alternate.get(url) ?? defaultRoute; },
  } });
  assert.deepEqual((await settings.languageServerProxyEnv({ cloudEndpoint: 'http://127.0.0.1:8000' })).env, {});
  assert.deepEqual(destinations, [
    'https://accounts.google.com', 'https://oauth2.googleapis.com',
    'https://openidconnect.googleapis.com', 'https://www.googleapis.com',
  ]);
  alternate.set('https://oauth2.googleapis.com', 'PROXY login.invalid:3128');
  await assert.rejects(settings.languageServerProxyEnv(), /不同线路.*HTTPS_PROXY/);
  defaultRoute = 'PROXY default.invalid:3128';
  await assert.rejects(settings.languageServerProxyEnv(), /不同线路/);
  const bypass = await settings.languageServerProxyEnv({ env: { NO_PROXY: 'oauth2.googleapis.com' } });
  assert.equal(bypass.env.HTTPS_PROXY, 'http://default.invalid:3128');
  alternate.clear();
  const cloudEndpoint = 'https://official-cloud.invalid/path';
  alternate.set('https://official-cloud.invalid', 'DIRECT');
  const renew = createNativeRenewal({
    userData: dir,
    resolveProxyEnv: env => settings.languageServerProxyEnv({ env, cloudEndpoint }),
  });
  await assert.rejects(renew('fixture', {}), error => error.cause?.code === 'AGY_LAB_PROXY_ROUTE_CONFLICT' &&
    error.renewalHint.includes('HTTPS_PROXY'));
  assert.equal(fs.existsSync(path.join(dir, 'google-renewal')), false);
  const beforeRecovery = destinations.length;
  const recoveryState = await settings.getProxyState({ startupRecovery: true });
  assert.deepEqual([recoveryState.mode, recoveryState.url], ['system', '']);
  assert.equal(destinations.length, beforeRecovery);
  await settings.saveProxySettings({ mode: 'direct' }, { restart: false });
  const priorCount = destinations.length;
  assert.deepEqual((await settings.languageServerProxyEnv({ cloudEndpoint })).env, {});
  assert.equal(destinations.length, priorCount);
});

function refreshFixture(t) {
  const dir = fixture(t);
  const env = process.env;
  process.env = {};
  t.after(() => { process.env = env; setProxyResolver(); });
  const routes = new Map();
  const applied = [];
  let defaultRoute = 'DIRECT';
  let restarts = 0;
  const launch = { env: { NO_PROXY: 'oauth2.googleapis.com' }, cloudEndpoint: 'http://127.0.0.1:8000', trackMainServer: true };
  const settings = initProxy({ getPath: () => dir, isReady: () => true }, { defaultSession: {
    async setProxy(options) { applied.push(options); },
    async resolveProxy(url) { return routes.get(url) ?? defaultRoute; },
  } }, { async restartLanguageServer() {
    restarts++;
    await settings.languageServerProxyEnv(launch);
  } });
  return {
    settings, routes, applied, launch,
    setDefaultRoute: route => { defaultRoute = route; },
    restarts: () => restarts,
    refresh: () => settings.saveProxySettings({ mode: 'system' }, { onlyRestartIfChanged: true }),
  };
}

const systemDirectSummary = '当前线路：未命中系统代理（直连或由 TUN 接管）';

test('re-probing only restarts for a changed native route and keeps the login shell bypass', async t => {
  const { settings, routes, applied, launch, setDefaultRoute, restarts, refresh } = refreshFixture(t);
  routes.set('https://oauth2.googleapis.com', 'PROXY bypassed.invalid:1111');
  assert.deepEqual(await settings.languageServerProxyEnv(launch), { env: {} });
  assert.equal((await refresh()).activeSummary, systemDirectSummary);
  assert.deepEqual(applied, [{ mode: 'system' }, { mode: 'system' }]);
  assert.equal(restarts(), 0);

  setDefaultRoute('PROXY proxy.invalid:3128');
  const renewal = await settings.languageServerProxyEnv({
    env: launch.env, cloudEndpoint: 'https://daily-cloudcode-pa.googleapis.com',
  });
  assert.equal(renewal.env.HTTPS_PROXY, 'http://proxy.invalid:3128');
  assert.equal((await refresh()).activeSummary, '当前线路：http://proxy.invalid:3128');
  assert.equal(restarts(), 1);
  await refresh();
  assert.equal(restarts(), 1);

  routes.set('https://accounts.google.com', 'DIRECT');
  await assert.rejects(refresh, { code: 'AGY_LAB_PROXY_ROUTE_CONFLICT' });
  assert.equal(restarts(), 1);
});

test('re-probing does not restart a native server using its inherited proxy', async t => {
  const { settings, launch, setDefaultRoute, restarts, refresh } = refreshFixture(t);
  await settings.languageServerProxyEnv({ ...launch, env: { HTTPS_PROXY: 'http://shell.invalid:8118' } });
  setDefaultRoute('PROXY proxy.invalid:3128');
  await refresh();
  assert.equal(restarts(), 0);
  const explicit = await settings.saveProxySettings({ mode: 'direct' }, { restart: false });
  assert.equal(explicit.activeSummary, '当前线路：直连');
});
