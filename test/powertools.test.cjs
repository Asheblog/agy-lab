'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');
const vm = require('node:vm');

const {
  HOST_CHANNEL,
  PASTE_CHANNEL,
  createElectronBridge,
  isEligibleContents,
  loopbackHttpsOrigin,
} = require('../lab/powertools-electron.cjs');
const { enablePowertools } = require('../lab/powertools.cjs');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const STAGED_POWERTOOLS = path.join(PROJECT_ROOT, 'build', 'source', 'agy-powertools');

const CLOSED_RENDERER = `(function(){'use strict';
var pop=()=>{return {defaultOpen:1,matchTriggerWidth:1,disableMobileSheet:1}},
    child=()=>{return {startDragTracking:1,tag:'popover-trigger-element',asChild:1}},
    layer=()=>{return {arrowNavigable:1,matchTriggerWidth:1,collisionAvoidance:1}},
    trigger=()=>({asChild:1,isMobile:1,setIsOpen:1}),
    row=()=>({tooltipPlace:1,secondaryAction:1,tag:'main-row-trigger'}),
    padding=()=>({paddingClassName:1,computedAriaLabel:1,asChild:1}),
    toggle=()=>({onCheckedChange:1,'aria-describedby':'a',role:"switch"}),
    setting=({label:x})=>({rightElement:x,extraContent:0,descriptionId:0}),
    card=()=>"agy-card bg-transparent rounded-xl border border-border overflow-hidden divide-y divide-border",
    section=()=>({headerRight:1,defaultCollapsed:1,forceExpanded:1}),
    icon=({name:x})=>[x,'google-symbols','Icon'],
    accordion=({trigger:x})=>({triggerVisible:1,onCollapseComplete:1,defaultExpanded:1}),
    tooltip=()=>null;
tooltip.displayName="CompactTooltipBaseUi";
var dropdown=()=>({ownsHighlight:1,onHighlightExit:1,onSearchQueryChange:1}),
    item=()=>({asChild:1,openOnHover:1,closeDelay:1,"data-no-drag":1}),
    panel=()=>({collisionBoundary:1,pad:1,alignOffset:1,keepMounted:1}),
    choice=()=>({highlighted:1,selected:1,action:1,description:1,managedHighlight:1}),
    step=x=>x.sourceTrajectoryStepInfo?.stepIndex,
    schema={};
schema.CascadeConfigSchema={};
function clone(_,x){return x}
function planner(x){let y=clone(schema.CascadeConfigSchema,x);/*lookupCustomModelInfo customModelInfoOverride checkpointConfig=void 0*/return y+this.offset}
function segment(x){/*getStepRendererConfig: hasBeenCollapsed: leadingSteps:*/return x}
function menu(x,{onRenameClick:y}){/*onRestoreClick: onCreateGroup:*/return x+y}
function sidebar(x){/*onlyShowFirstFewConvos show-more- See all (*/return x}
function nativeMenu(items,done){/*showContextMenu Failed to display native context menu*/return [items,done]}
function proto(x){x.$typeName=0;return [x.members,x.oneof,Object.create(null)]}
function parse(x){x._dirtyElements;x._dirtyLeaves;x._parsed=!0;return JSON.parse('null')}
function serialize(){return JSON.stringify({version:1,singleParagraph:1,type:"root"})}
if(true) /[{};]/.test('x');
const noise=\`a\${\`b\${({text:'}'}).text}\`}\`;
globalThis.createFileRoute=()=>()=>null;
globalThis.callPlanner=x=>planner.call({offset:2},x);
globalThis.callSegment=x=>segment(x);
globalThis.callMenu=(x,y)=>menu(x,{onRenameClick:y});
globalThis.callSidebar=x=>sidebar(x);
globalThis.callNativeMenu=(items,done)=>nativeMenu(items,done);
}).call(this);`;

async function closedRendererContext(source = CLOSED_RENDERER) {
  const { injectScopeBridge } = await import('../scripts/powertools_scope_bridge.mjs');
  const context = vm.createContext({});
  vm.runInContext(injectScopeBridge(source), context);
  return context;
}

async function checkBundledScope(libDir, version) {
  const context = await closedRendererContext();
  context.__agyLabManaged = true;
  const bindings = new vm.Script(fs.readFileSync(path.join(libDir, 'native-bindings.js'), 'utf8'));
  const localized = await closedRendererContext(CLOSED_RENDERER.replace('CompactTooltipBaseUi', 'CompactTooltip')
    .replace('See all (', 'type:"show-more" chrome.i18n.getMessage("123")'));
  bindings.runInContext(localized);
  const { names: localizedNames } = localized.__agyResolveNativeBindings();
  assert.equal(localizedNames.Sy, 'tooltip');
  assert.equal(localizedNames.sidebarItems, 'sidebar');
  assert.equal(typeof localized.__agyScopeHooks.sidebar, 'function');
  const hostSource = fs.readFileSync(path.join(libDir, 'native-host.mjs'), 'utf8');
  const cleanup = hostSource.match(/if\(!globalThis\.__agyLabManaged\)\{try\{delete globalThis\.__agyScopeExports;\}catch\{\}\}/g);
  assert.equal(cleanup?.length, 2, 'both success and failure must keep build-time bindings');
  for (let boots = 0; boots < 2; boots++) {
    bindings.runInContext(context);
    const { names, bindings: resolved } = context.__agyResolveNativeBindings();
    assert.equal(Object.keys(names).length, version === '2.20.0' ? 27 : 28);
    if (version !== '2.20.0') assert.equal(resolved.names.nativeContextMenu, 'nativeMenu');
    assert.equal(names.HC, 'pop');
    assert.equal(names.I, 'schema');
    assert.equal(names.tc, 'clone');
    assert.equal(names.resolve, 'planner');
    vm.runInContext(cleanup[boots], context);
  }
  if (version !== '2.20.0') checkNativeMenuLocalization(context, libDir);
  const stub = path.join(libDir, 'native-scope-bridge.mjs');
  assert.doesNotMatch(fs.readFileSync(stub, 'utf8'), /Debugger\.|Runtime\.getProperties/);
  const { exportClosedBundleScope, installClosedBundleHooks } = await import(pathToFileURL(stub).href);
  const client = { send: async (method, params) => {
    assert.equal(method, 'Runtime.evaluate');
    assert.equal(params.contextId, 1);
    return { result: { value: structuredClone(vm.runInContext(params.expression, context)) } };
  } };
  assert.deepEqual(await exportClosedBundleScope(client, { contextId: 1 }), { ok: true, exported: 28 });
  assert.deepEqual(await installClosedBundleHooks(client, ['planner', 'absent'], { contextId: 1 }),
    { ok: true, hooked: [], reused: ['planner'], failed: ['absent'] });
}

function checkNativeMenuLocalization(context, libDir) {
  const ui = fs.readFileSync(path.join(libDir, 'native-ui.js'), 'utf8');
  const hooks = ui.match(/const readNativeHook = [\s\S]+?(?=    const menuName=)/)[0];
  const localize = ui.match(/const nativeContextMenuName = [\s\S]+?(?=    let activeFileMenuCleanup)/)[0];
  context.__agyNativeBindings = context.__agyResolveNativeBindings().bindings;
  context.options = { enabled: true, localizeHostUi: true, language: 'zh-CN' };
  context.__agyI18n = { t: text => text === 'Copy' ? '复制' : text };
  vm.runInContext(hooks + localize, context);
  const done = () => {};
  const items = [{ label: 'Edit', items: [{ label: 'Copy', action: done }] }];
  const [result, callback] = context.callNativeMenu(items, done);
  assert.equal(result[0].items[0].label, '复制');
  assert.equal(result[0].items[0].action, done);
  assert.equal(callback, done);
  assert.equal(items[0].items[0].label, 'Copy');
  context.options.localizeHostUi = false;
  assert.equal(context.callNativeMenu(items, done)[0], items);
}

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-powertools-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeFakeContents({ id, session, url, title = 'AGY Lab', type = 'window', evalImpl }) {
  const emitter = new EventEmitter();
  let currentUrl = url;
  let destroyed = false;
  const mainFrame = { url: currentUrl, frames: [] };
  emitter.id = id;
  emitter.session = session;
  emitter.mainFrame = mainFrame;
  emitter.getType = () => type;
  emitter.getURL = () => currentUrl;
  emitter.getTitle = () => title;
  emitter.isDestroyed = () => destroyed;
  emitter.setURL = next => {
    currentUrl = next;
    mainFrame.url = next;
  };
  emitter.destroyNow = () => {
    destroyed = true;
    emitter.emit('destroyed');
  };
  emitter.executeJavaScript = async script => {
    if (destroyed) throw new Error('WebContents destroyed');
    return evalImpl ? evalImpl(script) : undefined;
  };
  return emitter;
}

test('powertools-electron scopes strictly to default-session loopback HTTP or HTTPS Hub contents and validates IPC', async () => {
  const defaultSession = { name: 'default' };
  const browserSession = { name: 'persist:hub-browser-1' };
  const app = new EventEmitter();
  let appReady = false;
  app.isReady = () => appReady;
  const session = {
    get defaultSession() {
      if (!appReady) throw new Error('Session can only be received when app is ready');
      return defaultSession;
    },
  };
  const ipcMain = new EventEmitter();
  let activityCount = 0;

  // Must not access session.defaultSession before Electron emits 'ready'.
  const bridge = createElectronBridge({
    app,
    session,
    ipcMain,
    onTargetActivity: () => { activityCount += 1; },
  });
  appReady = true;

  const hub = makeFakeContents({
    id: 1,
    session: defaultSession,
    url: 'https://127.0.0.1:43123/',
    evalImpl: script => (script.includes('return 42') ? 42 : undefined),
  });
  const auxFile = makeFakeContents({ id: 2, session: defaultSession, url: 'file:///app/connections.html' });
  const browserTab = makeFakeContents({ id: 3, session: browserSession, url: 'https://127.0.0.1:43123/' });
  const webviewGuest = makeFakeContents({ id: 4, session: defaultSession, url: 'https://127.0.0.1:43123/', type: 'webview' });
  const externalPage = makeFakeContents({ id: 5, session: defaultSession, url: 'https://example.com/' });

  for (const wc of [hub, auxFile, browserTab, webviewGuest, externalPage]) {
    app.emit('web-contents-created', {}, wc);
  }

  assert.equal(loopbackHttpsOrigin('https://127.0.0.1:43123/c/abc'), 'https://127.0.0.1:43123');
  assert.equal(loopbackHttpsOrigin('http://127.0.0.1:43123/'), 'http://127.0.0.1:43123');
  assert.equal(loopbackHttpsOrigin('http://example.com/'), '');
  assert.equal(loopbackHttpsOrigin('https://example.com/'), '');
  assert.equal(isEligibleContents(hub, defaultSession), true);
  assert.equal(isEligibleContents(browserTab, defaultSession), false);
  assert.equal(isEligibleContents(webviewGuest, defaultSession), false);

  const targets = bridge.listTargets();
  assert.equal(targets.length, 1);
  assert.equal(targets[0].id, '1');
  assert.equal(targets[0].webSocketDebuggerUrl, 'electron://1');
  assert.ok(activityCount >= 1);

  const client = await bridge.connect('electron://1');
  const events = [];
  client.onEvent(ev => events.push(ev));
  const removedEvents = [];
  const unsubscribe = client.onEvent(ev => removedEvents.push(ev));

  await client.send('Page.getFrameTree');
  await client.send('Runtime.enable');
  assert.equal(events.length, 1);
  assert.equal(events[0].method, 'Runtime.executionContextCreated');
  assert.equal(events[0].params.context.id, 1);
  assert.equal(removedEvents.length, 1);
  unsubscribe();

  await client.send('Runtime.addBinding', { name: '__agyPowertoolsHost' });

  // Subframe, wrong session, and wrong origin must be ignored.
  ipcMain.emit(HOST_CHANNEL, { sender: browserTab, senderFrame: browserTab.mainFrame }, '{"id":1}');
  ipcMain.emit(HOST_CHANNEL, { sender: hub, senderFrame: { url: 'https://127.0.0.1:43123/' } }, '{"id":2}');
  ipcMain.emit(HOST_CHANNEL, { sender: hub, senderFrame: { url: 'https://evil.test/' } }, '{"id":3}');
  // Unregistered paste binding must be ignored.
  ipcMain.emit(PASTE_CHANNEL, { sender: hub, senderFrame: hub.mainFrame }, '{"id":4}');
  assert.equal(events.filter(e => e.method === 'Runtime.bindingCalled').length, 0);

  // Valid top-frame loopback IPC is delivered with matching contextId.
  ipcMain.emit(HOST_CHANNEL, { sender: hub, senderFrame: hub.mainFrame }, '{"id":5,"method":"settings.get"}');
  const bindingEvents = events.filter(e => e.method === 'Runtime.bindingCalled');
  assert.equal(bindingEvents.length, 1);
  assert.equal(bindingEvents[0].params.name, '__agyPowertoolsHost');
  assert.equal(bindingEvents[0].params.executionContextId, 1);

  // Non-returnByValue evaluation wraps with ;void 0; so completion values cannot break structured clone.
  const noRet = await client.send('Runtime.evaluate', { expression: '(() => () => {})()' });
  assert.equal(noRet.exceptionDetails, undefined);
  const withRet = await client.send('Runtime.evaluate', { expression: '(() => { return 42; })()', returnByValue: true });
  assert.equal(withRet.result.value, 42);

  // Same-origin reload advances contextId; cross-origin navigation (new LS port) closes socket cleanly.
  hub.emit('did-navigate');
  assert.equal(events.at(-1).method, 'Runtime.executionContextCreated');
  assert.equal(events.at(-1).params.context.id, 2);
  assert.equal(removedEvents.length, 1);

  let closed = false;
  client.socket.addEventListener('close', () => { closed = true; });
  hub.setURL('https://127.0.0.1:59999/');
  hub.emit('did-navigate');
  assert.equal(closed, true);

  bridge.dispose();
});

test('enablePowertools refuses to activate alongside zh-runtime.js', t => {
  const dir = makeTempDir(t);
  const ptDir = path.join(dir, 'powertools');
  fs.mkdirSync(path.join(ptDir, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(ptDir, 'lib', 'native-host.mjs'), 'export function startNativeIntegration() {}\n');
  const zhFile = path.join(dir, 'zh-runtime.js');
  fs.writeFileSync(zhFile, '// zh\n');

  const app = new EventEmitter();
  const ipcMain = new EventEmitter();
  const started = enablePowertools(app, { defaultSession: {} }, ipcMain, { powertoolsDir: ptDir, zhFile });
  assert.equal(started, false);
});

test('build-time scope bridge leaves older bundles unchanged and dispatches strict-mode function hooks', async () => {
  const { injectScopeBridge } = await import('../scripts/powertools_scope_bridge.mjs');
  const legacy = 'var example = () => 42;\n';
  assert.equal(injectScopeBridge(legacy), legacy);
  const context = await closedRendererContext();
  assert.equal(context.callPlanner(3), 5);
  assert.equal(context.callSegment(3), 3);
  assert.equal(context.callMenu(3, 4), 7);
  assert.equal(context.callSidebar(3), 3);
  assert.deepEqual(Object.keys(context.__agyScopeTrampolines), ['planner', 'segment', 'menu', 'sidebar', 'nativeMenu']);
  const withoutMenu = CLOSED_RENDERER.replace('showContextMenu', 'olderHost');
  assert.doesNotMatch(injectScopeBridge(withoutMenu), /Trampolines\["nativeMenu"\]/);
  context.__agyScopeHooks.planner = function (x) { return x * this.offset; };
  context.__agyScopeHooks.segment = x => x + 1;
  context.__agyScopeHooks.menu = (x, { onRenameClick }) => x * onRenameClick;
  context.__agyScopeHooks.sidebar = x => x - 1;
  assert.deepEqual([context.callPlanner(3), context.callSegment(3), context.callMenu(3, 4), context.callSidebar(3)],
    [6, 4, 12, 2]);
  assert.equal(context.__agyScopeExports.planner, context.__agyScopeOriginals.planner);
});

test('powertools_bundle rejects an incompatible renderer missing required markers', async t => {
  if (!fs.existsSync(STAGED_POWERTOOLS)) {
    t.skip('build/source/agy-powertools is not staged locally');
    return;
  }
  const dir = makeTempDir(t);
  const badRenderer = path.join(dir, 'bad-renderer.js');
  fs.writeFileSync(badRenderer, 'var a = 1; // missing all Antigravity UI markers\n');
  const { bundlePowertools } = await import(pathToFileURL(path.join(PROJECT_ROOT, 'scripts', 'powertools_bundle.mjs')).href);
  await assert.rejects(
    () => bundlePowertools(STAGED_POWERTOOLS, badRenderer, path.join(dir, 'out')),
    /not compatible with Agy Powertools/i,
  );
});

for (const [version, source, label] of [
  ['2.20.5', STAGED_POWERTOOLS, "'data-agy-reserve': FOOTER_LABEL_RESERVE.speed }, footerTpsText(liveSpeed)"],
  ['2.20.3', path.join(PROJECT_ROOT, 'build', 'source', 'agy-powertools-2.20.3'), "}, `${liveSpeed} tok/s`)"],
]) {
  test(`Powertools ${version} keeps its composer speed label after adaptation`, async t => {
    if (!fs.existsSync(source)) return t.skip(`Powertools ${version} source is not staged locally`);
    const dir = makeTempDir(t);
    const renderer = path.join(dir, 'renderer.js');
    fs.writeFileSync(renderer, CLOSED_RENDERER);
    const { bundlePowertools } = await import(pathToFileURL(path.join(PROJECT_ROOT, 'scripts', 'powertools_bundle.mjs')).href);
    const destination = path.join(dir, 'bundle');
    const result = await bundlePowertools(source, renderer, destination);
    assert.equal(result.version, version);
    const adapted = fs.readFileSync(path.join(destination, 'lib', 'native-ui.js'), 'utf8');
    const composerLabel = adapted.split('\n').find(line => line.includes('showSpeedLabel && (labSpeed ? labComposer.renderLabel(labSpeed,'));
    assert.ok(composerLabel, 'the Lab composer label must be present');
    assert.ok(composerLabel.includes(label), `the ${version} native label must remain the fallback`);
  });
}

test('bundled Powertools runs strictly isolated in AGY Lab with zero CDP and disabled conflicting RPCs', async t => {
  if (!fs.existsSync(STAGED_POWERTOOLS)) {
    t.skip('build/source/agy-powertools is not staged locally');
    return;
  }
  const dir = makeTempDir(t);
  const fakeRenderer = path.join(dir, 'renderer.js');
  // Minimal synthetic renderer containing all structural markers validated at build time.
  fs.writeFileSync(fakeRenderer, `
    var a1 = { defaultOpen: 1, matchTriggerWidth: 1, disableMobileSheet: 1, startDragTracking: 1,
      "popover-trigger-element": 1, arrowNavigable: 1, tooltipPlace: 1, secondaryAction: 1,
      "main-row-trigger": 1, CompactTooltipBaseUi: 1, lookupCustomModelInfo: 1,
      getStepRendererConfig: 1, onRenameClick: 1, CascadeConfigSchema: 1, createFileRoute: 1, _dirtyElements: 1 };
    var a2 = x => x.sourceTrajectoryStepInfo?.stepIndex;
  `);
  const bundledDir = path.join(dir, 'powertools');
  const { bundlePowertools } = await import(pathToFileURL(path.join(PROJECT_ROOT, 'scripts', 'powertools_bundle.mjs')).href);
  const bundled = await bundlePowertools(STAGED_POWERTOOLS, fakeRenderer, bundledDir);
  assert.ok(bundled.version);
  assert.ok(bundled.declaredCount >= 2);
  assert.ok(fs.existsSync(path.join(bundledDir, 'LICENSE')));
  assert.ok(fs.existsSync(path.join(bundledDir, 'declared-names.json')));
  await checkBundledScope(path.join(bundledDir, 'lib'), bundled.version);

  const panelsSrc = fs.readFileSync(path.join(bundledDir, 'lib', 'native-panels.js'), 'utf8');
  assert.match(panelsSrc, /__agyLabManaged/);
  assert.match(panelsSrc, /accounts-switch/);
  assert.match(panelsSrc, /system-context/);
  assert.match(panelsSrc, /system-sync/);
  assert.match(panelsSrc, /'contextRing','composerQuota'/);
  assert.match(panelsSrc, /stageUpdates/);
  assert.match(panelsSrc, /MIT 许可/);
  assert.match(panelsSrc, /agy-lab-google-accounts-quota/);
  assert.match(panelsSrc, /agy-lab-chatgpt-quota-section/);
  await t.test('fallback ChatGPT quota distinguishes its source and unspecified limit', () => {
    const render = panelsSrc.match(/const renderChatgptPill=[\s\S]*?(?=const renderChatgptUsage=)/)?.[0];
    assert.ok(render);
    const quota = vm.runInNewContext(render + '\nrenderChatgptQuota', {
      text: (_zh, en) => en,
      h: (tag, props, ...children) => ({ tag, props, children }),
    });
    const { children } = quota({ weekly: { remainingFraction: 0.5 }, source: 'siwc-header', limitHitAt: Date.now() });
    assert.equal(children[0].props['data-pt-tip'], '7d 50% remaining · Subscription response headers');
    assert.equal(children[1].children.join(''), 'Limit reached');
  });
  assert.match(panelsSrc, /agy-overview-source-filter/);
  assert.match(panelsSrc, /agy-overview-source-breakdown/);
  assert.match(panelsSrc, /const labModelSource=model=>/);
  assert.match(panelsSrc, /function LabGoogleAccountsHost\(/);
  assert.match(panelsSrc, /function LabChatgptAccountsHost\(/);
  assert.match(panelsSrc, /function LabModelsHost\(/);
  assert.match(panelsSrc, /function LabEnvHost\(/);
  assert.match(panelsSrc, /pricing\.setOverride/);
  assert.match(panelsSrc, /pricing\.resetOverride/);
  assert.match(panelsSrc, /agy-price-add/);
  assert.match(panelsSrc, /agy-price-add-row/);
  assert.match(panelsSrc, /agy-price-input-model/);
  assert.match(panelsSrc, /agy-price-edit/);
  assert.match(panelsSrc, /agy-price-delete/);
  assert.match(panelsSrc, /agy-price-reset-all/);
  assert.match(panelsSrc, /\['lab','AGY Lab'\]/);
  assert.doesNotMatch(panelsSrc, /\['models',text\('模型','Models'\)\]/);
  assert.equal(panelsSrc.match(/\['quota',globalThis\.__agyLabManaged\?text\('账号与模型','Accounts & Models'\)/g)?.length, 2);
  assert.match(panelsSrc, /h\(LabModelsHost,\{lang,scope:isRemoteSsh\?'all':'api'\}\)/);
  await t.test('legacy Models selection and links open Accounts & Models', () => {
    let savedTab = 'models';
    let requestedTab;
    const pageSandbox = {
      __agyLabManaged: true,
      React: {
        createElement: (type, props, ...children) => ({ type, props, children }),
        useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
        useRef: current => ({ current }),
        useEffect() {},
      },
      document: { createElement: () => ({ dataset: {} }), head: { append() {} } },
      localStorage: { getItem: () => savedTab },
      dq: () => {},
    };
    vm.runInNewContext(panelsSrc, pageSandbox, { filename: 'native-panels.js' });
    const panels = pageSandbox.__agyPanels({
      options: () => ({ enabled: true, language: 'en' }),
      dashboard: () => null,
      consumeRequestedTab: () => requestedTab,
    });
    const page = panels.Page();
    assert.equal(page.props['data-page-tab'], 'quota', 'a saved Models tab must restore Accounts & Models');
    const flatten = node => !node?.children ? [] : [node, ...node.children.flatMap(flatten)];
    const tabs = flatten(page).find(node => node.props?.testId === 'agy-page-tabs').props.items;
    assert.equal(tabs.find(([key]) => key === 'quota')[1], 'Accounts & Models');
    assert.ok(!tabs.some(([key]) => key === 'models'));
    assert.ok(flatten(page).some(node => node.type === panels.Quotas));
    savedTab = 'overview';
    requestedTab = 'models';
    assert.equal(panels.Page().props['data-page-tab'], 'quota', 'a legacy model link must open Accounts & Models');
  });
  assert.match(panelsSrc, /standaloneOfflineSnapshots=useMemo\(\(\)=>\{\s*if\(opts\.multiAccount\|\|\(globalThis\.__agyLabManaged&&!isRemoteSsh\)/);
  assert.ok(panelsSrc.includes('agy-lab-risky-banner'));
  assert.ok(panelsSrc.includes("['risky',text('实验与风险','Experimental & Risky')]"));
  assert.match(panelsSrc, /group\('risky-permissions',text\('权限与分支','Permissions & branching'\)/);
  assert.match(panelsSrc, /\['autoAllow','autoAllowScope','autoAllowTurboOnly','labSideQuestionFork'\]/);
  assert.match(panelsSrc, /option\('labSideQuestionFork'/);

  const clientSrc = fs.readFileSync(path.join(bundledDir, 'lib', 'native-client.js'), 'utf8');
  const forkGate = clientSrc.match(/^    const allowLabSideQuestion = [^\n]+\n    if \(!allowLabSideQuestion\(\)\) allowSideQuestionFallback = false;$/m)?.[0];
  assert.ok(forkGate);
  for (const [settings, expected] of [
    [{ enabled: true, labSideQuestionFork: false }, false],
    [{ enabled: false, labSideQuestionFork: true }, false],
    [undefined, false],
    [{ enabled: true, labSideQuestionFork: true }, true],
  ]) {
    const globals = { __agyLabManaged: true, ...(settings && { __agyPowertools: { settings } }) };
    assert.equal(vm.runInNewContext(`let allowSideQuestionFallback = true;\n${forkGate}\nallowSideQuestionFallback`, globals), expected);
  }
  assert.match(clientSrc, /opts\?\.__labManualForce === true && globalThis\.__agyLabForceQuotaRefresh === true/);
  const uiSrc = fs.readFileSync(path.join(bundledDir, 'lib', 'native-ui.js'), 'utf8');
  assert.match(uiSrc, /force && explicitManual && options\.labForceQuotaRefresh !== true\) \{[\s\S]*?tag: 'agy-lab-quota-cached'/);
  await t.test('uses newer native Google quota without misattributing a late response', () => {
    const sync = uiSrc.match(/    let lastNativeQuotaKey;[\s\S]+?(?=    async function loadQuotaHistory\(\))/)?.[0];
    assert.ok(sync);
    let email = 'a@example.test';
    let now = 300;
    let entry;
    const records = [];
    const refreshes = [];
    let notifyStore;
    const store = {
      getState: () => ({ modelQuotaApi: { queries: { all: entry } } }),
      subscribe: callback => {
        assert.equal(notifyStore, undefined);
        notifyStore = callback;
        return () => { notifyStore = undefined; };
      },
    };
    const scope = vm.createContext({
      __agyLabManaged: true, disposed: false, options: { enabled: true }, switchingInProgress: false,
      accountsState: null, accountScope: () => '', quotaEmail: value => value,
      adapter: { store: () => store, capabilities: () => ({ email }) },
      Date: { now: () => now }, isRemoteSshWindow: () => false, serializeQuotaGroups: groups => groups,
      request: async (method, { snapshot }) => { assert.equal(method, 'labQuota.recordGoogle'); records.push(snapshot); },
      observeQuota: async () => {}, emit: () => {}, refreshAccount: async force => { refreshes.push(force); },
    });
    vm.runInContext(`let lastAccountAt = 0, quotaSnapshot;
      const currentQuota = () => quotaSnapshot?.email === adapter.capabilities().email ? quotaSnapshot : null;
      ${sync}`, scope);
    const adopt = () => vm.runInContext('syncNativeStoreQuota()', scope);
    const sample = (startedTimeStamp, fulfilledTimeStamp, readFailed = false) => ({
      status: 'fulfilled', requestId: `request-${startedTimeStamp}`, startedTimeStamp, fulfilledTimeStamp,
      data: { groups: [{}], readFailed },
    });
    entry = sample(100, 200);
    assert.equal(adopt(), true);
    assert.equal(adopt(), false);
    for (const rejected of [sample(210, 250, true), sample(undefined, 250), sample(210, undefined), sample(150, 190)]) {
      entry = rejected;
      assert.equal(adopt(), false);
    }
    const reusedData = { groups: [{}], readFailed: false };
    entry = { ...sample(210, 260), data: reusedData };
    assert.equal(adopt(), true);
    entry = { ...sample(270, 290), data: reusedData };
    assert.equal(adopt(), true);
    assert.equal(adopt(), false);
    vm.runInContext('watchNativeQuotaStore(); watchNativeQuotaStore()', scope);
    email = 'b@example.test';
    assert.equal(notifyStore(), false);
    entry = sample(280, 350);
    assert.equal(adopt(), false);
    entry = { ...sample(310, 370), data: reusedData };
    assert.equal(notifyStore(), true);
    assert.equal(adopt(), false);
    vm.runInContext('unsubscribeNativeQuota()', scope);
    assert.equal(notifyStore, undefined);
    assert.equal(vm.runInContext('quotaSnapshot.fetchedAt', scope), 370);
    assert.deepEqual(records.map(row => [row.email, row.syncedAtMs]), [
      ['a@example.test', 200], ['a@example.test', 260], ['a@example.test', 290], ['b@example.test', 370],
    ]);
    vm.runInContext('ensureQuotaOnce()', scope);
    assert.deepEqual(refreshes, []);
    entry = undefined;
    now = 400;
    for (const next of ['c@example.test', 'c@example.test', 'd@example.test', 'c@example.test']) {
      email = next;
      vm.runInContext('ensureQuotaOnce()', scope);
    }
    assert.deepEqual(refreshes, [false, false]);
  });
  const quotaGate = uiSrc.match(/const allowForceRefresh = [\s\S]+?const isForce = [^;]+;/)?.[0];
  assert.ok(quotaGate);
  for (const [enabled, source, explicit, cooldown, expected] of [
    [false, 'manual', true, false, false], [true, 'manual', true, false, true],
    [true, 'manual', true, true, false], [true, 'manual', false, false, false],
    [true, 'auto-switch', false, false, false], [true, 'account-change', false, false, false],
  ]) {
    assert.equal(vm.runInNewContext(`${quotaGate}\nisForce`, {
      __agyLabManaged: true, options: { labForceQuotaRefresh: enabled }, force: true,
      forceSource: source, explicitManual: explicit, onCooldown: cooldown,
    }), expected);
  }
  assert.ok(uiSrc.includes('refreshAccount(shouldForceQuota, { explicitManual: manualQuota === true })'));
  assert.match(uiSrc, /ContextDetails, \{ data, extrasOnly: true \}/);
  assert.match(uiSrc, /const showContext = Boolean\(!globalThis\.__agyLabManaged && hasConversation && options\.contextRing\);/);
  assert.match(uiSrc, /const showQuota = Boolean\(!globalThis\.__agyLabManaged && options\.composerQuota && resolvedQuotaItems\.length\);/);
  assert.match(uiSrc, /__agyLabBridge\?\.on==='function'/);
  assert.match(uiSrc, /offLabOpenPanel\?\.\(\)/);
  assert.match(uiSrc, /const tab=\(payload\?\.tab==='settings'\|\|payload\?\.tab==='env'\)\?'settings':'quota';\s+openManagementTab\(tab\)/);
  // Syntax-verify all patched renderer scripts.
  for (const [name, src] of [['native-panels.js', panelsSrc], ['native-client.js', clientSrc], ['native-ui.js', uiSrc]]) {
    assert.doesNotThrow(() => new vm.Script(src, { filename: name }), `${name} must remain valid JS`);
  }

  for (const removed of ['mac-switch-worker.mjs', 'sidecar-ui.mjs', 'package.mjs', 'runtime-control.mjs',
    'worker-process.mjs', 'claude-bridge.mjs', 'companion-adapter-bridge.mjs', 'external-wakeup.mjs', 'sidecar-office-ui.mjs']) {
    assert.equal(fs.existsSync(path.join(bundledDir, 'lib', removed)), false, `${removed} must be stripped`);
  }
  const readBundle = name => fs.readFileSync(path.join(bundledDir, 'lib', name), 'utf8');
  const importBundle = name => import(pathToFileURL(path.join(bundledDir, 'lib', name)).href);
  await t.test('removes an account from Powertools offline quota memory and disk', async () => {
    const { createQuotaTracker } = await importBundle('quota.mjs');
    const trackerDir = path.join(dir, 'quota-tracker');
    fs.mkdirSync(trackerDir);
    const tracker = createQuotaTracker(trackerDir);
    const email = 'offline@example.test';
    tracker.recordSnapshot(email, [{ displayName: 'Gemini', buckets: [{ bucketId: 'gemini-weekly', remainingFraction: 0.5 }] }]);
    assert.ok(tracker.snapshots()[email]);
    assert.equal(tracker.removeSnapshot(email), true);
    assert.deepEqual(tracker.snapshots(), {});
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(trackerDir, 'quota-snapshots.json'), 'utf8')), {});
    assert.equal(tracker.removeSnapshot(email), false);
  });
  for (const stubbed of ['accounts.mjs', 'credential-vault.mjs', 'relaunch-worker.mjs', 'external-agent.mjs',
    'codex-bridge.mjs', 'ssh-remote.mjs', 'acp-discovery.mjs', 'companion-mods.mjs']) {
    assert.ok(readBundle(stubbed).length < 1500, `${stubbed} must remain a minimal stub`);
  }
  assert.doesNotMatch(readBundle('credential-vault.mjs'), /keychain|security /i);
  assert.doesNotMatch(readBundle('relaunch-worker.mjs'), /taskkill|spawn/i);
  await t.test('auto-allow leaves prompts untouched when disabled or outside Turbo', async () => {
    const { installAutoAllow } = await importBundle('native-auto-allow.mjs');
    const clicks = [];
    const card = { nodeType: 1, tagName: 'DIV' };
    const buttons = ['Submit', 'Yes, allow this time', 'No (tell the agent what to do instead)'].map(textContent => ({
      tagName: 'BUTTON', parentElement: card, textContent, click: () => clicks.push(textContent),
    }));
    const querySelectorAll = selector => selector.startsWith('button,') ? buttons : [];
    card.querySelectorAll = querySelectorAll;
    let options = { enabled: true, autoAllow: false };
    const controller = installAutoAllow({ querySelectorAll }, { getOptions: () => options, pollIntervalMs: 0 });
    try {
      assert.equal(controller.scan(), 0);
      options = { enabled: false, autoAllow: true, autoAllowTurboOnly: false };
      assert.equal(controller.scan(), 0);
      assert.deepEqual(controller.getLog(), []);
      options = { enabled: true, autoAllow: true, autoAllowTurboOnly: true, autoAllowScope: 'once' };
      assert.equal(controller.scan(), 0);
      assert.deepEqual(clicks, []);
      assert.deepEqual(controller.getLog().map(({ event, reason }) => ({ event, reason })), [
        { event: 'skipped', reason: 'not-turbo' },
      ]);
    } finally {
      controller.dispose();
    }
  });
  assert.ok(readBundle('safety-monitor.mjs').includes('if (false && includeCliUsage)'));
  assert.ok(readBundle('ai-provider.mjs').includes('AI endpoint cannot redirect to another origin'));

  const newOptIns = { labForceQuotaRefresh: true, labSideQuestionFork: true, autoAllow: true,
    betaPromptEnhanceContext: true, betaPromptEnhanceHistory: true, betaPromptEnhanceGlobalRules: true };
  const riskOn = {
    ...newOptIns,
    stageUpdates: true, efficientIO: true, contextLimit: 500000, sessionContextLimit: true,
    labBackgroundQuotaSync: true, localHtmlPreview: true, includeSafetyMonitor: true,
    betaThinkingTranslate: true, betaActivityTranslate: true, betaSidebarTitleTranslate: true,
    betaComposerPredict: true, betaPromptEnhance: true, webdavEnabled: true,
  };
  const widerAutoAllow = { autoAllowScope: 'session', autoAllowTurboOnly: false };
  // Simulate a Lab profile saved before experimental settings were isolated.
  const userData = path.join(dir, 'AGY Lab');
  const labSettingsFile = path.join(userData, 'powertools', 'settings.json');
  fs.mkdirSync(path.dirname(labSettingsFile), { recursive: true });
  fs.writeFileSync(labSettingsFile, JSON.stringify({
    ...newOptIns, ...widerAutoAllow, betaThinkingTranslate: true, betaActivityTranslate: true, webdavEnabled: true,
  }));
  const prevPaths = globalThis.__agyLabPowertoolsPaths;
  t.after(() => {
    if (prevPaths === undefined) delete globalThis.__agyLabPowertoolsPaths;
    else globalThis.__agyLabPowertoolsPaths = prevPaths;
  });

  const defaultSession = { name: 'default' };
  const app = new EventEmitter();
  app.getPath = name => (name === 'userData' ? userData : dir);
  app.getPreferredSystemLanguages = () => ['zh-Hans-CN', 'en-CN'];
  app.getLocale = () => 'zh-CN';
  app.isReady = () => true;
  const ipcMain = new EventEmitter();

  const replies = new Map();
  let injectedSource = '';
  let quotaReadForces = [];
  let labQuotaReadForces = [];
  let recordedGoogleSnapshots = [];
  let usageOpened = 0;
  let quotaListener = null;
  const pushedQuotaScripts = [];
  const pushedLabQuotaScripts = [];
  const sampleOverview = {
    accountId: 'default',
    email: 'dev@example.com',
    source: 'codex-bridge',
    planLabel: 'Pro',
    fiveHour: { remainingFraction: 0.72, resetsAt: Math.floor(Date.now() / 1000) + 7200 },
    weekly: { remainingFraction: 0.85, resetsAt: Math.floor(Date.now() / 1000) + 172800 },
    localUsage: { window5h: { requests: 2, inputTokens: 10000, outputTokens: 500 }, window7d: { requests: 2, inputTokens: 10000, outputTokens: 500 } },
  };
  const sampleLabQuota = {
    chatgpt: { bridgeEnabled: true, bridgeStatus: 'ok', accounts: [{ ...sampleOverview, status: 'connected', sharing: true, active: true }] },
    google: {
      supported: true,
      accounts: [
        { email: 'alpha@gmail.com', current: true, planName: 'Google AI Pro', groups: [] },
        { email: 'beta@gmail.com', current: false, planName: 'Google AI Pro', groups: [] },
      ],
    },
  };
  const activeWorkspace = path.join(dir, 'active-project');
  const hub = makeFakeContents({
    id: 7,
    session: defaultSession,
    url: 'https://127.0.0.1:44444/',
    title: 'AGY Lab',
    evalImpl: script => {
      if (script.includes('const isHub=')) {
        return { ua: 'AGYLab/0.9.6', isHub: true, sshKind: '', sshHost: '', title: 'AGY Lab' };
      }
      if (script.includes('ad.workspaceUris()')) {
        return { cid: 'synthetic-conversation', uris: [pathToFileURL(activeWorkspace).href] };
      }
      if (script.includes('globalThis.__agyLabManaged=')) {
        injectedSource = script;
        return undefined;
      }
      if (script.includes('__agyPowertoolsSetCodexQuota')) {
        pushedQuotaScripts.push(script);
      }
      if (script.includes('__agyPowertoolsSetLabQuota')) {
        pushedLabQuotaScripts.push(script);
      }
      const recv = /globalThis\.__agyPowertoolsReceive\?\.\((\d+),([\s\S]+)\)\n;void 0;$/.exec(script);
      if (recv) {
        replies.set(Number(recv[1]), JSON.parse(recv[2]));
      }
      return undefined;
    },
  });

  let encryptionAvailable = true;
  const handle = enablePowertools(app, { defaultSession }, ipcMain, {
    powertoolsDir: bundledDir,
    secretEncryption: {
      isAvailable: () => encryptionAvailable,
      encrypt: value => Buffer.from([...Buffer.from(value)].map(byte => byte ^ 0xa5)),
      decrypt: value => Buffer.from([...value].map(byte => byte ^ 0xa5)).toString('utf8'),
    },
    zhFile: path.join(dir, 'no-zh.js'),
    labChatgptQuota: {
      read: async ({ force } = {}) => { quotaReadForces.push(Boolean(force)); return sampleOverview; },
      readAll: async ({ force } = {}) => { labQuotaReadForces.push(Boolean(force)); return sampleLabQuota; },
      recordGoogle: async snapshot => { recordedGoogleSnapshots.push(snapshot); return snapshot; },
      readGoogleEmails: async () => ['alpha@gmail.com', 'beta@gmail.com'],
      subscribe: fn => { quotaListener = fn; return () => { quotaListener = null; }; },
      openUsage: async () => { usageOpened += 1; },
    },
  });
  t.after(() => app.emit('will-quit'));
  assert.ok(handle && handle.bridge);
  app.emit('web-contents-created', {}, hub);

  // Wait for async startHost + initial attach to complete.
  const deadline = Date.now() + 5000;
  while (!injectedSource && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.ok(injectedSource.includes('globalThis.__agyLabManaged=true'), 'injected script must set __agyLabManaged=true');
  assert.match(injectedSource, /"language":"zh-CN"/, 'system locale zh-Hans-CN must default Powertools UI to zh-CN');
  assert.match(injectedSource, /globalThis\.__agyI18n=/, 'local UI localization remains bundled');
  assert.match(injectedSource, /"betaThinkingTranslate":false/);
  assert.match(injectedSource, /"betaActivityTranslate":false/);
  assert.match(injectedSource, /"webdavEnabled":false/);
  assert.match(injectedSource, /"autoAllow":false/);
  assert.match(injectedSource, /"labSideQuestionFork":false/);

  let seq = 0;
  const callRpc = async (method, payload = {}) => {
    const id = ++seq;
    ipcMain.emit(HOST_CHANNEL, { sender: hub, senderFrame: hub.mainFrame }, JSON.stringify({ id, method, ...payload }));
    const end = Date.now() + 3000;
    while (!replies.has(id) && Date.now() < end) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.ok(replies.has(id), `RPC ${method} did not reply`);
    return replies.get(id);
  };

  const { sanitizeImportedSettings, createSettingsStore, normalizeSettings } = await importBundle('settings.mjs');
  const imported = sanitizeImportedSettings({ format: 'agy-powertools-settings', schemaVersion: 1,
    settings: { ...riskOn, ...widerAutoAllow, language: 'en', labRiskyMigrated: true, updateChannel: 'beta' } });
  assert.deepEqual(imported.patch, { language: 'en' });

  const fresh = createSettingsStore(path.join(dir, 'fresh-settings'));
  for (const candidate of [fresh.get(), normalizeSettings({ labRiskyMigrated: true })]) {
    for (const key of Object.keys(newOptIns)) assert.equal(candidate[key], false, key);
  }
  fresh.set({ ...newOptIns, ...widerAutoAllow });
  const reset = fresh.reset();
  for (const key of Object.keys(newOptIns)) assert.equal(reset[key], false, key);
  assert.equal(reset.autoAllowScope, 'once');
  assert.equal(reset.autoAllowTurboOnly, true);

  const settings = createSettingsStore(path.dirname(labSettingsFile));
  const before = settings.get();
  for (const key of Object.keys(riskOn)) assert.equal(before[key], key === 'contextLimit' ? 0 : false, key);
  assert.equal(before.labRiskyMigrated, false);
  assert.equal(before.autoAllowScope, 'once');
  assert.equal(before.autoAllowTurboOnly, true);
  assert.equal((await callRpc('htmlPreview.register')).errorCode, 'HTML_PREVIEW_DISABLED');
  const blocked = [
    'multiAccount', 'accountSwitcher', 'autoSwitchAccount', 'proxyEnabled', 'macAutoRelaunch',
    'autoCheckUpdates', 'autoInstallUpdates', 'externalSubagents', 'contextRing',
    'composerQuota', 'syncEnabled', 'includeCliUsage', 'includeT3Acp', 'includeOrcaAcp', 'includeExternalAcp',
  ];
  const optIns = { ...riskOn };
  delete optIns.webdavEnabled;
  optIns.betaPromptEnhanceGlobalRules = false; // Never read real profile rules in this fixture.
  const saved = await callRpc('settings.set', { settings: {
    ...optIns, ...Object.fromEntries(blocked.map(key => [key, true])), language: 'en',
    compact: false, proxyUrl: 'http://127.0.0.1:7890', syncDir: '/tmp/sync', syncSshHosts: 'my-server',
  } });
  assert.equal(saved.language, 'en');
  assert.equal(saved.compact, false);
  assert.equal(saved.overviewCodexQuota, true);
  for (const key of blocked) assert.equal(saved[key], false, key);
  assert.equal(saved.proxyUrl, '');
  assert.equal(saved.syncDir, '');
  assert.equal(saved.syncSshHosts, '');
  assert.equal(saved.labRiskyMigrated, true);
  for (const [key, value] of Object.entries(optIns)) assert.equal(settings.get()[key], value, key);
  await callRpc('settings.set', { settings: widerAutoAllow });
  const localAutoAllow = settings.get();
  assert.equal(localAutoAllow.autoAllowScope, 'session');
  assert.equal(localAutoAllow.autoAllowTurboOnly, false);
  await callRpc('settings.set', { settings: { autoAllowScope: 'once', autoAllowTurboOnly: true } });
  assert.equal((await callRpc('settings.set', { settings: { betaPromptEnhanceGlobalRules: true } })).betaPromptEnhanceGlobalRules, true);
  await callRpc('settings.set', { settings: { betaPromptEnhanceGlobalRules: false } });
  assert.equal(fs.existsSync(path.join(userData, 'gemini', 'agy-lab', 'plugin_data', 'agy-powertools')), false);
  // Keep remote features disabled for unrelated assertions; no real services are exercised.
  await callRpc('settings.set', { settings: { betaThinkingTranslate: false, betaActivityTranslate: false,
    betaSidebarTitleTranslate: false, betaComposerPredict: false, betaPromptEnhance: false } });

  // Conflicting RPC families must be safely blocked or Lab-managed.
  const upd = await callRpc('update.autoCheck');
  assert.equal(upd.status, 'current');
  assert.equal(upd.labManaged, true);
  const updInstall = await callRpc('update.install', { version: '9.9.9' });
  assert.match(updInstall.error || '', /AGY Lab/);

  const proxy = await callRpc('proxy.status');
  assert.equal(proxy.configured, false);
  assert.equal(proxy.labManaged, true);

  const macLauncher = await callRpc('launcher.macStatus');
  assert.equal(macLauncher.supported, false);
  assert.equal(macLauncher.labManaged, true);

  const accts = await callRpc('accounts.switch', { accountId: 'x' });
  assert.match(accts.error || '', /AGY Lab/);

  const workers = await callRpc('external.workers.list');
  assert.equal(workers.enabled, false);
  assert.equal(workers.labManaged, true);

  const autoAllowRes = await callRpc('autoAllow.history');
  assert.equal(autoAllowRes.ok, true);
  assert.deepEqual(autoAllowRes.items, []);
  const autoAllowLogRes = await callRpc('autoAllow.log', {
    entry: { event: 'approved', mode: 'options', scope: 'once', optionKind: 'once', promptSummary: 'fixture prompt' },
  });
  assert.equal(autoAllowLogRes.ok, true);
  const autoAllowHistory = await callRpc('autoAllow.history');
  assert.equal(autoAllowHistory.items.length, 1);
  assert.equal(autoAllowHistory.items[0].event, 'approved');
  assert.equal(autoAllowHistory.items[0].promptSummary, 'fixture prompt');
  assert.ok(fs.existsSync(path.join(userData, 'powertools', 'auto-allow.jsonl')));

  // overviewQuota is off by default, so codexQuota.read returns null until overviewQuota is enabled.
  const codexQuotaOff = await callRpc('codexQuota.read', { force: true });
  assert.equal(codexQuotaOff.codexQuota, null);
  assert.equal(codexQuotaOff.labManaged, true);
  assert.equal(quotaReadForces.length, 0);

  await callRpc('settings.set', { settings: { overviewQuota: true, overviewCodexQuota: true } });
  const codexQuotaOn = await callRpc('codexQuota.read', { force: true });
  assert.equal(codexQuotaOn.labManaged, true);
  assert.equal(codexQuotaOn.codexQuota.planLabel, 'Pro');
  assert.equal(codexQuotaOn.codexQuota.fiveHour.remainingFraction, 0.72);
  assert.deepEqual(quotaReadForces, [true]);

  assert.equal(typeof quotaListener, 'function');
  quotaListener({ overview: sampleOverview, labQuota: sampleLabQuota });
  assert.ok(pushedQuotaScripts.some(s => s.includes('"planLabel":"Pro"')));
  assert.ok(pushedLabQuotaScripts.some(s => s.includes('alpha@gmail.com') && s.includes('beta@gmail.com')));

  // Google-only update pushes labQuota without needlessly re-broadcasting Codex overview.
  const prevOverviewCount = pushedQuotaScripts.length;
  quotaListener({ labQuota: sampleLabQuota });
  assert.equal(pushedQuotaScripts.length, prevOverviewCount);
  assert.equal(pushedLabQuotaScripts.length, 2);

  const labQuotaRes = await callRpc('labQuota.read', { force: true });
  assert.equal(labQuotaRes.labManaged, true);
  assert.equal(labQuotaRes.google.accounts.length, 2);
  assert.equal(labQuotaRes.chatgpt.accounts[0].planLabel, 'Pro');
  assert.deepEqual(labQuotaReadForces, [true]);

  const recordRes = await callRpc('labQuota.recordGoogle', {
    snapshot: { email: 'alpha@gmail.com', planName: 'Google AI Pro', groups: [{ displayName: 'Gemini', buckets: [] }], syncedAtMs: 1234 },
  });
  assert.equal(recordRes.ok, true);
  assert.equal(recordedGoogleSnapshots.length, 1);
  assert.equal(recordedGoogleSnapshots[0].email, 'alpha@gmail.com');

  const observedAt = Date.now() - 120_000;
  const observation = await callRpc('quota.observe', {
    accountKey: 'alpha@gmail.com', observedAt,
    groups: [{ displayName: 'Gemini', buckets: [{ bucketId: 'gemini-weekly', remainingFraction: 0.5 }] }],
  });
  assert.equal(observation.snapshots['alpha@gmail.com'].observedAt, observedAt);
  const snapshotFile = path.join(userData, 'powertools', 'quota-snapshots.json');
  assert.equal(JSON.parse(fs.readFileSync(snapshotFile, 'utf8'))['alpha@gmail.com'].observedAt, observedAt);
  await t.test('rejects late quota observations before mutating tracker state', async () => {
    const base = Date.now() - 10000;
    const groups = remainingFraction => [{ displayName: 'Gemini', buckets: [{
      bucketId: 'gemini-weekly', window: 'weekly', remainingFraction, resetTimeMs: Date.now() + 86400000,
    }] }];
    const observe = (accountKey, offset, fraction) => callRpc('quota.observe', {
      accountKey, observedAt: base + offset, groups: groups(fraction),
    });
    const newest = await observe('alpha@gmail.com', 3000, 0.1);
    const late = await observe('alpha@gmail.com', 2000, 0.8);
    assert.equal(late.skipped, true);
    assert.deepEqual(late.snapshots, newest.snapshots);
    assert.deepEqual(late.history, newest.history);
    assert.equal(late.history['alpha@gmail.com']['gemini-weekly'].points.at(-1).fraction, 0.1);

    const switched = await observe('beta@gmail.com', 5000, 0.2);
    const oldWindow = await observe('alpha@gmail.com', 4000, 0.8);
    assert.equal(oldWindow.skipped, true);
    assert.deepEqual(oldWindow.snapshots, switched.snapshots);
    assert.deepEqual(oldWindow.history, switched.history);
    const timeline = JSON.parse(fs.readFileSync(path.join(userData, 'powertools', 'account-timeline.json'), 'utf8'));
    assert.equal(timeline.at(-1).email, 'beta@gmail.com');
    assert.equal(timeline.at(-1).sinceMs, base + 5000);

    const reset = await observe('beta@gmail.com', 7000, 1);
    const beforeReset = await observe('beta@gmail.com', 6000, 0.8);
    assert.equal(beforeReset.skipped, true);
    assert.deepEqual(beforeReset.snapshots, reset.snapshots);
    assert.deepEqual(beforeReset.history, reset.history);
    assert.equal(beforeReset.snapshots['beta@gmail.com'].groups[0].buckets[0].remainingFraction, 1);
  });

  const dashRes = await callRpc('dashboard', { accountKey: 'alpha@gmail.com' });
  assert.ok(Array.isArray(dashRes.accountEmails));
  assert.ok(dashRes.accountEmails.includes('alpha@gmail.com'));
  assert.ok(dashRes.accountEmails.includes('beta@gmail.com'));

  await t.test('a disconnected SSH session is visible in the local dashboard without borrowing a Google login', async () => {
    const { openUsageStore } = require('../lab/ssh-usage-store.cjs');
    const { usageRecords } = require('../lab/ssh-usage-records.cjs');
    const store = openUsageStore(path.join(userData, 'powertools'));
    const target = { hostId: 'alpha-host', conversationId: 'alpha-chat', trajectoryId: 'alpha-trajectory' };
    const createdAt = new Date(Date.now() - 60000).toISOString();
    const chatModel = {
      modelDisplayName: 'gpt-6 · ChatGPT', chatStartMetadata: { createdAt }, streamingDuration: '2s',
      timeToFirstToken: '1s', usage: { inputTokens: 50, cacheReadTokens: 150, outputTokens: 80 },
    };
    try {
      store.record({ ...target, records: usageRecords({ ...target, generations: [{ chatModel }] }),
        cursor: { generatorOffset: 1, stepOffset: 1, lastModifiedTime: createdAt } });
    } finally {
      store.close();
    }
    const dashboard = await callRpc('dashboard', { accountKey: 'alpha@gmail.com', knownDataVersion: dashRes.dataVersion });
    assert.deepEqual(dashboard.devices.map(d => d.deviceId), ['local', 'ssh']);
    const remote = dashboard.requests.filter(row => row.deviceId === 'ssh');
    assert.equal(remote.length, 1);
    assert.equal(remote[0].tps, 40);
    assert.equal(remote[0].cacheHitPercent, 75);
    assert.equal(remote[0].accountEmail, undefined);
    assert.equal(remote[0].isSshPeer, true);
    assert.equal(dashboard.totalRequests, dashRes.totalRequests + 1);
    assert.equal(dashboard.syncStatus, null);
  });

  // Manual pricing overrides persist via RPC and immediately update dashboard pricing without breaking reset.
  const setPriceRes = await callRpc('pricing.setOverride', {
    model: 'gpt-6.2-sol · ChatGPT 订阅 Fast',
    input: 4.5,
    output: 22.5,
    cache: 0.25,
    cacheWrite: 5.5,
  });
  const savedCustom = setPriceRes.rates.find(r => r.custom && r.displayModel === 'gpt-6.2-sol · ChatGPT 订阅 Fast');
  assert.ok(savedCustom);
  assert.equal(savedCustom.input, 4.5);
  assert.equal(savedCustom.output, 22.5);
  assert.equal(savedCustom.cache, 0.25);
  assert.equal(savedCustom.cacheWrite, 5.5);
  const resetPriceRes = await callRpc('pricing.resetOverride', { model: 'gpt-6.2-sol · ChatGPT 订阅 Fast' });
  assert.equal(resetPriceRes.rates.some(r => r.custom), false);

  const openUsageRes = await callRpc('codexQuota.openUsage');
  assert.equal(openUsageRes.ok, true);
  assert.equal(usageOpened, 1);

  await callRpc('settings.set', { settings: { overviewCodexQuota: false } });
  const codexQuotaDisabled = await callRpc('codexQuota.read', { force: false });
  assert.equal(codexQuotaDisabled.codexQuota, null);

  const providerInput = { name: 'Fixture', protocol: 'openai', baseUrl: 'https://api.example/v1', apiKey: 'synthetic-fixture-key' };
  const providerSave = await callRpc('beta.providerSave', { provider: providerInput });
  assert.equal(providerSave.ok, true, providerSave.error);
  const assertPublic = provider => {
    assert.equal(provider.hasApiKey, true);
    assert.equal(Object.hasOwn(provider, 'apiKey'), false);
  };
  assertPublic(providerSave.provider);
  assertPublic((await callRpc('beta.providersList')).providers[0]);
  const disk = fs.readFileSync(path.join(userData, 'powertools', 'ai-providers.json'), 'utf8');
  assert.equal(Object.hasOwn(JSON.parse(disk).providers[0], 'apiKeyEnc'), true);
  assert.ok(!disk.includes(providerInput.apiKey));
  const providerId = providerSave.provider.id;
  for (const method of ['beta.aiListModels', 'beta.aiTest']) {
    const rejected = await callRpc(method, { providerId, baseUrl: 'https://other.example/v1' });
    assert.equal(rejected.code, 'endpoint-changed-key-required', method);
  }
  const changed = await callRpc('beta.providerSave', { provider: { id: providerId, name: 'Fixture',
    protocol: 'openai', baseUrl: 'https://other.example/v1' } });
  assert.equal(changed.provider.hasApiKey, false);
  assert.deepEqual((await callRpc('beta.providerDelete', { providerId })).providers, []);
  encryptionAvailable = false;
  assert.equal((await callRpc('beta.providerSave', { provider: providerInput })).code, 'encryption-unavailable');
  encryptionAvailable = true;

  const syncRes = await callRpc('sync.status');
  assert.equal(syncRes.ok, false);
  assert.equal(syncRes.enabled, false);
  assert.equal(syncRes.labManaged, true);
  const syncRunRes = await callRpc('sync.run', { forceSsh: true });
  assert.equal(syncRunRes.ok, false);
  assert.equal(syncRunRes.enabled, false);
  assert.equal(syncRunRes.labManaged, true);

  assert.equal(saved.webdavEnabled, false);
  const configureDav = settings => callRpc('webdav.configure', { settings });
  const statusDav = () => callRpc('webdav.status');
  assert.equal((await configureDav({ webdavEnabled: true, webdavUrl: 'http://example.com/dav' })).errorCode, 'webdavEndpoint');
  const configured = await configureDav({ webdavEnabled: true, webdavUrl: 'https://dav.example/root', webdavSyncAccountMeta: true });
  assert.equal(configured.settings.updateChannel, 'stable');
  assert.equal(configured.settings.webdavEnabled, true);
  assert.equal(configured.settings.webdavSyncAccountMeta, false);
  assert.equal((await statusDav()).passwordSaved, false);
  const password = 'synthetic-dav-fixture';
  assert.equal((await callRpc('webdav.password', { password })).passwordSaved, true);
  const davFile = path.join(userData, 'powertools', 'webdav-secrets.json');
  const davDisk = fs.readFileSync(davFile, 'utf8');
  assert.equal(Object.keys(JSON.parse(davDisk)).length, 1);
  assert.ok(!davDisk.includes(password));
  assert.equal((await configureDav({ webdavUsername: 'fixture' })).settings.webdavUsername, 'fixture');
  assert.equal((await statusDav()).passwordSaved, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(davFile, 'utf8')), {});
  assert.equal((await callRpc('webdav.password', { password })).passwordSaved, true);
  assert.equal((await configureDav({ webdavUrl: 'https://dav.example/other' })).settings.webdavUrl, 'https://dav.example/other');
  assert.equal((await statusDav()).passwordSaved, false);
  assert.equal((await configureDav({ webdavUrl: 'http://127.0.0.1:8080/dav' })).settings.webdavUrl, 'http://127.0.0.1:8080/dav');
  encryptionAvailable = false;
  assert.equal((await callRpc('webdav.password', { password })).errorCode, 'webdavKeyring');
  encryptionAvailable = true;
  assert.equal((await configureDav({ webdavEnabled: false })).settings.webdavEnabled, false);

  for (const [method, list] of [['acpSources.list', 'sources'], ['mods.list', 'mods']]) {
    const result = await callRpc(method);
    assert.deepEqual(result[list], [], method);
    assert.equal(result.labManaged, true, method);
  }
  const filePath = path.join(dir, 'preview.html');
  fs.writeFileSync(filePath, '<p>Local fixture</p>');
  const preview = await callRpc('htmlPreview.register', { filePath });
  assert.equal(preview.ok, true, preview.error);
  assert.match(preview.url, /^http:\/\/127\.0\.0\.1:\d+\/local-html\//);
  const response = await fetch(preview.url);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), '<p>Local fixture</p>');
  await callRpc('settings.set', { settings: { localHtmlPreview: false } });
  await assert.rejects(fetch(preview.url));
  assert.equal((await callRpc('htmlPreview.register', { filePath })).errorCode, 'HTML_PREVIEW_DISABLED');

  await t.test('prompt enhancement does not expand consent during an asynchronous window probe', async () => {
    const host = readBundle('native-host.mjs');
    const branch = host.match(/        else if \(request\.method === 'beta\.enhancePrompt'\) \{[\s\S]+?(?=\n        else if \(request\.method === 'beta\.abortEnhance'\))/)?.[0]
      .replace('else if', 'if');
    assert.ok(branch);
    const probeStarted = Promise.withResolvers();
    const probeFinish = Promise.withResolvers();
    const settingsState = { enabled: true, betaPromptEnhance: true, betaAiEnhanceModel: 'fixture',
      betaPromptEnhanceContext: false, betaPromptEnhanceHistory: false, betaPromptEnhanceGlobalRules: false };
    let enhanced;
    const client = { probeResolved: false, enhanceAborts: new Map(), async probeHostFn() {
      probeStarted.resolve();
      await probeFinish.promise;
      client.probeResolved = true;
    } };
    const scope = vm.createContext({
      settings: { get: () => ({ ...settingsState }) }, client, labMode: true,
      request: { id: 1, method: 'beta.enhancePrompt', workspacePath: activeWorkspace,
        draft: 'fixture', includeHistory: true, turns: [{ user: 'fixture history' }] },
      resolveModelConfig: () => ({ ok: true, protocol: 'openai', model: 'fixture', baseUrl: 'http://127.0.0.1' }),
      resolveHost: async () => '', event: { params: { executionContextId: 1 } }, target: {},
      parseSshWindowTitle: () => false, isRemoteSshEnvironment: () => false, isNonLocalSshKind: () => false,
      verifyEnhancementWorkspace: async () => { assert.fail('workspace was not authorized at request start'); },
      promptEnhancer: { enhance: async input => { enhanced = input; return { ok: true, enhanced: 'fixture' }; } },
      ENHANCE_TIMEOUT_MS: 10000, DEFAULT_SETTINGS: { language: 'en' }, resolvedHome: dir,
      env: {}, platform: process.platform, AbortController, setTimeout, clearTimeout,
    });
    const pending = vm.runInContext(`(async () => { let reply; ${branch} return reply; })()`, scope);
    await probeStarted.promise;
    Object.assign(settingsState, { betaPromptEnhanceContext: true, betaPromptEnhanceHistory: true, betaPromptEnhanceGlobalRules: true });
    probeFinish.resolve();
    const result = await pending;
    assert.equal(result.ok, true);
    assert.deepEqual([enhanced.includeContext, enhanced.includeWorkspaceContext, enhanced.includeHistory, enhanced.includeGlobalRules],
      [false, false, false, false]);
    assert.equal(enhanced.workspacePath, '');
    assert.equal(enhanced.turns.length, 0);
  });

  await t.test('prompt enhancement only sends opted-in and verified context', async check => {
    const { collectWorkspaceContext, createPromptEnhancer } = await importBundle('prompt-enhancer.mjs');
    const home = path.join(dir, 'test-home');
    for (const name of ['.gemini/GEMINI.md', '.gemini/AGENTS.md', '.claude/CLAUDE.md', '.agents/AGENTS.md', '.codex/AGENTS.md']) {
      const file = path.join(home, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, name === '.gemini/GEMINI.md' ? 'Shared rule canary' : 'Excluded rule canary');
    }
    const { globalRules } = await collectWorkspaceContext({ home, includeContext: false, includeGlobalRules: true });
    assert.deepEqual(globalRules, [{ name: '~/.gemini/GEMINI.md', content: 'Shared rule canary' }]);
    let sent = false;
    const declined = await createPromptEnhancer().enhance({
      draft: 'Improve this test prompt', includeContext: false,
      aiConfig: { model: 'fixture', provider: 'openai', baseUrl: 'http://127.0.0.1:1' },
      verifyConsent: () => false, fetcher: async () => { sent = true; throw new Error('Unexpected dispatch'); },
    });
    assert.equal(declined.code, 'disabled');
    assert.equal(sent, false);

    const outside = path.join(dir, 'outside-project');
    for (const [workspace, text] of [[activeWorkspace, 'Active workspace canary'], [outside, 'Unapproved workspace canary']]) {
      fs.mkdirSync(workspace, { recursive: true });
      fs.writeFileSync(path.join(workspace, 'AGENTS.md'), text);
    }
    let body = '';
    const server = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      body = Buffer.concat(chunks).toString('utf8');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'Improved fixture prompt' } }] }));
    });
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    check.after(() => new Promise(resolve => server.close(resolve)));
    const provider = await callRpc('beta.providerSave', { provider: { name: 'Local prompt fixture',
      protocol: 'openai', baseUrl: `http://127.0.0.1:${server.address().port}/v1` } });
    assert.equal(provider.ok, true, provider.error);
    await callRpc('settings.set', { settings: { betaPromptEnhance: true, betaPromptEnhanceContext: true,
      betaPromptEnhanceHistory: true, betaAiEnhanceModel: `${provider.provider.id}::fixture` } });
    const enhance = async workspacePath => {
      body = '';
      const reply = await callRpc('beta.enhancePrompt', {
        conversationId: 'synthetic-conversation', workspacePath, draft: 'Improve this test prompt',
        includeHistory: true, turns: [{ user: 'Recent conversation canary', assistant: 'A prior fixture reply' }],
      });
      assert.equal(reply.ok, true, reply.error);
      return body;
    };
    const absent = await enhance('');
    assert.ok(!absent.includes('Active workspace canary'));
    assert.ok(!absent.includes('Recent conversation canary'));
    const denied = await enhance(outside);
    assert.ok(!denied.includes('Unapproved workspace canary'));
    assert.ok(!denied.includes('Active workspace canary'));
    const allowed = await enhance(activeWorkspace);
    assert.ok(allowed.includes('Active workspace canary'));
    assert.ok(allowed.includes('Recent conversation canary'));
    await callRpc('settings.set', { settings: { betaPromptEnhance: false } });
  });

  // Custom CSS persists strictly inside Lab's dataDir.
  const cssRes = await callRpc('customCss.set', { css: 'body { color: inherit; }' });
  assert.equal(cssRes.ok, true);
  assert.equal(cssRes.path, path.join(userData, 'powertools', 'custom.css'));

  // Execute just the pure prompt builder from the injected bundle, not the renderer UI.
  const promptBuilder = /const fallbackPath=isDefaultTheme[\s\S]+?(?=\n\s*const handleCopy=)/.exec(injectedSource)?.[0];
  assert.ok(promptBuilder, 'injected bundle must contain the CSS prompt builder');
  for (const lang of ['en', 'zh-CN', 'zh-TW']) {
    for (const cssPath of ['', cssRes.path]) {
      for (const activeTheme of ['default', 'morandi']) {
        const isDefaultTheme = activeTheme === 'default';
        const prompt = vm.runInNewContext(`${promptBuilder}\nbuildAgentCssPrompt()`, {
          cssPath, lang, activeTheme, isDefaultTheme, activeThemeMeta: null, themeDisplayName: theme => theme,
          text: (zh, en) => lang === 'en' ? en : zh,
        });
        assert.ok(prompt.includes(cssPath || (isDefaultTheme ? 'powertools/custom.css' : 'powertools/themes/morandi.css')), lang);
        assert.doesNotMatch(prompt, /~\/\.gemini|CUSTOM_CSS_AGENT\.md|Sidecar/, lang);
      }
    }
  }

  // Injected nativeSource bundle must parse cleanly as a single browser script (no colliding globals across IIFE modules).
  assert.doesNotThrow(() => new vm.Script(injectedSource, { filename: 'nativeSource.js' }));

  // Clean shutdown on will-quit.
  app.emit('will-quit');
});

test('bundled Powertools recognizes AGY Lab external models across overview, quota, pricing, context, and cache', async t => {
  if (!fs.existsSync(STAGED_POWERTOOLS)) {
    t.skip('build/source/agy-powertools is not staged locally');
    return;
  }
  const dir = makeTempDir(t);
  const fakeRenderer = path.join(dir, 'renderer.js');
  fs.writeFileSync(fakeRenderer, `
    var a1 = { defaultOpen: 1, matchTriggerWidth: 1, disableMobileSheet: 1, startDragTracking: 1,
      "popover-trigger-element": 1, arrowNavigable: 1, tooltipPlace: 1, secondaryAction: 1,
      "main-row-trigger": 1, CompactTooltipBaseUi: 1, lookupCustomModelInfo: 1,
      getStepRendererConfig: 1, onRenameClick: 1, CascadeConfigSchema: 1, createFileRoute: 1, _dirtyElements: 1 };
    var a2 = x => x.sourceTrajectoryStepInfo?.stepIndex;
  `);
  const bundledDir = path.join(dir, 'powertools');
  const { bundlePowertools } = await import(pathToFileURL(path.join(PROJECT_ROOT, 'scripts', 'powertools_bundle.mjs')).href);
  await bundlePowertools(STAGED_POWERTOOLS, fakeRenderer, bundledDir);

  const importLib = name => import(pathToFileURL(path.join(bundledDir, 'lib', name)).href);
  const { modelIdentity, classifyModelRouting, resolveWeeklyQuotaWindow, summarizeRequests } = await importLib('dashboard.mjs');
  const { createQuotaTracker } = await importLib('quota.mjs');
  const { resolveModelQuotaGroup } = await importLib('account-helpers.mjs');
  const { shortModelName, modelContexts } = await importLib('context.mjs');
  const { decodeGeneration } = await importLib('database.mjs');
  // gen_metadata.chat_model.start.context_window_metadata.max_context_tokens
  const contextCapacity = value => {
    const bytes = [];
    while (value >= 128) { bytes.push((value & 127) | 128); value >>>= 7; }
    bytes.push(value);
    return decodeGeneration(Buffer.from([10, bytes.length + 5, 74, bytes.length + 3, 82, bytes.length + 1, 32, ...bytes]))
      .context.maxTokens;
  };
  assert.equal(contextCapacity(353000), 353000);
  assert.equal(contextCapacity(512000), 512000);
  const { shortSubagentModel } = await importLib('subagents.mjs');
  const { createPricingStore, estimateCost } = await importLib('pricing.mjs');
  const { usageDashboard } = await importLib('analytics.mjs');

  // 1. Clean external model identity (no ugly hyphen-glued middot, preserves provider & Fast tier, strips effort including None).
  assert.deepEqual(modelIdentity('gpt-6.2-sol · ChatGPT 订阅 (High)'), { id: 'gpt-6.2-sol · ChatGPT 订阅', effort: 'high' });
  assert.deepEqual(modelIdentity('gpt-6.2-sol · ChatGPT 订阅 Fast (None)'), { id: 'gpt-6.2-sol · ChatGPT 订阅 Fast', effort: 'none' });
  assert.deepEqual(modelIdentity('gpt-6.2-sol · api.openai.com (Low)'), { id: 'gpt-6.2-sol · api.openai.com', effort: 'low' });

  // 1b. classifyModelRouting matches external display labels against upstream responseModel without false mismatches.
  assert.equal(classifyModelRouting({ model: 'gpt-6.2-sol · ChatGPT 订阅 (High)', responseModel: 'gpt-6.2-sol' }).kind, 'matched');
  assert.equal(classifyModelRouting({ model: 'gpt-6.2-sol · ChatGPT 订阅 Fast (Medium)', responseModel: 'gpt-6.2-sol' }).kind, 'matched');
  assert.equal(classifyModelRouting({ model: 'gpt-6.2-sol · ChatGPT 订阅 Ultra Fast (High)', responseModel: 'gpt-6.2-sol' }).kind, 'matched');
  assert.equal(classifyModelRouting({ model: 'openai/gpt-5.4 · openrouter.ai (High)', responseModel: 'gpt-5.4' }).kind, 'matched');
  assert.equal(classifyModelRouting({ model: 'gpt-5.4 · relay.example (High)', responseModel: 'openai/gpt-5.4' }).kind, 'matched');
  const extVariant = classifyModelRouting({ model: 'gpt-5.4 · api.openai.com (High)', responseModel: 'gpt-5.4-2026-03-05' });
  assert.equal(extVariant.kind, 'variant');
  assert.equal(extVariant.suffix, '2026-03-05');
  assert.equal(classifyModelRouting({ model: 'gpt-5.4 · relay.example (High)', responseModel: 'claude-sonnet-4' }).kind, 'mismatch');
  assert.equal(classifyModelRouting({ model: 'Gemini 4 Neon (High)', responseModel: 'gemini-4-neon' }).kind, 'matched');
  assert.equal(classifyModelRouting({ model: 'Gemini 4 Neon (High)', responseModel: 'gemini-4-hydrogen' }).kind, 'mismatch');

  // 2. External models must NOT bind to Google's Claude/GPT quota pool or vanish from default weeklyQuota Overview.
  assert.equal(resolveModelQuotaGroup('gpt-6.2-sol · ChatGPT 订阅 (High)'), '');
  assert.equal(resolveModelQuotaGroup('claude-opus-5-5 · openrouter.ai (High)'), '');
  assert.equal(resolveModelQuotaGroup('Claude Opus 5.5 (High)'), 'claude');

  const now = Date.now();
  const mockAccount = {
    groups: [
      { displayName: 'Gemini', buckets: [{ bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.63, resetTimeMs: now + 3 * 86400000 }] },
      { displayName: 'Claude and GPT', buckets: [{ bucketId: 'claude-gpt-weekly', window: 'weekly', remainingFraction: 1, description: '', resetTimeMs: null }] },
    ],
  };
  const pricingDir = path.join(dir, 'pricing-store');
  const pricingStore = createPricingStore(pricingDir);
  const rates = pricingStore.get().rates;
  const reqs = [
    { id: 'r1', model: 'Gemini 4 Neon (High)', timestampMs: now - 3600000, status: 'success', inputTokens: 100000, cacheReadTokens: 0, outputTokens: 1000, retryErrors: [] },
    { id: 'r2', model: 'gpt-6.2-sol · ChatGPT 订阅 (High)', timestampMs: now - 1800000, status: 'success', inputTokens: 500000, cacheReadTokens: 1000000, outputTokens: 100000, retryErrors: [] },
    { id: 'r3', model: 'gpt-6.2-sol · ChatGPT 订阅 Fast (High)', timestampMs: now - 900000, status: 'success', inputTokens: 250000, cacheReadTokens: 0, outputTokens: 50000, retryErrors: [] },
  ].map(r => ({ ...r, costUsd: estimateCost(r, rates, { pricingMode: 'standard' }) }));

  // Pricing resolves verified OpenAI standard, Fast, Ultra Fast, and >272K long-context rates.
  // r2 has 1.5M prompt tokens (>272K) -> long-context tier ($4 / $0.20 / $15).
  assert.equal(reqs[1].costUsd, (500000 * 4 + 1000000 * 0.2 + 100000 * 15) / 1e6);
  // r3 is Fast mode with 250K prompt tokens (<=272K) -> Fast short-context tier ($4 / $0.20 / $20).
  assert.equal(reqs[2].costUsd, (250000 * 4 + 50000 * 20) / 1e6);
  // Short-context Standard gpt-6.2-sol (<=272K) -> $2 / $0.10 / $10.
  assert.equal(estimateCost({ model: 'gpt-6.2-sol · ChatGPT 订阅 (High)', inputTokens: 100000, cacheReadTokens: 100000, outputTokens: 50000 }, rates, { pricingMode: 'standard' }), (100000 * 2 + 100000 * 0.1 + 50000 * 10) / 1e6);
  // Fast mode >272K long-context -> $8 / $0.40 / $30.
  assert.equal(estimateCost({ model: 'gpt-6.2-sol · ChatGPT 订阅 Fast (High)', inputTokens: 100000, cacheReadTokens: 200000, outputTokens: 100000 }, rates, { pricingMode: 'standard' }), (100000 * 8 + 200000 * 0.4 + 100000 * 30) / 1e6);
  // Ultra Fast mode: GPT-6.2 Sol promo (3x through 2027-02-28) vs standard list (6x), and >272K long-context.
  const dec2026 = Date.parse('2026-12-06T12:00:00Z');
  const mar2027 = Date.parse('2027-03-02T12:00:00Z');
  assert.equal(estimateCost({ model: 'gpt-6.2-sol · ChatGPT 订阅 Ultra Fast (High)', timestampMs: dec2026, inputTokens: 100000, cacheReadTokens: 100000, outputTokens: 50000 }, rates, { pricingMode: 'promo' }), (100000 * 6 + 100000 * 0.3 + 50000 * 30) / 1e6);
  assert.equal(estimateCost({ model: 'gpt-6.2-sol · ChatGPT 订阅 Ultra Fast (High)', timestampMs: dec2026, inputTokens: 100000, cacheReadTokens: 100000, outputTokens: 50000 }, rates, { pricingMode: 'standard' }), (100000 * 12 + 100000 * 0.6 + 50000 * 60) / 1e6);
  assert.equal(estimateCost({ model: 'gpt-6.2-sol · ChatGPT 订阅 Ultra Fast (High)', timestampMs: mar2027, inputTokens: 100000, cacheReadTokens: 100000, outputTokens: 50000 }, rates, { pricingMode: 'promo' }), (100000 * 12 + 100000 * 0.6 + 50000 * 60) / 1e6);
  assert.equal(estimateCost({ model: 'gpt-6.2-sol · ChatGPT 订阅 Ultra Fast (High)', timestampMs: dec2026, inputTokens: 100000, cacheReadTokens: 200000, outputTokens: 100000 }, rates, { pricingMode: 'promo' }), (100000 * 12 + 200000 * 0.6 + 100000 * 45) / 1e6);
  assert.equal(estimateCost({ model: 'gpt-6.2-astra · ChatGPT 订阅 Ultra Fast (XHigh)', timestampMs: dec2026, inputTokens: 100000, cacheReadTokens: 0, outputTokens: 50000 }, rates, { pricingMode: 'promo' }), (100000 * 24 + 50000 * 120) / 1e6);
  assert.equal(estimateCost({ model: 'gpt-6.2-astra · ChatGPT 订阅 Fast (High)', inputTokens: 100000, cacheReadTokens: 0, outputTokens: 50000 }, rates, { pricingMode: 'standard' }), (100000 * 16 + 50000 * 80) / 1e6);
  // serviceTier fallback works even when model name does not carry Fast/Ultra Fast suffix.
  assert.equal(estimateCost({ model: 'gpt-6.2-sol', serviceTier: 'priority', inputTokens: 100000, cacheReadTokens: 0, outputTokens: 50000 }, rates, { pricingMode: 'standard' }), (100000 * 4 + 50000 * 20) / 1e6);
  assert.equal(estimateCost({
    model: 'gpt-5.2-2025-12-11 · ChatGPT 订阅 Fast (High)', inputTokens: 1e6,
  }, rates, { pricingMode: 'standard' }), 3.5);
  const ultra = { model: 'gpt-6.2-sol · ChatGPT 订阅 Ultra Fast', inputTokens: 100000 };
  assert.equal(estimateCost({
    ...ultra, timestampMs: Date.parse('2027-03-01T07:59:59Z'),
  }, rates, { pricingMode: 'promo' }), 0.6);
  assert.equal(estimateCost({
    ...ultra, timestampMs: Date.parse('2027-03-01T08:00:00Z'),
  }, rates, { pricingMode: 'promo' }), 1.2);
  // Verified gpt-6-sol cache read ($0.20), gpt-5.4-mini ($0.75/$0.075/$4.5), gpt-5.4-pro ($30/input/$180).
  assert.equal(estimateCost({ model: 'gpt-6-sol · api.openai.com (High)', inputTokens: 0, cacheReadTokens: 100000, outputTokens: 0 }, rates, { pricingMode: 'standard' }), 0.02);
  assert.equal(estimateCost({ model: 'gpt-5.4-mini · api.openai.com (Low)', inputTokens: 1e6, cacheReadTokens: 0, outputTokens: 0 }, rates, { pricingMode: 'standard' }), 0.75);
  assert.equal(estimateCost({ model: 'gpt-5.4-pro · api.openai.com (High)', inputTokens: 100000, cacheReadTokens: 100000, outputTokens: 0 }, rates, { pricingMode: 'standard' }), 6);
  assert.equal(estimateCost({ model: 'anthropic/claude-opus-5-5 · openrouter.ai (High)', inputTokens: 1e6, cacheReadTokens: 0, outputTokens: 0 }, rates, { pricingMode: 'standard' }), 4);
  // Unpriced custom models & genuinely unlisted tier variants stay null (tier guard blocks wrong fallback).
  assert.equal(estimateCost({ model: 'my-local-model · 127.0.0.1:8000 (Low)', inputTokens: 1e6, cacheReadTokens: 0, outputTokens: 1e6 }, rates, { pricingMode: 'standard' }), null);
  assert.equal(estimateCost({ model: 'gpt-5.4-ultra · api.openai.com (High)', inputTokens: 1e6, cacheReadTokens: 0, outputTokens: 0 }, rates, { pricingMode: 'standard' }), null);
  assert.equal(estimateCost({ model: 'gpt-6.2-sol-spark · api.openai.com (Low)', inputTokens: 1e6, cacheReadTokens: 0, outputTokens: 0 }, rates, { pricingMode: 'standard' }), null);

  // Manual overrides: persist across reloads & pricing.refresh(), isolate by provider+speed, support custom unpriced models.
  const prevRatesRef = pricingStore.get().rates;
  pricingStore.setOverride({ model: 'gemini-4-neon', input: 3.5, output: 18, cache: 0.2 });
  pricingStore.setOverride({ model: 'gpt-6.2-sol · ChatGPT 订阅 Fast', input: 5, output: 25, cache: 0.3, cacheWrite: 6 });
  pricingStore.setOverride({ model: 'my-local-model · 127.0.0.1:8000', input: 0.5, output: 1.5, cache: null });
  const overriddenRates = pricingStore.get().rates;
  assert.notEqual(overriddenRates, prevRatesRef, 'override write must produce a fresh rates reference for cache invalidation');
  assert.equal(estimateCost({ model: 'Gemini 4 Neon (High)', inputTokens: 1e6, cacheReadTokens: 0, outputTokens: 0 }, overriddenRates, { pricingMode: 'standard' }), 3.5);
  // Provider+speed scoped override does NOT clobber Standard or other providers, and uses flat custom numbers even >272K.
  assert.equal(estimateCost({ model: 'gpt-6.2-sol · ChatGPT 订阅 Fast (High)', inputTokens: 300000, cacheReadTokens: 100000, outputTokens: 100000 }, overriddenRates, { pricingMode: 'standard' }), (300000 * 5 + 100000 * 0.3 + 100000 * 25) / 1e6);
  assert.equal(estimateCost({ model: 'gpt-6.2-sol · ChatGPT 订阅 (High)', inputTokens: 100000, cacheReadTokens: 0, outputTokens: 0 }, overriddenRates, { pricingMode: 'standard' }), 0.2);
  assert.equal(estimateCost({
    model: 'gpt-6.2-sol · ChatGPT 订阅 (High)', serviceTier: 'priority', inputTokens: 1e6,
  }, overriddenRates, { pricingMode: 'standard' }), 5);
  pricingStore.setOverride({ model: 'gpt-6.2-sol · ChatGPT 订阅', input: 3, output: 12 });
  assert.equal(estimateCost({
    model: 'gpt-6.2-sol · ChatGPT 订阅 (High)', serviceTier: 'ultrafast', inputTokens: 100000,
  }, pricingStore.get().rates, { pricingMode: 'standard' }), 1.2);
  // Custom unpriced model with blank cache bills cached tokens at input rate; explicit cache: 0 bills at 0.
  assert.equal(estimateCost({ model: 'my-local-model · 127.0.0.1:8000 (Low)', inputTokens: 1e6, cacheReadTokens: 1e6, outputTokens: 1e6 }, overriddenRates, { pricingMode: 'standard' }), 2.5);
  pricingStore.setOverride({ model: 'my-local-model · 127.0.0.1:8000', input: 0.5, output: 1.5, cache: 0 });
  assert.equal(estimateCost({ model: 'my-local-model · 127.0.0.1:8000 (Low)', inputTokens: 1e6, cacheReadTokens: 1e6, outputTokens: 1e6 }, pricingStore.get().rates, { pricingMode: 'standard' }), 2);
  // User-added third-party API base model matches across providers, arbitrary vendor/ prefixes, and dated snapshots,
  // while provider-specific overrides win and distinct speed tiers stay isolated.
  pricingStore.setOverride({ model: 'kimi-k2', input: 0.6, output: 2.5, cache: 0.15 });
  pricingStore.setOverride({ model: 'kimi-k2 · openrouter.ai', input: 0.8, output: 3, cache: 0.2 });
  const thirdPartyRates = pricingStore.get().rates;
  const kimiBase = thirdPartyRates.find(r => r.custom && r.overrideKey === 'kimi-k2');
  const neonCustom = thirdPartyRates.find(r => r.custom && r.overrideKey === 'gemini-4-neon');
  assert.equal(kimiBase.hasDefault, false);
  assert.equal(neonCustom.hasDefault, true);
  assert.equal(estimateCost({ model: 'kimi-k2 · api.moonshot.cn (High)', inputTokens: 1e6, cacheReadTokens: 0, outputTokens: 0 }, thirdPartyRates, { pricingMode: 'standard' }), 0.6);
  assert.equal(estimateCost({ model: 'moonshotai/kimi-k2 · api.together.xyz (High)', inputTokens: 1e6, cacheReadTokens: 0, outputTokens: 0 }, thirdPartyRates, { pricingMode: 'standard' }), 0.6);
  assert.equal(estimateCost({ model: 'kimi-k2-0905 · api.moonshot.cn (High)', inputTokens: 1e6, cacheReadTokens: 0, outputTokens: 0 }, thirdPartyRates, { pricingMode: 'standard' }), 0.6);
  assert.equal(estimateCost({ model: 'kimi-k2 · openrouter.ai (High)', inputTokens: 1e6, cacheReadTokens: 0, outputTokens: 0 }, thirdPartyRates, { pricingMode: 'standard' }), 0.8);
  assert.equal(estimateCost({ model: 'kimi-k2-fast · api.moonshot.cn (High)', inputTokens: 1e6, cacheReadTokens: 0, outputTokens: 0 }, thirdPartyRates, { pricingMode: 'standard' }), null);
  pricingStore.resetOverride({ model: 'kimi-k2' });
  assert.equal(pricingStore.get().rates.some(r => r.overrideKey === 'kimi-k2'), false);
  // Invalid overrides are rejected.
  assert.throws(() => pricingStore.setOverride({ model: 'gemini-4-neon', input: -1, output: 10 }), /有效数字/);
  assert.throws(() => pricingStore.setOverride({ model: '', input: 1, output: 2 }), /模型名称无效/);
  // Stale pricing.json external rows are ignored in favor of updated baseline, and refresh() preserves overrides cleanly.
  const staleDir = path.join(dir, 'stale-pricing');
  fs.mkdirSync(staleDir, { recursive: true });
  fs.writeFileSync(path.join(staleDir, 'pricing.json'), JSON.stringify({
    rates: [
      { model: 'gemini-4-neon', input: 3, cache: 0.15, output: 15 },
      { model: 'gpt-6-sol', input: 2, cache: 0.1, output: 10, external: true },
    ],
    checkedAt: '2026-12-01',
    status: 'live',
  }));
  const mockMd = '## Gemini 4 Neon {% id="gemini-4-neon" %}\n{% tab title="Standard" %}\n* Input price\n$3.00\n---\n* Output price\n$15.00\n---\n* Context caching price\n$0.15\n---\n{% /tab %}\n';
  const staleStore = createPricingStore(staleDir, {
    fetcher: async url => ({ ok: url.includes('aistudio'), status: 200, text: async () => mockMd }),
  });
  assert.equal(staleStore.get().rates.find(r => r.model === 'gpt-6-sol').cache, 0.2, 'stale external rate in pricing.json must be superseded by latest baseline');
  staleStore.setOverride({ model: 'gemini-4-neon', input: 9, output: 90, cache: 0.9 });
  const refreshed = await staleStore.refresh();
  assert.equal(refreshed.rates.find(r => r.model === 'gemini-4-neon').input, 9, 'refresh() must preserve user overrides');
  const savedOfficial = JSON.parse(fs.readFileSync(path.join(staleDir, 'pricing.json'), 'utf8'));
  assert.equal(savedOfficial.rates.find(r => r.model === 'gemini-4-neon').input, 3, 'pricing.json must keep clean official rate without custom override');
  assert.equal(savedOfficial.rates.some(r => r.external), false, 'pricing.json must not persist stale external baseline rows');
  staleStore.resetOverride({ model: 'gemini-4-neon' });
  assert.equal(staleStore.get().rates.find(r => r.model === 'gemini-4-neon').input, 3);
  pricingStore.resetOverride({ all: true });
  assert.equal(pricingStore.get().rates.some(r => r.custom), false);

  const weekly = resolveWeeklyQuotaWindow({ now, account: mockAccount, fetchedAtMs: now });
  const catalog = [
    { label: 'Gemini 4 Neon (High)', modelId: 'gemini-4-neon-high' },
    { label: 'gpt-6.2-sol · ChatGPT 订阅 (High)', modelId: 'agy-ext-593d3f904c2b-high' },
  ];
  const summary = summarizeRequests(reqs, weekly, catalog);
  assert.equal(summary.requests.length, 3, 'all external GPT requests must appear in weeklyQuota overview');
  assert.equal(summary.models.some(m => m.id.startsWith('agy-ext-')), false, 'catalog must not emit phantom agy-ext-* ids');
  const gptRow = summary.models.find(m => m.id === 'gpt-6.2-sol · ChatGPT 订阅');
  assert.ok(gptRow && gptRow.requests === 1 && gptRow.cost > 0);

  // Even if ALL Google quota pools are unstarted (100%), external requests within 7 days still appear
  // and distribute across chart buckets rather than collapsing into bucket 0.
  const allUnstarted = resolveWeeklyQuotaWindow({
    now,
    fetchedAtMs: now,
    account: {
      groups: [
        { displayName: 'Gemini', buckets: [{ bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 1, description: '', resetTimeMs: null }] },
        { displayName: 'Claude and GPT', buckets: [{ bucketId: 'claude-gpt-weekly', window: 'weekly', remainingFraction: 1, description: '', resetTimeMs: null }] },
      ],
    },
  });
  assert.equal(allUnstarted.match(reqs[0]), false, 'untouched official Gemini stays excluded when unstarted');
  const remoteGemini = { ...reqs[0], deviceId: 'ssh', isSshPeer: true, timestampMs: now - 86400000 };
  assert.equal(allUnstarted.match(remoteGemini), true, 'an untouched local quota cannot exclude remote Google usage');
  assert.equal(allUnstarted.match({ ...remoteGemini, timestampMs: now - 8 * 86400000 }), false);
  const panels = fs.readFileSync(path.join(bundledDir, 'lib', 'native-panels.js'), 'utf8');
  const eventDefault = panels.slice(panels.indexOf('const hasActiveRows=Boolean(activeEmail&&raw.some'),
    panels.indexOf('const [userPickedAccount,setUserPickedAccount]=R.useState(()=>hasInitAccount)'));
  const initialAccount = (raw, initialFilter) => vm.runInNewContext(eventDefault + '\naccountFilter', {
    raw, initialFilter, isRemoteSsh: false, activeEmail: 'local@example.com', showAccountFilter: true,
    R: { useState: init => [init()] },
  });
  const localRows = [{ accountEmail: 'local@example.com' }];
  assert.equal(initialAccount(localRows), 'local@example.com');
  assert.equal(initialAccount([...localRows, remoteGemini]), 'all');
  assert.equal(initialAccount([...localRows, remoteGemini], { account: 'local@example.com' }), 'local@example.com');
  const sourceLogic = panels.slice(panels.indexOf('const sshOnly=effectiveDeviceFilter'), panels.indexOf('const setLabSourceFilter='));
  const sourceFor = (device, viewState = {}) => vm.runInNewContext(sourceLogic + '\neffectiveLabSourceFilter', {
    effectiveDeviceFilter: device, preset: 'weeklyQuota', viewState, showLabSourceFilter: true,
    labSourceItems: [['google'], ['chatgpt'], ['all']],
  });
  assert.equal(sourceFor('all'), 'google');
  assert.equal(sourceFor('ssh'), 'all');
  assert.equal(sourceFor('ssh', { userPickedLabSource: true, labSourceFilter: 'chatgpt' }), 'chatgpt');
  assert.equal(allUnstarted.match(reqs[1]), true, 'external model still matches within rolling 7-day window');
  const unstartedSummary = summarizeRequests([
    { ...reqs[1], id: 'u1', timestampMs: now - 5 * 86400000 },
    { ...reqs[1], id: 'u2', timestampMs: now - 1 * 86400000 },
  ], allUnstarted, []);
  const nonZeroBuckets = unstartedSummary.points.map((p, i) => (p.requests > 0 ? i : -1)).filter(i => i >= 0);
  assert.equal(nonZeroBuckets.length, 2, 'external requests in unstarted weeklyQuota must spread across 7-day buckets');

  // 3. Google quota tracker must not count external GPT tokens toward Google Claude/GPT bucket estimates.
  const tracker = createQuotaTracker(path.join(dir, 'quota-dir'));
  const observed = tracker.observe(
    [{ displayName: 'Claude and GPT', buckets: [{ bucketId: 'claude-gpt-weekly', window: 'weekly', remainingFraction: 0.9, resetTimeMs: now + 5 * 86400000 }] }],
    [reqs[1]],
    rates,
    now,
    'user@example.com',
  );
  assert.equal(observed.estimates[0].observedRequests, 0, 'external GPT requests must not pollute Google Claude/GPT quota estimate');

  // 4. Short names (including Ultra Fast), multi-provider disambiguation, and same-provider Planner+Executor compactness.
  assert.equal(shortModelName('gpt-6.2-sol · ChatGPT 订阅 (High)'), 'gpt-6.2-sol');
  assert.equal(shortModelName('gpt-6.2-sol · ChatGPT 订阅 Fast (High)'), 'gpt-6.2-sol Fast');
  assert.equal(shortModelName('gpt-6.2-sol · ChatGPT 订阅 Ultra Fast (High)'), 'gpt-6.2-sol Ultra Fast');
  assert.equal(shortSubagentModel('gpt-6.2-sol · ChatGPT 订阅 (High)'), 'GPT-6.2-SOL');
  assert.equal(shortSubagentModel('gpt-6.2-sol · ChatGPT 订阅 Ultra Fast (High)'), 'GPT-6.2-SOL ULTRA FAST');
  const ctxSingle = modelContexts([
    { modelName: 'Gemini 4 Neon (High)', role: 'planner', providerInputTokens: 100000, context: { maxTokens: 512000 }, stepIndices: [1] },
    { modelName: 'gpt-6.2-sol · ChatGPT 订阅 (High)', role: 'execution', providerInputTokens: 80000, context: { maxTokens: 512000 }, stepIndices: [2] },
  ]);
  assert.equal(ctxSingle.models[1].shortName, 'gpt-6.2-sol');
  const ctxSameProviderRoles = modelContexts([
    { modelName: 'gpt-6.2-sol · ChatGPT 订阅 (High)', role: 'planner', providerInputTokens: 100000, context: { maxTokens: 512000 }, stepIndices: [1] },
    { modelName: 'gpt-6.2-sol · ChatGPT 订阅 (Medium)', role: 'execution', providerInputTokens: 80000, context: { maxTokens: 512000 }, stepIndices: [2] },
  ]);
  assert.equal(ctxSameProviderRoles.models[0].shortName, 'gpt-6.2-sol');
  assert.equal(ctxSameProviderRoles.models[1].shortName, 'gpt-6.2-sol');
  const ctxMultiProvider = modelContexts([
    { modelName: 'gpt-6.2-sol · ChatGPT 订阅 (High)', role: 'execution', providerInputTokens: 80000, context: { maxTokens: 512000 }, stepIndices: [1] },
    { modelName: 'gpt-6.2-sol · api.openai.com (Low)', role: 'execution', providerInputTokens: 60000, context: { maxTokens: 512000 }, stepIndices: [2] },
  ]);
  assert.equal(ctxMultiProvider.models.length, 2);
  assert.equal(ctxMultiProvider.models[0].shortName, 'gpt-6.2-sol · ChatGPT 订阅');
  assert.equal(ctxMultiProvider.models[1].shortName, 'gpt-6.2-sol · api.openai.com');

  // 5. analytics.mjs cache writes into Lab userData/powertools and ignores external ANTIGRAVITY_CLI_DATA_DIR.
  const userData = path.join(dir, 'lab-ud');
  const appDataDir = path.join(userData, 'gemini', 'agy-lab');
  const ptDataDir = path.join(userData, 'powertools');
  const externalCliDir = path.join(dir, 'external-cli');
  fs.mkdirSync(path.join(appDataDir, 'conversations'), { recursive: true });
  fs.mkdirSync(ptDataDir, { recursive: true });
  fs.mkdirSync(path.join(externalCliDir, 'conversations'), { recursive: true });
  const prevPaths = globalThis.__agyLabPowertoolsPaths;
  const prevCliEnv = process.env.ANTIGRAVITY_CLI_DATA_DIR;
  globalThis.__agyLabPowertoolsPaths = { userDataDir: userData, appDataDir, dataDir: ptDataDir };
  process.env.ANTIGRAVITY_CLI_DATA_DIR = externalCliDir;
  t.after(() => {
    if (prevPaths === undefined) delete globalThis.__agyLabPowertoolsPaths;
    else globalThis.__agyLabPowertoolsPaths = prevPaths;
    if (prevCliEnv === undefined) delete process.env.ANTIGRAVITY_CLI_DATA_DIR;
    else process.env.ANTIGRAVITY_CLI_DATA_DIR = prevCliEnv;
  });
  usageDashboard(appDataDir, { force: true });
  assert.equal(fs.existsSync(path.join(appDataDir, 'plugin_data', 'agy-powertools')), false, 'analytics must not write into pruned plugin_data/');
  assert.equal(fs.existsSync(path.join(externalCliDir, 'plugin_data')), false, 'analytics must not scan or write external ANTIGRAVITY_CLI_DATA_DIR');

  // 6. resolveSystemLocale skips Linux C.UTF-8 / POSIX and falls back to app.getLocale().
  const { resolveSystemLocale } = require('../lab/powertools.cjs');
  assert.equal(resolveSystemLocale({ getPreferredSystemLanguages: () => ['C.UTF-8', 'C'], getLocale: () => 'zh-CN' }), 'zh-CN');
  assert.equal(resolveSystemLocale({ getPreferredSystemLanguages: () => ['zh-Hans-CN', 'en-CN'], getLocale: () => 'en-US' }), 'zh-Hans-CN');
});
