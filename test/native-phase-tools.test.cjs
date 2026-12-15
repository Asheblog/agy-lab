'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough } = require('node:stream');
const { mockUpstream } = require('./helpers/upstream-http.cjs');
const { createNativeRoute } = require('../lab/native-route.cjs');
const { variantsFor, ORCHESTRATOR_EXEC_PREFIX, MODEL_PREFIX } = require('../lab/native-models.cjs');
const { SignatureStore } = require('../lab/native-signatures.cjs');
const { Inventory } = require('../lab/cloud-inventory.cjs');
const { PromptStability } = require('../lab/prompt-stability.cjs');
const { generate } = require('../lab/provider.cjs');

const edits = ['update_steps', 'update_focus', 'edit_file'];
const declare = names => [{ functionDeclarations: names.map(name => ({ name })) }];

function fixture(t, protocol) {
  const connection = {
    id: '0f1e2d3c-4b5a-4968-8776-655443322110', apiKey: 'fixture', model: 'gpt-6.3-astra',
    ...(protocol === 'subscription' ? { authType: 'siwc' } : { baseUrl: 'https://fixture.test/v1', wireApi: protocol }),
  };
  const model = variantsFor(connection)[0].id.replace(MODEL_PREFIX, ORCHESTRATOR_EXEC_PREFIX);
  const route = createNativeRoute({
    listConnections: () => [connection], getConnection: () => connection, generate,
    signatures: new SignatureStore(), stability: new PromptStability(), includeOrchestratorExec: true,
  });
  const posts = [];
  let reply;
  mockUpstream(t, (_, options) => {
    posts.push(JSON.parse(options.body));
    if (!reply) return Response.json({ error: { message: 'fixture' } }, { status: 502 });
    const calls = reply.map((name, index) => ({ name, index, id: 'call_' + posts.length + '_' + index }));
    if (protocol !== 'chat') {
      return Response.json({ status: 'completed', output: calls.map(({ name, id }) =>
        ({ type: 'function_call', name, call_id: id, arguments: '{}' })) });
    }
    const tool_calls = calls.map(({ index, id, name }) => ({ index, id, function: { name, arguments: '{}' } }));
    const event = { choices: [{ index: 0, delta: { tool_calls }, finish_reason: 'tool_calls' }] };
    const trailer = { choices: [], usage: { prompt_tokens: 120, completion_tokens: 7 } };
    return new Response([event, trailer].map(item => 'data: ' + JSON.stringify(item) + '\n\n').join(''),
      { headers: { 'content-type': 'text/event-stream' } });
  });
  const contents = [{ role: 'user', parts: [{ text: 'fixture' }] }];
  return async (tools, calls, toolConfig) => {
    const response = new PassThrough();
    response.writeHead = status => { response.statusCode = status; response.headersSent = true; };
    let body = '';
    response.on('data', chunk => { body += chunk; });
    reply = calls;
    const before = posts.length;
    const request = { sessionId: 'fixture', contents, tools, toolConfig };
    const result = await route.handle({ model, request }, response);
    assert.equal(posts.length, before + 1, 'no extra provider generation');
    const parts = body.split('\n').filter(line => line.startsWith('data: '))
      .flatMap(line => JSON.parse(line.slice(6)).response.candidates?.[0]?.content?.parts || []);
    if (parts.length) {
      contents.push({ role: 'model', parts }, { role: 'model', parts: parts.map(({ functionCall: { name, id } }) =>
        ({ functionResponse: { name, id, response: { result: 'ok' } } })) });
    }
    return { body, status: response.statusCode, result, names: parts.map(p => p.functionCall.name), post: posts.at(-1) };
  };
}

for (const protocol of ['chat', 'responses', 'subscription']) {
  test(protocol + ' execution preserves the offered batch across 502s and screens unsolicited phase changes', async t => {
    const send = fixture(t, protocol);
    const tools = declare(edits);
    assert.deepEqual((await send(tools, ['edit_file'])).names, ['edit_file']);
    const failure = await send(tools, null);
    assert.equal(failure.result.transportFailures[0].httpStatus, 502);
    assert.deepEqual((await send(tools, null)).post, failure.post);
    const mixed = await send(tools, ['enter_plan_mode', ...edits]);
    assert.deepEqual(mixed.post, failure.post);
    assert.deepEqual(mixed.names, edits);
    assert.equal(mixed.result.unofferedCalls, 1);
    assert.deepEqual(mixed.result.phaseTools, { blockedEnter: 1, edit: 1 });
    const inventory = new Inventory();
    inventory.externalCall('/agy-lab-external/v1internal:streamGenerateContent', mixed.result);
    assert.deepEqual(inventory.snapshot()[0].recentCalls[0].phaseTools, { blockedEnter: 1, edit: 1 });
    inventory.close();
    const denied = await send(tools, ['exit_plan_mode']);
    assert.equal(denied.status, 400);
    assert.doesNotMatch(denied.body, /functionCall/);
    assert.equal(denied.result.unofferedCalls, 1);
    assert.deepEqual(denied.result.phaseTools, { blockedExit: 1 });
    if (protocol === 'chat') {
      assert.equal(denied.result.usageReports, 1);
      assert.equal(denied.result.usage.promptTokenCount, 120);
      assert.equal(denied.result.usage.outputTokenCount, 7);
      assert.doesNotMatch(denied.body, /usageMetadata/);
    }
    const transition = await send(declare(['enter_plan_mode']), ['enter_plan_mode']);
    assert.deepEqual(transition.names, ['enter_plan_mode']);
    assert.deepEqual(transition.result.phaseTools, { enter: 1 });
    assert.deepEqual((await send(tools, [...edits, 'enter_plan_mode'])).names, edits);
  });
}

test('missing declarations never authorize phase changes, while an explicit list limits all tools', async t => {
  const send = fixture(t, 'chat');
  assert.equal((await send(undefined, ['enter_plan_mode'])).status, 400);
  assert.deepEqual((await send(undefined, ['read_file', 'exit_plan_mode'])).names, ['read_file']);
  assert.equal((await send([], ['exit_plan_mode'])).status, 400);
  assert.equal((await send(declare(['edit_file']), ['search_web'])).status, 400);
  const restricted = { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['edit_file'] } };
  const calls = ['enter_plan_mode', 'edit_file'];
  assert.deepEqual((await send(declare(calls), calls, restricted)).names, ['edit_file']);
});
