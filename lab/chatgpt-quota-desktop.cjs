'use strict';

// Desktop coordinator for ChatGPT subscription quota: merges local SIWC stats with an
// optional read-only local Codex CLI bridge and notifies Connections UI & Powertools.
const path = require('node:path');
const { CHATGPT_USAGE_URL, QUOTA_STORAGE_UNREADABLE, createChatgptQuotaStore, normalizeEmail } = require('./chatgpt-quota.cjs');
const { createChatgptQuotaOAuth } = require('./chatgpt-quota-oauth.cjs');
const { createCodexQuotaBridge } = require('./codex-quota-bridge.cjs');
const siwcAccounts = require('./siwc-desktop.cjs');
const { childProxyEnvFor } = require('./proxy-desktop.cjs');

const CODEX_ORIGINS = ['https://chatgpt.com', 'https://auth.openai.com'];
const BRIDGE_CLEAR_STATUSES = new Set([
  'not_found', 'unauthenticated', 'no_limits', 'store_blocked', 'proxy_conflict', 'error',
]);

let singleton;

function accountStateKey(accounts) {
  return JSON.stringify(accounts.map(({ id, active, status, sharing, account }) =>
    [id, active, status, sharing, normalizeEmail(account?.email)]));
}

function matchingWhamSnapshot(account, oauthData) {
  const snap = oauthData?.snapshots?.[account.id];
  const auth = oauthData?.authStates?.[account.id];
  if (auth?.status !== 'connected') return null;
  const email = normalizeEmail(account.account?.email);
  const whamEmail = normalizeEmail(snap?.email || auth.email);
  return !whamEmail || email === whamEmail ? snap : null;
}

function createDesktopChatgptQuota({
  store,
  bridge,
  quotaOAuth = null,
  listAccounts = () => siwcAccounts.list(),
} = {}) {
  const listeners = new Set();
  let latestRefresh = 0;
  let revision = 0;
  let lastEmittedKey = '';

  function finishSnapshot(snapshot, { publish = false } = {}) {
    const key = publish ? JSON.stringify(snapshot) : '';
    const versioned = { ...snapshot, revision: ++revision };
    if (publish && key !== lastEmittedKey) {
      lastEmittedKey = key;
      for (const listener of [...listeners]) {
        try { listener({ overview: buildOverviewQuota(versioned), snapshot: versioned }); } catch { /* Listener errors stay isolated. */ }
      }
    }
    return versioned;
  }

  function invalidate({ clearBridge = false } = {}) {
    latestRefresh++;
    bridge.invalidate?.({ clear: clearBridge });
  }

  function safeAccounts() {
    try { return listAccounts(); } catch { return []; }
  }

  function storageFailure(accounts, oauthData, error) {
    if (error?.code !== QUOTA_STORAGE_UNREADABLE) throw error;
    const bridgeStatus = 'storage_error';
    return {
      bridgeEnabled: false,
      bridgeStatus,
      storageError: error.message,
      usageUrl: CHATGPT_USAGE_URL,
      accounts: store.summarizeAll(accounts, null, undefined, oauthData, { bridgeStatus, storageUnavailable: true }),
    };
  }

  function buildSnapshot(accounts, { snapshot, status }, bridgeEnabled, oauthData = null) {
    const bridgeStatus = bridgeEnabled ? status : 'disabled';
    const codexSnapshot = bridgeEnabled && status === 'ready' ? snapshot : null;
    let summaries;
    try {
      summaries = store.summarizeAll(accounts, codexSnapshot, undefined, oauthData, { bridgeStatus });
    } catch (error) {
      return storageFailure(accounts, oauthData, error);
    }
    return {
      bridgeEnabled,
      bridgeStatus,
      usageUrl: CHATGPT_USAGE_URL,
      accounts: summaries,
    };
  }

  function persistSnapshots(accounts, oauthData, result, bridgeEnabled) {
    if (typeof store.syncCachedQuotas !== 'function') return;
    const save = [];
    const clearAccountWham = [];
    const codex = bridgeEnabled && result?.status === 'ready' ? result.snapshot : null;
    const codexEmail = normalizeEmail(codex?.email);
    for (const account of accounts) {
      const whamSnap = matchingWhamSnapshot(account, oauthData);
      const whamStatus = oauthData?.authStates?.[account.id]?.status;
      if (whamStatus === 'reauth_required' || whamStatus === 'disconnected') {
        clearAccountWham.push(account.id);
      }
      if (account.status !== 'connected' || !account.sharing) continue;
      const email = normalizeEmail(account.account?.email);
      if (whamSnap?.fiveHour || whamSnap?.weekly) {
        save.push({ ...whamSnap, accountId: account.id, source: 'wham-oauth' });
      }
      if (codexEmail && codexEmail === email) {
        save.push({ ...codex, accountId: account.id, source: 'codex-bridge' });
      }
    }
    const clearAllCodex = bridgeEnabled && BRIDGE_CLEAR_STATUSES.has(result?.status);
    try {
      store.syncCachedQuotas({ save, clearAccountWham, clearAllCodex });
    } catch (error) {
      if (error?.code === QUOTA_STORAGE_UNREADABLE) return error;
      // Remote quota results can still be used if their cache could not be written.
    }
  }

  function buildOverviewQuota(snapshotData) {
    const active = snapshotData.accounts.find(item => item.active && item.status === 'connected' && item.sharing);
    if (!active) return null;
    return {
      revision: snapshotData.revision,
      accountId: active.accountId,
      email: active.email,
      source: active.source,
      planType: active.planType,
      planLabel: active.planLabel,
      fiveHour: active.fiveHour,
      weekly: active.weekly,
      observedAt: active.observedAt,
      limitHitAt: active.limitHitAt,
      limitRetryAt: active.limitRetryAt,
      codexAccountMismatch: active.codexAccountMismatch,
      quotaAuthStatus: active.quotaAuthStatus,
      localUsage: active.localUsage,
      bridgeEnabled: snapshotData.bridgeEnabled,
      bridgeStatus: snapshotData.bridgeStatus,
      ...(snapshotData.storageError && { storageError: snapshotData.storageError }),
      usageUrl: CHATGPT_USAGE_URL,
    };
  }

  async function readBridge(accounts, force, oauthData) {
    const { codexBridgeEnabled } = store.getSettings();
    const connected = accounts.filter(item => item.status === 'connected' && item.sharing);
    const needsBridge = connected.some(item => !store.hasFreshWhamSnapshot(matchingWhamSnapshot(item, oauthData)));
    if (!codexBridgeEnabled || !connected.length) {
      return { bridgeEnabled: codexBridgeEnabled, result: { snapshot: null, status: connected.length ? 'disabled' : 'idle' } };
    }
    if (!needsBridge) {
      return { bridgeEnabled: true, result: { snapshot: null, status: 'idle' } };
    }
    const result = await bridge.read({ force });
    return { bridgeEnabled: true, result };
  }

  function peekSnapshot({ publish = false, accounts = safeAccounts() } = {}) {
    const oauthData = quotaOAuth && accounts.length ? quotaOAuth.peekAll(accounts.map(item => item.id)) : null;
    try {
      const { codexBridgeEnabled } = store.getSettings();
      const peeked = codexBridgeEnabled ? bridge.peek() : { snapshot: null, status: 'disabled' };
      return finishSnapshot(buildSnapshot(accounts, peeked, codexBridgeEnabled, oauthData), { publish });
    } catch (error) {
      return finishSnapshot(storageFailure(accounts, oauthData, error), { publish });
    }
  }

  async function getSnapshot({ force = false } = {}) {
    const refresh = ++latestRefresh;
    const accounts = safeAccounts();
    const connectedIds = accounts.filter(item => item.status === 'connected' && item.sharing).map(item => item.id);
    const oauthData = quotaOAuth && connectedIds.length ? await quotaOAuth.fetchAll(connectedIds, { force }) : null;
    if (refresh !== latestRefresh) return peekSnapshot();
    let bridgeResult;
    try {
      bridgeResult = await readBridge(accounts, force, oauthData);
    } catch (error) {
      if (refresh !== latestRefresh) return peekSnapshot();
      return finishSnapshot(storageFailure(safeAccounts(), oauthData, error), { publish: true });
    }
    if (refresh !== latestRefresh) return peekSnapshot();
    // An account may change on disk before its asynchronous command can notify us.
    const current = safeAccounts();
    if (accountStateKey(current) !== accountStateKey(accounts)) return peekSnapshot({ accounts: current });
    const { bridgeEnabled, result } = bridgeResult;
    const storageError = persistSnapshots(current, oauthData, result, bridgeEnabled);
    const snapshot = storageError ? storageFailure(current, oauthData, storageError)
      : buildSnapshot(current, result, bridgeEnabled, oauthData);
    return finishSnapshot(snapshot, { publish: true });
  }

  async function getOverviewQuota(options) {
    return buildOverviewQuota(await getSnapshot(options));
  }

  async function setCodexBridgeEnabled(enabled) {
    try {
      store.setCodexBridgeEnabled(enabled);
    } catch (error) {
      if (error?.code === QUOTA_STORAGE_UNREADABLE) {
        invalidate({ clearBridge: true });
        finishSnapshot(storageFailure(safeAccounts(), null, error), { publish: true });
      }
      throw error;
    }
    invalidate({ clearBridge: !enabled });
    const current = peekSnapshot({ publish: true });
    return enabled ? getSnapshot({ force: true }) : current;
  }

  function clearWham(accountId) {
    try { store.syncCachedQuotas?.({ clearAccountWham: [accountId] }); } catch { /* Best-effort. */ }
  }

  async function authorizeQuota(accountId, options = {}) {
    if (!quotaOAuth) throw new Error('额度授权模块不可用。');
    const target = safeAccounts().find(item => item.id === accountId);
    if (!target) throw new Error('该 ChatGPT 账号已移除。');
    await quotaOAuth.authorize(accountId, {
      ...options,
      expectedEmail: target.account?.email || '',
      onAuthorized: () => {
        invalidate();
        clearWham(accountId);
        peekSnapshot({ publish: true });
      },
    });
    return getSnapshot();
  }

  async function disconnectQuota(accountId) {
    invalidate();
    quotaOAuth?.disconnect(accountId);
    clearWham(accountId);
    peekSnapshot({ publish: true });
    return getSnapshot();
  }

  function refreshInBackground(current) {
    const needsRefresh = current.accounts.some(account => account.status === 'connected' && account.sharing &&
      (current.bridgeEnabled || account.quotaAuthStatus === 'connected'));
    if (needsRefresh) void getSnapshot().catch(() => {});
  }

  function warmUp() {
    const current = peekSnapshot();
    refreshInBackground(current);
    return current;
  }

  function recordGeneration(event) {
    const accounts = safeAccounts();
    const account = accounts.find(item => event?.accountId ? item.id === event.accountId : item.active);
    if (!account) return;
    try {
      store.recordGeneration({ ...event, accountId: account.id });
    } catch (error) {
      invalidate({ clearBridge: true });
      finishSnapshot(storageFailure(accounts, null, error), { publish: true });
      return;
    }
    refreshInBackground(peekSnapshot({ publish: true, accounts }));
  }

  function removeAccount(accountId) {
    try {
      quotaOAuth?.disconnect(accountId);
      store.removeAccount(accountId);
    } finally {
      notifyChanged();
    }
  }

  function notifyChanged() {
    invalidate();
    refreshInBackground(peekSnapshot({ publish: true }));
  }

  function subscribe(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  return {
    getSnapshot,
    getOverviewQuota,
    peekSnapshot,
    warmUp,
    setCodexBridgeEnabled,
    authorizeQuota,
    disconnectQuota,
    recordGeneration,
    removeAccount,
    notifyChanged,
    subscribe,
  };
}

function defaults() {
  if (!singleton) {
    const { app, safeStorage } = require('electron');
    const userData = app.getPath('userData');
    singleton = createDesktopChatgptQuota({
      store: createChatgptQuotaStore({ file: path.join(userData, 'chatgpt-quota.json') }),
      quotaOAuth: createChatgptQuotaOAuth({
        storageFile: path.join(userData, 'chatgpt-quota-auth.json'),
        encryption: {
          isAvailable: () => safeStorage.isEncryptionAvailable(),
          encrypt: s => safeStorage.encryptString(s),
          decrypt: b => safeStorage.decryptString(b),
        },
      }),
      bridge: createCodexQuotaBridge({ getProxyEnv: () => childProxyEnvFor(CODEX_ORIGINS) }),
    });
  }
  return singleton;
}

const METHODS = [
  'getSnapshot', 'getOverviewQuota', 'peekSnapshot', 'warmUp', 'setCodexBridgeEnabled',
  'authorizeQuota', 'disconnectQuota', 'recordGeneration', 'removeAccount', 'notifyChanged', 'subscribe',
];

module.exports = {
  createDesktopChatgptQuota,
  ...Object.fromEntries(METHODS.map(key => [key, (...args) => defaults()[key](...args)])),
};
