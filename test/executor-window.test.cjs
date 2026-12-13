'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createNativeRoute } = require('../lab/native-route.cjs');
const { SignatureStore } = require('../lab/native-signatures.cjs');
const { PromptStability } = require('../lab/prompt-stability.cjs');
const { generate } = require('../lab/provider.cjs');
const { mockUpstream } = require('./helpers/upstream-http.cjs');

const text = (role, value) => ({ role, parts: [{ text: value }] });
const planner = 'agy-ext-fixture';
const executor = 'agy-ext--exec-fixture';
const model = {
  id: 'fixture', model: 'test-coder', baseUrl: 'https://provider.example/v1',
  effortOverride: [], contextTokens: 512000, orchestratorContextTokens: 8000, apiKey: 'fixture',
};
const subscription = {
  ...model, baseUrl: 'https://api.openai.com/v1', authType: 'siwc', siwcAccountId: 'fixture',
};

function providerReply(wireApi) {
  const event = wireApi === 'responses' ? {
    type: 'response.completed',
    response: { status: 'completed', output: [
      { type: 'message', content: [{ type: 'output_text', text: 'OK' }] },
    ] },
  } : { choices: [{ index: 0, delta: { content: 'OK' }, finish_reason: 'stop' }] };
  return new Response('data: ' + JSON.stringify(event) + '\n\n');
}

function routeFor(connection, stability) {
  return createNativeRoute({
    getConnection: () => connection, listConnections: () => [connection],
    generate, signatures: new SignatureStore(), includeOrchestratorExec: true, stability,
  });
}

async function send(route, modelId, contents, { requestType = 'agent', tool = 'read_file', geminiRest = false } = {}) {
  const request = { sessionId: 'shared', contents, tools: [{ functionDeclarations: [{ name: tool }] }] };
  const response = {
    on() {},
    writeHead(statusCode) { this.statusCode = statusCode; this.headersSent = true; },
    write() { return true; },
    end() {},
  };
  const result = await route.handle({ model: modelId, requestType, request }, response, {
    geminiRest, cacheSessionId: 'shared', cliReferences: false,
  });
  assert.equal(response.statusCode, 200);
  assert.ok(!result.failed);
  assert.equal(result.generations, 1);
  assert.equal(result.postAttempts, 1);
}

for (const [wireApi, field, endpoint] of [
  ['chat', 'messages', '/chat/completions'],
  ['responses', 'input', '/responses'],
]) {
  test(`passes the history supplied by AGY through a long execution handoff on ${wireApi}`, async t => {
    const sent = [];
    mockUpstream(t, async (url, { body }) => {
      assert.ok(new URL(url).pathname.endsWith(endpoint), url);
      sent.push(JSON.parse(body)[field]);
      return providerReply(wireApi);
    });
    const route = routeFor({ ...model, wireApi });
    const task = 'Review only the staging environment.';
    const older = 'Earlier history: ' + 'older text '.repeat(6500);
    const output = 'Full tool output: ' + 'tool data '.repeat(6500);
    const imageData = 'iVBORw0KGgo=';
    const history = [
      text('user', task), text('model', older),
      { role: 'model', parts: [{ functionCall: { name: 'read_file', id: 'read-call', args: { path: 'test.txt' } } }] },
      { role: 'model', parts: [{
        functionResponse: { name: 'read_file', id: 'read-call', response: output,
          parts: [{ inlineData: { mimeType: 'image/png', data: imageData } }] },
      }] },
      text('user', 'Keep the screenshot with the result.'),
    ];
    await send(route, planner, history);
    await send(route, executor, history, { geminiRest: true });
    await send(route, executor, history, { requestType: 'checkpoint' });

    const checkpoint = [text('user', 'AGY checkpoint: review was run in staging.')];
    await send(route, executor, checkpoint, { geminiRest: true });
    await send(route, planner, [...checkpoint, text('model', 'Execution finished.')]);

    assert.equal(sent.length, 5);
    const [plan, execute, compact, after, review] = sent;
    assert.deepEqual(execute, plan);
    assert.deepEqual(compact, plan);
    assert.deepEqual(execute[0], { role: 'user', content: task });
    assert.deepEqual(execute[1], { role: 'assistant', content: older });
    const toolOutput = execute.find(item => item.type === 'function_call_output' || item.role === 'tool');
    assert.equal(toolOutput.output ?? toolOutput.content, output);
    assert.equal(toolOutput.call_id ?? toolOutput.tool_call_id, 'read-call');
    assert.match(JSON.stringify(execute), /data:image\/png;base64,iVBORw0KGgo=/);
    assert.match(JSON.stringify(execute), /Keep the screenshot with the result/);
    assert.deepEqual(after, [{ role: 'user', content: 'AGY checkpoint: review was run in staging.' }]);
    assert.deepEqual(review, [...after, { role: 'assistant', content: 'Execution finished.' }]);
  });
}

test('keeps separate planner and executor tool prefixes and subscription sessions', async t => {
  const sent = [];
  mockUpstream(t, async (_, options) => {
    sent.push({ body: JSON.parse(options.body), session: options.headers['session-id'] });
    return providerReply('responses');
  });
  const route = routeFor(subscription, new PromptStability());
  const task = [text('user', 'Run the requested check.')];
  await send(route, planner, task);
  await send(route, executor, task, { tool: 'edit' });
  await send(route, planner, task);
  assert.equal(sent.length, 3);
  assert.deepEqual(sent[0], sent[2]);
  assert.notEqual(sent[0].session, sent[1].session);
  assert.deepEqual(sent[1].body.tools.map(tool => tool.name), ['edit']);
});
