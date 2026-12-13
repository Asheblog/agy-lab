'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');
const { variantsFor } = require('../lab/native-models.cjs');
const { createNativeRoute } = require('../lab/native-route.cjs');
const { SignatureStore } = require('../lab/native-signatures.cjs');
const { PromptStability } = require('../lab/prompt-stability.cjs');
const { requestFor } = require('../lab/responses.cjs');

const connection = { id: '0f1e2d3c-4b5a-4968-8776-655443322110', model: 'gpt-6.2-sol', authType: 'siwc' };
const model = variantsFor(connection).find(variant => variant.effort === 'high').id;
const tools = [{ functionDeclarations: [{ name: 'read_file', parameters: { type: 'object' } }] }];
const user = text => ({ role: 'user', parts: [{ text }] });

function toolHistory({ omitCallId = false, omitResultId = false } = {}) {
  const call = { id: 'call_fixture', name: 'read_file', args: { path: 'fixture' } };
  const result = { id: call.id, name: call.name, response: { text: 'file contents' } };
  if (omitCallId) delete call.id;
  if (omitResultId) delete result.id;
  return [
    user('Read a file.'),
    { role: 'model', parts: [{ functionCall: call }] },
    { role: 'model', parts: [{ functionResponse: result }] },
  ];
}

class MockResponse extends EventEmitter {
  writeHead(status) {
    this.statusCode = status;
    this.headersSent = true;
  }

  write() { return true; }
  end() { this.writableFinished = true; }
}

function fixture() {
  const sent = [];
  const route = createNativeRoute({
    listConnections: () => [connection],
    getConnection: async () => connection,
    signatures: new SignatureStore(),
    stability: new PromptStability(),
    generate: async ({ request, reasoningEffort, cache, onChunk }) => {
      sent.push(requestFor(connection, request, reasoningEffort, cache));
      await onChunk({ candidates: [{ content: { role: 'model', parts: [{ text: 'Done.' }] }, finishReason: 'STOP' }] });
    },
  });
  return async (contents, { requestType = 'agent', sessionId = 'chat', status = 200, ...overrides } = {}) => {
    const response = new MockResponse();
    const count = sent.length;
    await route.handle({ model, requestType, request: { sessionId, contents, tools, ...overrides } }, response);
    assert.equal(response.statusCode, status);
    assert.equal(sent.length, count + Number(status === 200));
    return sent[count];
  };
}

const withoutTools = { tools: [] };
const disabledTools = { toolConfig: { functionCallingConfig: { mode: 'NONE' } } };

for (const [label, options] of [
  ['a request without tools', withoutTools],
  ['a request with tools disabled', disabledTools],
  ['a checkpoint without tools of its own', { requestType: 'checkpoint', ...withoutTools }],
  ['a checkpoint with its own tool', { requestType: 'checkpoint' }],
]) {
  test(`does not disable future parallel calls after ${label} omits tool IDs`, async () => {
    const send = fixture();
    const initial = await send(toolHistory());
    const auxiliary = await send(toolHistory({ omitCallId: true, omitResultId: true }), options);
    const following = await send(toolHistory());

    assert.equal(initial.parallel_tool_calls, undefined);
    assert.equal(auxiliary.parallel_tool_calls, undefined);
    assert.equal(following.parallel_tool_calls, undefined);
  });
}

test('ignores missing IDs in a request whose allowlist contains no callable tool', async () => {
  const send = fixture();
  await send(toolHistory({ omitResultId: true }), {
    toolConfig: { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['other_tool'] } },
    status: 400,
  });
  assert.equal((await send(toolHistory())).parallel_tool_calls, undefined);
});

test('keeps a uniquely attributable tool result without an ID and allows future parallel calls', async () => {
  const send = fixture();
  const initial = await send(toolHistory());
  const missingId = await send(toolHistory({ omitResultId: true }));
  const compacted = [user('Continue with the compacted history.')];
  const checkpoint = await send(compacted, { requestType: 'checkpoint', ...withoutTools });
  const following = await send(compacted);
  const unrelated = await send(compacted, { sessionId: 'another-chat' });

  assert.equal(initial.parallel_tool_calls, undefined);
  assert.equal(missingId.parallel_tool_calls, undefined);
  assert.equal(checkpoint.parallel_tool_calls, undefined);
  assert.equal(following.parallel_tool_calls, undefined);
  assert.equal(unrelated.parallel_tool_calls, undefined);
});
