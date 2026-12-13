'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { buildInjectionScript, createLabShell, isEligibleHubSender } = require('../lab/lab-shell.cjs');

const LAB_DIR = path.join(__dirname, '..', 'lab');

function makeContents({ id, session, url, type = 'window' }) {
  const emitter = new EventEmitter();
  let currentUrl = url;
  let destroyed = false;
  const mainFrame = { get url() { return currentUrl; } };
  emitter.id = id;
  emitter.session = session;
  emitter.mainFrame = mainFrame;
  emitter.executed = [];
  emitter.sent = [];
  emitter.getType = () => type;
  emitter.getURL = () => currentUrl;
  emitter.isDestroyed = () => destroyed;
  emitter.executeJavaScript = async script => {
    emitter.executed.push(script);
    return undefined;
  };
  emitter.send = (channel, payload) => {
    emitter.sent.push({ channel, payload });
  };
  emitter._navigate = nextUrl => {
    currentUrl = nextUrl;
    emitter.emit('did-navigate');
  };
  emitter._destroy = () => {
    destroyed = true;
    emitter.emit('destroyed');
  };
  return emitter;
}

test('all shared Lab UI browser scripts and combined injection bundles parse cleanly', () => {
  for (const name of [
    'lab-panel-core.js',
    'lab-panel-google.js',
    'lab-panel-chatgpt.js',
    'lab-panel-models.js',
    'lab-panel-env.js',
    'lab-panel-popover.js',
    'lab-standalone-host.js',
  ]) {
    const src = fs.readFileSync(path.join(LAB_DIR, name), 'utf8');
    assert.doesNotThrow(() => new vm.Script(src, { filename: name }), `${name} must be valid JS`);
  }

  const css = fs.readFileSync(path.join(LAB_DIR, 'lab-panel.css'), 'utf8');
  assert.match(css, /\.agy-lab-ui\[hidden\][^{]*\{\s*display:\s*none\s*!important/);

  const standaloneBundle = buildInjectionScript(LAB_DIR, { powertoolsEnabled: false });
  assert.doesNotThrow(() => new vm.Script(standaloneBundle, { filename: 'lab-standalone-bundle.js' }));
  assert.match(standaloneBundle, /agy-lab-panel-style/);
  assert.match(standaloneBundle, /agy-lab-nav-trigger/);
  assert.match(standaloneBundle, /agy-lab-ui-ready/);

  const powertoolsBundle = buildInjectionScript(LAB_DIR, { powertoolsEnabled: true });
  assert.doesNotThrow(() => new vm.Script(powertoolsBundle, { filename: 'lab-powertools-bundle.js' }));
  assert.match(powertoolsBundle, /agy-lab-panel-style/);
  assert.doesNotMatch(powertoolsBundle, /agy-lab-nav-trigger/, 'Powertools bundle must not mount standalone sidebar trigger');

  // Execute the shared UI bundle inside a minimal browser-like sandbox and confirm every mounter registers.
  const styleNode = { id: '', textContent: '' };
  const fakeDoc = {
    head: { appendChild() {} },
    documentElement: { appendChild() {} },
    getElementById: () => styleNode,
    createElement: () => styleNode,
  };
  const sandbox = {
    window: null,
    globalThis: null,
    location: { protocol: 'https:', hostname: '127.0.0.1' },
    document: fakeDoc,
    CustomEvent: class CustomEvent { constructor(type) { this.type = type; } },
  };
  sandbox.window = sandbox;
  sandbox.top = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.dispatchEvent = () => {};
  vm.runInNewContext(powertoolsBundle, sandbox, { filename: 'lab-powertools-bundle.js' });
  for (const fn of ['createLabApi', 'mountGoogleAccounts', 'mountChatgptAccounts', 'mountAccountsPanel', 'mountModelsPanel', 'mountEnvPanel']) {
    assert.equal(typeof sandbox.__agyLabUi?.[fn], 'function', `__agyLabUi.${fn} must register`);
  }
});

function rendererFixture() {
  const makeNode = (tagName, text = '') => ({
    tagName,
    dataset: {}, style: {}, children: [], attrs: {}, listeners: new Map(), value: '', hidden: false,
    ownText: text,
    get textContent() { return this.ownText + this.children.map(node => node.textContent).join(''); },
    set textContent(text) { this.ownText = text; this.children = []; },
    append(...nodes) { nodes.forEach(node => { node.parentElement = this; this.children.push(node); }); },
    appendChild(node) { this.append(node); },
    replaceChildren(...nodes) { this.children = []; this.append(...nodes); },
    remove() { this.parentElement.children = this.parentElement.children.filter(node => node !== this); },
    setAttribute(key, value) { this.attrs[key] = value; },
    addEventListener(type, fn) { this.listeners.set(type, fn); },
    removeEventListener(type) { this.listeners.delete(type); },
    querySelectorAll(selector) { return descendants(this).filter(node => selector.split(', ').includes(node.tagName)); },
    focus() { this.focused = true; },
    reportValidity() { return !this.required || Boolean(this.value); },
    scrollIntoView() { this.scrolled = true; },
  });
  const document = Object.assign(makeNode('document'), {
    documentElement: makeNode('html'), body: makeNode('body'),
    createElement: makeNode, createElementNS: (_ns, tag) => makeNode(tag),
    createTextNode: text => makeNode('#text', text), querySelector: () => null,
  });
  const sandbox = {
    document, location: { pathname: '/' }, navigator: { language: 'en-US' },
    innerWidth: 1000, innerHeight: 800, addEventListener() {}, removeEventListener() {},
    MutationObserver: class { observe() {} },
    Option: function (text) { return makeNode('option', text); },
    URL, setTimeout, clearTimeout,
  };
  sandbox.window = sandbox.top = sandbox;
  vm.createContext(sandbox);
  const run = name => vm.runInContext(fs.readFileSync(path.join(LAB_DIR, name), 'utf8'), sandbox);
  run('lab-panel-core.js');
  return { sandbox, run, document };
}

function descendants(node) {
  return node.children.flatMap(child => [child, ...descendants(child)]);
}

test('standalone legacy Models route opens Accounts & Models with a separate API model panel', () => {
  const { sandbox, run, document } = rendererFixture();
  const calls = [];
  let openPanel;
  let accountSlot;
  let modelSlot;
  Object.assign(sandbox.__agyLabUi, {
    createLabApi: () => ({ onOpenPanel: callback => { openPanel = callback; } }),
    mountAccountsPanel(slot) {
      calls.push('mount accounts');
      accountSlot = slot;
      return { destroy: () => calls.push('destroy accounts') };
    },
    mountModelsPanel(slot, { scope }) {
      calls.push(`mount ${scope} models`);
      modelSlot = slot;
      return { destroy: () => calls.push('destroy models') };
    },
  });
  run('lab-standalone-host.js');
  for (const tab of ['models', 'accounts']) {
    openPanel({ tab });
    const tabs = descendants(document.body).filter(node => node.attrs.role === 'tab');
    assert.deepEqual(tabs.map(node => node.textContent), ['Accounts & Models', 'Environment & Tools']);
    assert.equal(tabs[0].attrs['aria-selected'], 'true');
    assert.deepEqual(accountSlot.parentElement.children, [accountSlot, modelSlot]);
    assert.deepEqual(calls.splice(0).sort(), ['mount accounts', 'mount api models']);
    sandbox.__agyLabStandalone.closePage();
    assert.deepEqual(calls.splice(0).sort(), ['destroy accounts', 'destroy models']);
  }
});

function findNode(root, predicate) {
  return descendants(root).find(predicate);
}

function findButton(root, text) {
  return findNode(root, node => node.tagName === 'button' && node.textContent === text);
}

function submitModel(picker, model) {
  const choice = findNode(picker, node => node.type === 'checkbox' && node.value === model.id);
  choice.checked = true;
  findNode(picker, node => node.attrs.role === 'group').listeners.get('change')({ target: choice });
  picker.parentElement.listeners.get('submit')({ preventDefault() {} });
  return new Promise(setImmediate);
}

function savedModel(id, model, baseUrl, authType) {
  return { id, model, baseUrl, authType, contextTokens: 128000, efforts: [] };
}

test('API model panel keeps its endpoint form mounted and excludes subscription models', async () => {
  const { sandbox, run, document } = rendererFixture();
  const baseUrl = 'http://127.0.0.1:1234/v1';
  const model = { id: 'example-model' };
  const calls = [];
  const rows = [
    savedModel('api-saved', 'saved-api-model', baseUrl, 'api'),
    savedModel('siwc-saved', 'saved-subscription-model', 'https://api.openai.com/v1', 'siwc'),
  ];
  const api = {
    list: async () => rows,
    siwcAccounts: async () => [{ active: true, sharing: true }],
    discover: async input => { calls.push(input); return [model]; },
    saveDiscovered: async input => {
      calls.push(input);
      const saved = savedModel('new-api', model.id, baseUrl, 'api');
      rows.push(saved);
      return [saved];
    },
  };
  run('lab-panel-models.js');
  const panel = sandbox.__agyLabUi.mountModelsPanel(document.body, { api, lang: 'en-US', scope: 'api' });
  await panel.refresh();

  const body = document.body;
  const picker = findNode(body, node => node.dataset.testid === 'agy-lab-model-picker');
  const endpoint = findNode(body, node => node.type === 'url');
  const keyInput = findNode(body, node => node.type === 'password');
  assert.ok(endpoint);
  assert.ok(keyInput);
  assert.equal(findNode(body, node => node.tagName === 'h2').textContent, 'API Access (1)');
  for (let node = endpoint; node && node !== body; node = node.parentElement) assert.equal(node.hidden, false);
  assert.equal(picker.hidden, true);
  assert.ok(!findButton(body, 'Fetch ChatGPT models'));
  assert.match(body.textContent, /saved-api-model/);
  assert.doesNotMatch(body.textContent, /saved-subscription-model/);
  await panel.fetchSiwcModels();
  assert.deepEqual(calls, []);

  endpoint.value = baseUrl;
  keyInput.value = 'example-only';
  const fetch = findButton(body, 'Fetch models');
  assert.equal(fetch.type, 'submit');
  const fetchFromForm = () => fetch.parentElement.parentElement.listeners.get('submit')({ submitter: fetch, preventDefault() {} });
  fetchFromForm();
  await new Promise(setImmediate);
  assert.deepEqual({ ...calls.shift() }, { baseUrl, apiKey: 'example-only' });
  assert.equal(picker.hidden, false);
  findButton(picker, 'Close').listeners.get('click')();
  assert.equal(picker.hidden, true);
  assert.equal(endpoint.value, baseUrl);
  assert.equal(keyInput.value, 'example-only');
  fetchFromForm();
  await new Promise(setImmediate);
  assert.equal(picker.hidden, false);
  const filter = findNode(picker, node => node.type === 'search');
  filter.value = model.id;
  filter.listeners.get('input')();
  const choice = findNode(picker, node => node.type === 'checkbox' && node.value === model.id);
  choice.checked = true;
  findNode(picker, node => node.attrs.role === 'group').listeners.get('change')({ target: choice });
  const nearestForm = node => { while (node && node.tagName !== 'form') node = node.parentElement; return node; };
  assert.notEqual(nearestForm(filter), nearestForm(fetch));
  let prevented = false;
  filter.listeners.get('keydown')({ key: 'Enter', preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(calls.length, 1, 'search Enter does not fetch');
  assert.equal(findButton(picker, 'Add selected').disabled, false);
  await submitModel(picker, model);
  assert.deepEqual({ ...calls[1], models: Array.from(calls[1].models) }, { baseUrl, apiKey: 'example-only', models: [model] });
  assert.equal(picker.hidden, true);
  assert.equal(endpoint.value, '');
  assert.equal(keyInput.value, '');
  assert.equal(filter.value, '');
  assert.equal(findNode(body, node => node.type === 'url'), endpoint);
  for (let node = endpoint; node && node !== body; node = node.parentElement) assert.equal(node.hidden, false);
  assert.match(body.textContent, /Saved 1 model/);
  assert.match(body.textContent, /example-model/);
  panel.destroy();
});

test('ChatGPT accounts fetch and save subscription models in place without showing API form fields', async () => {
  const { sandbox, run, document } = rendererFixture();
  const baseUrl = 'https://api.openai.com/v1';
  const model = { id: 'new-subscription-model' };
  const calls = [];
  const rows = [
    savedModel('api-saved', 'saved-api-model', 'http://127.0.0.1:1234/v1', 'api'),
  ];
  const api = {
    list: async () => rows,
    siwcAccounts: async () => [{ id: 'signed-in', active: true, sharing: true, status: 'connected' }],
    discover: async input => { calls.push(input); return [model]; },
    saveDiscovered: async input => {
      calls.push(input);
      const saved = savedModel('new-siwc', model.id, baseUrl, 'siwc');
      rows.push(saved);
      return [saved];
    },
  };
  run('lab-panel-models.js');
  const mount = sandbox.__agyLabUi.mountModelsPanel;
  const scopes = [];
  sandbox.__agyLabUi.mountModelsPanel = (slot, options) => {
    scopes.push(options.scope);
    return mount(slot, options);
  };
  run('lab-panel-chatgpt.js');
  const accounts = sandbox.__agyLabUi.mountChatgptAccounts(document.body, { api, lang: 'en-US' });
  await new Promise(setImmediate);

  const subscription = findNode(document.body, node => node.dataset.testid === 'agy-lab-chatgpt-quota-section');
  assert.deepEqual(scopes, ['siwc']);
  const modelsRoot = findNode(subscription, node => node.dataset.testid === 'agy-lab-models-panel');
  assert.equal(modelsRoot.hidden, true);
  assert.doesNotMatch(subscription.textContent, /saved-api-model/);
  assert.ok(!findNode(subscription, node => node.type === 'url' || node.type === 'password'));
  const picker = findNode(subscription, node => node.dataset.testid === 'agy-lab-model-picker');
  assert.equal(picker.hidden, true);
  const fetch = findButton(subscription, 'Fetch models');
  assert.equal(fetch.hidden, false);
  fetch.listeners.get('click')();
  await new Promise(setImmediate);
  assert.deepEqual({ ...calls[0] }, { authType: 'siwc' });
  assert.equal(picker.scrolled, true);
  assert.equal(picker.hidden, false);
  await submitModel(picker, model);
  assert.deepEqual({ ...calls[1], models: Array.from(calls[1].models) }, { authType: 'siwc', siwcAccountId: 'signed-in', models: [model] });
  assert.equal(picker.hidden, true);
  assert.match(subscription.textContent, /new-subscription-model/);
  assert.doesNotMatch(modelsRoot.textContent, /ChatGPT 订阅|api\.openai\.com/);
  assert.match(subscription.textContent, /Saved 1 model/);
  assert.equal(modelsRoot.hidden, false);
  assert.equal(findButton(subscription, 'Fetch'), undefined, 'only the section header fetches subscription models');
  accounts.destroy();
});

test('ChatGPT quota shows per-account sources without guessing the exhausted window', async t => {
  const { sandbox, run, document } = rendererFixture();
  const now = Math.floor(Date.now() / 1000);
  const api = {
    siwcAccounts: async () => [
      { id: 'acct-a', active: true, sharing: true, status: 'connected', account: { email: 'a@example.test' } },
      { id: 'acct-b', active: false, sharing: true, status: 'connected', account: { email: 'b@example.test' } },
    ],
    siwcQuota: async () => ({
      bridgeEnabled: false,
      accounts: [
        {
          accountId: 'acct-a', planLabel: 'Plus', quotaAuthStatus: 'connected', source: 'wham-oauth',
          weekly: { remainingFraction: 0.84, resetsAt: now + 604800 },
          fiveHour: { remainingFraction: 0.14, resetsAt: now + 18000 },
          localUsage: { window7d: { inputTokens: 31_000_000, outputTokens: 0, requests: 106 }, window5h: { inputTokens: 5_000_000, outputTokens: 0, requests: 12 } },
        },
        {
          accountId: 'acct-b', planLabel: 'Pro Lite', quotaAuthStatus: 'connected', source: 'codex-bridge',
          weekly: { remainingFraction: 0 }, fiveHour: null, limitHitAt: now * 1000,
          localUsage: { window7d: { inputTokens: 7_800_000, outputTokens: 0, requests: 44 }, window5h: { inputTokens: 0, outputTokens: 0, requests: 0 } },
        },
      ],
    }),
  };
  run('lab-panel-chatgpt.js');
  const panel = sandbox.__agyLabUi.mountChatgptAccounts(document.body, { api, lang: 'zh-CN', includeModels: false });
  t.after(() => panel.destroy());
  await new Promise(setImmediate);

  const table = findNode(document.body, node => node.dataset.testid === 'agy-lab-chatgpt-accounts-quota');
  assert.ok(table, 'renders unified quota table');
  const rowA = findNode(table, node => node.dataset.testid === 'agy-lab-chatgpt-row-acct-a');
  const rowB = findNode(table, node => node.dataset.testid === 'agy-lab-chatgpt-row-acct-b');
  assert.match(rowA.textContent, /a@example\.test/);
  assert.match(rowA.textContent, /Plus/);
  assert.match(rowA.textContent, /周84%/);
  assert.match(rowA.textContent, /5h14%/);
  assert.match(rowA.textContent, /31M · 106 次/);
  assert.match(rowB.textContent, /Pro Lite/);
  assert.match(rowB.textContent, /周0%/);
  assert.match(rowB.textContent, /已达限额/);
  assert.doesNotMatch(rowB.textContent, /5h/);
  assert.match(findNode(rowA, node => node.className === 'agy-lab-qpill').title, /ChatGPT 实时额度.*重置/);
  assert.equal(findNode(rowB, node => node.className === 'agy-lab-qpill').title, '周 剩余 0% · 本机 Codex');
  assert.equal(findNode(document.body, node => String(node.className || '').includes('agy-lab-qgrid')), undefined);
});

test('expired ChatGPT windows disappear without losing the source of the remaining window', () => {
  const { sandbox } = rendererFixture();
  const state = sandbox.__agyLabUi.createQuotaSnapshotState(() => {});
  state.accept({ accounts: [{
    source: 'siwc-header',
    fiveHour: { remainingFraction: 0.25, resetsAt: Math.floor(Date.now() / 1000) - 60 },
    weekly: { remainingFraction: 0.75 },
  }] });
  const [account] = state.read().accounts;
  assert.equal(account.fiveHour, null);
  assert.equal(account.weekly.remainingFraction, 0.75);
  assert.equal(account.source, 'siwc-header');
});

test('ChatGPT account changes lock and invalidate the subscription model picker', async () => {
  const { sandbox, run, document } = rendererFixture();
  const accountsFor = active => ['account-a', 'account-b'].map(id => ({
    id, active: id === active, sharing: true, status: 'connected', account: { email: `${id}@example.test` },
  }));
  let current = accountsFor('account-a');
  const switched = Promise.withResolvers(), removed = Promise.withResolvers(), lateDiscovery = Promise.withResolvers();
  const saveCalls = [];
  let queries = 0;
  const api = {
    list: async () => [], siwcAccounts: async () => current,
    discover: async () => ++queries === 1 ? [{ id: 'model-from-a' }] : lateDiscovery.promise,
    saveDiscovered: async input => { saveCalls.push(input); return []; },
    siwcActivate: async () => switched.promise,
    siwcRemove: async () => removed.promise,
  };
  run('lab-panel-models.js');
  run('lab-panel-chatgpt.js');
  const panel = sandbox.__agyLabUi.mountChatgptAccounts(document.body, { api, lang: 'en-US' });
  await new Promise(setImmediate);
  const picker = findNode(document.body, node => node.dataset.testid === 'agy-lab-model-picker');
  findButton(document.body, 'Fetch models').listeners.get('click')();
  await new Promise(setImmediate);
  const choice = findNode(picker, node => node.type === 'checkbox' && node.value === 'model-from-a');
  choice.checked = true;
  findNode(picker, node => node.attrs.role === 'group').listeners.get('change')({ target: choice });
  const save = findButton(picker, 'Add selected');
  assert.equal(save.disabled, false);
  findButton(document.body, 'Switch').listeners.get('click')();
  assert.equal(save.disabled, true);
  picker.parentElement.listeners.get('submit')({ preventDefault() {} });
  assert.equal(saveCalls.length, 0);
  current = accountsFor('account-b');
  switched.resolve(current);
  await new Promise(setImmediate);
  assert.equal(picker.hidden, true);

  findButton(document.body, 'Fetch models').listeners.get('click')();
  await new Promise(setImmediate);
  assert.equal(queries, 2);
  findButton(document.body, 'Remove').listeners.get('click')();
  current = [accountsFor('account-a')[0]];
  removed.resolve({ accounts: current });
  await new Promise(setImmediate);
  lateDiscovery.resolve([{ id: 'stale-model-from-b' }]);
  await new Promise(setImmediate);
  assert.equal(picker.hidden, true);
  assert.equal(findNode(picker, node => node.value === 'stale-model-from-b'), undefined);
  assert.equal(saveCalls.length, 0);
  panel.destroy();
});

test('standalone sidebar moves the trigger only when its position after Customizations changes', () => {
  const following = {};
  let writes = 0;
  const sidebar = {
    insertBefore(node, before) {
      assert.equal(before, customizations.nextSibling);
      writes++;
      if (node === before) return;
      Object.assign(node, { parentElement: this, isConnected: true, nextSibling: before });
      customizations.nextSibling = node;
    },
  };
  const customizations = { parentElement: sidebar, nextSibling: following };
  let notify;
  const sandbox = {
    location: { pathname: '/' },
    addEventListener() {},
    document: {
      addEventListener() {},
      querySelector: selector => selector === 'a[href="/customizations"]' ? customizations : sidebar,
    },
    MutationObserver: class { constructor(callback) { notify = callback; } observe() {} },
    __agyLabUi: { createLabApi: () => ({}), el: () => ({ setAttribute() {} }), svgIcon() {} },
  };
  sandbox.window = sandbox.top = sandbox;
  vm.runInNewContext(fs.readFileSync(path.join(LAB_DIR, 'lab-standalone-host.js'), 'utf8'), sandbox);

  const trigger = customizations.nextSibling;
  assert.equal(trigger.nextSibling, following);
  notify();
  assert.equal(writes, 1, 'the insertion must not cause another insertion');

  customizations.nextSibling = null; // The host moved Customizations to the end of the sidebar.
  notify();
  assert.equal(customizations.nextSibling, trigger);
  assert.equal(trigger.nextSibling, null);
  notify();
  assert.equal(writes, 2, 'moving the anchor requires exactly one more insertion');
});

test('isEligibleHubSender restricts Lab IPC to top-level loopback HTTP or HTTPS Hub windows', () => {
  const defaultSession = { name: 'default' };
  const otherSession = { name: 'browser-tab' };

  const hub = makeContents({ id: 1, session: defaultSession, url: 'https://127.0.0.1:45678/' });
  assert.equal(isEligibleHubSender({ sender: hub, senderFrame: hub.mainFrame }, defaultSession), true);

  // Subframe (e.g. plugin or swarm iframe) must be rejected.
  assert.equal(isEligibleHubSender({ sender: hub, senderFrame: { url: 'plugin://swarm--board/' } }, defaultSession), false);

  // Separate session (built-in browser tab) must be rejected.
  const tab = makeContents({ id: 2, session: otherSession, url: 'https://127.0.0.1:45678/' });
  assert.equal(isEligibleHubSender({ sender: tab, senderFrame: tab.mainFrame }, defaultSession), false);

  // Webview must be rejected even in defaultSession.
  const webview = makeContents({ id: 3, session: defaultSession, url: 'https://127.0.0.1:45678/', type: 'webview' });
  assert.equal(isEligibleHubSender({ sender: webview, senderFrame: webview.mainFrame }, defaultSession), false);

  const plainHttp = makeContents({ id: 5, session: defaultSession, url: 'http://127.0.0.1:45678/' });
  assert.equal(isEligibleHubSender({ sender: plainHttp, senderFrame: plainHttp.mainFrame }, defaultSession), true);
  for (const url of ['http://example.com/', 'https://example.com/', 'file:///tmp/index.html']) {
    const external = makeContents({ id: 4, session: defaultSession, url });
    assert.equal(isEligibleHubSender({ sender: external, senderFrame: external.mainFrame }, defaultSession), false);
  }
});

test('createLabShell injects only eligible Hub windows, routes openInHub, and broadcasts events', async () => {
  const app = new EventEmitter();
  const defaultSession = { name: 'default' };
  const browserTabSession = { name: 'tabs' };
  const winByContents = new Map();
  let focusedWin = null;
  const BrowserWindow = {
    getFocusedWindow: () => focusedWin,
    fromWebContents: contents => winByContents.get(contents) || null,
  };

  const readyHubIds = [];
  const shell = createLabShell({
    app,
    session: { defaultSession },
    BrowserWindow,
    powertoolsEnabled: false,
    assetsDir: LAB_DIR,
    onHubReady: contents => readyHubIds.push(contents.id),
  });

  const hub1 = makeContents({ id: 10, session: defaultSession, url: 'https://127.0.0.1:41111/' });
  const hub2 = makeContents({ id: 11, session: defaultSession, url: 'https://localhost:41112/' });
  const browserTab = makeContents({ id: 12, session: browserTabSession, url: 'https://127.0.0.1:41111/' });
  const external = makeContents({ id: 13, session: defaultSession, url: 'https://chatgpt.com/' });

  const win1 = { shown: 0, focused: 0, restored: 0, isDestroyed: () => false, isMinimized: () => true, restore() { this.restored++; }, show() { this.shown++; }, focus() { this.focused++; } };
  const win2 = { shown: 0, focused: 0, restored: 0, isDestroyed: () => false, isMinimized: () => false, restore() { this.restored++; }, show() { this.shown++; }, focus() { this.focused++; } };
  winByContents.set(hub1, win1);
  winByContents.set(hub2, win2);

  for (const c of [hub1, hub2, browserTab, external]) app.emit('web-contents-created', {}, c);

  // Before dom-ready finishes injection, openInHub returns false so caller can fall back.
  assert.equal(shell.openInHub({ tab: 'accounts' }), false);

  browserTab.emit('dom-ready');
  external.emit('dom-ready');
  hub1.emit('dom-ready');
  hub2.emit('dom-ready');
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(hub1.executed.length, 1);
  assert.equal(hub2.executed.length, 1);
  assert.equal(browserTab.executed.length, 0);
  assert.equal(external.executed.length, 0);
  assert.deepEqual(readyHubIds, [10, 11]);

  // openInHub prefers the focused Hub window.
  focusedWin = win2;
  assert.equal(shell.openInHub({ tab: 'models' }), true);
  assert.equal(win2.focused, 1);
  assert.deepEqual(hub2.sent, [{ channel: 'agy-lab:open-panel', payload: { tab: 'models' } }]);
  assert.equal(hub1.sent.length, 0);

  // broadcast delivers to all live Hub windows.
  shell.broadcast('agy-lab:siwc-quota-changed');
  assert.equal(hub1.sent.length, 1);
  assert.equal(hub2.sent.length, 2);

  // Navigating away or destroying removes the window from live hubs.
  hub2._navigate('https://example.com/');
  focusedWin = null;
  assert.equal(shell.openInHub({ tab: 'accounts' }), true);
  assert.equal(win1.restored, 1);
  assert.equal(win1.focused, 1);
  assert.deepEqual(hub1.sent.at(-1), { channel: 'agy-lab:open-panel', payload: { tab: 'accounts' } });

  hub1._destroy();
  assert.equal(shell.openInHub({ tab: 'accounts' }), false);

  shell.dispose();
});

test('lab-panel-popover renders ChatGPT quota into native model-quota-panel only when live limits exist', async () => {
  const coreSrc = fs.readFileSync(path.join(LAB_DIR, 'lab-panel-core.js'), 'utf8');
  const popoverSrc = fs.readFileSync(path.join(LAB_DIR, 'lab-panel-popover.js'), 'utf8');

  class FakeNode {
    constructor(tag) {
      this.tagName = tag;
      this.children = [];
      this.attrs = {};
      this.dataset = {};
      this.style = {};
      this.parentElement = null;
      this.className = '';
      this._text = '';
    }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    getAttribute(k) { return this.attrs[k]; }
    append(...items) {
      for (const item of items) {
        if (item == null) continue;
        if (typeof item === 'string') { this._text += item; continue; }
        item.parentElement = this;
        this.children.push(item);
      }
    }
    appendChild(item) { this.append(item); return item; }
    insertBefore(item, ref) {
      const idx = ref ? this.children.indexOf(ref) : -1;
      item.parentElement = this;
      if (idx >= 0) this.children.splice(idx, 0, item);
      else this.children.push(item);
      return item;
    }
    replaceChildren(...items) { this.children = []; this._text = ''; this.append(...items); }
    remove() {
      if (!this.parentElement) return;
      this.parentElement.children = this.parentElement.children.filter(c => c !== this);
      this.parentElement = null;
    }
    get lastElementChild() { return this.children[this.children.length - 1] || null; }
    get nextSibling() {
      if (!this.parentElement) return null;
      const i = this.parentElement.children.indexOf(this);
      return i >= 0 ? (this.parentElement.children[i + 1] || null) : null;
    }
    get textContent() {
      return this._text + this.children.map(c => c.textContent).join(' ');
    }
    querySelector(sel) {
      for (const child of this.children) {
        if (sel === '[data-agy-lab-quota-popover]' && child.attrs['data-agy-lab-quota-popover']) return child;
        if (sel === '[data-testid="model-quota-plan-footer"]' && child.attrs['data-testid'] === 'model-quota-plan-footer') return child;
        const found = child.querySelector(sel);
        if (found) return found;
      }
      return null;
    }
  }

  const panel = new FakeNode('div');
  const nativeQuota = new FakeNode('div');
  nativeQuota._text = '用量 Gemini 模型 周限额';
  panel.append(nativeQuota);
  let open = false;
  let reads = 0;
  let svgNodes = 0;
  let pendingRead;
  let currentQuota = {
    accounts: [{ accountId: 'default', active: true, status: 'connected', sharing: true, source: 'local-only', fiveHour: null, weekly: null }],
  };
  let quotaChangeCb = null;
  let mutationCb = null;
  const sandbox = {
    window: null, top: null, globalThis: null,
    location: { protocol: 'https:', hostname: '127.0.0.1' },
    navigator: { language: 'zh-CN' },
    setTimeout: () => 1, clearTimeout() {},
    Date,
    Math,
    Number,
    String,
    JSON,
    Array,
    Object,
    MutationObserver: class { constructor(cb) { mutationCb = cb; } observe() {} },
    document: {
      documentElement: { lang: 'zh-CN' },
      createElement: tag => new FakeNode(tag),
      createElementNS: (_ns, tag) => { svgNodes++; return new FakeNode(tag); },
      createTextNode: text => String(text),
      querySelectorAll: sel => (open && sel === '[data-testid="model-quota-panel"]' ? [panel] : []),
    },
    __agyLabBridge: {
      invoke: async cmd => {
        assert.equal(cmd, 'siwc-quota');
        reads++;
        return pendingRead ?? currentQuota;
      },
      on: (ev, fn) => { if (ev === 'siwc-quota-changed') quotaChangeCb = fn; return () => {}; },
    },
  };
  sandbox.window = sandbox;
  sandbox.top = sandbox;
  sandbox.globalThis = sandbox;

  vm.runInNewContext(coreSrc, sandbox);
  vm.runInNewContext(popoverSrc, sandbox);
  quotaChangeCb();
  assert.equal(reads, 0, 'closed popovers do not query account quota');
  open = true;
  mutationCb();
  await new Promise(resolve => setImmediate(resolve));

  // Local-only (no real % connected yet) must NOT inject anything into the native Usage popover.
  assert.equal(panel.querySelector('[data-agy-lab-quota-popover]'), null);

  // Once live quota is connected (e.g. wham-oauth), panel renders ChatGPT 订阅 with weekly + 5h rows.
  const nowSec = Math.floor(Date.now() / 1000);
  currentQuota = {
    accounts: [{
      accountId: 'default', active: true, status: 'connected', sharing: true,
      email: 'alice@example.com', planLabel: 'Plus', source: 'wham-oauth',
      weekly: { remainingFraction: 0.92, resetsAt: nowSec + 5 * 86400 + 3600 },
      fiveHour: { remainingFraction: 0.15, resetsAt: nowSec + 2400 },
    }],
  };
  quotaChangeCb();
  await new Promise(resolve => setImmediate(resolve));

  const injected = panel.querySelector('[data-agy-lab-quota-popover]');
  assert.ok(injected, 'ChatGPT quota section must render into model-quota-panel');
  assert.match(injected.textContent, /ChatGPT 订阅/);
  assert.match(injected.textContent, /周限额/);
  assert.match(injected.textContent, /92% left/);
  assert.match(injected.textContent, /5 小时限额/);
  assert.match(injected.textContent, /15% left/);
  assert.match(injected.textContent, /天后重置|小时后重置/);
  const previousCount = svgNodes;
  mutationCb();
  assert.equal(svgNodes, previousCount, 'unrelated DOM updates do not rebuild unchanged rings');
  nativeQuota._text = 'Usage Weekly limit';
  mutationCb();
  assert.match(injected.textContent, /ChatGPT Subscription/);

  let resolveOldAccount;
  pendingRead = new Promise(resolve => { resolveOldAccount = resolve; });
  quotaChangeCb();
  quotaChangeCb();
  pendingRead = null;
  const oldAccount = currentQuota;
  currentQuota = { accounts: [] };
  resolveOldAccount(oldAccount);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(panel.querySelector('[data-agy-lab-quota-popover]'), null, 'the latest account selection wins');
});

test('lab-panel-popover renders synchronously from pushed and retained snapshots while revalidating in background', async () => {
  const coreSrc = fs.readFileSync(path.join(LAB_DIR, 'lab-panel-core.js'), 'utf8');
  const popoverSrc = fs.readFileSync(path.join(LAB_DIR, 'lab-panel-popover.js'), 'utf8');

  class FakeNode {
    constructor(tag) {
      this.tagName = tag;
      this.children = [];
      this.attrs = {};
      this.dataset = {};
      this.style = {};
      this.parentElement = null;
      this.className = '';
      this._text = '';
    }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    getAttribute(k) { return this.attrs[k]; }
    append(...items) {
      for (const item of items) {
        if (item == null) continue;
        if (typeof item === 'string') { this._text += item; continue; }
        item.parentElement = this;
        this.children.push(item);
      }
    }
    appendChild(item) { this.append(item); return item; }
    insertBefore(item, ref) {
      const idx = ref ? this.children.indexOf(ref) : -1;
      item.parentElement = this;
      if (idx >= 0) this.children.splice(idx, 0, item);
      else this.children.push(item);
      return item;
    }
    replaceChildren(...items) { this.children = []; this._text = ''; this.append(...items); }
    remove() {
      if (!this.parentElement) return;
      this.parentElement.children = this.parentElement.children.filter(c => c !== this);
      this.parentElement = null;
    }
    get lastElementChild() { return this.children[this.children.length - 1] || null; }
    get nextSibling() {
      if (!this.parentElement) return null;
      const i = this.parentElement.children.indexOf(this);
      return i >= 0 ? (this.parentElement.children[i + 1] || null) : null;
    }
    get textContent() {
      return this._text + this.children.map(c => c.textContent).join(' ');
    }
    querySelector(sel) {
      for (const child of this.children) {
        if (sel === '[data-agy-lab-quota-popover]' && child.attrs['data-agy-lab-quota-popover']) return child;
        if (sel === '[data-testid="model-quota-plan-footer"]' && child.attrs['data-testid'] === 'model-quota-plan-footer') return child;
        const found = child.querySelector(sel);
        if (found) return found;
      }
      return null;
    }
  }

  let panel = new FakeNode('div');
  const nativeQuota = new FakeNode('div');
  nativeQuota._text = 'Usage Weekly limit';
  panel.append(nativeQuota);
  let open = false;
  let reads = 0;
  let pendingRead = null;
  let quotaChangeCb = null;
  let mutationCb = null;
  let expireQuota;
  let now = Date.now();
  const sandbox = {
    window: null, top: null, globalThis: null,
    location: { protocol: 'https:', hostname: '127.0.0.1' },
    navigator: { language: 'en-US' },
    __agyLocalization: { language: 'zh-CN' },
    Date: { now: () => now }, Math, Number, String, JSON, Array, Object,
    setTimeout: fn => { expireQuota = fn; return 1; }, clearTimeout() { expireQuota = undefined; },
    MutationObserver: class { constructor(cb) { mutationCb = cb; } observe() {} },
    document: {
      documentElement: { lang: 'en' },
      createElement: tag => new FakeNode(tag),
      createElementNS: (_ns, tag) => new FakeNode(tag),
      createTextNode: text => String(text),
      querySelectorAll: sel => (open && sel === '[data-testid="model-quota-panel"]' ? [panel] : []),
    },
    __agyLabBridge: {
      invoke: async cmd => {
        assert.equal(cmd, 'siwc-quota');
        reads++;
        return pendingRead;
      },
      on: (ev, fn) => { if (ev === 'siwc-quota-changed') quotaChangeCb = fn; return () => {}; },
    },
  };
  sandbox.window = sandbox;
  sandbox.top = sandbox;
  sandbox.globalThis = sandbox;

  vm.runInNewContext(coreSrc, sandbox);
  vm.runInNewContext(popoverSrc, sandbox);

  const nowSec = Math.floor(Date.now() / 1000);
  const pushed = {
    revision: 1,
    accounts: [{
      accountId: 'default', active: true, status: 'connected', sharing: true,
      email: 'alice@example.com', planLabel: 'Plus', source: 'wham-oauth',
      weekly: { remainingFraction: 0.62, resetsAt: nowSec + 3 * 86400 },
      fiveHour: { remainingFraction: 0.31, resetsAt: nowSec + 7200 },
    }],
  };

  // Main process pushes cached snapshot on Hub ready while popover is closed -> zero IPC queries.
  quotaChangeCb(pushed);
  assert.equal(reads, 0);

  // Opening the popover renders synchronously BEFORE slow IPC resolves, in Chinese via __agyLocalization.
  let resolveSlow;
  pendingRead = new Promise(resolve => { resolveSlow = resolve; });
  open = true;
  mutationCb();
  const firstRender = panel.querySelector('[data-agy-lab-quota-popover]');
  assert.ok(firstRender, 'popover must render cached quota synchronously on frame 0');
  assert.match(firstRender.textContent, /ChatGPT 订阅/);
  assert.match(firstRender.textContent, /62% left/);
  assert.match(firstRender.textContent, /31% left/);
  assert.equal(reads, 1);

  // Background revalidation smoothly updates numbers in place once IPC resolves.
  resolveSlow({
    revision: 2,
    accounts: [{
      ...pushed.accounts[0],
      weekly: { remainingFraction: 0.58, resetsAt: nowSec + 3 * 86400 },
      fiveHour: { remainingFraction: 0.25, resetsAt: nowSec + 7200 },
    }],
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.match(panel.querySelector('[data-agy-lab-quota-popover]').textContent, /58% left/);
  assert.match(panel.querySelector('[data-agy-lab-quota-popover]').textContent, /25% left/);

  // Closing and reopening a freshly mounted panel retains the snapshot and renders synchronously again.
  open = false;
  mutationCb();
  panel = new FakeNode('div');
  panel.append(nativeQuota);
  let resolveDelayed;
  pendingRead = new Promise(resolve => { resolveDelayed = resolve; });
  open = true;
  mutationCb();
  const secondRender = panel.querySelector('[data-agy-lab-quota-popover]');
  assert.ok(secondRender, 'reopening a fresh popover must still render immediately from retained snapshot');
  assert.match(secondRender.textContent, /58% left/);
  assert.match(secondRender.textContent, /25% left/);

  // Expired window in a pushed snapshot is filtered out rather than flashing stale numbers.
  quotaChangeCb({
    revision: 3,
    accounts: [{
      ...pushed.accounts[0],
      source: 'codex-bridge',
      fiveHour: { remainingFraction: 0.1, resetsAt: nowSec - 60 },
      weekly: { remainingFraction: 0.58, resetsAt: nowSec + 3 * 86400, expiresAt: now + 600_000 },
    }],
  });
  const filteredText = panel.querySelector('[data-agy-lab-quota-popover]').textContent;
  assert.match(filteredText, /58% left/);
  assert.doesNotMatch(filteredText, /10% left/);

  // Older invoke replies or pushes must not reintroduce the previous account after a push.
  resolveDelayed({ ...pushed, revision: 2 });
  await new Promise(resolve => setImmediate(resolve));
  quotaChangeCb({ ...pushed, revision: 1 });
  assert.match(panel.querySelector('[data-agy-lab-quota-popover]').textContent, /58% left/);

  // No DOM mutation or network revalidation is needed to remove Codex at its 10-minute deadline.
  now += 600_000;
  expireQuota();
  assert.equal(panel.querySelector('[data-agy-lab-quota-popover]'), null);

  for (const [index, [source, validMs]] of [['siwc-header', 900_000], ['wham-oauth', 18_000_000]].entries()) {
    quotaChangeCb({
      revision: 4 + index,
      accounts: [{
        ...pushed.accounts[0], source, weekly: null,
        fiveHour: { remainingFraction: 0.70, expiresAt: now + validMs },
      }],
    });
    assert.match(panel.querySelector('[data-agy-lab-quota-popover]').textContent, /70% left/);
    now += validMs;
    expireQuota();
    assert.equal(panel.querySelector('[data-agy-lab-quota-popover]'), null);
  }
});

test('lab-panel-popover mounts inside the native scrollable quota list instead of overlaying below it', async () => {
  const coreSrc = fs.readFileSync(path.join(LAB_DIR, 'lab-panel-core.js'), 'utf8');
  const popoverSrc = fs.readFileSync(path.join(LAB_DIR, 'lab-panel-popover.js'), 'utf8');

  class FakeDomNode {
    constructor(tag) {
      this.tagName = tag;
      this.nodeType = 1;
      this.children = [];
      this.attrs = {};
      this.dataset = {};
      this.style = {};
      this.parentElement = null;
      this.className = '';
      this._text = '';
    }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    getAttribute(k) { return this.attrs[k]; }
    append(...items) {
      for (const item of items) {
        if (item == null) continue;
        if (typeof item === 'string') { this._text += item; continue; }
        if (item.parentElement) item.remove();
        item.parentElement = this;
        this.children.push(item);
      }
    }
    appendChild(item) { this.append(item); return item; }
    insertBefore(item, ref) {
      if (item.parentElement) item.remove();
      const idx = ref ? this.children.indexOf(ref) : -1;
      item.parentElement = this;
      if (idx >= 0) this.children.splice(idx, 0, item);
      else this.children.push(item);
      return item;
    }
    replaceChildren(...items) {
      for (const child of this.children) child.parentElement = null;
      this.children = [];
      this._text = '';
      this.append(...items);
    }
    remove() {
      if (!this.parentElement) return;
      this.parentElement.children = this.parentElement.children.filter(c => c !== this);
      this.parentElement = null;
    }
    get lastElementChild() { return this.children[this.children.length - 1] || null; }
    get previousElementSibling() {
      if (!this.parentElement) return null;
      const i = this.parentElement.children.indexOf(this);
      return i > 0 ? this.parentElement.children[i - 1] : null;
    }
    get nextSibling() {
      if (!this.parentElement) return null;
      const i = this.parentElement.children.indexOf(this);
      return i >= 0 ? (this.parentElement.children[i + 1] || null) : null;
    }
    get textContent() { return this._text + this.children.map(c => c.textContent).join(' '); }
    querySelector(sel) {
      for (const child of this.children) {
        if (sel === '[data-agy-lab-quota-popover]' && child.attrs['data-agy-lab-quota-popover']) return child;
        if (sel === '[data-testid="model-quota-plan-footer"]' && child.attrs['data-testid'] === 'model-quota-plan-footer') return child;
        const found = child.querySelector(sel);
        if (found) return found;
      }
      return null;
    }
  }

  const panel = new FakeDomNode('div');
  const header = new FakeDomNode('div');
  header._text = '用量';
  const refreshing = new FakeDomNode('div');
  refreshing.setAttribute('data-testid', 'model-quota-refreshing');
  const separator = new FakeDomNode('div');
  const footer = new FakeDomNode('div');
  footer.setAttribute('data-testid', 'model-quota-plan-footer');
  panel.append(header, refreshing, separator, footer);

  let open = true;
  let svgNodes = 0;
  let mutationCb = null;
  let quotaChangeCb = null;
  const nowSec = Math.floor(Date.now() / 1000);
  const snapshot = {
    revision: 1,
    accounts: [{
      accountId: 'default', active: true, status: 'connected', sharing: true,
      email: 'alice@example.com', planLabel: 'Pro', source: 'wham-oauth',
      weekly: { remainingFraction: 0.18, resetsAt: nowSec + 2 * 86400 },
      fiveHour: { remainingFraction: 0.58, resetsAt: nowSec + 4 * 3600 },
    }],
  };

  const sandbox = {
    window: null, top: null, globalThis: null,
    location: { protocol: 'https:', hostname: '127.0.0.1' },
    navigator: { language: 'en-US' },
    setTimeout: () => 1, clearTimeout() {},
    Date, Math, Number, String, JSON, Array, Object,
    MutationObserver: class { constructor(cb) { mutationCb = cb; } observe() {} },
    document: {
      documentElement: { lang: 'en' },
      createElement: tag => new FakeDomNode(tag),
      createElementNS: (_ns, tag) => { svgNodes++; return new FakeDomNode(tag); },
      createTextNode: text => String(text),
      querySelectorAll: sel => (open && sel === '[data-testid="model-quota-panel"]' ? [panel] : []),
    },
    __agyLabBridge: {
      invoke: async () => snapshot,
      on: (ev, fn) => { if (ev === 'siwc-quota-changed') quotaChangeCb = fn; return () => {}; },
    },
  };
  sandbox.window = sandbox;
  sandbox.top = sandbox;
  sandbox.globalThis = sandbox;

  vm.runInNewContext(coreSrc, sandbox);
  vm.runInNewContext(popoverSrc, sandbox);
  quotaChangeCb(snapshot);

  // While refreshing (no scroll container yet), fallback mounts into panel before the footer separator.
  const injected = panel.querySelector('[data-agy-lab-quota-popover]');
  assert.ok(injected);
  assert.equal(injected.parentElement, panel);
  assert.equal(injected.nextSibling, separator);
  assert.equal(injected.className, 'flex flex-col gap-px mt-1');

  // Once native quota finishes loading and replaces refreshing with the scrollable list, host migrates inside it.
  const scrollList = new FakeDomNode('div');
  scrollList.className = 'flex flex-col gap-1 min-h-0 overflow-y-auto custom-scrollbar';
  const geminiGroup = new FakeDomNode('div');
  geminiGroup._text = 'Gemini 模型 周限额';
  const claudeGroup = new FakeDomNode('div');
  claudeGroup._text = 'Claude 和 GPT 模型 周限额';
  scrollList.append(geminiGroup, claudeGroup);
  refreshing.remove();
  panel.insertBefore(scrollList, separator);

  const svgBeforeMigrate = svgNodes;
  mutationCb();
  assert.equal(injected.parentElement, scrollList, 'ChatGPT quota must live inside the native scroll list');
  assert.equal(scrollList.lastElementChild, injected);
  assert.equal(injected.className, 'flex flex-col gap-px');
  assert.equal(injected.getAttribute('role'), 'group');
  assert.deepEqual(panel.children, [header, scrollList, separator, footer]);
  assert.equal(svgNodes, svgBeforeMigrate, 'migrating into the scroll list reuses existing rings');

  // If React appends another native group after host, MutationObserver moves host back to the end without rebuilding rings.
  const extraGroup = new FakeDomNode('div');
  extraGroup._text = '其他模型';
  scrollList.append(extraGroup);
  mutationCb();
  assert.equal(scrollList.lastElementChild, injected);
  assert.equal(svgNodes, svgBeforeMigrate);

  // Switching native text to English while injected node resides inside scrollList must not read injected Chinese text.
  header._text = 'Usage';
  geminiGroup._text = 'Gemini Models Weekly limit';
  claudeGroup._text = 'Claude and GPT Models Weekly limit';
  extraGroup._text = '';
  mutationCb();
  assert.match(injected.textContent, /ChatGPT Subscription/);
  assert.match(injected.textContent, /Weekly limit/);
});

test('Google import binds selections to the displayed preview and discards stale lookups', async () => {
  const { sandbox } = rendererFixture();
  const previous = Promise.withResolvers();
  const batch = [{ label: 'first' }, { label: 'second' }];
  const single = [{ label: 'one' }];
  let shown;
  const preview = sandbox.__agyLabUi.createGoogleImportPreview({
    googleBackupPreview(text) {
      if (text === 'old') return previous.promise;
      return text === 'single' ? single : batch;
    },
  }, rows => { shown = rows; });

  const old = preview.preview('old');
  preview.schedule('new batch');
  assert.equal(shown.length, 0);
  assert.equal(await preview.forSubmit('new batch'), null);
  assert.equal(shown, batch);
  previous.resolve(single);
  await old;
  assert.equal(shown, batch);
  assert.equal(await preview.forSubmit('new batch'), batch);
  preview.schedule('new batch ');
  assert.equal(shown.length, 0);
  assert.equal(await preview.forSubmit('new batch '), null);
  assert.equal(await preview.forSubmit('single'), single);
  preview.invalidate();
  assert.equal(shown.length, 0);
});

test('Google import defaults valid rows on and keeps explicit choices across edits without matching by label', async () => {
  const { sandbox } = rendererFixture();
  const { preview } = require('../lab/google-import.cjs');
  const first = { email: 'same@example.test', refresh_token: '1/first-fixture' };
  const second = { email: 'same@example.test', refresh_token: '1/second-fixture' };
  const changed = { ...first, refresh_token: '1/changed-fixture' };
  let checked;
  const state = sandbox.__agyLabUi.createGoogleImportPreview({
    googleBackupPreview: text => preview(text, { selectionIds: true }),
  }, (rows, isSelected) => { checked = Array.from(rows, row => isSelected(row)); });

  const original = JSON.stringify([first, second, { email: 'missing@example.test' }]);
  const rows = await state.preview(original);
  assert.doesNotMatch(JSON.stringify(rows), /1\/(first|second)-fixture/);
  assert.deepEqual(Object.keys(rows[0]), ['label', 'selectionId']);
  assert.deepEqual(checked, [true, true, false]);
  state.select(1, false);
  state.schedule(original + ' ');
  assert.equal(await state.forSubmit(original + ' '), null);
  assert.deepEqual(checked, [true, false, false]);
  const edited = JSON.stringify([second, first, changed], null, 2);
  state.schedule(edited);
  assert.equal(await state.forSubmit(edited), null);
  assert.deepEqual(checked, [false, true, false]);
  assert.equal((await state.forSubmit(edited)).length, 3);
  state.select(1, false); // Successfully imported.
  const single = JSON.stringify(first);
  state.schedule(single);
  assert.equal(await state.forSubmit(single), null);
  assert.deepEqual(checked, [false]);
  state.invalidate();
  await state.preview(JSON.stringify([first, first]));
  assert.deepEqual(checked, [true, true]);
  state.select(0, false);
  await state.preview(JSON.stringify([first, first], null, 2));
  assert.deepEqual(checked, [false, true]);
});
