'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createErrorHistory } = require('../lab/error-history.cjs');

const HOUR = 60 * 60 * 1000;
const START = Date.parse('2026-12-01T16:00:00Z');
const CONVERSATION = '470728b7-7cc2-4cd0-a945-dc474fedaa61';
const TRAJECTORY = '5096e7e6-04a9-4d4c-9d32-187d793bcf55';

function setup(t, apis = ['Date'], now = START) {
  t.mock.timers.enable({ apis, now });
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-error-history-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const open = () => {
    const history = createErrorHistory(directory);
    t.after(history.close);
    return history;
  };
  return { directory, open, file: path.join(directory, 'model-errors.json') };
}

test('retains a safe, conversation-scoped report across restart', t => {
  const { open, file } = setup(t);
  const history = open();
  assert.equal(history.record({ sessionId: CONVERSATION, fullError: 'Unrelated' }), false);
  assert.equal(history.record({
    conversationId: CONVERSATION,
    parentConversationId: 'parent-id',
    rootConversationId: 'root-id',
    trajectoryId: TRAJECTORY,
    errorId: 'err-example',
    model: 'Configured model',
    stepIndex: 0,
    request: { messages: ['synthetic private prompt'] },
    fullError: 'HTTP 429, request_id=req_example\nAuthorization: Bearer synthetic-test-secret\n' +
      'Request body: {"messages":["synthetic copied message"]}',
  }), true);
  history.close();

  const stored = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(stored, /synthetic-test-secret|synthetic private prompt|synthetic copied message/);
  const restarted = open();
  const [entry] = restarted.list();
  assert.equal(entry.conversationId, CONVERSATION);
  assert.equal(entry.parentConversationId, 'parent-id');
  assert.equal(entry.rootConversationId, 'root-id');
  assert.equal(entry.trajectoryId, TRAJECTORY);
  assert.equal(entry.errorId, 'err-example');
  assert.equal(entry.stepIndex, 0);
  assert.equal(entry.model, 'Configured model');
  assert.equal(entry.observedAt, new Date(START).toISOString());
  assert.equal(entry.occurredAt, undefined);
  assert.match(entry.fullError, /HTTP 429, request_id=req_example/);
});

test('fills in error details without rewriting duplicate notifications or combining distinct failures', t => {
  const { open, file } = setup(t);
  const history = open();
  const first = { conversationId: CONVERSATION, trajectoryId: TRAJECTORY, stepIndex: 13, shortError: 'Timed out' };
  history.record({ ...first, occurredAt: new Date(START - HOUR), timeSource: 'summary' });
  t.mock.timers.tick(100);
  const detailed = { ...first, errorId: 'error-a', fullError: 'TLS handshake timed out', occurredAt: new Date(START - 1000) };
  assert.equal(history.record(detailed), true);
  const inode = fs.statSync(file).ino;
  t.mock.timers.tick(100);
  assert.equal(history.record(detailed), false);
  assert.equal(fs.statSync(file).ino, inode);
  history.record({ ...detailed, errorId: 'error-b', fullError: 'HTTPS connection timed out' });
  history.record({ ...detailed, conversationId: 'another-conversation' });

  const calls = history.list();
  assert.equal(calls.length, 3);
  const entry = calls.find(call => call.errorId === 'error-a' && call.conversationId === CONVERSATION);
  assert.equal(entry.fullError, 'TLS handshake timed out');
  assert.equal(entry.occurredAt, new Date(START - 1000).toISOString());
  assert.equal(entry.timeSource, undefined);
  assert.equal(entry.observedAt, new Date(START).toISOString());
});

test('keeps the latest 500 failures and expires records when the application restarts', t => {
  const { open, file } = setup(t);
  const history = open();
  for (let index = 0; index < 502; index++) {
    assert.equal(history.record({ conversationId: CONVERSATION, errorId: 'error-' + index, errorCode: 429 }), true);
    t.mock.timers.tick(1);
  }
  const entries = history.list();
  assert.equal(entries.length, 500);
  assert.equal(entries[0].errorId, 'error-501');
  assert.equal(entries.at(-1).errorId, 'error-2');
  history.close();
  t.mock.timers.tick(7 * 24 * HOUR);

  assert.deepEqual(open().list(), []);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), []);
});

test('clears expired files on the hourly timer even if the menu stays closed', t => {
  const { open, file } = setup(t, ['Date', 'setInterval']);
  const history = open();
  history.record({
    conversationId: CONVERSATION,
    shortError: 'SSL certificate expired',
    occurredAt: new Date(START - 7 * 24 * HOUR + HOUR),
  });
  t.mock.timers.tick(HOUR - 1);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).length, 1);
  t.mock.timers.tick(1);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), []);
});

test('reports a damaged history file instead of silently overwriting it', t => {
  const { open, file } = setup(t);
  const broken = '[{"synthetic":true]';
  fs.writeFileSync(file, broken);
  assert.throws(open, /无法读取本机错误记录/);
  assert.equal(fs.readFileSync(file, 'utf8'), broken);
});

test('filters unquoted prompt and tool output before saving and when reading older records', t => {
  const { open, file } = setup(t);
  fs.writeFileSync(file, JSON.stringify([{ conversationId: CONVERSATION, observedAt: new Date(START).toISOString(),
    fullError: 'Prompt: private legacy content' }]));
  const history = open();
  assert.doesNotMatch(history.list()[0].fullError, /private/);
  history.record({ conversationId: CONVERSATION, errorCode: 429, shortError: 'Denied\nTool output: private body' });
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /private/);
});
