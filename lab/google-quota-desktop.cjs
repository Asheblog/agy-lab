'use strict';

// Desktop coordinator for AGY Lab's saved Google accounts' passive quota snapshots.
const path = require('node:path');
const { createGoogleQuotaCache } = require('./google-quota-cache.cjs');
const googleAccounts = require('./google-accounts.cjs');

let singleton;

function createDesktopGoogleQuota({
  cache,
  listGoogle = () => googleAccounts.list(),
} = {}) {
  const listeners = new Set();

  function emit(event) {
    for (const listener of [...listeners]) {
      try { listener(event); } catch { /* Listener errors stay isolated. */ }
    }
  }

  async function getSnapshot() {
    let result;
    try {
      result = await listGoogle();
    } catch {
      return { supported: false, accounts: [] };
    }
    if (!result?.supported) return { supported: false, accounts: [] };
    return {
      supported: true,
      ...(result.identityMissing && { identityMissing: true }),
      accounts: cache.mergeAccounts(result.accounts || [], undefined, { identityMissing: result.identityMissing }),
    };
  }

  async function listEmails() {
    const snapshot = await getSnapshot();
    return snapshot.accounts.map(item => String(item.email || '').trim().toLowerCase()).filter(Boolean);
  }

  function recordSnapshot(payload) {
    const saved = cache.recordSnapshot(payload);
    if (saved) emit();
    return saved;
  }

  function removeAccount(email) {
    cache.removeAccount(email);
    emit({ removedEmail: String(email || '').trim().toLowerCase() });
  }

  function notifyChanged() {
    emit();
  }

  function subscribe(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  return { getSnapshot, listEmails, recordSnapshot, removeAccount, notifyChanged, subscribe };
}

function defaults() {
  if (!singleton) {
    const { app } = require('electron');
    const userData = app.getPath('userData');
    singleton = createDesktopGoogleQuota({
      cache: createGoogleQuotaCache({
        file: path.join(userData, 'google-quota-cache.json'),
        legacySnapshotsFile: path.join(userData, 'powertools', 'quota-snapshots.json'),
      }),
    });
  }
  return singleton;
}

const METHODS = ['getSnapshot', 'listEmails', 'recordSnapshot', 'removeAccount', 'notifyChanged', 'subscribe'];

module.exports = {
  createDesktopGoogleQuota,
  ...Object.fromEntries(METHODS.map(key => [key, (...args) => defaults()[key](...args)])),
};
