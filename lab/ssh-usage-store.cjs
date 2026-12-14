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

// A refreshed generation can gain a request ID after the initial sample. Replace its
// slot first, then deduplicate aliases and checkpoints by provider ID for display.
function distinct(rows) {
  const result = new Map();
  for (const { payload } of rows) {
    const row = JSON.parse(payload);
    // Native forks can contain a copy of their parent's prior requests.
    // Locally generated fallback IDs already include conversation and trajectory.
    if (!result.has(row.id) || row.generatorIndex != null) result.set(row.id, row);
  }
  return [...result.values()];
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

function createStore(db, now) {
  const selectCursor = db.prepare('SELECT cursor FROM cursors WHERE session=? AND time>=?');
  const putCursor = db.prepare('INSERT OR REPLACE INTO cursors VALUES(?, ?, ?)');
  const putSample = db.prepare(`INSERT INTO samples VALUES(?, ?, ?, ?)
    ON CONFLICT(session,slot) DO UPDATE SET time=excluded.time, payload=excluded.payload
    WHERE samples.payload != excluded.payload`);
  const sessionRows = db.prepare('SELECT payload FROM samples WHERE session=? AND time>=? ORDER BY time, rowid');
  const allRows = db.prepare('SELECT payload FROM samples WHERE time>=? ORDER BY time, rowid');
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

  function record(batch) {
    const { conversationId, records, cursor } = batch;
    const key = sessionKey(batch);
    const time = now();
    const conversation = digest([conversationId]);
    let changed = false;
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const row of records) {
        if (!Number.isFinite(row.timestampMs) || row.timestampMs < time - RETENTION_MS || row.timestampMs > time + 300000) continue;
        const slot = row.generatorIndex == null ? 's' + row.stepIndex : 'g' + row.generatorIndex;
        // Only usageRecords output is persisted. Never serialize a summary or raw RPC response.
        const payload = JSON.stringify({ ...row, conversationId: conversation });
        if (putSample.run(key, slot, row.timestampMs, payload).changes) changed = true;
      }
      const { stepOffset, generatorOffset, checkpointIndex, lastModifiedTime } = cursor;
      const stamp = Date.parse(lastModifiedTime);
      const cursorData = JSON.stringify({ stepOffset, generatorOffset, checkpointIndex, lastModifiedTime });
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
    readCursor(target) {
      const row = selectCursor.get(sessionKey(target), now() - RETENTION_MS);
      return row && JSON.parse(row.cursor);
    },
    session(target) { return distinct(sessionRows.iterate(sessionKey(target), now() - RETENTION_MS)); },
    list() {
      prune();
      return snapshot ??= distinct(allRows.iterate(now() - RETENTION_MS));
    },
    close: () => db.close(),
  };
}

module.exports = { openUsageStore, hasUsageStore };
