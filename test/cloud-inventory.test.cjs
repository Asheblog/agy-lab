'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { text } = require('node:stream/consumers');
const zlib = require('node:zlib');
const { Inventory } = require('../lab/cloud-inventory.cjs');
const { variantsFor } = require('../lab/native-models.cjs');
const { createNativeRoute } = require('../lab/native-route.cjs');
const { SignatureStore } = require('../lab/native-signatures.cjs');

const json = { 'content-type': 'application/json' };

test('keeps generation structure, enums and tool names but not text', () => {
  const inventory = new Inventory();
  const body = {
    model: 'gemini-4-neon-medium', project: 'secret-project',
    request: {
      contents: [{ role: 'user', parts: [{ text: 'secret prompt' }] },
        { role: 'model', parts: [{ functionCall: { name: 'read_file', args: { Path: '/secret/path' } } }] }],
      tools: [{ functionDeclarations: [{ name: 'run_command', description: 'secret description' }] }],
      toolConfig: { functionCallingConfig: { mode: 'AUTO' } },
    },
  };
  inventory.sampleRequest('POST', '/v1internal:streamGenerateContent?alt=sse', body);
  const [row] = inventory.snapshot();
  const saved = JSON.stringify(row);
  assert.doesNotMatch(saved, /secret/);
  const request = row.requestShape.fields.request.fields;
  assert.deepEqual(request.contents.items.fields.role.values.string, ['user', 'model']);
  assert.deepEqual(request.tools.items.fields.functionDeclarations.items.fields.name.values.string, ['run_command']);
  const call = request.contents.items.fields.parts.items.fields.functionCall.fields;
  assert.deepEqual(call.name.values.string, ['read_file']);
  assert.equal(call.args, 'object');
  assert.deepEqual(request.toolConfig.fields.functionCallingConfig.fields.mode.values.string, ['AUTO']);
  assert.equal(row.requestShape.fields.model, 'string');
  assert.deepEqual(row.modelNamesInBody, { 'gemini-4-neon-medium': 1 });
});

test('keeps catalogue values except account fields', () => {
  const inventory = new Inventory();
  const catalogue = {
    models: { 'gemini-4-neon-medium': { displayName: 'Neon', maxTokens: 1000, supportsImages: true } },
    project: { id: 'secret-project' }, userTier: 'secret-tier', accessToken: 'secret-token', apiKey: 'secret-key',
  };
  inventory.sampleResponse('POST', '/v1internal:fetchAvailableModels',
    zlib.gzipSync(JSON.stringify(catalogue)), { ...json, 'content-encoding': 'gzip' });
  const [row] = inventory.snapshot();
  assert.doesNotMatch(JSON.stringify(row), /secret/);
  const model = row.responseShape.fields.models.fields['gemini-4-neon-medium'].fields;
  assert.deepEqual(model.displayName.values.string, ['Neon']);
  assert.deepEqual(model.maxTokens.values.number, [1000]);
  assert.equal(row.responseShape.fields.project.fields.id, 'string');
});

test('skips compressed diagnostic samples that exceed the sampling budget after decoding', () => {
  const inventory = new Inventory();
  const paddedSample = '{}'.padStart(8 * 1024 * 1024 + 1);
  inventory.sampleResponse('POST', '/v1internal:fetchAvailableModels',
    zlib.gzipSync(paddedSample), { ...json, 'content-encoding': 'gzip' });
  const [row] = inventory.snapshot();
  assert.equal(row.sampleErrors, 1);
  assert.equal(row.responseShape, undefined);
});

test('merges every event of a streamed response', () => {
  const inventory = new Inventory();
  const events = [
    { response: { candidates: [{ content: { role: 'model', parts: [{ text: 'secret' }] } }] } },
    { response: { candidates: [{ finishReason: 'STOP' }], usageMetadata: { totalTokenCount: 3 } } },
  ].map(event => `data: ${JSON.stringify(event)}\r\n\r\n`).join('');
  inventory.sampleResponse('POST', '/v1internal:streamGenerateContent?alt=sse', Buffer.from(events),
    { 'content-type': 'text/event-stream' });
  const [row] = inventory.snapshot();
  const fields = row.responseShape.fields.response.fields;
  assert.deepEqual(fields.candidates.items.fields.finishReason.values.string, ['STOP']);
  assert.equal(fields.usageMetadata.fields.totalTokenCount, 'number');
  assert.doesNotMatch(JSON.stringify(row), /secret/);
});

test('counts explicit model fields in unsampled requests and reports unreadable bodies', () => {
  const inventory = new Inventory();
  inventory.sampleRequest('POST', '/v1internal:loadCodeAssist', { request: { model: 'gemini-3.5-flash-lite' }, note: 'gpt-private-project' });
  inventory.sampleRequest('POST', '/v1internal:writeTrajectoryAcls', undefined);
  const rows = Object.fromEntries(inventory.snapshot().map(row => [row.path, row]));
  assert.deepEqual(rows['/v1internal:loadCodeAssist'].modelNamesInBody, { 'gemini-3.5-flash-lite': 1 });
  assert.equal(rows['/v1internal:loadCodeAssist'].requestShape, undefined);
  assert.equal(rows['/v1internal:writeTrajectoryAcls'].sampleErrors, 1);
});

test('records only types for conversation text and tool payloads that resemble protocol metadata', () => {
  const inventory = new Inventory();
  const url = '/v1internal:streamGenerateContent';
  const request = { contents: [{ role: 'user', parts: [
    { text: 'PROJECT_ALPHA' }, { text: 'gpt-private-project' }, { text: 'tool' },
    { functionCall: { name: 'read_file', args: { name: 'private-file-name', mode: 'PRIVATE_MODE' } } },
    { functionResponse: { name: 'read_file', response: { 'private-file-path': 'PRIVATE_CONTENT' } } },
  ] }] };
  inventory.sampleRequest('POST', url, { request });
  inventory.sampleResponse('POST', url, Buffer.from(JSON.stringify({ response: { candidates: [
    { finishReason: 'STOP', content: { role: 'model', parts: [{ text: 'PRIVATE_REPLY' }] } },
  ] } })), json);
  const [row] = inventory.snapshot();
  const parts = row.requestShape.fields.request.fields.contents.items.fields.parts.items.fields;
  assert.equal(parts.text, 'string');
  assert.equal(parts.functionResponse.fields.response, 'object');
  assert.deepEqual(row.modelNamesInBody, {});
  assert.doesNotMatch(JSON.stringify(row), /private|PROJECT_ALPHA|PRIVATE_/i);
});

test('outlines a history without its text or arguments', () => {
  const inventory = new Inventory();
  inventory.outline('/agy-lab-external/x', [
    { role: 'user', parts: [{ text: 'secret' }] },
    { role: 'model', parts: [{ text: 'secret', thought: true }, { functionCall: { id: 'call_secret', name: 'run_command', args: { CommandLine: 'secret' } }, thoughtSignature: 's' }] },
    { role: 'user', parts: [{ functionResponse: { id: 'call_secret', name: 'run_command', response: { output: 'secret' } } }] },
  ]);
  const [row] = inventory.snapshot();
  assert.deepEqual(row.recentOutlines, [['user: text', 'model: thought, call(run_command#c1,sig)', 'user: result(run_command#c1)']]);
  assert.doesNotMatch(JSON.stringify(row), /secret/);
});

function temporaryDirectory(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-inventory-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('logs every external call and describes each prefix variant once', t => {
  const dir = temporaryDirectory(t);
  const calls = path.join(dir, 'external-calls.jsonl');
  fs.writeFileSync(calls, 'stale run\n');
  const inventory = new Inventory(path.join(dir, 'cloud-request-inventory.json'));
  for (let index = 0; index < 250; index += 1) {
    const plan = index % 2 === 1;
    inventory.externalCall('/agy-lab-external/generate', {
      model: 'agy-ext-test', session: 's1', requestType: 'agent', userTurns: 1,
      usage: { promptTokenCount: 100, cachedContentTokenCount: 80 },
      shape: { system: plan ? 'sys-plan' : 'sys', systemSections: [plan ? 'p' : 'a'], tools: 'tools', toolList: ['read_file'] },
    });
  }
  const lines = fs.readFileSync(calls, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.equal(lines.filter(line => line.at).length, 250);
  assert.deepEqual(lines.filter(line => line.variant).map(line => line.variant + ':' + line.hash),
    ['system:sys', 'tools:tools', 'system:sys-plan']);
  assert.equal(lines.at(-1).model, 'agy-ext-test');
  assert.equal(inventory.snapshot()[0].recentCalls.length, 200);
  clearTimeout(inventory.timer);
});

test('persists a subscription transport failure followed by a successful retry', async t => {
  const dir = temporaryDirectory(t);
  const inventoryFile = path.join(dir, 'cloud-request-inventory.json');
  const connection = { id: '0f1e2d3c-4b5a-4968-8776-655443322110', model: 'gpt-5.4', authType: 'siwc' };
  const [variant] = variantsFor(connection);
  const failure = { stage: 'awaiting_headers', elapsedMs: 0, code: 'ECONNRESET', syscall: 'read', retry: 'read_reset' };
  const route = createNativeRoute({
    listConnections: () => [connection], getConnection: () => connection, signatures: new SignatureStore(),
    async generate({ onPost, onTransportFailure, onUsage, onChunk }) {
      onPost();
      onTransportFailure({ ...failure, address: 'private-address', message: 'private-error-details' });
      onPost();
      onUsage({ promptTokenCount: 100, cachedContentTokenCount: 80 });
      await onChunk({ candidates: [{ content: { role: 'model', parts: [{ text: 'private-reply' }] } }] });
    },
  });
  const response = new PassThrough();
  response.writeHead = status => {
    response.statusCode = status;
    response.headersSent = true;
  };
  const reply = text(response);
  const model = variant.id;
  const result = await route.handle({ model, request: {
    contents: [{ role: 'user', parts: [{ text: 'private-prompt' }] }],
  } }, response);
  assert.match(await reply, /private-reply/);
  const url = '/agy-lab-external/v1internal:streamGenerateContent';
  const inventory = new Inventory(inventoryFile);
  inventory.externalCall(url, { ...result, model });
  inventory.record({ method: 'POST', url, model, status: response.statusCode });
  inventory.close();

  const summary = fs.readFileSync(inventoryFile, 'utf8');
  const log = fs.readFileSync(path.join(dir, 'external-calls.jsonl'), 'utf8');
  const [row] = JSON.parse(summary).requests;
  const [call] = row.recentCalls;
  assert.deepEqual(row.statuses, { 200: 1 });
  assert.deepEqual([call.generations, call.postAttempts, call.usageReports, call.promptTokens], [1, 2, 1, 100]);
  assert.equal(call.contentsCount, 1);
  assert.equal(call.matchedPrefixCount, undefined);
  assert.equal(call.stabilityResetReason, undefined);
  assert.deepEqual(call.transportFailures, [{ attempt: 1, ...failure }]);
  assert.ok(Number.isInteger(call.durationMs) && call.durationMs >= 0);
  assert.deepEqual(JSON.parse(log.trim().split('\n').at(-1)), { path: row.path, ...call });
  assert.doesNotMatch(summary + log, /private-/);

  const diagInventory = new Inventory();
  diagInventory.externalCall(url, {
    model, shape: { system: 's1', tools: 't1', systemSections: [], toolList: [] },
    contentsCount: 12, matchedPrefixCount: 9, stabilityResetReason: 'checkpoint_partial',
  });
  const [diagCall] = diagInventory.snapshot()[0].recentCalls;
  assert.deepEqual([diagCall.contentsCount, diagCall.matchedPrefixCount, diagCall.stabilityResetReason],
    [12, 9, 'checkpoint_partial']);
});

test('experiment responses keep Orchestrator and routing diagnostics without extra fields', () => {
  const inventory = new Inventory();
  const body = Buffer.from(JSON.stringify({ flags: [
    { name: 'orchestrator-model-roles', stringValue: '{"planner":["gemini-4-neon"]}' },
    { name: 'unrelated-flag', stringValue: 'private-value' },
    { name: 'enable-orchestrator-model-selection', boolValue: true },
    { name: 'enable-inference-traffic-migration', boolValue: true, account: 'private-account' },
    { name: 'plan-execute-config', stringValue: '{"executionModel":"MODEL_PLACEHOLDER_M669","account":"private-account"}' },
  ] }));
  inventory.sampleResponse('POST', '/v1internal:listExperiments', body, json);
  const [entry] = inventory.snapshot();
  assert.deepEqual(entry.orchestratorFlags.map(flag => JSON.parse(flag)), [
    { name: 'orchestrator-model-roles', stringValue: '{"planner":["gemini-4-neon"]}' },
    { name: 'enable-orchestrator-model-selection', boolValue: true },
    { name: 'enable-inference-traffic-migration', boolValue: true },
    { name: 'plan-execute-config', stringValue: '{"executionModel":"MODEL_PLACEHOLDER_M669"}' },
  ]);
  assert.doesNotMatch(JSON.stringify(entry), /private-value|private-account/);
});

test('keeps tool names but stops sampling before user-defined keys on either side', () => {
  const inventory = new Inventory();
  const url = '/v1internal:streamGenerateContent';
  const map = { 'private@example.test': { '/private/path': 'private value' } };
  const content = { role: 'model', parts: [{ functionCall: { name: 'update_files', args: map } }] };
  inventory.sampleRequest('POST', url, { request: {
    contents: [content],
    tools: [{ functionDeclarations: [{ name: 'update_files', parametersJsonSchema: { properties: map } }] }],
    generationConfig: { responseSchema: { properties: map } },
  } });
  inventory.sampleResponse('POST', url, Buffer.from(JSON.stringify({ response: { candidates: [{ content }] } })), json);
  const [row] = inventory.snapshot();
  for (const shape of [row.requestShape, row.responseShape]) {
    assert.match(JSON.stringify(shape), /update_files/);
    assert.doesNotMatch(JSON.stringify(shape), /private/);
  }
});
