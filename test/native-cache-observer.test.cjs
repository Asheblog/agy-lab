'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createNativeCacheObserver } = require('../lab/native-cache-observer.cjs');

function packet(options = {}) {
  return {
    project: 'private-project', requestType: 'agent',
    request: {
      sessionId: 'private-session', labels: { cascade_id: 'private-id', trajectory_id: 'private-branch' },
      systemInstruction: { parts: [{ text: 'private-rule' }] },
      generationConfig: { maxOutputTokens: 1024 },
      contents: [{ role: 'user', parts: [{ text: 'private-history' }] }],
      tools: [{ functionDeclarations: [{ name: 'private-tool' }] }],
      ...options,
    },
  };
}
const observe = (start, body = packet(), token = 'private-token', model = 'gemini-neon') =>
  start(body, model, token, false);
function response(cached, prompt = 268794) {
  return [
    { response: { usageMetadata: { promptTokenCount: prompt, ...cached } } },
    { response: { candidates: [{ finishReason: 'STOP' }], usageMetadata: { candidatesTokenCount: 153 } } },
  ];
}

test('new content, changed history and instruction fields are distinct, only counts and flags escape', () => {
  const start = createNativeCacheObserver();
  const original = packet();
  const first = observe(start, original)(response({ cachedContentTokenCount: 0 }));
  assert.equal(first.cacheStatus, 'zero');
  assert.equal(first.cachedTokens, 0);
  assert.equal(first.previousCall, undefined);
  const contents = [...original.request.contents, { role: 'model', parts: [{ text: 'private-2' }] }];
  const next = observe(start, packet({ contents }))(response({ cachedContentTokenCount: 266745 }, 270069));
  assert.equal(next.cacheStatus, 'hit');
  assert.equal(next.cachedTokens, 266745);
  assert.equal(next.previousCall, first.call);
  assert.equal(next.matchedContents, 1);
  assert.equal(next.firstChangedContent, undefined);
  assert.equal(next.sessionChanged || next.systemChanged || next.toolsChanged || next.generationConfigChanged, false);
  const edit = packet({ sessionId: 'private-new', contents: [contents[0]], systemInstruction: {},
    toolConfig: { functionCallingConfig: { mode: 'NONE' } }, generationConfig: {} });
  const third = observe(start, edit)(response({}));
  assert.equal(third.previousCall, next.call);
  assert.equal(third.firstChangedContent, 2);
  assert.equal(third.cacheStatus, 'unreported');
  assert.equal(third.cachedTokens, undefined);
  for (const field of ['sessionChanged', 'systemChanged', 'toolsChanged', 'generationConfigChanged']) {
    assert.equal(third[field], true);
  }
  assert.doesNotMatch(JSON.stringify([first, next, third]), /private-|authorization|Bearer/);
});

test('separate credentials, model, project, conversation, branch, and no inferred conversation', () => {
  const start = createNativeCacheObserver();
  const hot = observe(start)(response({}));
  const a = packet();
  for (const key of ['cascade_id', 'trajectory_id', 'model_enum']) {
    const other = packet({ labels: { ...a.request.labels, [key]: 'changed' } });
    assert.equal(observe(start, other)(response({})).previousCall, undefined);
  }
  assert.equal(observe(start, packet(), 'another-token')(response({})).previousCall, undefined);
  assert.equal(observe(start, { ...a, project: 'other' })(response({})).previousCall, undefined);
  assert.equal(observe(start, a, 'private-token', 'other-model')(response({})).previousCall, undefined);
  assert.equal(observe(start, packet({ labels: {} })), undefined);
  assert.equal(observe(start, { ...a, cascadeId: 'different' }), undefined);
  assert.equal(observe(start, a, ''), undefined);
  assert.equal(observe(start)(response({})).previousCall, hot.call);
});

test('failed streams and missing usage do not displace the last complete baseline', () => {
  const start = createNativeCacheObserver();
  const first = observe(start)(response({}));
  assert.equal(observe(start)(response({}).slice(0, 1)).cacheStatus, 'incomplete');
  const pending = response({ cachedContentTokenCount: 0 });
  pending[1].response.candidates[0].finishReason = 'FINISH_REASON_UNSPECIFIED';
  assert.equal(observe(start)(pending).cacheStatus, 'incomplete');
  assert.equal(observe(start)(response({}).slice(-1)).cacheStatus, 'no_usage');
  assert.equal(observe(start)(response({ cachedContentTokenCount: 99 }, 5)).cacheStatus, 'invalid');
  const earlier = observe(start);
  const later = observe(start)(response({}));
  assert.equal(later.previousCall, first.call);
  earlier(response({}));
  assert.equal(observe(start)(response({})).previousCall, later.call);
});

test('a checkpoint can shorten history and replace its first message together', () => {
  const start = createNativeCacheObserver();
  const input = packet().request.contents;
  observe(start, packet({ contents: [...input, ...input, ...input] }))(response({}));
  start({ ...packet(), requestType: 'checkpoint' }, 'gemini-neon', 'private-token', false);
  const summary = packet({ contents: [{ role: 'user', parts: [{ text: 'summary' }] }] });
  const next = observe(start, summary)(response({}));
  assert.equal(next.checkpointObserved, true);
  assert.equal(next.firstChangedContent, 1);
  assert.equal(next.historyShortened, true);
});

test('external activity and checkpoints are markers, never planner baselines', () => {
  const start = createNativeCacheObserver();
  const first = observe(start)(response({}));
  start(packet(), 'agy-ext--exec-fixture', 'private-token', true);
  start(packet(), 'agy-ext--exec-fixture', 'other-token', true);
  start({ ...packet(), requestType: 'checkpoint' }, 'agy-ext--exec-fixture', 'private-token', true);
  const later = observe(start)(response({}));
  assert.equal(later.externalRequests, 1);
  assert.equal(later.checkpointObserved, true);
  assert.equal(later.previousCall, first.call);
  const resumed = observe(start)(response({}));
  assert.equal(resumed.externalRequests, 0);
  assert.equal(resumed.checkpointObserved, false);
});

test('limits both the history processed per request and the number of retained baselines', () => {
  const start = createNativeCacheObserver();
  assert.equal(observe(start, packet({ contents: Array(4097).fill({}) })), undefined);
  observe(start)(response({}));
  for (let i = 0; i < 32; i++) observe(start, { ...packet(), project: String(i) })(response({}));
  assert.equal(observe(start)(response({})).previousCall, undefined);
});

test('locates tool ID and signature differences without exporting their values', () => {
  const start = createNativeCacheObserver();
  const call = (id, thoughtSignature) => observe(start, packet({ contents: [{ role: 'model', parts: [
    { functionCall: { id, name: 'read_file' }, thoughtSignature },
  ] }] }))(response({ cachedContentTokenCount: 0 }));
  call('private-A', 'private-sig-1');
  const id = call('private-B', 'private-sig-1');
  assert.equal(id.firstChangedContent, 1);
  assert.equal(id.toolIdsChangedAtDifference, true);
  assert.equal(id.signaturesChangedAtDifference, false);
  const signature = call('private-B', 'private-sig-2');
  assert.equal(signature.toolIdsChangedAtDifference, false);
  assert.equal(signature.signaturesChangedAtDifference, true);
  assert.doesNotMatch(JSON.stringify([id, signature]), /private-/);
});
