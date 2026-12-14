'use strict';

// Passive per-account quota snapshot cache for AGY Lab's saved Google accounts (pure Node).
// Stores only non-sensitive quota metadata (email, plan name, groups/buckets, syncedAtMs);
// never stores tokens or initiates background Google API requests.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function normalizeEmail(value) {
  if (typeof value !== 'string') return '';
  const clean = value.trim().toLowerCase();
  return clean.includes('@') && clean.length <= 254 ? clean : '';
}

function normalizeBucket(bucket) {
  if (!bucket || typeof bucket !== 'object' || bucket.disabled === true) return null;
  const bucketId = typeof bucket.bucketId === 'string' ? bucket.bucketId.slice(0, 128) : '';
  const window = bucket.window === 'weekly' || /weekly/i.test(bucketId) ? 'weekly' : '5h';
  const rawFrac = bucket.remaining?.case === 'remainingFraction'
    ? bucket.remaining.value : bucket.remainingFraction;
  const remainingFraction = typeof rawFrac === 'number' && Number.isFinite(rawFrac)
    ? Math.max(0, Math.min(1, rawFrac)) : null;
  const resetTimeMs = typeof bucket.resetTimeMs === 'number' && Number.isFinite(bucket.resetTimeMs) && bucket.resetTimeMs > 0
    ? Math.floor(bucket.resetTimeMs) : null;
  if (remainingFraction === null && resetTimeMs === null) return null;
  return { bucketId, window, remainingFraction, resetTimeMs };
}

function normalizeGroups(groups) {
  if (!Array.isArray(groups)) return [];
  const out = [];
  for (const group of groups) {
    if (!group || typeof group !== 'object') continue;
    const displayName = typeof group.displayName === 'string' ? group.displayName.trim().slice(0, 120) : '';
    const buckets = (Array.isArray(group.buckets) ? group.buckets : []).map(normalizeBucket).filter(Boolean);
    if (!buckets.length) continue;
    out.push({ displayName: displayName || 'Models', buckets });
  }
  return out;
}

function projectGroups(groups, syncedAtMs, nowMs, isInactive) {
  return (Array.isArray(groups) ? groups : []).map(group => ({
    displayName: group.displayName,
    buckets: (Array.isArray(group.buckets) ? group.buckets : []).map(bucket => {
      const hasReset = Number.isFinite(bucket.resetTimeMs) && bucket.resetTimeMs > 0;
      const snapshotAfterReset = Number.isFinite(syncedAtMs) && hasReset && syncedAtMs >= bucket.resetTimeMs;
      const resetPassed = Boolean(hasReset && !snapshotAfterReset && nowMs >= bucket.resetTimeMs
        && bucket.remainingFraction != null && bucket.remainingFraction < 1);
      const isReset = isInactive && resetPassed;
      return {
        ...bucket,
        effectiveFraction: isReset ? 1 : bucket.remainingFraction,
        isReset,
        resetPassed,
      };
    }),
  }));
}

function createGoogleQuotaCache({ file, legacySnapshotsFile, now = Date.now } = {}) {
  function emptyState() {
    return { version: 1, accounts: {} };
  }

  function readState() {
    if (!file) return emptyState();
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed?.version !== 1 || !parsed.accounts || typeof parsed.accounts !== 'object') return emptyState();
      return parsed;
    } catch {
      return emptyState();
    }
  }

  function writeJson(target, value) {
    if (!target) return;
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    const temp = `${target}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temp, JSON.stringify(value) + '\n', { flag: 'wx', mode: 0o600 });
      fs.renameSync(temp, target);
    } finally {
      fs.rmSync(temp, { force: true });
    }
  }

  const writeState = state => writeJson(file, state);

  function readLegacyFile() {
    if (!legacySnapshotsFile) return {};
    try {
      const parsed = JSON.parse(fs.readFileSync(legacySnapshotsFile, 'utf8'));
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch (error) {
      if (error.code === 'ENOENT' || error instanceof SyntaxError) return {};
      throw error;
    }
  }

  function readLegacySnapshots() {
    const snapshots = new Map();
    for (const [rawKey, snapshot] of Object.entries(readLegacyFile())) {
      const key = normalizeEmail(snapshot?.email || rawKey);
      const observedAt = snapshot?.observedAt;
      if (!key || !Number.isFinite(observedAt) || observedAt <= (snapshots.get(key)?.observedAt ?? 0)) continue;
      const groups = normalizeGroups(snapshot.groups);
      if (groups.length) snapshots.set(key, { observedAt, groups });
    }
    return snapshots;
  }

  function removeLegacySnapshot(key) {
    const snapshots = readLegacyFile();
    const keys = Object.keys(snapshots).filter(rawKey => normalizeEmail(snapshots[rawKey]?.email || rawKey) === key);
    if (!keys.length) return;
    for (const rawKey of keys) delete snapshots[rawKey];
    writeJson(legacySnapshotsFile, snapshots);
  }

  function recordSnapshot({ email, planName = '', groups, syncedAtMs = now() } = {}) {
    const key = normalizeEmail(email);
    const normalized = normalizeGroups(groups);
    if (!key || !normalized.length) return null;
    const state = readState();
    const previous = state.accounts[key];
    const timestamp = Number.isFinite(syncedAtMs) ? Math.floor(syncedAtMs) : now();
    if (previous && timestamp < previous.syncedAtMs) return previous;
    const record = {
      email: String(email).trim(),
      planName: (typeof planName === 'string' && planName.trim().slice(0, 80)) || previous?.planName || '',
      groups: normalized,
      syncedAtMs: timestamp,
    };
    state.accounts[key] = record;
    writeState(state);
    return record;
  }

  function removeAccount(email) {
    const key = normalizeEmail(email);
    if (!key) return;
    const state = readState();
    if (Object.hasOwn(state.accounts, key)) {
      delete state.accounts[key];
      writeState(state);
    }
    removeLegacySnapshot(key);
  }

  function mergeAccounts(savedAccounts = [], nowMs = now(), { identityMissing = false } = {}) {
    const state = readState();
    let legacy;
    try { legacy = readLegacySnapshots(); } catch { legacy = new Map(); }
    let adoptedLegacy = false;
    const rows = (Array.isArray(savedAccounts) ? savedAccounts : []).map(item => {
      const key = normalizeEmail(item?.email);
      let cached = key ? state.accounts[key] : null;
      const snapshot = legacy.get(key);
      if (snapshot && snapshot.observedAt > (cached?.syncedAtMs ?? 0)) {
        cached = { email: item.email, planName: cached?.planName || '', groups: snapshot.groups, syncedAtMs: snapshot.observedAt };
        state.accounts[key] = cached;
        adoptedLegacy = true;
      }
      const current = Boolean(item?.current);
      return {
        email: item.email,
        current,
        ...(item.needsRefresh ? { needsRefresh: true } : {}),
        ...(item.refreshing ? { refreshing: true } : {}),
        ...(item.refreshError ? { refreshError: item.refreshError } : {}),
        planName: cached?.planName || '',
        syncedAtMs: cached?.syncedAtMs ?? null,
        groups: cached ? projectGroups(cached.groups, cached.syncedAtMs, nowMs, !current && !identityMissing) : [],
      };
    });
    if (adoptedLegacy) {
      try { writeState(state); } catch { /* The legacy file still supplies the snapshot if migration cannot persist. */ }
    }
    rows.sort((a, b) => Number(b.current) - Number(a.current));
    return rows;
  }

  return { recordSnapshot, removeAccount, mergeAccounts, readState };
}

module.exports = {
  createGoogleQuotaCache,
  normalizeGroups,
};
