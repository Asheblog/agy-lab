'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { usageRecords } = require('../lab/ssh-usage-records.cjs');
const { openUsageStore } = require('../lab/ssh-usage-store.cjs');

const target = { hostId: 'host', conversationId: 'thread', trajectoryId: 'trajectory' };
const epoch = Date.now() - 60000;
const iso = time => new Date(epoch + time).toISOString();
const counts = rows => rows.map(row => row.inputTokens);

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lab-ssh-history-'));
  let store = openUsageStore(dir);
  t.after(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return {
    reopen() { store.close(); store = openUsageStore(dir); },
    asLegacyCursor() {
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(path.join(dir, 'ssh-usage.sqlite'));
      try { db.exec("UPDATE cursors SET cursor=json_remove(cursor, '$.paged')"); }
      finally { db.close(); }
    },
    list: () => store.list(),
    session: () => store.session(target),
    cursor: () => store.readCursor(target),
    write(generations, { steps = [], stepOffset = 0, generatorOffset = 0, cursor = {} } = {}) {
      return store.record({
        ...target, records: usageRecords({ ...target, generations, steps, generatorOffset, stepOffset }),
        cursor: {
          generatorOffset: generatorOffset + generations.length,
          stepOffset: Math.max(stepOffset + steps.length, generatorOffset + generations.length),
          lastModifiedTime: iso(50), ...cursor,
        },
      });
    },
  };
}

function generation(time, inputTokens, id, responseId, stepIndices = [time]) {
  return { stepIndices, chatModel: {
    customMetadata: { request_id: id }, usage: { inputTokens, responseId },
    chatStartMetadata: { createdAt: iso(time) },
  } };
}

function checkpoint(time, inputTokens, responseId) {
  return { type: 23, metadata: { createdAt: iso(time), modelUsage: { inputTokens, responseId } } };
}

test('rollback preserves actual spend, removes stale session rows and refreshes the meter even without new usage', t => {
  const f = setup(t);
  const a = generation(0, 10, 'a'), b = generation(1, 20, 'b');
  f.write([a, b], { stepOffset: 2, steps: [checkpoint(2, 25, 'checkpoint')] });
  const original = f.list();
  assert.equal(f.list(), original);
  assert.equal(f.write([a]), true);
  assert.deepEqual(counts(f.session()), [10]);
  assert.deepEqual(counts(f.list()), [10, 20, 25]);
  f.reopen();
  f.write([a, generation(3, 30, 'c', null, [1])]);
  assert.deepEqual(counts(f.session()), [10, 30]);
  assert.deepEqual(counts(f.list()), [10, 20, 25, 30]);
  // Moving between the same two revisions does not bill either twice.
  f.write([a, b]);
  assert.deepEqual(counts(f.session()), [10, 20]);
  assert.deepEqual(counts(f.list()), [10, 20, 25, 30]);
});

test('slot reuse without an intermediate rollback event preserves old spend but late IDs update in place', t => {
  const f = setup(t);
  f.write([generation(0, 5)]);
  f.write([generation(0, 10, null, 'provider')]);
  f.write([generation(0, 10, 'native', 'provider')]);
  assert.deepEqual(counts(f.list()), [10]);
  f.write([generation(1, 20, 'different', null, [0])]);
  f.write([generation(2, 30, null, null, [0])]);
  f.write([generation(3, 40, null, null, [0])]);
  assert.deepEqual(counts(f.list()), [10, 20, 30, 40]);
  assert.deepEqual(counts(f.session()), [40]);
});

test('checkpoint mirrors match across batches, reopening, alias changes and non-primary covered steps', t => {
  const f = setup(t);
  const steps = [checkpoint(0, 10, 'shared'), checkpoint(1, 20), checkpoint(2, 30)];
  const g = generation(3, 100, 'native', 'shared', [3, 2]);
  f.write([], { steps });
  f.reopen();
  f.write([g], { cursor: { stepOffset: 4 } });
  assert.deepEqual(counts(f.list()), [20, 100]);
  assert.deepEqual(counts(f.session()), [20, 100]);
  assert.doesNotMatch(JSON.stringify(f.list()), /aliases|coveredSteps|provisional|shared|native/);
  const other = setup(t);
  other.write([g], { cursor: { stepOffset: 4 } });
  other.write([], { steps, generatorOffset: 1, cursor: { stepOffset: 4 } });
  assert.deepEqual(other.list(), f.list());
  f.write([]);
  assert.deepEqual(f.session(), []);
  assert.deepEqual(f.list(), other.list());
});

test('partial step retry cursor survives storage and is dropped when the next read completes', t => {
  const f = setup(t);
  const g = generation(0, 100, 'native');
  f.write([g], { cursor: { pendingStepOffset: 0, retryGeneratorOffset: 0 } });
  f.reopen();
  assert.deepEqual(f.cursor(), { generatorOffset: 1, stepOffset: 1, lastModifiedTime: iso(50),
    pendingStepOffset: 0, retryGeneratorOffset: 0 });
  const before = f.list();
  assert.equal(f.write([g]), false);
  assert.equal(f.list(), before);
  assert.deepEqual(f.cursor(), { generatorOffset: 1, stepOffset: 1, lastModifiedTime: iso(50) });
});

test('1.3.4 first-page cursors recheck only uncovered tails and retain existing samples', t => {
  const f = setup(t);
  const data = [generation(0, 10, 'one'), generation(1, 20, 'two')];
  f.write(data);
  f.asLegacyCursor();
  assert.equal(f.cursor().lastModifiedTime, iso(50));
  f.write(data, { cursor: { stepOffset: 9 } });
  f.asLegacyCursor();
  assert.deepEqual(f.cursor(), { generatorOffset: 2, stepOffset: 9, lastModifiedTime: '' });
  assert.deepEqual(counts(f.list()), [10, 20]);
  f.write([data[1]], { generatorOffset: 1, cursor: { stepOffset: 9 } });
  f.reopen();
  assert.equal(f.cursor().lastModifiedTime, iso(50));
  assert.deepEqual(counts(f.list()), [10, 20]);
});

test('a restart preserves intermediate missing checkpoints without persisting raw steps', t => {
  const f = setup(t);
  const cursor = { stepOffset: 17, pendingStepOffset: 3, pendingSteps: [3, 7, 12], lastModifiedTime: '' };
  f.write([], { cursor: { ...cursor, steps: [{ text: 'private' }] } });
  f.reopen();
  assert.deepEqual(f.cursor(), { ...cursor, generatorOffset: 0 });
});
