'use strict';

const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { promisify } = require('node:util');
const { Inventory } = require('../lab/cloud-inventory.cjs');
const { writeRequestReport } = require('../lab/cli-request-report.cjs');

test('exports the published calls from an active run and preserves earlier formats', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cli-requests-'));

  const activeDirectory = path.join(directory, 'active');
  const legacyDirectory = path.join(directory, 'legacy');
  fs.mkdirSync(activeDirectory);
  fs.mkdirSync(legacyDirectory);
  const activeSummary = path.join(activeDirectory, 'cloud-request-inventory.json');
  const activeCalls = path.join(activeDirectory, 'external-calls.jsonl');
  const inventory = new Inventory(() => activeSummary);
  t.after(() => {
    inventory.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const url = '/agy-lab-external/v1beta/models/agy-ext-test:streamGenerateContent';
  const record = () => {
    inventory.externalCall(url, {
      model: 'agy-ext-test',
      shape: { system: 'system', tools: 'tools', systemSections: [], toolList: [{ name: '查询' }] },
    });
    inventory.record({ method: 'POST', url, model: 'agy-ext-test', status: 200 });
  };
  record();
  assert.equal(JSON.parse(fs.readFileSync(activeSummary, 'utf8')).requests[0].count, 1);
  for (let count = 1; count < 205; count++) record();
  inventory.flush();
  fs.appendFileSync(activeCalls, '{"model":"after-snapshot"}\n');

  const legacySummary = { updatedAt: '2026-12-01T10:00:00.000Z', requests: [{ count: 1 }] };
  fs.writeFileSync(path.join(legacyDirectory, 'cloud-request-inventory.json'), JSON.stringify(legacySummary));
  const legacyCalls = path.join(legacyDirectory, 'external-calls.jsonl');
  fs.writeFileSync(legacyCalls, '{"model":"earlier"}\n{"variant":"tools","hash":"future"}\n' +
    '{"at":"2026-12-01T10:00:01.000Z","model":"after-snapshot"}\n{"model":"partial');

  const active = { id: 'active', mode: 'local', directory: activeDirectory, active: true };
  const legacy = { id: 'legacy', mode: 'google', directory: legacyDirectory };
  const output = path.join(directory, 'report.json');
  await writeRequestReport(output, [active, legacy]);
  const { runs: [local, google] } = JSON.parse(fs.readFileSync(output, 'utf8'));
  assert.equal(local.requests[0].recentCalls.length, 200);
  assert.equal(local.externalCalls.filter(call => call.model === 'agy-ext-test').length, 205);
  assert.equal(local.externalCalls[1].description[0].name, '查询');
  assert.ok(local.externalCalls.every(call => call.model !== 'after-snapshot'));
  assert.deepEqual(google, { id: 'legacy', mode: 'google', ...legacySummary, externalCalls: [{ model: 'earlier' }] });
  await assert.rejects(writeRequestReport(output, [legacy]), { code: 'EEXIST' });

  const failed = path.join(directory, 'unreadable-report.json');
  await assert.rejects(writeRequestReport(failed, [active, { ...legacy, active: false }]), /legacy.*明细第 4 行/);
  assert.equal(fs.existsSync(failed), false);
});

test('the CLI lists and exports both modes and earlier Google inventories independently of the current mode', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cli-request-command-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const state = path.join(home, 'state');
  const launcher = path.resolve(__dirname, '../lab/cli-launcher.cjs');
  const env = { HOME: home, USERPROFILE: home, PATH: process.env.PATH, AGY_LAB_CLI_HOME: state };
  if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  const run = promisify(execFile);
  const cli = (...args) => run(process.execPath, [launcher, 'requests', ...args], { cwd: home, env });
  assert.match((await cli('--output', 'none.json')).stdout, /暂无已保存的请求清单/);
  assert.deepEqual(fs.readdirSync(home), []);

  const names = [
    'legacy', '2026-11-30T01-02-03.000Z-42-ABC123',
    '2026-12-01T01-02-03.000Z-42-google-ABC123', `2026-12-01T02-03-04.000Z-${process.pid}-local-DEF456`,
  ];
  for (const [index, name] of names.entries()) {
    const dir = name === 'legacy' ? state : path.join(state, 'request-inventories', name);
    fs.mkdirSync(dir, { recursive: true });
    const time = new Date(Date.UTC(2026, 11, 1, index));
    const file = path.join(dir, 'cloud-request-inventory.json');
    fs.writeFileSync(file, JSON.stringify({ updatedAt: time.toISOString(), requests: [{ count: index + 1 }] }));
    fs.utimesSync(file, time, time);
    if (index === 1 || index === 2) fs.writeFileSync(path.join(dir, '.completed'), '');
  }
  fs.writeFileSync(path.join(state, 'mode.json'), '{"mode":"google"}');
  fs.writeFileSync(path.join(state, 'connections.json'), 'invalid catalogue');
  const listed = (await cli('--list')).stdout.trim().split('\n').slice(1).map(line => line.split('\t'));
  assert.deepEqual(listed.map(([id, mode, , status]) => [id, mode, status]), [
    [names[3], 'local', '运行中'], [names[2], 'google', '已结束'], [names[1], 'google', '已结束'], ['legacy', 'google', '旧版'],
  ]);
  await cli();
  const file = fs.readdirSync(home).find(name => name.startsWith('Antigravity-Lab-CLI-请求清单-'));
  const read = name => JSON.parse(fs.readFileSync(path.join(home, name), 'utf8')).runs;
  assert.deepEqual(read(file).map(item => item.id), [names[3]]);
  await cli(names[1], '--output', 'previous.json');
  assert.equal(read('previous.json')[0].requests[0].count, 2);
  await cli('--all', '--output', 'all.json');
  assert.deepEqual(read('all.json').map(item => item.id), names.toReversed());
  await assert.rejects(cli('unknown'), /requests --list/);
});

test('redacts nested map keys from legacy request and response shapes without rewriting the run', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-legacy-report-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const summary = path.join(directory, 'cloud-request-inventory.json');
  const args = { type: 'object', fields: { 'private@example.test': 'string' } };
  const shape = { type: 'array', items: { fields: { functionCall: { fields: { args } } } } };
  const raw = JSON.stringify({ updatedAt: '2026-12-01', requests: [{ requestShape: shape, responseShape: shape }] });
  fs.writeFileSync(summary, raw);
  const output = path.join(directory, 'export.json');
  await writeRequestReport(output, [{ directory, id: 'legacy', mode: 'google' }]);
  const report = fs.readFileSync(output, 'utf8');
  assert.doesNotMatch(report, /private/);
  assert.match(report, /"args": "object"/);
  assert.equal(fs.readFileSync(summary, 'utf8'), raw);
});
