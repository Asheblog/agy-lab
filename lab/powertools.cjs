'use strict';

// Optional Agy Powertools integration (MIT, WhiteBr1ck/agy-powertools). Mutually exclusive with
// the built-in Chinese UI (zh-runtime.js). Runs entirely inside AGY Lab's isolated userData
// profile using the in-process Electron bridge (no CDP port, no original keychain/config access).

const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { createElectronBridge } = require('./powertools-electron.cjs');
const { createSecretEncryption, createLazyLocalHtmlPreview } = require('./powertools-risky.cjs');
const { CHATGPT_USAGE_URL } = require('./chatgpt-quota.cjs');
const chatgptQuotaDesktop = require('./chatgpt-quota-desktop.cjs');
const googleQuotaDesktop = require('./google-quota-desktop.cjs');

const POWERTOOLS_DIR = path.join(__dirname, 'powertools');
const ZH_RUNTIME_FILE = path.join(__dirname, 'zh-runtime.js');

function readPrecomputedNames(filePath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (parsed?.format === 1 && Array.isArray(parsed.names) && parsed.names.length > 0) {
      return parsed.names;
    }
  } catch { /* fall back to isolated runtime discovery */ }
  return null;
}

function createDisabledAccountStubs() {
  const unsupported = () => {
    throw new Error('请在 AGY Lab「账号与模型连接」中管理 Google 账号');
  };
  return {
    accountsStore: {
      canRecordQuota: (_email, { multiAccountEnabled = false } = {}) => !multiAccountEnabled,
      count: () => 0,
      list: () => ({ accounts: [], activeId: '', vaultSupported: false, labManaged: true }),
      listAsync: async () => ({ accounts: [], activeId: '', vaultSupported: false, labManaged: true }),
      syncActive: () => ({ accounts: [], activeId: '', vaultSupported: false, canRecordQuota: true, labManaged: true }),
      syncActiveAsync: async () => ({ accounts: [], activeId: '', vaultSupported: false, canRecordQuota: true, labManaged: true }),
      prepareAdd: unsupported,
      completeAdd: unsupported,
      switchAccount: unsupported,
      renameAccount: unsupported,
      setDisabled: unsupported,
      reorderAccounts: unsupported,
      refreshCredentials: unsupported,
      refreshCredentialsAsync: unsupported,
      refreshLocalQuotas: unsupported,
      removeAccount: unsupported,
      pickAutoSwitch: () => ({ candidate: null, candidates: [], cooldownRemainingMs: 0 }),
    },
    sshHostAccountsStore: {
      canRecordQuota: () => false,
      list: async () => ({ accounts: [], activeId: '', vaultSupported: false, labManaged: true }),
      syncActive: async () => ({ accounts: [], activeId: '', vaultSupported: false, labManaged: true }),
      prepareAdd: unsupported,
      completeAdd: unsupported,
      switchAccount: unsupported,
      renameAccount: unsupported,
      setDisabled: unsupported,
      reorderAccounts: unsupported,
      refreshCredentials: unsupported,
      refreshLocalQuotas: unsupported,
      removeAccount: unsupported,
      pickAutoSwitch: async () => ({ candidate: null, candidates: [], cooldownRemainingMs: 0 }),
    },
    externalAgent: {
      listWorkers: async () => ({ ok: true, enabled: false, active: [], recent: [], workers: [], labManaged: true }),
      getWorkerStatus: () => ({ ok: true, enabled: false, active: [], recent: [], labManaged: true }),
      getSessionDetail: () => ({ ok: false, error: '已由 AGY Lab 原生功能替代', labManaged: true }),
      continueWorker: async () => ({ ok: false, error: '已由 AGY Lab 原生功能替代', labManaged: true }),
      abortWorker: () => ({ ok: false, labManaged: true }),
      clearRecentWorkers: () => ({ ok: true, cleared: 0 }),
      deleteSession: () => ({ ok: false, labManaged: true }),
    },
    launcherDisabled: {
      inspect: () => ({ supported: false, installed: false, labManaged: true }),
      create: () => ({ ok: false, supported: false, labManaged: true }),
      remove: () => ({ ok: false, supported: false, labManaged: true }),
      reveal: () => ({ ok: false, supported: false, labManaged: true }),
    },
  };
}

function buildIsolatedPaths(userDataDir) {
  const appDataDir = path.join(userDataDir, 'gemini', 'agy-lab');
  // Keep Powertools state outside gemini/agy-lab/plugin_data/: language_server
  // deletes directories under plugin_data/ for plugins not registered in config/plugins/.
  const dataDir = path.join(userDataDir, 'powertools');
  return { userDataDir, appDataDir, dataDir };
}

function resolveSystemLocale(app) {
  const candidates = [
    ...(Array.isArray(app.getPreferredSystemLanguages?.()) ? app.getPreferredSystemLanguages() : []),
    app.getLocale?.(),
  ];
  for (const raw of candidates) {
    const clean = String(raw || '').trim().split('.')[0].split('@')[0];
    if (!clean || /^(?:c|posix)$/i.test(clean)) continue;
    return String(raw).trim();
  }
  return '';
}

function createHostLogger(dataDir) {
  const logFile = path.join(dataDir, 'host.log');
  let lines = 0;
  try {
    fs.writeFileSync(logFile, '', { mode: 0o600 });
  } catch { /* best-effort */ }
  return message => {
    if (lines >= 200) return;
    lines += 1;
    try {
      fs.appendFileSync(logFile, `${new Date().toISOString()} ${String(message || '').trim()}\n`, { mode: 0o600 });
    } catch { /* best-effort */ }
  };
}

function enablePowertools(app, session, ipcMain, options = {}) {
  const powertoolsDir = options.powertoolsDir || POWERTOOLS_DIR;
  const hostEntry = path.join(powertoolsDir, 'lib', 'native-host.mjs');
  const parserEntry = path.join(powertoolsDir, 'lib', 'session-parser.mjs');
  const cacheEntry = path.join(powertoolsDir, 'lib', 'native-cache.mjs');
  const declaredFile = path.join(powertoolsDir, 'declared-names.json');
  const zhFile = options.zhFile ?? ZH_RUNTIME_FILE;

  if (!fs.existsSync(hostEntry)) return false;
  if (fs.existsSync(zhFile)) {
    console.error('[agy-lab] Powertools disabled: cannot coexist with Chinese UI (zh-runtime.js).');
    return false;
  }

  let stopHost = null;
  let sshUsage;
  let preview = null;
  let quitRequested = false;
  let checkInFlight = false;
  let checkPending = false;
  let triggerCheck = () => {};
  let logStatus = () => {};

  const bridge = createElectronBridge({
    app,
    session,
    ipcMain,
    onTargetActivity: () => triggerCheck(),
  });

  async function startHost() {
    if (quitRequested) return;
    const paths = buildIsolatedPaths(app.getPath('userData'));
    const systemLocale = resolveSystemLocale(app);
    fs.mkdirSync(paths.dataDir, { recursive: true, mode: 0o700 });
    logStatus = createHostLogger(paths.dataDir);
    logStatus(`starting powertools (locale=${systemLocale || 'default'})`);
    globalThis.__agyLabPowertoolsPaths = {
      ...paths, systemLocale, secretEncryption: createSecretEncryption(options.secretEncryption),
    };

    const [{ startNativeIntegration }, { parseSessionData }, { createNativeDeclarationCache }, previewModule] = await Promise.all([
      import(pathToFileURL(hostEntry).href),
      import(pathToFileURL(parserEntry).href),
      import(pathToFileURL(cacheEntry).href),
      import(pathToFileURL(path.join(powertoolsDir, 'lib', 'local-html-preview.mjs')).href),
    ]);
    if (quitRequested) return;
    preview = createLazyLocalHtmlPreview(previewModule.createLocalHtmlPreviewStore);

    const precomputed = readPrecomputedNames(declaredFile);
    const fallbackDiscover = createNativeDeclarationCache({
      directory: path.join(paths.dataDir, 'native-components'),
    });
    const discover = async (origin, discoverOpts = {}) => {
      if (precomputed && !discoverOpts.force && discoverOpts.cacheScope !== 'ssh') {
        return [...precomputed];
      }
      return fallbackDiscover(origin, discoverOpts);
    };

    const stubs = createDisabledAccountStubs();
    const isolatedEnv = {
      ...process.env,
      ANTIGRAVITY_USER_DATA_DIR: paths.userDataDir,
      ANTIGRAVITY_APP_DATA_DIR: paths.appDataDir,
    };
    delete isolatedEnv.ANTIGRAVITY_CLI_DATA_DIR;

    const labChatgptQuota = options.labChatgptQuota ?? (process.versions?.electron
      ? {
        readSnapshot: ({ force = false } = {}) => chatgptQuotaDesktop.getSnapshot({ force }),
        readAll: async ({ force = false } = {}) => ({
          chatgpt: await chatgptQuotaDesktop.getSnapshot({ force }),
          google: await googleQuotaDesktop.getSnapshot(),
        }),
        recordGoogle: payload => googleQuotaDesktop.recordSnapshot(payload),
        readGoogleEmails: () => googleQuotaDesktop.listEmails(),
        subscribe: listener => {
          const offChatgpt = chatgptQuotaDesktop.subscribe(({ snapshot }) => {
            listener({ labQuota: { chatgpt: snapshot } });
          });
          const offGoogle = googleQuotaDesktop.subscribe(event => {
            if (event?.removedEmail) listener({ removedGoogleEmail: event.removedEmail });
            void googleQuotaDesktop.getSnapshot().then(google => {
              listener({ labQuota: { chatgpt: chatgptQuotaDesktop.peekSnapshot(), google } });
            }).catch(() => {});
          });
          return () => { offChatgpt(); offGoogle(); };
        },
        openUsage: () => require('electron').shell.openExternal(CHATGPT_USAGE_URL),
      }
      : {
        read: async () => null,
        readAll: async () => ({ chatgpt: null, google: { supported: false, accounts: [] } }),
        recordGoogle: () => null,
        readGoogleEmails: async () => [],
        subscribe: () => () => {},
        openUsage: async () => {},
      });

    sshUsage = await require('./ssh-usage.cjs').startSshUsage(powertoolsDir, paths.dataDir, logStatus);
    if (quitRequested) {
      sshUsage.close();
      return;
    }
    const stop = startNativeIntegration({
      parseSessionData,
      dataDir: paths.dataDir,
      pluginDir: powertoolsDir,
      env: isolatedEnv,
      labMode: true,
      labChatgptQuota,
      settings: sshUsage.settings,
      labSshUsage: sshUsage,
      listTargets: () => bridge.listTargets(),
      connect: url => bridge.connect(url),
      discover,
      accountsStore: stubs.accountsStore,
      sshHostAccountsStore: stubs.sshHostAccountsStore,
      externalAgent: stubs.externalAgent,
      localHtmlPreview: preview.store,
      getSidecarOrigin: preview.getOrigin,
      ensureLocalHtmlPreview: preview.ensure,
      stopLocalHtmlPreview: preview.stop,
      macLauncher: stubs.launcherDisabled,
      windowsLauncher: stubs.launcherDisabled,
      scheduleRelaunch: () => ({ scheduled: false, reason: 'lab-managed' }),
      verifyRelaunch: async () => ({ scheduled: false, reason: 'lab-managed' }),
      installUpdate: async () => { throw new Error('请通过 AGY Lab 内置更新功能检查和安装更新'); },
      onStatus: message => logStatus(message),
    });
    stopHost = stop;
    const runCoalescedCheck = () => {
      if (quitRequested || !stopHost) return;
      if (checkInFlight) {
        checkPending = true;
        return;
      }
      checkInFlight = true;
      checkPending = false;
      Promise.resolve(stopHost.check?.()).catch(() => {}).finally(() => {
        checkInFlight = false;
        if (checkPending && !quitRequested && stopHost) {
          checkPending = false;
          runCoalescedCheck();
        }
      });
    };
    triggerCheck = runCoalescedCheck;
    if (quitRequested) {
      preview.stop();
      await stop().catch(() => {});
    } else {
      // Wait for initialPoll so a Hub window that became ready during ESM import attaches immediately.
      Promise.resolve(stop.ready).catch(() => {}).finally(() => {
        if (!quitRequested && stopHost === stop) triggerCheck();
      });
    }
  }

  const startWhenReady = () => {
    void startHost().catch(error => {
      sshUsage?.close();
      const msg = error?.message || String(error);
      logStatus(`failed to start: ${msg}`);
      console.error('[agy-lab] Powertools failed to start:', msg);
    });
  };
  if (app.isReady?.()) startWhenReady();
  else app.once('ready', startWhenReady);

  app.once('will-quit', () => {
    quitRequested = true;
    sshUsage?.close();
    preview?.stop();
    const stop = stopHost;
    stopHost = null;
    if (stop) void stop().catch(() => {});
    bridge.dispose();
  });

  return { bridge, ready: () => stopHost };
}

module.exports = {
  POWERTOOLS_DIR,
  buildIsolatedPaths,
  createDisabledAccountStubs,
  enablePowertools,
  readPrecomputedNames,
  resolveSystemLocale,
};
