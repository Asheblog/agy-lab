'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { PromptStability } = require('../lab/prompt-stability.cjs');
const { prepareLocalTools } = require('../lab/native-web-search.cjs');

function requestFor(names, config) {
  const contents = [{ role: 'user', parts: [{ text: 'test' }] }];
  return {
    contents, tools: [{ functionDeclarations: names.map(name => ({ name })) }],
    toolConfig: { functionCallingConfig: config },
  };
}

test('only the native CLI local search is excluded, without granting any new tool', () => {
  const request = requestFor(['search_web', 'read_file', 'mcp_search_web'], {
    mode: 'ANY', allowedFunctionNames: ['search_web', 'mcp_search_web'],
  });
  request.contents.push({ role: 'model', parts: [{ functionCall: { name: 'search_web', id: 'prior' } }] });
  const history = structuredClone(request.contents);
  prepareLocalTools(request);
  assert.deepEqual(request.contents, history);
  assert.deepEqual(request.tools[0].functionDeclarations.map(t => t.name), ['read_file', 'mcp_search_web']);
  assert.deepEqual(request.toolConfig.functionCallingConfig, { mode: 'ANY', allowedFunctionNames: ['mcp_search_web'] });

  const optional = requestFor(['search_web', 'read_file'], { mode: 'AUTO', allowedFunctionNames: ['search_web'] });
  prepareLocalTools(optional);
  assert.equal(optional.toolConfig.functionCallingConfig.mode, 'NONE');
  const required = requestFor(['search_web', 'read_file'], { mode: 'ANY', allowedFunctionNames: ['search_web'] });
  assert.match(prepareLocalTools(required), /agy-lab mode google/);
});

test('a cached tool table never restores search after a native client or permission change', () => {
  for (const sessionOnly of [true, false]) {
    const cache = new PromptStability();
    const apply = request => cache.apply('test', request, { sessionId: 'session', sessionOnly, describeUnavailable: true });
    const names = result => result.request.tools[0].functionDeclarations.map(t => t.name);
    const full = requestFor(['search_web', 'read_file']);
    assert.deepEqual(names(apply(full)), ['search_web', 'read_file']);
    const limited = apply(requestFor(['read_file']));
    assert.deepEqual(names(limited), ['read_file']);
    assert.deepEqual([...limited.offered], ['read_file']);
    const restricted = requestFor(['search_web', 'read_file'], { allowedFunctionNames: ['read_file'] });
    assert.deepEqual(names(apply(restricted)), ['read_file']);
    assert.deepEqual(names(apply(full)), ['search_web', 'read_file']);
  }
});
