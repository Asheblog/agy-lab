'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { ExecutorWindows } = require('../lab/executor-window.cjs');
const { agyLabExecutorBudget } = require('../lab/executor-budget.cjs');
const { createNativeRoute } = require('../lab/native-route.cjs');
const { SlotTable } = require('../lab/native-models.cjs');
const { SignatureStore } = require('../lab/native-signatures.cjs');
const { PromptStability } = require('../lab/prompt-stability.cjs');
const { generate, requestFor: chatRequest } = require('../lab/provider.cjs');
const { requestFor: responsesRequest } = require('../lab/responses.cjs');
const { mockUpstream } = require('./helpers/upstream-http.cjs');

const system = { role: 'developer', content: 'Work on the assigned task.' };
const goal = { role: 'user', content: 'Keep the original task.' };
const latest = { role: 'user', content: 'Finish the current task.' };
const history = Array.from({ length: 20 }, (_, i) => ({ role: 'assistant', content: i + 'x'.repeat(1900) }));
const bind = (windows, result = {}, extra) =>
  windows.bind({ session: 'one', model: 'worker', limit: 8000, result, ...extra });
const request = (role, text) => ({ role, parts: [{ text }] });

const image = { inlineData: { mimeType: 'image/png', data: 'iVBORw0KGgo=' } };
const call = name => ({ functionCall: { id: name, name, args: {} } });
const resultPart = (name, response, parts) => ({ functionResponse: { id: name, name, response, parts } });
const modelParts = (...parts) => ({ role: 'model', parts });
const connection = { model: 'fixture', baseUrl: 'https://api.openai.com/v1' };

test('executor keeps the latest user instruction and the whole image tool exchange on both APIs', () => {
  const input = {
    systemInstruction: request('system', 'RULES '.repeat(2700)),
    contents: [
      request('user', 'Original assignment'),
      modelParts(call('exit_plan_mode')),
      modelParts(resultPart('exit_plan_mode', 'Review the deployment path in staging. '.repeat(400))),
      request('user', 'Deploy only in staging'),
      modelParts(call('open_artifact')),
      modelParts(resultPart('open_artifact', 'see attachment', [image])),
    ],
  };
  for (const [build, field] of [[chatRequest, 'messages'], [responsesRequest, 'input']]) {
    const full = build(connection, input)[field];
    const result = {};
    const limited = build(connection, input, undefined, { executorWindow: bind(new ExecutorWindows(), result) });
    assert.equal(result.executorWindow.shortened, true);
    assert.ok(result.executorWindow.estimatedTokens <= 8000);
    assert.deepEqual(limited[field].slice(-4), full.slice(-4));
    assert.match(JSON.stringify(limited), /Deploy only in staging/);
  }
});

test('parallel tool attachments stay with their batch, including when mixed with user input', () => {
  const attachment = { inlineData: { mimeType: 'text/plain', data: Buffer.from('tool file').toString('base64') } };
  const contents = [
    request('user', 'Original task ' + 'a'.repeat(12000)),
    modelParts(call('first_tool'), call('second_tool')),
    modelParts(resultPart('second_tool', 'second result', [attachment])),
    modelParts(resultPart('first_tool', 'first result')),
    ...history.map(item => request('model', item.content)),
  ];
  for (const build of [chatRequest, responsesRequest]) {
    const windows = new ExecutorWindows();
    const send = items => JSON.stringify(build(connection, { contents: items }, undefined, { executorWindow: bind(windows) }));
    const plain = send(contents);
    assert.match(plain, /Original task/);
    assert.doesNotMatch(plain, /tool file|first_tool|second_tool|first result|second result/);
    const mixed = send(contents.toSpliced(3, 0, request('user', 'Updated task')));
    for (const part of ['tool file', 'first_tool', 'second_tool', 'first result', 'second result', 'Updated task']) {
      assert.ok(mixed.includes(part), part);
    }
    const own = send([...contents, { role: 'user', parts: [image, { text: 'Review my image' }] }]);
    assert.match(own, /Review my image/);
    assert.ok(own.includes(image.inlineData.data));
    assert.doesNotMatch(own, /tool file|first_tool|second_tool/);
  }
});

test('the planner receives the entire trajectory again after a long execution handoff', async t => {
  const sent = [];
  mockUpstream(t, async (url, options) => {
    const body = JSON.parse(options.body);
    sent.push(body.input);
    const output = [{ type: 'message', content: [{ type: 'output_text', text: 'Done' }] }];
    return new Response(`data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed', output } })}\n\n`);
  });
  const connection = { id: 'same', model: 'gpt-6.1-terra', baseUrl: 'https://api.openai.com/v1',
    authType: 'siwc', effortOverride: ['max'], contextTokens: 512000, orchestratorContextTokens: 353000 };
  const route = createNativeRoute({
    getConnection: () => ({ ...connection, siwcAccountId: 'local-fixture', apiKey: 'fake' }),
    listConnections: () => [connection], generate, slotTable: new SlotTable(), signatures: new SignatureStore(),
    stability: new PromptStability(), includeOrchestratorExec: true,
  });
  const { models } = route.rewriteCatalogue({ models: {}, agentModelSorts: [{ groups: [] }] });
  const planner = 'agy-ext-same-max', executor = 'agy-ext--exec-same-max';
  const checkpoint = id => models[id].maxTokens - Math.max(40000, models[id].maxOutputTokens);
  assert.equal(checkpoint(planner), 512000);
  assert.ok(checkpoint(executor) > checkpoint(planner));
  assert.equal(agyLabExecutorBudget(checkpoint(executor)), 353000);

  // Simulate the observed 369K -> 353K handoff on an otherwise unmodified host history.
  const contents = [request('user', 'Make all changes'), ...Array.from({ length: 123 }, (_, i) =>
    request('model', 'step ' + i + ' ' + 'abc'.repeat(3000))), request('user', 'review this')];
  const invoke = async (model, geminiRest = false) => {
    const tools = [{ functionDeclarations: [{ name: 'read_file', parameters: { type: 'OBJECT' } }] }];
    const input = { sessionId: 's1', systemInstruction: { parts: [{ text: 'System' }] }, contents, tools };
    const response = { on() {}, writeHead(code) { this.statusCode = code; }, write() { return true; }, end() {} };
    const result = await route.handle({ model, requestType: 'agent', request: input }, response,
      { geminiRest, cacheSessionId: 's1', cliReferences: false });
    assert.equal(response.statusCode, 200);
    return result;
  };
  await invoke(planner);
  const execution = await invoke(executor);
  assert.ok(execution.executorWindow.estimatedTokens <= 353000);
  assert.ok(execution.executorWindow.sentItems < execution.executorWindow.originalItems);
  contents.push(request('model', 'completed work'));
  await invoke(executor, true);
  const review = await invoke(planner);
  assert.equal(sent.length, 4);
  assert.equal(review.executorWindow, undefined);
  assert.equal(sent[0].length, 126);
  assert.equal(sent[1].at(1).content, 'Make all changes');
  assert.equal(sent[1].at(-1).content, 'review this');
  assert.deepEqual(sent[2].slice(0, -1), sent[1]);
  assert.deepEqual(sent[3].slice(0, -1), sent[0]);
  assert.equal(sent[3].at(-1).content, 'completed work');
});

test('both wire formats retain the handoff and complete parallel batches, including encrypted reasoning', () => {
  const handoff = [
    { type: 'reasoning', encrypted_content: 'opaque' },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Plan' }] },
    { type: 'function_call', name: 'exit_plan_mode', call_id: 'a' },
    { type: 'function_call', name: 'second', call_id: 'b' },
    { type: 'function_call_output', call_id: 'b', output: 'OK' },
    { type: 'function_call_output', call_id: 'a', output: 'OK' },
  ];
  const chat = [
    { role: 'assistant', tool_calls: ['exit_plan_mode', 'second'].map((name, id) => ({ id, function: { name } })) },
    { role: 'tool', tool_call_id: 1, content: 'done' }, { role: 'tool', tool_call_id: 0, content: 'done' },
  ];
  for (const [key, batch] of [['input', handoff], ['messages', chat]]) {
    const update = { role: 'user', content: 'new instructions' };
    const items = [system, goal, ...batch, ...history, update, latest];
    const body = { [key]: items, tools: [{ name: 'work' }] };
    const copy = structuredClone(body);
    const sent = bind(new ExecutorWindows(), {}, { historyUpdates: [{ text: update.content }] }).apply(body);
    assert.deepEqual(body, copy);
    assert.deepEqual(sent[key].slice(0, 2 + batch.length), [system, goal, ...batch]);
    assert.deepEqual(sent[key].slice(-2), [update, latest]);
    assert.ok(sent[key].length < items.length);
    assert.equal(sent.tools, body.tools);
  }
});

test('honors reported prefix usage and never carries a cut across a rewind, session or changed tools', () => {
  const windows = new ExecutorWindows();
  const original = { input: [system, goal, ...history.slice(0, 10), latest] };
  const first = bind(windows);
  assert.equal(first.apply(original), original);
  first.report({ promptTokenCount: 7990 });
  const longer = { input: [...original.input, history[10]] };
  const shortened = bind(windows).apply(longer);
  assert.ok(shortened.input.length < longer.input.length);
  assert.deepEqual(bind(windows).apply(longer), shortened);
  assert.equal(bind(windows, {}, { session: 'another' }).apply(longer), longer);
  assert.equal(bind(windows, {}, { model: 'another' }).apply(longer), longer);
  const edit = structuredClone(longer);
  edit.input[1].content = 'Changed goal';
  assert.equal(bind(windows).apply(edit), edit);
  const changed = { ...longer, tools: [{ name: 'other' }] };
  assert.equal(bind(windows).apply(changed), changed);
  assert.equal(bind(windows).apply(original), original);
  assert.doesNotMatch(JSON.stringify([...windows.sessions]), /original task|current task|Changed goal/);
});

test('fails before sending if fixed instructions and current task alone exceed the window', () => {
  const body = { input: [system, latest], tools: [{ name: 'tool', description: '文'.repeat(10000) }] };
  assert.throws(() => bind(new ExecutorWindows()).apply(body), /编排执行上下文不足/);
});

test('a single huge tool result is excerpted on the executor copy and stays stable next turn', () => {
  const windows = new ExecutorWindows();
  const large = 'start' + '大'.repeat(30000) + 'end';
  const tool = { type: 'function_call_output', call_id: 'long', output: large };
  const call = { type: 'function_call', call_id: 'long', name: 'read_file', arguments: '{"start":123}' };
  const original = { input: [system, goal, call, tool] };
  const sent = bind(windows).apply(original);
  assert.equal(tool.output, large);
  assert.equal(sent.input[2], call);
  assert.match(sent.input[3].output, /^start.*shortened.*end$/s);
  assert.equal(sent.input[3].call_id, call.call_id);
  assert.ok(sent.input[3].output.length < 6000);
  const again = bind(windows).apply({ input: [...original.input, latest] });
  assert.deepEqual(again.input.slice(0, -1), sent.input);
});

test('a short execution request does not affect the planner tool prefix or subscription session', async t => {
  const sent = [];
  mockUpstream(t, async (_, options) => {
    sent.push({ body: JSON.parse(options.body), session: options.headers['session-id'] });
    const output = [{ type: 'message', content: [{ type: 'output_text', text: 'OK' }] }];
    return new Response(`data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed', output } })}\n\n`);
  });
  const row = { id: 'abc', authType: 'siwc', model: 'gpt-5', baseUrl: 'https://api.openai.com/v1' };
  const route = createNativeRoute({ generate, includeOrchestratorExec: true,
    listConnections: () => [row], getConnection: () => ({ ...row, siwcAccountId: 'fixture', apiKey: 'fake' }),
    stability: new PromptStability(), signatures: new SignatureStore() });
  for (const isExecutor of [false, true, false]) {
    const model = isExecutor ? 'agy-ext--exec-abc-high' : 'agy-ext-abc-high';
    const tools = [{ functionDeclarations: [{ name: isExecutor ? 'edit' : 'read', parameters: { type: 'OBJECT' } }] }];
    const body = { sessionId: 'common', contents: [request('user', 'run task')], tools };
    const result = await route.handle({ model, request: body },
      { on() {}, writeHead() {}, write() { return true; }, end() {} });
    assert.ok(!result.failed);
    if (isExecutor) assert.equal(result.executorWindow.shortened, false);
  }
  assert.deepEqual(sent[0], sent[2]);
  assert.notEqual(sent[0].session, sent[1].session);
  assert.deepEqual(sent[1].body.tools.map(tool => tool.name), ['edit']);
});

test('a tool choice change keeps the previous executor prefix and the current tool policy', () => {
  for (const field of ['input', 'messages']) {
    const windows = new ExecutorWindows();
    const items = [system, goal, ...history];
    const tools = [{ name: 'read_file' }, { name: 'enter_plan_mode' }];
    const first = bind(windows).apply({ [field]: items, tools, tool_choice: 'required' });
    assert.ok(first[field].length < items.length);
    const next = bind(windows).apply({ [field]: [...items, latest], tools });
    assert.equal(next.tool_choice, undefined);
    assert.deepEqual(next[field], [...first[field], latest]);
    const restricted = { type: 'allowed_tools', mode: 'auto', tools: [{ type: 'function', name: 'read_file' }] };
    const last = bind(windows).apply({ [field]: [...items, latest], tools, tool_choice: restricted });
    assert.deepEqual(last[field], next[field]);
    assert.equal(last.tool_choice, restricted);
  }
});

test('a larger current tool choice still consumes window budget after a usage report', () => {
  const windows = new ExecutorWindows();
  const first = bind(windows);
  const original = { input: [system, goal, ...history.slice(0, 9), latest] };
  first.apply(original);
  first.report({ promptTokenCount: 7950 });
  const tool_choice = { type: 'allowed_tools', tools: Array.from({ length: 25 }, (_, n) => ({ name: 'action_' + n })) };
  const changed = bind(windows).apply({ ...original, tool_choice });
  assert.ok(changed.input.length < original.input.length);
  assert.equal(changed.tool_choice, tool_choice);
  assert.deepEqual(changed.input.at(-1), latest);
});
