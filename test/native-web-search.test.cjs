'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createNativeWebSearch } = require('../lab/native-web-search.cjs');

const miss = 'GenerateContent failed: Error 404, Message: Unknown local Gemini model or request';
const call = { name: 'search_web', id: 'web-1', args: { query: 'test', domain: ' example.invalid ' } };
const auth = 'Bearer google-fixture';
const envelope = {
  project: 'test-project', model: 'agy-ext-gpt', requestType: 'agent',
  request: { sessionId: '123', tools: [{ functionDeclarations: [{ name: 'search_web' }] }] },
};
const catalogue = {
  webSearchModelIds: ['disabled', 'agy-ext-gpt', 'missing', 'search'],
  models: { 'agy-ext-gpt': {}, disabled: { disabled: true }, search: {} },
};
const result = {
  response: { candidates: [{
    content: { parts: [{ thought: true, text: 'private' }, { text: 'summary' }] },
    groundingMetadata: { groundingChunks: [
      { web: { uri: 'file:///private' } }, { web: { uri: 'https://u:p@example.invalid' } },
      { web: { uri: 'https://example.invalid/', title: 'Test' } },
    ] },
  }] },
};

function history(error = miss, source = call, id = source.id) {
  return [
    { role: 'model', parts: [{ functionCall: source }] },
    { role: 'model', parts: [{ functionResponse: { id, name: source.name, response: { error } } }] },
  ];
}

const toolResult = contents => contents.at(-1).parts[0].functionResponse.response;

test('a matching local routing failure needs an emitted search and the original Google and provider identities', async () => {
  const bind = createNativeWebSearch();
  const post = assert.fail;
  const original = bind(envelope, auth, post)('account-A');
  assert.equal(bind(envelope, undefined, post), undefined);
  assert.equal(bind({ ...envelope, project: undefined }, auth, post), undefined);
  assert.equal(bind({ ...envelope, requestType: 'checkpoint' }, auth, post), undefined);
  const pending = history();
  await original.recover(pending);
  assert.deepEqual(toolResult(pending), { error: miss });
  original.emitted([{ functionCall: call }]);
  for (const other of [
    bind(envelope, 'Bearer switched', post)('account-A'),
    bind(envelope, auth, post)('account-B'),
    bind({ ...envelope, project: 'switched' }, auth, post)('account-A'),
    bind({ ...envelope, model: 'agy-ext-gpt2' }, auth, post)('account-A'),
    bind({ ...envelope, request: { ...envelope.request, sessionId: 'switched' } }, auth, post)('account-A'),
  ]) {
    const contents = history();
    await other.recover(contents);
    assert.deepEqual(toolResult(contents), { error: miss });
  }
  for (const contents of [
    history(miss, { ...call, args: { query: 'different' } }),
    history(miss, { ...call, name: 'run_command' }),
    history(miss, call, 'mismatched-id'),
  ]) {
    await original.recover(contents);
    assert.deepEqual(toolResult(contents), { error: miss });
  }
});

test('native successes, permission errors and unrelated 404s never initiate a paid search', async () => {
  let attempts = 0;
  for (const error of ['permission denied', 'GenerateContent failed: Error 403, Message: Access denied',
    'GenerateContent failed: Error 429, Message: quota', 'GenerateContent failed: Error 404, Message: Not found', null]) {
    const bind = createNativeWebSearch();
    const turn = bind(envelope, auth, async () => { attempts++; })('account');
    turn.emitted([{ functionCall: call }]);
    const contents = history(error);
    if (!error) contents[1].parts[0].functionResponse.response = { output: 'success' };
    const expected = structuredClone(contents);
    await turn.recover(contents);
    assert.deepEqual(contents, expected);
    await turn.recover(history());
  }
  assert.equal(attempts, 0);
});

test('concurrent or repeated copies of a failed call share one search and return only the visible result', async () => {
  const bind = createNativeWebSearch();
  const requests = [];
  const post = async (url, value) => {
    requests.push([url, value]);
    return url.endsWith('fetchAvailableModels') ? catalogue : result;
  };
  const turn = () => bind(envelope, auth, post)('account');
  turn().emitted([{ functionCall: call }]);
  const copies = [history(), history()];
  await Promise.all(copies.map(contents => turn().recover(contents)));
  assert.deepEqual(toolResult(copies[0]), { output: 'summary\n\nSources:\n[1] [Test](https://example.invalid/)' });
  assert.deepEqual(toolResult(copies[0]), toolResult(copies[1]));
  assert.equal(requests.length, 2);
  assert.equal(requests[1][1].model, 'search');
  assert.equal(requests[1][1].request.contents[0].parts[0].text, 'test site:example.invalid');
});

test('search quota and unavailable models surface once without disclosing upstream errors or guessing a model', async () => {
  for (const available of [true, false]) {
    const requests = [];
    const bind = createNativeWebSearch();
    const turn = bind(envelope, auth, async url => {
      requests.push(url);
      if (url.endsWith('fetchAvailableModels')) return available ? catalogue : { models: {} };
      throw Object.assign(new Error('private-project'), { statusCode: 429 });
    })('account');
    turn.emitted([{ functionCall: call }]);
    const contents = history();
    await turn.recover(contents);
    await turn.recover(history());
    assert.equal(requests.length, available ? 2 : 1);
    assert.match(toolResult(contents).error, available ? /HTTP 429/ : /no available search model/);
    assert.doesNotMatch(toolResult(contents).error, /private-project/);
  }
});

test('only current, allowed, unambiguous search calls can recover', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const requests = [];
  const post = async path => {
    requests.push(path);
    return path.endsWith('fetchAvailableModels') ? catalogue : result;
  };
  const bind = createNativeWebSearch();
  const turn = bind(envelope, auth, post)('account');
  const disabled = { ...envelope.request, toolConfig: { functionCallingConfig: { mode: 'NONE' } } };
  bind({ ...envelope, request: disabled }, auth, post)?.('account').emitted([{ functionCall: call }]);
  await turn.recover(history());
  turn.emitted([{ functionCall: call }]);
  t.mock.timers.tick(121_000);
  await turn.recover(history());
  assert.equal(requests.length, 0);

  const second = { ...call, id: 'web-2', args: { query: 'other query' } };
  const parts = [{ functionCall: call }, { functionCall: second }];
  turn.emitted(parts);
  const noId = { name: 'search_web', response: { error: miss } };
  await turn.recover([{ role: 'model', parts }, { role: 'model', parts: [{ functionResponse: noId }] }]);
  assert.equal(requests.length, 0);
  const results = [history(miss, second)[1], history()[1]];
  await turn.recover([{ role: 'model', parts }, ...results]);
  assert.deepEqual(requests, ['/v1internal:fetchAvailableModels', '/v1internal:generateContent', '/v1internal:generateContent']);
});
