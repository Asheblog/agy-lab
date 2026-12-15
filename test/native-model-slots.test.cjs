'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { SlotTable, injectCatalogue, skippedLevels } = require('../lab/native-models.cjs');

const astra = {
  id: 'gateway', baseUrl: 'http://127.0.0.1:57334/v1', model: 'gpt-6.3-astra',
  effortOverride: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
};
const options = { includeOrchestratorExec: true };
const planners = {
  models: {
    first: { model: 'MODEL_PLACEHOLDER_M525', maxTokens: 1048576, maxOutputTokens: 262144 },
    second: { model: 'MODEL_PLACEHOLDER_M532', maxTokens: 240000 },
  },
};

function savedTable(t, initial) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lab-slot-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'slots.json');
  fs.writeFileSync(file, JSON.stringify(initial));
  return () => new SlotTable(file);
}

function historicalSlots(first, last) {
  return Object.fromEntries(Array.from({ length: last - first + 1 }, (_, i) =>
    ['agy-ext--exec-retired' + i, first + i]));
}

test('a full legacy directory loads all seven gateway levels and their execution windows after restart', t => {
  const previous = { ...historicalSlots(1202, 1650), 'agy-ext-keep-high': 1200, 'agy-ext--exec-keep-high': 1201 };
  const reopen = savedTable(t, previous);
  const keep = { ...astra, id: 'keep', effortOverride: ['high'] };
  const result = injectCatalogue(planners, [keep, astra], reopen(), options);
  assert.deepEqual(result.skipped, []);
  const variants = [...result.variants.values()].filter(v => v.connectionId === astra.id);
  assert.equal(variants.length, 28);
  assert.equal(variants.filter(v => !v.orchestratorExec).length, 7);
  const saved = reopen().readState();
  for (const [id, slot] of Object.entries(previous)) assert.equal(saved[id], slot);
  assert.equal(new Set(Object.values(saved)).size, Object.keys(saved).length);
  assert.equal(result.catalogue.models['agy-ext-keep-high'].model, 'MODEL_PLACEHOLDER_M1200');
  assert.equal(result.catalogue.models['agy-ext--exec-keep-high'].model, 'MODEL_PLACEHOLDER_M1201');
  for (const connections of [[astra, keep], [keep], [keep, astra]]) {
    const next = injectCatalogue(planners, connections, reopen(), options);
    assert.deepEqual(next.skipped, []);
    assert.deepEqual(reopen().readState(), saved);
  }
});

test('expanded placeholders respect native numeric enums, prior official slots and retired choices', t => {
  const reopen = savedTable(t, historicalSlots(1200, 1650));
  const original = { models: { native: { model: 1863 }, second: { model: 'MODEL_PLACEHOLDER_M1199' } } };
  injectCatalogue(original, [], reopen());
  const first = { ...astra, effortOverride: ['high'] };
  const before = injectCatalogue({}, [first], reopen(), options).catalogue.models;
  assert.equal(before['agy-ext-gateway-high'].model, 'MODEL_PLACEHOLDER_M862');
  assert.equal(before['agy-ext--exec-gateway-high'].model, 'MODEL_PLACEHOLDER_M1198');
  const next = injectCatalogue({}, [{ ...first, id: 'second' }], reopen(), options).catalogue.models;
  assert.equal(next['agy-ext-second-high'].model, 'MODEL_PLACEHOLDER_M861');
  assert.equal(next['agy-ext--exec-second-high'].model, 'MODEL_PLACEHOLDER_M1197');
  assert.deepEqual(injectCatalogue({}, [first], reopen(), options).catalogue.models, before);
});

test('hidden execution windows leave room for new picker choices, even after an old directory fills', t => {
  const reopen = savedTable(t, historicalSlots(864, 1650));
  t.mock.method(console, 'error', () => {});
  const result = injectCatalogue(planners, [astra], reopen(), options);
  assert.equal(result.variants.size, 7);
  assert.equal(result.skipped.length, 21);
  assert.deepEqual(skippedLevels(result.skipped), { regular: 0, execution: 7 });
  assert.ok(result.skipped.every(v => v.orchestratorExec));
  const reserved = new Set(Object.values(reopen().readState()));
  const cli = injectCatalogue({}, [{ ...astra, id: 'new' }], reopen());
  assert.equal(cli.variants.size, 7);
  for (const id of cli.variants.keys()) assert.ok(!reserved.has(reopen().readState()[id]));
});

test('a missing picker slot cannot leave an orphaned executor or demand its own planner window', t => {
  const reopen = savedTable(t, {
    ...historicalSlots(800, 1647),
    'agy-ext-live': 1648, 'agy-ext--exec-live': 1649, 'agy-ext--exec-gone': 1650,
  });
  const live = { id: 'live', baseUrl: astra.baseUrl, model: 'coder', contextTokens: 100000 };
  const gone = { ...live, id: 'gone', contextTokens: 500000 };
  t.mock.method(console, 'error', () => {});
  const result = injectCatalogue({}, [gone, live], reopen(), options);
  assert.deepEqual([...result.variants.keys()], ['agy-ext-live', 'agy-ext--exec-live']);
  assert.deepEqual(result.skipped.map(v => v.id), ['agy-ext-gone']);
  assert.deepEqual(skippedLevels(result.skipped), { regular: 1, execution: 0 });
  assert.equal(result.catalogue.models['agy-ext--exec-live'].tagDescription, undefined);
});
