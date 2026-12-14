'use strict';

const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { watchSshUsage } = require('./ssh-usage-collector.cjs');
const { usageId } = require('./ssh-usage-records.cjs');
const { openUsageStore, hasUsageStore } = require('./ssh-usage-store.cjs');
const { setMeterSource, refreshMeters } = require('./ssh-usage-display.cjs');

const LOCAL = { deviceId: 'local', deviceName: 'Lab', kind: 'local', isLocal: true };
const SSH = { deviceId: 'ssh', deviceName: 'SSH', kind: 'ssh', isLocal: false };

function dashboardMerger({ resolveRequestSpeed, summarizeDaysAndErrors }) {
  let last;
  return (local, samples) => {
    if (!samples.length) return local;
    if (last?.samples === samples && last.requests === local.requests && last.errors === local.errors) return last.data;
    const localIds = new Set(local.requests.map(row => usageId(String(row.id))));
    const remote = samples.filter(row => !localIds.has(row.id)).map(row => ({
      ...row, ...resolveRequestSpeed(row), ...SSH, source: 'app', isRemotePeer: true, isSshPeer: true,
    }));
    if (!remote.length) return local;
    const requests = local.requests.map(row => ({ ...row, ...LOCAL })).concat(remote)
      .sort((a, b) => b.timestampMs - a.timestampMs);
    const data = {
      ...local, requests, totalRequests: requests.length, localDevice: LOCAL,
      devices: [{ ...LOCAL, requestCount: local.requests.length }, { ...SSH, requestCount: remote.length }],
      errors: (local.errors || []).map(row => ({ ...row, ...LOCAL })),
      days: summarizeDaysAndErrors(requests).days,
      updatedAtMs: Math.max(local.updatedAtMs || 0, remote.at(-1).timestampMs),
    };
    last = { samples, requests: local.requests, errors: local.errors, data };
    return data;
  };
}

function createSshUsage({ directory, settings, sessionStats, resolveRequestSpeed,
  summarizeDaysAndErrors, watch = watchSshUsage, log }) {
  const active = new Map();
  const merge = dashboardMerger({ resolveRequestSpeed, summarizeDaysAndErrors });
  let store;
  let stop;
  let closed = false;
  let meterEnabled = false;
  let language;
  let enabled;
  const getStore = () => store ??= openUsageStore(directory);
  const onError = ({ stage, code }) => log(`SSH usage ${stage} unavailable (${code ?? 'unknown'})`);

  function meter(hostId, conversationId) {
    const trajectoryId = active.get(hostId)?.get(conversationId);
    if (!meterEnabled || !trajectoryId) return null;
    const rows = store.session({ hostId, conversationId, trajectoryId });
    const stats = sessionStats(rows);
    return stats && { ...stats, zh: language === 'zh-CN' };
  }

  function record(batch) {
    const { hostId, conversationId, trajectoryId, restored } = batch;
    const changed = !restored && getStore().record(batch);
    if (!active.has(hostId)) active.set(hostId, new Map());
    const sessions = active.get(hostId);
    if (sessions.get(conversationId) === trajectoryId && !changed) return;
    sessions.set(conversationId, trajectoryId);
    if (meterEnabled) refreshMeters(hostId, conversationId);
  }

  function onRemove({ hostId, conversationId }) {
    if (conversationId) active.get(hostId)?.delete(conversationId);
    else active.delete(hostId);
    refreshMeters(hostId, conversationId);
  }

  function disable() {
    stop?.();
    stop = undefined;
    active.clear();
    setMeterSource(null);
    store?.close();
    store = undefined;
  }

  function configure(current) {
    if (closed) return current;
    const next = current.enabled !== false;
    const show = next && current.speedStats !== false;
    if (enabled === next && meterEnabled === show && language === current.language) return current;
    enabled = next;
    meterEnabled = show;
    language = current.language;
    if (!enabled) disable();
    else {
      stop ??= watch({ record, onRemove, onError, readCursor: target => getStore().readCursor(target) });
      setMeterSource(show ? meter : null);
    }
    return current;
  }

  configure(settings.get());
  return {
    settings: {
      ...settings,
      get: () => configure(settings.get()),
      set: patch => configure(settings.set(patch)),
      reset: () => configure(settings.reset()),
    },
    dashboard(local) {
      if (!enabled || closed || (!store && !hasUsageStore(directory))) return local;
      try {
        return merge(local, getStore().list());
      } catch (error) {
        onError({ stage: 'history', code: error.code });
        return local;
      }
    },
    close() {
      closed = true;
      disable();
    },
  };
}

async function startSshUsage(powertoolsDir, directory, log) {
  const load = name => import(pathToFileURL(path.join(powertoolsDir, 'lib', name + '.mjs')).href);
  const [settings, dashboard, speed, sync] = await Promise.all([
    load('settings'), load('dashboard'), load('lab-speed-session'), load('usage-sync'),
  ]);
  return createSshUsage({
    directory, log, settings: settings.createSettingsStore(directory),
    sessionStats: rows => speed.sessionMeterStats(rows, dashboard.modelIdentity),
    resolveRequestSpeed: dashboard.resolveRequestSpeed, summarizeDaysAndErrors: sync.summarizeDaysAndErrors,
  });
}

module.exports = { startSshUsage, createSshUsage };
