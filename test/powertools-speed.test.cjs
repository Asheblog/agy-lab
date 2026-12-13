'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const powertoolsSource = path.join(root, 'build', 'source', 'agy-powertools');
const planner = 'Gemini 4 Neon (High)';
const executor = 'gpt-6.2-sol · ChatGPT 订阅 (High)';
const spaced = 'Local Model 7B · local.example (Low)';
const generation = (outputTokens, streamingMs, ttftMs, extra) => ({ outputTokens, streamingMs, ttftMs, ...extra });

function mixedCalls() {
  return [
    generation(200, 5000, 9000, { model: planner, role: 'planner' }),
    generation(400, 8000, 1000, { model: executor, role: 'execution' }),
    generation(1000, 1000, 49000, { model: executor, role: 'execution' }),
    generation(100, 300, 1000, { model: executor, role: 'execution' }),
    generation(19, 500, 5000, { model: executor, role: 'execution' }),
    generation(400, null, null, { model: spaced, durationMs: 20000 }),
    generation(5000, 1000, 1000, { kind: 'checkpoint' }),
  ];
}

test('weights recent qualified streaming calls without whole-request time or buffered tails', async () => {
  const { analyzePureStreamSpeed } = await import('../scripts/lab_speed_core.mjs');
  const result = analyzePureStreamSpeed(mixedCalls());
  assert.equal(result.mode, 'streaming');
  assert.equal(result.tps, 46.2); // 600 tokens / 13s, not the mean of 40 and 50.
  assert.equal(result.peakTps, 50);
  assert.equal(result.lastTps, null);
  assert.deepEqual(result.history.map(({ idx, tps, model }) => [idx, tps, model]), [[1, 40, planner], [2, 50, executor]]);
  const recent = analyzePureStreamSpeed([generation(900, 1000, 1000), ...Array.from({ length: 20 }, () => generation(40, 1000, 1000))]);
  assert.equal(recent.tps, 40);
  assert.equal(recent.sampleCount, 20);
  assert.equal(recent.history[0].idx, 2);
});

test('a display peak does not discard otherwise qualified faster samples', async () => {
  const { analyzePureStreamSpeed } = await import('../scripts/lab_speed_core.mjs');
  const result = analyzePureStreamSpeed([
    generation(120, 3000, 500),
    ...Array.from({ length: 5 }, () => generation(120, 2000, 500)),
  ]);
  assert.deepEqual([result.tps, result.lastTps, result.peakTps, result.sampleCount], [55.4, 60, 60, 6]);
});

test('session speed rejects outliers within a model without dropping a genuinely faster model', async () => {
  const { analyzePureStreamSpeed } = await import('../scripts/lab_speed_core.mjs');
  const slow = Array.from({ length: 4 }, () => generation(120, 3000, 500, { model: planner }));
  const fast = generation(450, 3000, 500, { model: executor });
  const calls = [...slow, fast];
  const shared = analyzePureStreamSpeed(calls);
  const options = { peakGroup: request => request.model };
  assert.deepEqual([shared.peakTps, shared.tps], [40, 40]);
  const grouped = analyzePureStreamSpeed(calls, options);
  assert.deepEqual([grouped.peakTps, grouped.tps], [150, 62]); // 930 tokens / 15s.
  const outlier = generation(2700, 3000, 500, { model: planner });
  const endToEnd = generation(2000, null, null, { model: spaced, durationMs: 1000 });
  const mixed = analyzePureStreamSpeed([...slow, outlier, fast, endToEnd], options);
  assert.deepEqual([mixed.peakTps, mixed.tps], [150, 62]);
});

test('a brief output burst after a long first-token wait cannot inflate streaming speed', async () => {
  const { analyzePureStreamSpeed } = await import('../scripts/lab_speed_core.mjs');
  const result = analyzePureStreamSpeed([
    generation(200, 4000, 500, { model: planner }),
    generation(800, 1600, 10000, { model: planner }),
  ]);
  assert.equal(result.mode, 'streaming');
  assert.deepEqual([result.peakTps, result.tps, result.lastTps], [50, 50, null]);
  assert.deepEqual(result.history.map(({ idx, tps }) => [idx, tps]), [[1, 50]]);
});

test('short-stream fallback still rejects tiny outputs; end-to-end needs whole-request time', async () => {
  const { analyzePureStreamSpeed } = await import('../scripts/lab_speed_core.mjs');
  const short = analyzePureStreamSpeed([generation(30, 120, 2500), generation(19, 300, 1500)]);
  assert.deepEqual([short.mode, short.tps, short.sampleCount, short.lastTps], ['streaming', 250, 1, null]);
  const tail = analyzePureStreamSpeed([generation(1000, 1000, 49000)]);
  assert.deepEqual([tail.mode, tail.tps, tail.lastDurationMs], ['effective', 20, 50000]);
  const burst = analyzePureStreamSpeed([generation(100, 50, 5000)]);
  assert.deepEqual([burst.mode, burst.tps, burst.lastDurationMs], ['effective', 19.8, 5050]);
  const noTiming = analyzePureStreamSpeed([generation(100, 50, null, { durationMs: 50 })]);
  assert.deepEqual([noTiming.mode, noTiming.tps], ['unavailable', null]);
});

test('session groups include native and external models without crowding planner calls out of history', async () => {
  const { buildLabSpeedSession } = await import('../scripts/powertools_speed_session.mjs');
  const sameModelOtherProvider = 'gpt-6.2-sol · api.openai.com (Low)';
  const fixtureKey = label => label.replace(/ \(\w+\)$/, '');
  const helpers = {
    modelIdentity: label => ({ id: fixtureKey(label) }),
    shortModelName: label => fixtureKey(label).split(' · ')[0],
    estimateCost: ({ model }) => model === planner ? 0.01 : model === spaced ? null : 0.02,
  };
  const first = generation(50, 1000, 500, { model: executor, role: 'execution' });
  const plan = generation(100, 2000, 600, { model: planner, role: 'planner', inputTokens: 250, cacheReadTokens: 750 });
  const context = { fullName: planner, role: 'planner', usedTokens: 1070, maxTokens: 4000 };
  const requests = [first, plan, ...Array.from({ length: 26 }, () => first),
    generation(90, 1000, 1000, { model: sameModelOtherProvider }), generation(60, 1000, 1000, { model: spaced })];
  const result = buildLabSpeedSession({ requests, contextWindow: { models: [context] } }, helpers);
  assert.deepEqual(result.models.map(({ role, isExternal, source }) => [role, isExternal, source]), [
    ['planner', false, ''], ['executor', true, 'ChatGPT 订阅'], [null, true, 'api.openai.com'], [null, true, 'local.example'],
  ]);
  assert.equal(result.models[0].context, context);
  assert.match(result.models[1].shortName, /ChatGPT 订阅/);
  assert.match(result.models[2].shortName, /api\.openai\.com/);
  assert.equal(result.activeModelKey, result.models[3].key);
  assert.deepEqual(result.overall.breakdown.map(({ calls, unpricedCalls, tps }) => [calls, unpricedCalls, tps]), [[1, 0, 50], [27, 0, 50], [1, 0, 90], [1, 1, 60]]);
  assert.equal(result.recentCalls.find(call => call.modelKey === result.models[0].key).cacheHitPercent, 75);
  assert.equal(result.recentCalls[0].modelKey, result.models[3].key);
  const externalOnly = buildLabSpeedSession({ requests: Array(52).fill(first) }, helpers);
  assert.equal(externalOnly.recentCalls.length, 50);
  assert.equal(externalOnly.recentCalls.at(-1).idx, 3);
  assert.deepEqual(externalOnly.models[0].recentCalls, externalOnly.recentCalls);
  assert.equal(externalOnly.overall.cost.nativeUsd, null);
  assert.deepEqual(externalOnly.overall.breakdown.map(({ isExternal, calls }) => [isExternal, calls]), [[true, 52]]);
});

function inspectPatch(text) {
  const files = new Map();
  let file, hunk;
  function finishHunk() {
    if (hunk == null) return;
    assert.deepEqual(hunk.counts, hunk.expected, hunk.header);
    hunk = undefined;
  }
  for (const line of text.slice(0, -1).split('\n')) {
    if (line.startsWith('diff --git ')) {
      finishHunk();
      const destination = line.split(' ')[3];
      file = [];
      files.set(destination, file);
    } else if (line.startsWith('@@ ')) {
      finishHunk();
      const match = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
      assert.ok(match, line);
      hunk = { header: line, expected: [Number(match[1] ?? 1), Number(match[2] ?? 1)], counts: [0, 0] };
    } else if (hunk) {
      const prefix = line[0];
      assert.ok(['+', '-', ' '].includes(prefix), line);
      if (prefix !== '+') hunk.counts[0]++;
      if (prefix !== '-') hunk.counts[1]++;
      if (prefix === '+') file.push(line.slice(1) + '\n');
    }
  }
  finishHunk();
  return name => files.get(`agy-context-speed/sidecars/monitor/${name}`).join('');
}

test('standalone Context & Speed patch embeds the exact shared core and keeps balanced hunks', () => {
  const patch = fs.readFileSync(path.join(root, 'plugins', 'agy-context-speed.lab.patch'), 'utf8');
  assert.ok(patch.endsWith('\n'));
  const source = inspectPatch(patch);
  assert.deepEqual(Buffer.from(source('lab-speed-core.mjs')), fs.readFileSync(path.join(root, 'scripts', 'lab_speed_core.mjs')));
  const { agyLabExecutorBudget } = require('../lab/executor-budget.cjs');
  assert.ok(source('metrics.mjs').includes(agyLabExecutorBudget.toString()));
  assert.match(source('metrics.mjs'), /return agyLabExecutorBudget\(n\)/);
  assert.match(source('metrics.mjs'), /turn.maxContext = agyLabExecutorBudget\(call.maxContextTokens\)/);
  assert.doesNotThrow(() => new vm.Script(source('panel-controls.js')));
  assert.match(source('models.mjs'), /import \{ [^\n]*SPEED_SAMPLE[^\n]* from '\.\/lab-speed-core\.mjs'/);
  const display = source('app.js');
  assert.match(display, /\.\.\.thirdPartyRows\(lastSnapshot\.thirdParty\)/);
  assert.match(display, /set\('speedNote', '按端到端耗时估算/);
  const labelDeclaration = source('pricing.mjs').match(/^const EXTERNAL_LABEL = .*;/m)?.[0];
  assert.ok(labelDeclaration);
  const label = vm.runInNewContext(`${labelDeclaration}\nEXTERNAL_LABEL`);
  assert.equal(label.exec(spaced)?.[1], 'Local Model 7B');
});

function assertComposerSpeeds(composer) {
  const h = (tag, props, ...children) => ({ tag, props, children });
  const uiText = (zh, en) => en;
  const options = { h, muted: false, uiText };
  const planning = { shortName: 'Neon', role: 'planner', speed: { tps: 135.8, lastTps: 142.3, mode: 'streaming' } };
  const execution = { shortName: 'Sol', role: 'executor', active: true,
    speed: { tps: 16.2, lastTps: null, history: [{ tps: 14 }, { tps: 19.2 }], mode: 'effective' } };
  const other = { shortName: 'Other', speed: { tps: 40, mode: 'streaming' } };
  const data = models => ({ labSpeed: { models, overall: { speed: { tps: 62.6, lastTps: 65, mode: 'streaming' } } } });

  const single = data([planning, { ...execution, speed: { tps: null } }]);
  assert.equal(composer.resolve(single).dual, null);
  assert.equal(composer.signature(single), 'streaming:142.3');
  assert.equal(composer.tooltip(composer.resolve(single), uiText), undefined);
  assert.deepEqual(composer.renderLabel(composer.resolve(single), options).children, ['142.3 tok/s']);
  assert.equal(composer.resolve(data([])).tps, 65);
  assert.equal(composer.resolve(data([other])).tps, 40);
  assert.equal(composer.resolve({ telemetry: { latestTps: 27, tps: 30 } }).tps, 27);

  const mixed = data([other, execution, planning]);
  const info = composer.resolve(mixed);
  assert.equal(info.dual.map(model => model.role).join('/'), 'planner/executor');
  assert.equal(info.iconTps, 19.2);
  assert.equal(composer.tooltip(info, uiText), 'Plan Neon: 142.3 tok/s (avg 135.8 tok/s) · Exec Sol: ~19.2 tok/s (avg ~16.2 tok/s)');
  const label = composer.renderLabel(info, options);
  assert.equal(label.props['data-testid'], 'agy-composer-speed-dual');
  const values = Array.from(label.children, child => child.children[0]);
  assert.deepEqual(values, ['142.3', '/', '~19.2', 'tok/s']);
  for (const [index, side, tone] of [[0, 'primary', 'success'], [2, 'secondary', 'warning']]) {
    assert.equal(label.children[index].props['data-testid'], `agy-composer-speed-${side}`);
    assert.equal(label.children[index].props.style.color, `var(--${tone})`);
    assert.equal(composer.renderLabel(info, { ...options, muted: true }).children[index].props.style, undefined);
  }
  for (const [model, change] of [[planning, { speed: { ...planning.speed, lastTps: 146 } }],
    [execution, { speed: { ...execution.speed, mode: 'streaming' } }], [execution, { active: false }],
    [execution, { shortName: 'Terra' }]]) {
    const changed = data([other, execution, planning].map(item => item === model ? { ...item, ...change } : item));
    assert.notEqual(composer.signature(changed), composer.signature(mixed));
  }
}

function fixtureProto(fields) {
  function varint(number) {
    const bytes = [];
    while (number >= 128) {
      bytes.push((number & 127) | 128);
      number = Math.floor(number / 128);
    }
    return Buffer.from([...bytes, number]);
  }
  return Buffer.concat(fields.flatMap(([field, value]) => {
    if (typeof value === 'number') return [varint(field * 8), varint(value)];
    const data = Buffer.from(value);
    return [varint(field * 8 + 2), varint(data.length), data];
  }));
}

function writeSpeedFixture(DatabaseSync, appDataDir, conversationId) {
  const logs = path.join(appDataDir, 'brain', conversationId, '.system_generated', 'logs');
  fs.mkdirSync(logs, { recursive: true });
  fs.writeFileSync(path.join(logs, 'transcript.jsonl'), '{"step_index":0,"type":"USER_INPUT","content":"Fixture"}\n');
  const conversations = path.join(appDataDir, 'conversations');
  fs.mkdirSync(conversations);
  const db = new DatabaseSync(path.join(conversations, `${conversationId}.db`));
  try {
    db.exec('CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE steps(idx INTEGER PRIMARY KEY, metadata BLOB)');
    const gen = db.prepare('INSERT INTO gen_metadata VALUES (?, ?)');
    const step = db.prepare('INSERT INTO steps VALUES (?, ?)');
    // An unlanded generation recorded only the execution model mapping.
    gen.run(-1, fixtureProto([[3, fixtureProto([[60, fixtureProto([[1, 1417]])]])]]));
    const rows = [
      ...Array.from({ length: 4 }, () => [1419, 0, 120, 200, 800, 4000, 3]), // Low planner inferred from enum.
      [1417, 1427, 450, 500, 1500, 5000, 3], // Faster High planner, same enum as executor.
      ...Array.from({ length: 51 }, () => [1417, 1417, 70, 1000, 2000, 6000, 1]),
    ];
    for (const [index, [model, execution, output, input, cached, limit, streamSeconds]] of rows.entries()) {
      const usage = fixtureProto([[2, input], [3, output], [5, cached]]);
      const context = fixtureProto([[10, fixtureProto([[1, input + cached], [4, limit]])]]);
      const chat = fixtureProto([[3, model], [4, usage], [9, context], [11, fixtureProto([[1, 1]])], [12, fixtureProto([[1, streamSeconds]])]]);
      const config = fixtureProto([[60, fixtureProto([[1, execution]])]]);
      gen.run(index, fixtureProto([[1, chat], [2, index + 1], [3, config]]));
      step.run(index + 1, fixtureProto([[1, fixtureProto([[1, 1764996000 + index]])]]));
    }
  } finally {
    db.close();
  }
}

function assertExternalProgress(readProgress, dataDir) {
  const conversationId = 'progress-fixture';
  const latest = { status: 'running', stepIndexStart: 0, startedAtMs: 1000 };
  const steps = [{ type: 'USER_INPUT', step_index: 0 }];
  const execution = { conversationId, status: 2, turnStartStepIndex: 0,
    live: { lastCase: 'userInput', lastActivityAtMs: 1500 } };
  const activity = { phaseStartedAtMs: 98000, lastActivityAtMs: 99000 };
  const read = (signal, state = execution) => readProgress(dataDir, conversationId, [latest], steps, 100000, null, state, undefined, signal);
  const waiting = read(null);
  assert.equal(waiting.phaseDetail, 'waiting-model');
  for (const [signal, phase, detail] of [
    [{ phase: 'thinking' }, 'thinking', 'thinking'],
    [{ phase: 'tool-args', toolName: 'read_file' }, 'preparing', 'read_file'],
    [{ phase: 'tool-args', toolName: '' }, 'preparing', ''],
    [{ phase: 'streaming' }, 'streaming', ''],
  ]) {
    const state = read({ ...activity, ...signal });
    assert.deepEqual([state.phase, state.phaseDetail, state.phaseElapsedMs, state.silentSinceMs, state.silentMs],
      [phase, detail, 2000, 99000, 1000]);
  }
  for (const [override, phase] of [
    [{ live: { waiting: true } }, 'waiting'],
    [{ live: { lastCase: 'runCommand', lastStatus: 2, toolName: 'read_file' } }, 'tool'],
    [{ live: { lastCase: 'errorMessage', errorText: 'fixture error' } }, 'retrying'],
    [{ status: 1, activeSubagents: [{ title: 'fixture subagent' }] }, 'subagent'],
    [{ status: 1, notFullyIdle: true }, 'background'],
  ]) {
    const state = read({ ...activity, phase: 'tool-args', toolName: 'read_file' }, { ...execution, ...override });
    assert.equal(state.phase, phase);
    assert.equal(state.silentSinceMs, null);
  }
}

test('active Powertools build uses the Lab payload for the dial and retains the subagent summary', async t => {
  if (!fs.existsSync(powertoolsSource)) return t.skip('Powertools source is not staged locally');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-speed-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const renderer = path.join(dir, 'renderer.js');
  fs.writeFileSync(renderer, `var a1 = { defaultOpen: 1, matchTriggerWidth: 1, disableMobileSheet: 1, startDragTracking: 1,
    "popover-trigger-element": 1, arrowNavigable: 1, tooltipPlace: 1, secondaryAction: 1, "main-row-trigger": 1,
    CompactTooltipBaseUi: 1, lookupCustomModelInfo: 1, getStepRendererConfig: 1, onRenameClick: 1,
    CascadeConfigSchema: 1, createFileRoute: 1, _dirtyElements: 1 }; var a2 = x => x.sourceTrajectoryStepInfo?.stepIndex;`);
  const { bundlePowertools } = await import('../scripts/powertools_bundle.mjs');
  const bundled = path.join(dir, 'bundle');
  await bundlePowertools(powertoolsSource, renderer, bundled);
  const file = name => path.join(bundled, 'lib', name);
  const importLib = name => import(pathToFileURL(file(name)).href);
  const script = name => fs.readFileSync(file(name), 'utf8');
  await importLib('lab-speed-core.mjs');
  await importLib('lab-speed-session.mjs');
  const speedUi = vm.createContext({});
  new vm.Script(script('lab-speed-ui.js')).runInContext(speedUi);
  assertComposerSpeeds(speedUi.__agyLabComposerSpeed);
  const { nativeSource, pricedSession } = await importLib('native-host.mjs');
  const { createPricingStore } = await importLib('pricing.mjs');
  const dataDir = path.join(dir, 'data');
  const { rates } = createPricingStore(dataDir).get();
  const result = pricedSession({ requests: mixedCalls(), contextWindow: {} }, rates, {}, '2026-12-05');
  assert.equal(result.labSpeed.overall.speed.tps, 46.2);
  assert.deepEqual(result.labSpeed.overall.breakdown.map(model => model.isExternal), [false, true, true]);
  assert.equal(result.labSpeed.models.at(-1).costUsd, null);
  assert.ok(result.labSpeed.models[1].costUsd > 0);
  await t.test('dashboard speed excludes a stored spike in model, device and variant summaries', async () => {
    const { summarizeRequests, summarizeDevices, summarizeModelVariants, modelIdentity } = await importLib('dashboard.mjs');
    const requests = [
      [328, 5000, 500, 20, 'gemini-4-neon'], // Archived speed used a different duration.
      [222, 6000, 500, 20, 'gemini-4-neon'],
      [550, 9000, 500, 61.1, 'gemini-4-neon-v2'],
      [800, 1600, 10000, 500, 'gemini-4-neon'],
    ].map(([outputTokens, streamingMs, ttftMs, tps, responseModel], timestampMs) =>
      generation(outputTokens, streamingMs, ttftMs, {
        model: planner, responseModel, timestampMs, status: 'success', deviceId: 'desktop-fixture',
        tps, tpsMode: 'stream', tpsDurationMs: streamingMs, durationMs: ttftMs + streamingMs,
      }));
    const { models: [model] } = summarizeRequests(requests, { start: 0, end: 10 });
    const [device] = summarizeDevices(requests);
    for (const summary of [model, device]) {
      assert.deepEqual([summary.requests, summary.avgTps, summary.peakTps], [4, 55, 65.6]); // 1100 tokens / 20s.
    }
    const { variants } = summarizeModelVariants(requests).get(modelIdentity(planner).id);
    const variant = variants.find(row => row.responseModel === 'gemini-4-neon');
    assert.deepEqual([variant.requests, variant.streamCount, variant.avgTps, variant.peakTps], [3, 2, 50, 65.6]); // 550 tokens / 11s.
  });
  await t.test('dashboard includes qualified short samples and groups device outliers by model', async () => {
    const { summarizeRequests, summarizeDevices } = await importLib('dashboard.mjs');
    const row = (model, outputTokens, streamingMs, timestampMs, ttftMs = 500) => generation(outputTokens, streamingMs, ttftMs, {
      model, timestampMs, status: 'success', deviceId: 'desktop-fixture',
      tpsMode: 'stream', tpsDurationMs: streamingMs, durationMs: ttftMs + streamingMs,
    });
    const varied = [row(planner, 120, 3000, 1),
      ...Array.from({ length: 5 }, (_, index) => row(planner, 120, 2000, index + 2))];
    const { models: [model] } = summarizeRequests(varied, { start: 0, end: 10 });
    assert.equal(Number(model.avgTps.toFixed(1)), 55.4);
    assert.equal(model.peakTps, 60);
    const [single] = summarizeDevices([row(planner, 301, 3000, 1)]);
    assert.equal(single.avgTps, single.peakTps, 'a single sample uses the same precision for mean and peak');

    const mixed = [...Array.from({ length: 4 }, (_, index) => row(planner, 120, 3000, index)),
      row(executor, 450, 3000, 4), row(planner, 800, 1600, 5, 10000)];
    const [device] = summarizeDevices(mixed);
    assert.deepEqual([device.avgTps, device.peakTps], [62, 150]);
  });
  const DatabaseSync = process.getBuiltinModule?.('node:sqlite')?.DatabaseSync;
  await t.test('parses SQLite enum, effort and role into separate context, speeds and caches', { skip: !DatabaseSync }, async () => {
    const { parseSessionData } = await importLib('session-parser.mjs');
    const conversationId = 'speed-fixture';
    writeSpeedFixture(DatabaseSync, dataDir, conversationId);
    const parsed = parseSessionData(conversationId, { includeSessions: false, appDataDir: dataDir });
    const { labSpeed } = pricedSession(parsed, rates, {}, '2026-12-05');
    const { models, recentCalls, activeModelKey, overall } = labSpeed;
    assert.deepEqual(models.map(model => [model.fullName, model.role, model.speed.tps, model.context.usedTokens, model.context.maxTokens]), [
      ['Gemini 4 Argon (Low)', 'planner', 40, 1000, 4000],
      ['Gemini 4 Argon (High)', 'planner', 150, 2000, 5000],
      ['Gemini 4 Argon (High)', 'executor', 70, 3000, 6000],
    ]);
    assert.equal(new Set(models.map(model => model.key)).size, 3);
    assert.equal(activeModelKey, models[2].key);
    assert.equal(overall.speed.tps, 70);
    assert.equal(overall.speed.peakTps, 150);
    const { tps, peakTps, timedOutputTokens, generationTimeMs } = parsed.telemetry;
    assert.deepEqual([tps, peakTps, timedOutputTokens, generationTimeMs], [70, 150, 1400, 20000]);
    assert.equal(recentCalls.length, 50);
    assert.ok(recentCalls.every(call => call.modelKey === models[2].key));
    assert.deepEqual(models.slice(0, 2).map(model => model.recentCalls.map(call => [call.idx, call.modelKey, call.cacheHitPercent])), [
      [4, 3, 2, 1].map(idx => [idx, models[0].key, 80]), [[5, models[1].key, 75]],
    ]);
    assert.deepEqual(models[2].recentCalls, recentCalls);
    assert.equal(models[2].recentCalls.at(-1).idx, 7);
  });
  await t.test('maps external phases while preserving native progress priority', async () => {
    const { readProgress } = await importLib('progress.mjs');
    assertExternalProgress(readProgress, dataDir);
    const panels = script('native-panels.js');
    assert.match(panels, /正在准备工具调用/);
    assert.match(panels, /phase==='tool'\|\|phase==='preparing'/);
    assert.doesNotThrow(() => new vm.Script(panels));
  });
  const ui = script('native-ui.js');
  assert.match(ui, /\.agy-lab-model-tabs,\.agy-lab-model-tab-scroll\{[^}]*flex-wrap:nowrap/);
  const scrollStyle = /^\s*\.agy-lab-model-tab-scroll\{([^}]+)\}/m.exec(ui)?.[1];
  assert.match(scrollStyle, /(?:^|;)overflow-x:auto(?:;|$)/);
  assert.match(ui, /\.agy-lab-model-tab-name\{[^}]*text-overflow:ellipsis/);
  assert.match(ui, /const showOrchestrator = Boolean\(!\(extrasOnly && globalThis\.__agyLabManaged && liveData\?\.labSpeed\) && cw\.hasOrchestrator\)/);
  assert.match(ui, /const showSessionBox = Boolean\(!labSection && showSessionLimitControl\);/);
  assert.match(ui, /if \(compactLabCard && !labSection && !showSessionBox\) return null;/);
  assert.match(ui, /\(labSection === 'stepCache' \|\| !compactLabCard\) && showStepCache/);
  assert.match(ui, /\(!labSection \? !compactLabCard : labSection === 'subagents'\) && subEntries\.length > 0/);
  assert.match(ui, /function SubagentStatsSummary/);
  assert.match(ui, /function SessionStatsDetails[\s\S]*?return h\(globalThis\.__agyLabSpeedCard,[\s\S]*?const speedSeries/);
  assert.match(ui, /stepCache: h\(ContextDetails, \{ data: liveData, extrasOnly: true, labSection: 'stepCache' \}\)/);
  assert.match(ui, /subagentSummary: h\(SubagentStatsSummary, \{ liveData \}\)/);
  assert.match(ui, /subagentContexts: h\(ContextDetails, \{ data: liveData, extrasOnly: true, labSection: 'subagents' \}\)/);
  assert.doesNotThrow(() => new vm.Script(ui));
  assert.match(ui, /const liveSpeed = labSpeed \? labSpeed\.iconTps/);
  assert.match(ui, /labComposer\.renderLabel\(labSpeed, \{ h, muted: mutedIndicators, uiText \}\)/);
  assert.match(ui, /labComposerSignature\(d\)/);
  assert.match(ui, /labComposerSignature\(r\)/);
  assert.match(ui, /__agyLabComposerSpeed\?\.signature\(data\)/);
  const injected = nativeSource('https://127.0.0.1:10000', [], { dataDir });
  assert.match(injected, /globalThis\.__agyLabSpeedCard = LabSpeedCard/);
  assert.doesNotThrow(() => new vm.Script(injected));
});
