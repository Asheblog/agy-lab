'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { SlotTable, injectCatalogue, resolveVariant } = require('../lab/native-models.cjs');

const source = fs.readFileSync(path.join(__dirname, '../scripts/orchestrator_picks.js'), 'utf8');
const resolve = vm.runInNewContext(source + '\nagyLabExecutionPair');
const row = (id, contextTokens, settings) => ({
  id, model: 'gpt-6', authType: 'siwc', effortOverride: ['high'], contextTokens, ...settings,
});
const standard = row('normal', 512000);
const large = row('large', 800000);
const worker = row('worker', 200000, { fastMode: true });
const workerId = 'agy-ext-worker-fast-high';
const official = {
  'google-a': { model: 'MODEL_PLACEHOLDER_M532', maxTokens: 1048576, maxOutputTokens: 262144 },
  'google-b': { model: 'MODEL_PLACEHOLDER_M525', maxTokens: 1048576, maxOutputTokens: 262144 },
};

function fixture(rows, native = official, slots = new SlotTable()) {
  const catalogue = { models: native, agentModelSorts: [{ groups: [{ modelIds: Object.keys(native) }] }] };
  const result = injectCatalogue(catalogue, rows, slots, { includeOrchestratorExec: true });
  const choices = Object.entries(result.catalogue.models).map(([modelId, model]) => ({
    modelId, tagDescription: model.tagDescription, value: Number(model.model.split('_M')[1]),
  }));
  const option = id => choices.find(item => item.modelId === id);
  function select(planner, executor = workerId) {
    const pair = Object.freeze({ planModel: option(planner).value, executionModel: option(executor).value });
    const selected = resolve(pair, choices);
    if (!selected) return selected;
    assert.equal(selected.planModel, pair.planModel);
    return choices.find(item => item.value === selected.executionModel)?.modelId;
  }
  function limit(id) {
    const entry = result.catalogue.models[id];
    return entry.maxTokens - Math.max(entry.maxOutputTokens, 40000);
  }
  return { ...result, choices, option, select, limit };
}

test('simultaneous conversations switch planners independently, retaining the ordinary model and tier', () => {
  const rows = [standard, large, worker];
  const { select, limit, choices } = fixture(rows);
  const before = structuredClone(choices);
  const a = select('agy-ext-normal-high');
  const b = select('agy-ext-large-high');
  const c = select('google-a');
  assert.deepEqual([a, b, c, workerId].map(limit), [512000, 800000, 786432, 200000]);
  assert.equal(select('google-b'), c);
  assert.equal(select('agy-ext-normal-high'), a);
  assert.equal(select('agy-ext-large-high'), b);
  assert.equal(select('agy-ext-large-high', 'google-a'), 'google-a');
  assert.deepEqual(choices, before);
  for (const id of [a, b, c]) {
    const variant = resolveVariant(id, rows);
    assert.equal(variant.connectionId, worker.id);
    assert.equal(variant.effort, 'high');
    assert.equal(variant.serviceTier, 'fast');
    assert.equal(variant.contextTokens, limit(id));
  }
  assert.equal(resolveVariant(workerId, rows).contextTokens, 200000);
});

test('reported capacity caps automatic execution, a manual setting stays fixed until cleared', () => {
  const capped = { ...worker, providerContextTokens: 600000 };
  const slots = new SlotTable();
  const setup = executor => fixture([standard, large, executor], official, slots);
  const limits = f => ['agy-ext-normal-high', 'agy-ext-large-high', 'google-b'].map(id => f.limit(f.select(id)));
  const auto = setup(capped);
  assert.deepEqual(limits(auto), [512000, 600000, 600000]);
  assert.equal(auto.select('google-b'), auto.select('agy-ext-large-high'));
  const manual = setup({ ...capped, orchestratorContextTokens: 353000 });
  assert.deepEqual(limits(manual), [353000, 353000, 353000]);
  assert.equal(manual.limit(workerId), 200000);
  assert.deepEqual(limits(setup(capped)), [512000, 600000, 600000]);
});

test('numeric native checkpoint overrides win, absent model metadata uses the ordinary setting', () => {
  const flag = 'CASCADE_USE_EXPERIMENT_CHECKPOINTER';
  const model = experiments => ({ ...official['google-a'], modelExperiments: { experiments } });
  const base = { [flag]: { stringValue: '{"maxTokenLimit":710000}' } };
  const catalogues = [
    [model(base), 710000],
    [model({ ...base, 'checkpoint-variant': { stringValue: 'long' },
      [flag + '/long']: { stringValue: '{"maxTokenLimit":840000}' } }), 840000],
    [model({ [flag]: { stringValue: 'not-json' } }), 786432],
    [{ model: 'MODEL_PLACEHOLDER_M532', maxTokens: 64000, maxOutputTokens: 2000 }, 24000],
    [{ model: 'MODEL_PLACEHOLDER_M532' }, 200000],
  ];
  for (const [native, expected] of catalogues) {
    const { select, limit } = fixture([worker], { google: native });
    assert.equal(limit(select('google')), expected);
  }
});

test('editing the same planner reuses hidden enums for this executor only and rejects a missing slot', () => {
  const slots = new SlotTable();
  const initial = fixture([large, worker], {}, slots);
  const count = Object.keys(slots.readState()).length;
  const next = fixture([row('large', 760000), worker], {}, slots);
  const planner = 'agy-ext-large-high';
  assert.equal(initial.option(initial.select(planner)).value, next.option(next.select(planner)).value);
  assert.equal(Object.keys(slots.readState()).length, count);
  assert.equal(next.limit(next.select(planner)), 760000);
  assert.equal(initial.limit(initial.select(planner)), 800000);
  next.option(next.select(planner)).disabled = true;
  assert.equal(next.select(planner), null);
});
