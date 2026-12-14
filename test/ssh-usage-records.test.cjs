'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { usageRecords, usageId } = require('../lab/ssh-usage-records.cjs');

const base = { conversationId: 'conversation-1', trajectoryId: 'private-trajectory', generatorOffset: 4, stepOffset: 22 };
const createdAt = '2026-12-14T08:30:12.004567890Z';
const usage = {
  inputTokens: '30', outputTokens: '20', cacheReadTokens: '70', thinkingOutputTokens: '13', responseOutputTokens: '7',
  messageId: 'private-message', responseId: 'private-response', responseHeader: { authorization: 'private-token' },
};

function generation(chat = {}) {
  return {
    executionId: 'private-execution', promptDebugStr: 'private-debug', stepIndices: [25, 23],
    plannerConfig: { planExecuteConfig: { executionModel: 'MODEL_PLACEHOLDER_M370' } },
    chatModel: {
      model: 'MODEL_PLACEHOLDER_M370', modelDisplayName: 'gpt-6.2-sol · ChatGPT 订阅 Fast (High)',
      chatStartMetadata: { createdAt, contextWindowMetadata: { estimatedTokensUsed: 1024, maxContextTokens: 524288 } },
      customMetadata: { request_id: 'private-request', key: 'private-custom' },
      timeToFirstToken: '15.234567s', streamingDuration: '2s', retries: 1,
      usage, responseModel: 'gpt-6.2-sol', systemPrompt: 'private-prompt', messagePrompts: ['private-message'],
      retryInfos: [{ error: 'private-error' }], ...chat,
    },
  };
}

function checkpoint(modelUsage = usage) {
  return {
    type: 'CORTEX_STEP_TYPE_CHECKPOINT', checkpoint: { sessionSummary: 'private-summary' },
    metadata: { createdAt, modelUsage, modelInfo: { displayName: 'Gemini 4 Neon', baseUrl: 'private-url' } },
  };
}

test('native ProtoJSON uses display labels, reported speed, context and token details without copying payloads', () => {
  const [row] = usageRecords({ ...base, generations: [generation()] });
  const requestHash = createHash('sha256').update('private-request').digest('hex');
  assert.deepEqual(row, {
    id: 'ssh:' + requestHash, conversationId: base.conversationId, generatorIndex: 4, stepIndex: 23,
    aliases: [usageId(usage.responseId), usageId(usage.messageId)], coveredSteps: [25, 23],
    model: 'gpt-6.2-sol · ChatGPT 订阅 Fast (High)', responseModel: 'gpt-6.2-sol', modelEnum: 1370,
    status: 'success', retries: 1, role: 'execution', context: { usedTokens: 1024, maxTokens: 524288 },
    timestampMs: Date.parse(createdAt), ttftMs: 15234.567, streamingMs: 2000, durationMs: 17234.567,
    inputTokens: 30, cacheReadTokens: 70, cacheHitPercent: 70, outputTokens: 20, thinkingTokens: 13, responseTokens: 7,
  });
  assert.doesNotMatch(JSON.stringify(row), /private-/);
});

test('request identities survive changed usage, reconnect offsets and missing provider identifiers', () => {
  const initial = generation({ customMetadata: {}, usage: { inputTokens: 30 } });
  const updated = generation({ customMetadata: {}, usage: { outputTokens: '52', inputTokens: 30 } });
  const first = usageRecords({ ...base, generations: [null, initial] })[0];
  const next = usageRecords({ ...base, generatorOffset: 5, generations: [updated] })[0];
  assert.equal(first.id, next.id);
  assert.equal(first.status, 'recorded');
  assert.equal(next.outputTokens, 52);
  assert.notEqual(first.id, usageRecords({ ...base, generations: [updated] })[0].id);
  assert.notEqual(first.id, usageRecords({ ...base, trajectoryId: 'other', generations: [null, updated] })[0].id);
  const replaced = generation({ customMetadata: {}, usage: { inputTokens: 30 },
    chatStartMetadata: { createdAt: '2026-12-14T08:31:00.000Z' } });
  assert.notEqual(first.id, usageRecords({ ...base, generations: [null, replaced] })[0].id);
  const rows = usageRecords({ ...base, generations: [generation({ customMetadata: {} }), generation({ customMetadata: {} })] });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, usageId(usage.responseId));
});

test('non-default provider and service tier are bounded, and only unambiguous slots label a checkpoint', () => {
  const first = generation({ usage: { ...usage, apiProvider: 'API_PROVIDER_OPENAI_VERTEX', serviceTier: 'priority' } });
  const second = generation({ modelDisplayName: 'Alternative · provider', customMetadata: { request_id: 'other' } });
  const cp = checkpoint({ model: 1370, inputTokens: 4 });
  delete cp.metadata.modelInfo;
  const [row, resolved] = usageRecords({ ...base, generations: [first], steps: [cp] });
  assert.equal(row.apiProvider, 31);
  assert.equal(row.serviceTier, 'priority');
  assert.equal(resolved.model, row.model);
  const ambiguous = usageRecords({ ...base, generations: [first, second], steps: [cp] });
  assert.equal(ambiguous.at(-1).model, '');
});

test('step timestamps fill in omitted timing fields, and planner/executor sources stay separate', () => {
  const planner = generation({
    model: 1532, modelDisplayName: 'Gemini 4 Neon (High)', responseModel: undefined, customMetadata: {},
    chatStartMetadata: {}, timeToFirstToken: undefined, streamingDuration: undefined, usage: { outputTokens: '210' },
  });
  planner.stepIndices = [22];
  const steps = [{ metadata: {
    createdAt, viewableAt: '2026-12-14T08:30:13.004Z', finishedGeneratingAt: '2026-12-14T08:30:15.004Z',
  } }];
  const executor = generation({ model: 1370, modelDisplayName: 'qwen/3-32b · server.example:8443' });
  const rows = usageRecords({ ...base, generations: [planner, executor], steps });
  assert.deepEqual(rows.map(r => [r.role, r.model, r.generatorIndex]), [
    ['planner', 'Gemini 4 Neon (High)', 4], ['execution', 'qwen/3-32b · server.example:8443', 5],
  ]);
  assert.deepEqual([rows[0].ttftMs, rows[0].streamingMs, rows[0].durationMs], [1000, 2000, 3000]);
  assert.equal(usageRecords({ ...base, generations: [planner] }).length, 0);
});

test('checkpoint usage and retry mirrors count once, excluding ordinary steps and covered generations', () => {
  const retry = checkpoint({ inputTokens: '0' });
  retry.type = 23;
  retry.metadata.retryInfos = [{ usage: { inputTokens: '9', responseId: 'retry' }, error: 'private-error' }];
  retry.checkpoint = { userIntent: 'private-intent' };
  const steps = [
    checkpoint(), // Same responseId as the generator.
    checkpoint({ outputTokens: 20 }), // Covered step index.
    checkpoint({ outputTokens: '20', messageId: 'checkpoint' }),
    checkpoint({ outputTokens: 20 }), // Covered step index.
    { ...checkpoint({ outputTokens: '18' }), type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE' },
    retry, retry,
  ];
  const rows = usageRecords({ ...base, generations: [generation()], steps });
  assert.deepEqual(rows.map(r => [r.stepIndex, r.role, r.outputTokens, r.inputTokens]), [
    [23, 'execution', 20, 30], [24, 'compaction', 20, 0], [27, 'checkpoint', 0, 9],
  ]);
  assert.doesNotMatch(JSON.stringify(rows), /private-/);
  assert.equal(usageRecords({ ...base, stepOffset: 24, steps: [steps[2]] })[0].id, rows[1].id);
});

test('rejects invalid counters, missing timestamps and secrets embedded in remote metadata', () => {
  const bad = generation({
    responseModel: 'https://user:private-token@example.com/', responseModelFull: 'sk-private-token',
    modelDisplayName: 'Bearer private-token', usage: { outputTokens: '123', serviceTier: 'foo\nprivate-token' },
    streamingDuration: 'NaNs', timeToFirstToken: '10', retries: -1,
  });
  bad.error = 'private-error';
  const rows = usageRecords({ ...base, generations: [
    bad, null, {}, generation({ usage: { inputTokens: '1e6', outputTokens: '-1', cacheReadTokens: true } }),
    generation({ chatStartMetadata: { createdAt: 'yesterday' } }),
  ], steps: [null, {}, checkpoint({ inputTokens: '18446744073709551615' })] });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'error');
  assert.equal(rows[0].durationMs, null);
  assert.doesNotMatch(JSON.stringify(rows), /private-/);
});
