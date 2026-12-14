'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Inventory } = require('../lab/cloud-inventory.cjs');
const { createNativeRoute } = require('../lab/native-route.cjs');
const { variantsFor } = require('../lab/native-models.cjs');
const { SignatureStore } = require('../lab/native-signatures.cjs');
const { PromptStability } = require('../lab/prompt-stability.cjs');
const { generate } = require('../lab/provider.cjs');
const { mockUpstream } = require('./helpers/upstream-http.cjs');

const endpoint = '/agy-lab-external/v1internal:streamGenerateContent';
const connection = {
  id: '11111111-2222-3333-4444-555555555555', model: 'gpt-6.2-sol', authType: 'siwc',
  apiKey: 'private-token', siwcAccountId: 'private-account',
};
const model = variantsFor(connection).find(row => row.effort === 'high').id;
const shape = { system: 'private-system', tools: 'private-tools', toolList: ['private-tool'] };

function files(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-usage-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const folder = path.join(directory, 'subscription-usage');
  return {
    folder, open: () => new Inventory(path.join(directory, 'inventory.json')),
    read: () => fs.readdirSync(folder).filter(file => file.endsWith('.jsonl'))
      .flatMap(file => fs.readFileSync(path.join(folder, file), 'utf8').trim().split('\n').map(JSON.parse)),
  };
}

test('desktop retains subscription counters across restarts without copying user or provider data', t => {
  const { open, read } = files(t);
  for (const count of [5, 8]) {
    const inventory = open();
    inventory.externalCall(endpoint, { shape, model });
    inventory.externalCall(endpoint, {
      subscription: true, model, shape, providerModel: 'private-model', session: 'private-session',
      requestType: 'private-type', stabilityResetReason: 'private-reason', reasoningEffort: 'private-effort',
      postAttempts: 3, generations: 1, usageReports: 2, sessionSingleTool: true, systemUpdateBytes: count,
      usage: { promptTokenCount: count }, hostRetryHint: true, recoveredTerminal: true,
      hostKeepalives: 5, durationMs: 305_000,
      transportFailures: [
        { attempt: 1, stage: 'connect', retry: 'connect', address: 'private-address' },
        { attempt: 2, stage: 'response_stream', retry: 'empty_output', code: 'private-code' },
      ],
      attemptUsage: [{ attempt: 2, promptTokens: 3, text: 'private-text' }, { attempt: 3, promptTokens: count - 3 }],
    });
    inventory.close();
  }
  const rows = read();
  assert.doesNotMatch(JSON.stringify(rows), /private-|agy-ext-/);
  assert.deepEqual(rows.map(row => row.promptTokens).sort(), [5, 8]);
  assert.equal(rows[0].recoveredTerminal, true);
  assert.equal(rows[0].sessionSingleTool, true);
  assert.equal(rows[0].hostRetryHint, true);
  assert.equal(rows[0].hostKeepalives, 5);
  assert.equal(rows[0].durationMs, 305_000);
  assert.equal(rows[0].systemUpdateBytes, rows[0].promptTokens);
  assert.deepEqual(rows[0].failures.map(f => f.retry), ['connect', 'empty_output']);
  assert.deepEqual(rows[0].attemptUsage.map(u => u.attempt), [2, 3]);
});

test('a recovered subscription tool is screened against live permissions and attempt usage stays separate', async t => {
  const { open, read } = files(t);
  const inventory = open();
  const sent = [];
  const post = mockUpstream(t, () => {
    const n = post.mock.callCount();
    const item = { type: 'function_call', call_id: 'call_' + n, arguments: '{}',
      name: n === 1 ? 'private-revoked' : 'read_file' };
    const frames = [
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: {
        status: 'completed', output: [], usage: { input_tokens: 100 * n, output_tokens: 10 },
      } },
    ];
    return new Response(frames.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''));
  });
  const route = createNativeRoute({
    listConnections: () => [connection], getConnection: () => connection,
    signatures: new SignatureStore(), stability: new PromptStability(),
    generate: options => generate({ ...options, streamRetryDelay: 0 }),
  });
  const result = await route.handle({ model, requestType: 'agent', request: {
    sessionId: 'private-session', contents: [{ role: 'user', parts: [{ text: 'private-question' }] }],
    tools: [{ functionDeclarations: [{ name: 'read_file' }, { name: 'private-revoked' }] }],
    toolConfig: { functionCallingConfig: { mode: 'AUTO', allowedFunctionNames: ['read_file'] } },
  } }, {
    on() {}, writeHead() { this.headersSent = true; }, write(text) { sent.push(text); return true; }, end() {},
  });
  assert.equal(post.mock.callCount(), 2);
  assert.doesNotMatch(sent.join(''), /private-revoked/);
  assert.match(sent.join(''), /read_file/);
  inventory.externalCall(endpoint, { ...result, model });
  inventory.close();
  const [row] = read();
  assert.doesNotMatch(JSON.stringify(row), /private-/);
  assert.equal(row.recoveredToolCalls, 2);
  assert.equal(row.unofferedCalls, 1);
  assert.equal(row.model, connection.model);
  assert.equal(row.effort, 'high');
  assert.equal(row.promptTokens, 300);
  assert.deepEqual(row.attemptUsage.map(u => [u.attempt, u.generation, u.promptTokens]), [[1, 1, 100], [2, 2, 200]]);
});

test('desktop limits diagnostics to two files per UTC day and prunes only its own dated records', t => {
  const { folder, open } = files(t);
  fs.mkdirSync(folder);
  const day = new Date().toISOString().slice(0, 10);
  const file = path.join(folder, day + '.jsonl');
  const previous = path.join(folder, day + '.1.jsonl');
  fs.writeFileSync(file, Buffer.alloc(2 * 1024 * 1024));
  fs.writeFileSync(previous, 'old');
  fs.writeFileSync(path.join(folder, '2001-01-01.jsonl'), 'expired');
  fs.writeFileSync(path.join(folder, '2001-01-01.1.jsonl'), 'expired');
  fs.writeFileSync(path.join(folder, 'keep.txt'), 'unrelated');
  const inventory = open();
  inventory.externalCall(endpoint, { subscription: true, shape, postAttempts: 1 });
  inventory.close();
  assert.equal(fs.statSync(previous).size, 2 * 1024 * 1024);
  assert.equal(JSON.parse(fs.readFileSync(file)).postAttempts, 1);
  assert.equal(fs.readdirSync(folder).length, 3);
  assert.equal(fs.readFileSync(path.join(folder, 'keep.txt'), 'utf8'), 'unrelated');
});
