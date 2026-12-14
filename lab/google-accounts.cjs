'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { credentialOf, readLogin, labSlot } = require('./google-credential-slot.cjs');
const restarter = require('./ls-restart.cjs');
const { exchangeGoogleRefreshToken, isConfigured } = require('./google-oauth.cjs');
const { ACCESS_REJECTED, verifyRenewedGoogleProfile } = require('./google-backup.cjs');

const REFRESH_MARGIN = 5 * 60 * 1000;
const AUTO_REFRESH_MARGIN = 10 * 60 * 1000;
const AUTO_REFRESH_COOLDOWN = 15 * 60 * 1000;
const NATIVE_VERIFICATION_MAX_AGE = 45 * 60 * 1000;

function withoutWriterId(slot, value) {
  const profile = JSON.parse(slot.payloadOf(value));
  if (!Object.hasOwn(profile, 'writer_id')) return value;
  // A stopped language server's writer marker does not belong to the next process.
  delete profile.writer_id;
  return slot.valueFromPayload(JSON.stringify(profile));
}
const emailOf = (slot, value) => credentialOf(slot, value).email;
const sameEmail = (left, right) => left?.toLowerCase() === right?.toLowerCase();
function needsRefresh(credential, margin = REFRESH_MARGIN) {
  if (!credential.hasAccess) return true;
  if (!credential.expiry) return false;
  const expiresAt = Date.parse(credential.expiry);
  return !Number.isFinite(expiresAt) || expiresAt <= Date.now() + margin;
}

function needsSavedRenewal(row, credential, margin, renewUndated = false) {
  if (row.pendingRefreshToken) return true;
  // Native verification establishes that this login works; it does not change the access token's expiry.
  const age = Date.now() - row.nativeVerifiedAt;
  if (age >= 0 && age < NATIVE_VERIFICATION_MAX_AGE) return false;
  return (renewUndated && !credential.expiry) || needsRefresh(credential, margin);
}

function createGoogleAccounts({ storageFile, encryption, slot, restartWith, refresh,
  verifyAccess = verifyRenewedGoogleProfile, verifyBeforeSwitch = false }) {
  let mutating = false;
  let queue = Promise.resolve();
  let renewalRound;
  let emptyStore = false;
  const renewals = new Map();
  const renewalFailures = new Map();
  const renewalEvents = new EventEmitter();
  function serialize(action) {
    const task = queue.then(action);
    queue = task.then(() => undefined, () => undefined);
    return task;
  }
  function storageReady() {
    if (!encryption.isAvailable()) throw new Error('系统密钥存储不可用。');
  }
  function readStore() {
    storageReady();
    try {
      const envelope = JSON.parse(fs.readFileSync(storageFile, 'utf8'));
      if (envelope.version !== 1 || typeof envelope.encrypted !== 'string') throw new Error();
      const data = JSON.parse(encryption.decrypt(Buffer.from(envelope.encrypted, 'base64')));
      if (!Array.isArray(data.accounts) || data.accounts.some(row => !row || !sameEmail(emailOf(slot, row.value), row.email)) ||
          new Set(data.accounts.map(row => row.email)).size !== data.accounts.length) throw new Error();
      emptyStore = !data.accounts.length;
      return data;
    } catch (error) {
      if (error.code === 'ENOENT') return { accounts: [] };
      throw new Error('无法读取已保存的 Google 账号，原文件未更改。');
    }
  }
  function writeStore(data) {
    storageReady();
    fs.mkdirSync(path.dirname(storageFile), { recursive: true, mode: 0o700 });
    const temp = `${storageFile}.${crypto.randomUUID()}.tmp`;
    try {
      const encrypted = Buffer.from(encryption.encrypt(JSON.stringify(data))).toString('base64');
      fs.writeFileSync(temp, JSON.stringify({ version: 1, encrypted }), { flag: 'wx', mode: 0o600 });
      fs.renameSync(temp, storageFile);
      emptyStore = !data.accounts.length;
    } finally { fs.rmSync(temp, { force: true }); }
  }
  function saveCredential(data, value, invalidateVerification = false) {
    const { email, refreshToken } = credentialOf(slot, value);
    const matching = data.accounts.filter(row => credentialOf(slot, row.value).refreshToken === refreshToken);
    const saved = data.accounts.find(row => row.email === email)
      ?? data.accounts.find(row => row.email.toLowerCase() === email.toLowerCase()) ?? matching[0];
    const duplicates = new Set(matching.filter(row => row !== saved));
    const supersedesPending = saved?.pendingRefreshToken && credentialOf(slot, saved.value).refreshToken !== refreshToken;
    const changed = !saved || saved.value !== value || saved.email !== email;
    if (changed || duplicates.size || supersedesPending || (invalidateVerification && saved.nativeVerifiedAt !== undefined)) {
      if (saved) {
        Object.assign(saved, { email, value });
        if (changed || invalidateVerification) delete saved.nativeVerifiedAt;
        if (supersedesPending) delete saved.pendingRefreshToken;
      } else data.accounts.push({ email, value });
      if (duplicates.size) data.accounts = data.accounts.filter(row => !duplicates.has(row));
      writeStore(data);
    }
  }
  async function sync(options) {
    const data = readStore();
    const login = await readLogin(slot, options);
    if (!login) return { data };
    if (login.identityMissing) return { data, identityMissing: true };
    const { value, email: current, hasAccess } = login;
    if (!hasAccess) {
      // A refresh-only value identifies the selected account only if this exact login was verified.
      const now = Date.now();
      const selected = data.accounts.some(row => row.value === value &&
        Number.isFinite(row.nativeVerifiedAt) && row.nativeVerifiedAt <= now && !row.pendingRefreshToken);
      return selected ? { data, current, slotEmail: current } : { data, slotEmail: current };
    }
    saveCredential(data, value);
    return { data, current, slotEmail: current };
  }
  async function listNow() {
    if (slot.isAvailable && !await slot.isAvailable()) return { supported: false, accounts: [] };
    const { data, current, identityMissing } = await sync({ allowMissingIdentity: true });
    return { supported: true, ...(identityMissing && { identityMissing }), accounts: data.accounts.map(row => {
      const credential = credentialOf(slot, row.value);
      if (sameEmail(row.email, current)) return { email: row.email, current: true };
      const refreshing = matchesRenewal(row, renewals.get(row.email.toLowerCase()));
      const failure = failureFor(row);
      return { email: row.email, current: false,
        ...(needsSavedRenewal(row, credential, REFRESH_MARGIN, true) && { needsRefresh: true }),
        ...(refreshing && { refreshing: true }),
        ...(!refreshing && failure && { refreshError: failure.message }),
      };
    }) };
  }
  function list() {
    return serialize(listNow);
  }
  async function requireAvailableSlot() {
    if (slot.isAvailable && !await slot.isAvailable()) {
      throw new Error('系统密钥环（Secret Service）或 Python 的 libsecret 绑定不可用，暂不支持切换 Google 账号。');
    }
  }
  async function withMutation(action) {
    if (mutating) throw new Error('正在切换 Google 账号。');
    mutating = true;
    try {
      return await action();
    } finally { mutating = false; }
  }
  function mutation(action) {
    return withMutation(() => serialize(async () => {
      await requireAvailableSlot();
      return action();
    }));
  }
  async function refreshCredential(credential, refreshToken, onRotation) {
    if (typeof refresh !== 'function') throw new Error('此平台暂不支持续期 Google 账号。');
    const result = await refresh(refreshToken, { onRotation, savedProfile: credential.profile });
    const verifiedNativeSession = result.kind === 'verified-native-session';
    const value = slot.valueFromPayload(JSON.stringify(verifiedNativeSession ? result.profile : result));
    const next = credentialOf(slot, value);
    if (!sameEmail(next.email, credential.email)) {
      throw new Error('Google 返回的账号与已保存的账号不一致，未切换。');
    }
    if (!verifiedNativeSession && needsRefresh(next, 0)) throw new Error('Google 未返回可用的访问令牌，请重新登录。');
    return { value, verifiedNativeSession };
  }
  function matchesRenewal(row, job) {
    return Boolean(row && job && !job.removed && row.value === job.value &&
      row.pendingRefreshToken === job.pendingRefreshToken && row.nativeVerifiedAt === job.nativeVerifiedAt);
  }
  function failureFor(row) {
    const key = row.email.toLowerCase();
    const failure = renewalFailures.get(key);
    if (failure && !matchesRenewal(row, failure)) {
      renewalFailures.delete(key);
      return undefined;
    }
    return failure;
  }
  function onRenewalChange(listener) {
    renewalEvents.on('change', listener);
    return () => renewalEvents.off('change', listener);
  }
  function findTarget(data, email) {
    const target = data.accounts.find(row => sameEmail(row.email, email));
    if (!target) throw new Error('该 Google 账号已移除。');
    return target;
  }
  function isCurrentRenewal(job) {
    return !job.removed && renewals.get(job.email.toLowerCase()) === job;
  }
  function updateRenewal(job, update) {
    return serialize(async () => {
      if (!isCurrentRenewal(job)) return undefined;
      const login = await readLogin(slot, { allowMissingIdentity: true });
      if (login?.identityMissing) return undefined;
      if ((job.background || login?.hasAccess) && sameEmail(job.email, login?.email)) return undefined;
      const data = readStore();
      const row = data.accounts.find(account => sameEmail(account.email, job.email));
      if (row) return update(data, row);
      return undefined;
    });
  }
  function saveRotation(job, token) {
    job.rotatedToken = token;
    return updateRenewal(job, (data, row) => {
      const matching = matchesRenewal(row, job);
      // A reimport can replace the access token while still relying on the token Google just rotated.
      const savedToken = row.pendingRefreshToken || credentialOf(slot, row.value).refreshToken;
      if (savedToken !== job.refreshToken) return;
      row.pendingRefreshToken = token;
      delete row.nativeVerifiedAt;
      writeStore(data);
      if (matching) {
        job.pendingRefreshToken = token;
        delete job.nativeVerifiedAt;
      }
    });
  }
  async function runRenewal(job, credential) {
    const { value, verifiedNativeSession } = await refreshCredential(
      credential, job.refreshToken, token => saveRotation(job, token));
    return updateRenewal(job, (data, row) => {
      if (!matchesRenewal(row, job)) return undefined;
      row.value = value;
      row.email = emailOf(slot, value);
      delete row.pendingRefreshToken;
      if (verifiedNativeSession) row.nativeVerifiedAt = Date.now();
      else delete row.nativeVerifiedAt;
      writeStore(data);
      renewalFailures.delete(job.email.toLowerCase());
      return value;
    });
  }
  function startRenewal(row, credential, background = false) {
    const key = row.email.toLowerCase();
    const job = { ...row, background, refreshToken: row.pendingRefreshToken || credential.refreshToken };
    renewals.set(key, job);
    job.result = runRenewal(job, credential).catch(error => {
      const reauth = error.code === 'GOOGLE_REAUTH_REQUIRED';
      if (isCurrentRenewal(job) && (background || reauth)) {
        renewalFailures.set(key, { value: job.value, pendingRefreshToken: job.pendingRefreshToken,
          nativeVerifiedAt: job.nativeVerifiedAt,
          retryAt: reauth ? Infinity : Date.now() + AUTO_REFRESH_COOLDOWN,
          message: error.renewalHint || (reauth ? '请重新登录这个 Google 账号。' : '自动续期未成功，点「切换」可重试。'),
        });
      }
      throw error;
    }).finally(() => {
      if (renewals.get(key) !== job) return;
      renewals.delete(key);
      renewalEvents.emit('change');
    });
    renewalEvents.emit('change');
    return job;
  }
  async function switchAccount(value, verifiedAccessExpiresAt) {
    await restartWith(async () => {
      // The outgoing account may renew its credentials while Google handles this request.
      await sync();
      if (verifiedAccessExpiresAt !== undefined && verifiedAccessExpiresAt <= Date.now()) {
        throw new Error('已保存的 Google 登录已过期，请重试续期。');
      }
      await slot.write(withoutWriterId(slot, value));
    });
    return listNow();
  }
  function unchangedAccess(job) {
    const row = readStore().accounts.find(account => sameEmail(account.email, job.email));
    if (!matchesRenewal(row, job) || row.pendingRefreshToken || job.rotatedToken) return undefined;
    const credential = credentialOf(slot, row.value);
    if (credential.hasAccess && Date.parse(credential.expiry) > Date.now()) return credential;
    return undefined;
  }
  async function switchAfterTemporaryFailure(job, error) {
    if (error.retryableRenewal !== true) throw error;
    const candidate = await serialize(() => unchangedAccess(job));
    if (!candidate) throw error;
    const verified = await verifyAccess(candidate.profile, job.email, { signal: AbortSignal.timeout(5000) });
    const expiresAt = Math.min(Date.parse(candidate.expiry), Date.parse(verified.token.expiry));
    return serialize(async () => {
      // The user may have signed in to this account in the main window during the renewal.
      const { current } = await sync();
      if (sameEmail(current, job.email)) return listNow();
      if (!unchangedAccess(job) || !(expiresAt > Date.now())) throw error;
      return switchAccount(job.value, expiresAt);
    });
  }
  async function prepareSwitch(email, renewed, previous, { forceRenewValue, verifiedValue, verifiedExpiresAt }) {
    const { data, current } = await sync();
    const target = findTarget(data, email);
    if (sameEmail(current, email)) return { result: await listNow() };
    const credential = credentialOf(slot, target.value);
    const active = renewals.get(target.email.toLowerCase());
    const token = target.pendingRefreshToken || credential.refreshToken;
    if (matchesRenewal(target, active)) return { job: active };
    if (active && (token === active.refreshToken || token === active.rotatedToken)) return { previous: active };

    // Removing and reimporting the same authorization still cannot consume a refresh token twice.
    if (previous?.removed && previous.rotatedToken && token === previous.refreshToken) {
      target.pendingRefreshToken = previous.rotatedToken;
      delete target.nativeVerifiedAt;
      writeStore(data);
    }
    const forceRenew = target.value === forceRenewValue && target.value !== renewed;
    const needsRenewal = needsSavedRenewal(target, credential, REFRESH_MARGIN, true);
    if (forceRenew || (needsRenewal && (target.pendingRefreshToken || target.value !== renewed))) {
      return { job: startRenewal(target, credential) };
    }
    const verified = target.value === verifiedValue;
    if (verifyBeforeSwitch && target.value !== renewed && !verified && !Number.isFinite(target.nativeVerifiedAt)) {
      return { verify: { email: target.email, value: target.value, credential } };
    }
    return { result: await switchAccount(target.value, verified ? verifiedExpiresAt : undefined) };
  }
  async function verifySwitchCandidate({ email, value, credential }) {
    try {
      const verified = await verifyAccess(credential.profile, email, { signal: AbortSignal.timeout(5000) });
      const verifiedExpiry = Date.parse(verified.token.expiry);
      const savedExpiry = Date.parse(credential.expiry);
      const expiresAt = Number.isFinite(savedExpiry) ? Math.min(savedExpiry, verifiedExpiry) : verifiedExpiry;
      if (expiresAt > Date.now() + REFRESH_MARGIN) return { verifiedValue: value, verifiedExpiresAt: expiresAt };
    } catch (error) {
      if (error.code !== ACCESS_REJECTED || typeof refresh !== 'function') throw error;
    }
    return { forceRenewValue: value };
  }
  async function switchTo(email) {
    return withMutation(async () => {
      await serialize(requireAvailableSlot);
      let renewed;
      let previous;
      let verification = {};
      while (true) {
        const plan = await serialize(() => prepareSwitch(email, renewed, previous, verification));
        if (plan.result) return plan.result;
        if (plan.verify) {
          verification = await verifySwitchCandidate(plan.verify);
        } else if (plan.previous) {
          previous = plan.previous;
          try { await previous.result; } catch { /* Recheck the replacement before using it. */ }
        } else {
          try { renewed = await plan.job.result; }
          catch (error) { return switchAfterTemporaryFailure(plan.job, error); }
        }
      }
    });
  }
  async function nextBackgroundRenewal(attempted) {
    if (mutating || emptyStore || !fs.existsSync(storageFile)) return undefined;
    const { accounts } = readStore();
    const due = accounts.filter(row => {
      const key = row.email.toLowerCase();
      if (attempted.has(key) || renewals.has(key) || failureFor(row)?.retryAt > Date.now()) return false;
      const credential = credentialOf(slot, row.value);
      return needsSavedRenewal(row, credential, AUTO_REFRESH_MARGIN, true);
    });
    if (!due.length) return undefined;
    if (slot.isAvailable && !await slot.isAvailable()) return undefined;
    const login = await readLogin(slot, { allowMissingIdentity: true });
    if (login?.identityMissing) return undefined;
    const target = due.find(row => !sameEmail(login?.email, row.email));
    return target && startRenewal(target, credentialOf(slot, target.value), true);
  }
  async function runRenewalRound() {
    const attempted = new Set();
    while (true) {
      const job = await serialize(() => nextBackgroundRenewal(attempted));
      if (!job) return;
      attempted.add(job.email.toLowerCase());
      try { await job.result; } catch { /* Failure is reported on the account row. */ }
    }
  }
  function renewSavedAccounts() {
    if (typeof refresh !== 'function') return Promise.resolve();
    renewalRound ??= runRenewalRound().finally(() => { renewalRound = undefined; });
    return renewalRound;
  }
  async function prepareAdd() {
    return mutation(async () => {
      const { slotEmail } = await sync();
      if (slotEmail !== undefined) {
        await restartWith(async () => {
          // Keep credentials the language server renewed just before it stopped.
          await sync();
          await slot.remove();
        });
      }
      return listNow();
    });
  }
  async function restore(profile) {
    return mutation(async () => {
      const value = slot.valueFromPayload(JSON.stringify(profile));
      const { email, refreshToken, hasAccess } = credentialOf(slot, value);
      if (!hasAccess) throw new Error('该账号缺少访问令牌，请重新登录。');
      const { data, current } = await sync();
      // Google verifies the access token. A backup cannot reassign a known refresh token.
      if (data.accounts.some(row => {
        const saved = credentialOf(slot, row.value);
        return saved.hasAccess && row.email.toLowerCase() !== email.toLowerCase() && saved.refreshToken === refreshToken;
      })) throw new Error('备份中的刷新令牌属于另一个已保存的账号。');
      if (current?.toLowerCase() === email.toLowerCase()) return { email: current, current: true };
      saveCredential(data, value, true);
      return { email, current: false };
    });
  }
  async function remove(email) {
    return mutation(async () => {
      const { data, slotEmail } = await sync();
      if (!data.accounts.some(row => sameEmail(row.email, email))) throw new Error('该 Google 账号已移除。');
      if (sameEmail(slotEmail, email)) await restartWith(async () => {
        const login = await readLogin(slot);
        if (login && !sameEmail(login.email, email)) throw new Error('当前 Google 账号已变化，请确认后再移除。');
        await slot.remove();
      });
      data.accounts = data.accounts.filter(row => !sameEmail(row.email, email));
      writeStore(data);
      const key = email.toLowerCase();
      const job = renewals.get(key);
      if (job) job.removed = true;
      renewalFailures.delete(key);
      return listNow();
    });
  }
  return { list, switchTo, prepareAdd, restore, remove, renewSavedAccounts, onRenewalChange };
}

let singleton;
function refreshStoredAccount(token, options) {
  return isConfigured()
    ? exchangeGoogleRefreshToken(token, options)
    : require('./google-native-refresh.cjs').refreshWithLanguageServer(token, options);
}

function defaults() {
  if (!singleton) {
    const slot = labSlot();
    if (!slot) {
      const unsupported = async () => { throw new Error('此平台暂不支持切换 Google 账号。'); };
      singleton = { list: async () => ({ supported: false, accounts: [] }),
        switchTo: unsupported, prepareAdd: unsupported, restore: unsupported, remove: unsupported,
        renewSavedAccounts: async () => {}, onRenewalChange: () => () => {} };
    } else {
      const { app, safeStorage } = require('electron');
      singleton = createGoogleAccounts({ storageFile: path.join(app.getPath('userData'), 'google-accounts.json'), slot,
        encryption: { isAvailable: () => safeStorage.isEncryptionAvailable(), encrypt: s => safeStorage.encryptString(s),
          decrypt: b => safeStorage.decryptString(b) }, restartWith: restarter.restartWith,
        refresh: refreshStoredAccount, verifyBeforeSwitch: true });
    }
  }
  return singleton;
}
module.exports = { createGoogleAccounts, onRenewalChange: listener => defaults().onRenewalChange(listener),
  ...Object.fromEntries(['list', 'switchTo', 'prepareAdd', 'restore', 'remove', 'renewSavedAccounts'].map(key => [key, (...args) => {
    if (process.platform === 'win32' && require('./wsl.cjs').isActive()) {
      if (key === 'list') return Promise.resolve({ supported: false, accounts: [] });
      if (key === 'renewSavedAccounts') return Promise.resolve();
      return Promise.reject(new Error('WSL 工作区暂不支持切换 Google 账号。'));
    }
    return defaults()[key](...args);
  }])) };
