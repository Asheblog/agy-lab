'use strict';

const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const RETENTION_MS = 30 * 86400000;
const MAX_RECORDS = 20000;
const MAX_CURSORS = 4000;
const PRUNE_INTERVAL = 3600000;
const storeFile = directory => path.join(directory, 'ssh-usage.sqlite');
const hasUsageStore = directory => fs.existsSync(storeFile(directory));
const digest = parts => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const sessionKey = ({ hostId, conversationId, trajectoryId }) => digest([hostId, conversationId, trajectoryId]);

function sameRequest(old, row) {
  if (old.id === row.id) return true;
  if (old.aliases?.includes(row.id) || row.aliases?.includes(old.id)) return true;
  return old.timestampMs === row.timestampMs && (old.provisional || row.provisional);
}

// Match an older checkpoint to a later generation (or vice versa), even
// across reconnects. Keep generation-to-generation dedup on primary IDs:
// providers may reuse a response ID for two distinct native requests.
function distinct(rows) {
  const result = new Map();
  const checkpoints = [];
  const covered = new Map();
  const ids = new Set();
  for (const { payload, session, slot } of rows) {
    const row = JSON.parse(payload);
    const aliases = row.aliases;
    const indices = row.coveredSteps;
    if (aliases) delete row.aliases;
    if (indices) delete row.coveredSteps;
    if (row.provisional) delete row.provisional;
    // The same index can refer to a different step after a rollback.
    const scope = slot.startsWith('h') ? session + ':' + slot.split(':', 1)[0] : session;
    if (row.generatorIndex == null) {
      checkpoints.push({ row, aliases, scope });
      continue;
    }
    for (const alias of aliases ?? []) ids.add(alias);
    if (!covered.has(scope)) covered.set(scope, new Set());
    const steps = covered.get(scope);
    for (const index of indices ?? [row.stepIndex]) steps.add(index);
    result.set(row.id, row);
  }
  const known = id => result.has(id) || ids.has(id);
  for (const { row, aliases, scope } of checkpoints) {
    if (covered.get(scope)?.has(row.stepIndex)) continue;
    if (known(row.id) || aliases?.some(known)) continue;
    result.set(row.id, row);
    for (const alias of aliases ?? []) ids.add(alias);
  }
  return [...result.values()].sort((a, b) => a.timestampMs - b.timestampMs);
}

function openUsageStore(directory, now = Date.now) {
  const { DatabaseSync } = require('node:sqlite');
  const file = storeFile(directory);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file);
  try {
    fs.chmodSync(file, 0o600);
    db.exec(`
      CREATE TABLE IF NOT EXISTS samples(
        session TEXT NOT NULL, slot TEXT NOT NULL, time INTEGER NOT NULL,
        payload TEXT NOT NULL, PRIMARY KEY(session, slot)
      );
      CREATE INDEX IF NOT EXISTS by_time ON samples(time);
      CREATE TABLE IF NOT EXISTS cursors(
        session TEXT PRIMARY KEY, time INTEGER NOT NULL, cursor TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS recent ON cursors(time);
    `);
    return createStore(db, now);
  } catch (error) {
    db.close();
    throw error;
  }
}

// The session meter follows the live trajectory. Consumed generations that
// leave it still count towards the dashboard until normal retention expires.
function archiveStatements(db) {
  const archive = "UPDATE OR REPLACE samples SET slot='h'||?||':'||json_extract(payload,'$.id') WHERE session=?";
  const archiveSlot = db.prepare(archive + ' AND slot=?');
  const truncate = db.prepare(archive + ` AND (
    (slot GLOB 'g*' AND CAST(substr(slot,2) AS INTEGER)>=?) OR
    (slot GLOB 's*' AND CAST(substr(slot,2) AS INTEGER)>=?))`);
  const prior = db.prepare('SELECT payload FROM samples WHERE session=? AND slot=?');
  const populated = db.prepare('SELECT 1 FROM samples WHERE session=? LIMIT 1');
  return {
    hasSamples: key => Boolean(populated.get(key)),
    truncate(key, previous, cursor) {
      const { generatorOffset, stepOffset } = cursor;
      if (previous && previous.generatorOffset <= generatorOffset && previous.stepOffset <= stepOffset) return false;
      // A whole removed tail shares one coverage namespace. A checkpoint
      // and its generation can have different individual timestamps.
      const revision = digest([previous, generatorOffset, stepOffset]);
      return truncate.run(revision, key, generatorOffset, stepOffset).changes > 0;
    },
    beforeWrite(key, slot, row) {
      const existing = prior.get(key, slot);
      if (!existing) return;
      const old = JSON.parse(existing.payload);
      if (!sameRequest(old, row)) archiveSlot.run(old.timestampMs, key, slot);
    },
  };
}

function createStore(db, now) {
  const archive = archiveStatements(db);
  const selectCursor = db.prepare('SELECT cursor FROM cursors WHERE session=? AND time>=?');
  const lastSample = db.prepare('SELECT payload FROM samples WHERE session=? AND slot=?');
  const putCursor = db.prepare('INSERT OR REPLACE INTO cursors VALUES(?, ?, ?)');
  const putSample = db.prepare(`INSERT INTO samples VALUES(?, ?, ?, ?)
    ON CONFLICT(session,slot) DO UPDATE SET time=excluded.time, payload=excluded.payload
    WHERE samples.payload != excluded.payload`);
  const sessionRows = db.prepare("SELECT session, slot, payload FROM samples WHERE session=? AND slot NOT GLOB 'h*' AND time>=?");
  const allRows = db.prepare('SELECT session, slot, payload FROM samples WHERE time>=?');
  const pruneTable = table => db.prepare(`DELETE FROM ${table} WHERE time < ?
    OR rowid IN (SELECT rowid FROM ${table} ORDER BY time DESC LIMIT -1 OFFSET ?)`);
  const pruneSamples = pruneTable('samples');
  const pruneCursors = pruneTable('cursors');
  let snapshot;
  let nextPrune = 0;
  let writes = 0;
  function prune() {
    const time = now();
    if (time < nextPrune && writes < 128) return;
    if (pruneSamples.run(time - RETENTION_MS, MAX_RECORDS).changes) snapshot = undefined;
    pruneCursors.run(time - RETENTION_MS, MAX_CURSORS);
    writes = 0;
    nextPrune = time + PRUNE_INTERVAL;
  }
  prune();

  function readCursor(target) {
    const key = sessionKey(target);
    const row = selectCursor.get(key, now() - RETENTION_MS);
    if (!row) return;
    const { paged, ...cursor } = JSON.parse(row.cursor);
    // 1.3.4 could mark the first page as complete. Preserve its offsets and
    // recheck the tail only when the last generation doesn't cover the end.
    if (!paged && cursor.lastModifiedTime && cursor.generatorOffset > 0) {
      const sample = lastSample.get(key, 'g' + (cursor.generatorOffset - 1));
      const last = sample && JSON.parse(sample.payload);
      const tail = cursor.stepOffset - 1;
      if (last?.stepIndex !== tail && !last?.coveredSteps?.includes(tail)) cursor.lastModifiedTime = '';
    }
    return cursor;
  }

  function record(batch) {
    const { conversationId, records, cursor } = batch;
    const key = sessionKey(batch);
    const time = now();
    const conversation = digest([conversationId]);
    let changed = false;
    db.exec('BEGIN IMMEDIATE');
    try {
      const prior = readCursor(batch);
      const existing = prior || archive.hasSamples(key);
      if (existing) changed = archive.truncate(key, prior, cursor);
      for (const row of records) {
        if (!Number.isFinite(row.timestampMs) || row.timestampMs < time - RETENTION_MS || row.timestampMs > time + 300000) continue;
        const slot = row.generatorIndex == null ? 's' + row.stepIndex : 'g' + row.generatorIndex;
        if (existing) archive.beforeWrite(key, slot, row);
        // Only usageRecords output is persisted. Never serialize a summary or raw RPC response.
        const payload = JSON.stringify({ ...row, conversationId: conversation });
        if (putSample.run(key, slot, row.timestampMs, payload).changes) changed = true;
      }
      const { stepOffset, generatorOffset, checkpointIndex, lastModifiedTime, pendingStepOffset, retryGeneratorOffset } = cursor;
      const stamp = Date.parse(lastModifiedTime);
      const cursorData = JSON.stringify({ paged: true, stepOffset, generatorOffset, checkpointIndex, lastModifiedTime,
        pendingStepOffset, retryGeneratorOffset, pendingSteps: cursor.pendingSteps });
      putCursor.run(key, Number.isFinite(stamp) ? Math.min(time, stamp) : time, cursorData);
      writes += records.length + 1;
      prune();
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    if (changed) snapshot = undefined;
    return changed;
  }

  return {
    record,
    readCursor,
    session(target) { return distinct(sessionRows.iterate(sessionKey(target), now() - RETENTION_MS)); },
    list() {
      prune();
      return snapshot ??= distinct(allRows.iterate(now() - RETENTION_MS));
    },
    close: () => db.close(),
  };
}

module.exports = { openUsageStore, hasUsageStore };
