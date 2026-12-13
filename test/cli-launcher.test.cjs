'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');
const { once } = require('node:events');
const { promisify } = require('node:util');
const test = require('node:test');
const run = promisify(execFile);

function temporary(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lab-cli-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('the CLI initializes its own catalogue and asks headless users to select a model', async t => {
  const dir = temporary(t);
  const env = { HOME: dir, AGY_LAB_CLI_HOME: path.join(dir, 'config'), PATH: process.env.PATH };
  const cli = (...args) => run(process.execPath, [path.resolve(__dirname, '../lab/cli-launcher.cjs'), ...args], { env });
  await assert.rejects(cli('--remote-control'), /agy-lab mode google/);
  await assert.rejects(cli('login', '--status'), /agy-lab mode google/);
  await assert.rejects(cli('logout'), /agy-lab mode google/);
  for (const flags of [[], ['--new-project'], ['--model', 'work'], ['--']]) {
    await assert.rejects(cli(...flags, 'remote-control', 'status'), /仅支持当前会话远控/);
  }
  const { stdout } = await cli('init');
  const file = path.join(env.AGY_LAB_CLI_HOME, 'connections.json');
  assert.equal(stdout.trim(), file);
  fs.writeFileSync(file, JSON.stringify(['one', 'two'].map(id => ({ id, model: id, baseUrl: 'http://localhost:8000/v1' }))));
  assert.match((await cli('models')).stdout, /agy-ext-one/);
  await assert.rejects(cli('-p', 'hello'), /agy-lab models/);
  await assert.rejects(cli('--remote-control=false', '-p', 'remote-control'), /agy-lab models/);
  await assert.rejects(cli('--model', 'Orchestrator (Neon)', '-p', 'hello'), /原生 Orchestrator/);
  assert.deepEqual(fs.readdirSync(env.AGY_LAB_CLI_HOME), ['connections.json']);
});

test('CLI mode and ChatGPT management can run with a malformed model catalogue', async t => {
  const dir = temporary(t);
  const env = { HOME: dir, AGY_LAB_CLI_HOME: dir, PATH: process.env.PATH };
  const launcher = path.resolve(__dirname, '../lab/cli-launcher.cjs');
  const cli = (...args) => run(process.execPath, [launcher, ...args], { env });
  fs.writeFileSync(path.join(dir, 'mode.json'), '{"mode":"google"}');
  fs.writeFileSync(path.join(dir, 'connections.json'), '{');
  assert.match((await cli('mode')).stdout, /当前：google/);
  assert.match((await cli('mode', 'local')).stdout, /已切换为 local/);
  assert.match((await cli('mode')).stdout, /当前：local/);
  await assert.rejects(cli('chatgpt', 'login', '1', 'extra'), /agy-lab chatgpt \[list/);
  await assert.rejects(cli('models'), /不是有效的 JSON/);
});

test('the speed commands accept listed model IDs and control subscription variants independently', async t => {
  const dir = temporary(t);
  const env = { HOME: dir, AGY_LAB_CLI_HOME: dir, PATH: process.env.PATH };
  const launcher = path.resolve(__dirname, '../lab/cli-launcher.cjs');
  const cli = (...args) => run(process.execPath, [launcher, ...args], { env });
  fs.writeFileSync(path.join(dir, 'connections.json'), JSON.stringify([
    { id: 'luna', model: 'gpt-6-luna', auth: 'chatgpt', effortOverride: ['high'] },
    { id: 'api', model: 'gpt-6-luna', baseUrl: 'https://api.openai.com/v1' },
    { id: 'plain', model: 'glm-5.3', baseUrl: 'https://proxy.example/v1' },
  ]));
  const listed = async () => (await cli('models')).stdout.split('\n').filter(line => line.startsWith('agy-ext-luna'));
  const standard = 'agy-ext-luna-high\tgpt-6-luna · ChatGPT 订阅 (High)';
  const fast = 'agy-ext-luna-fast-high\tgpt-6-luna · ChatGPT 订阅 Fast (High)';
  const ultraFast = 'agy-ext-luna-ultrafast-high\tgpt-6-luna · ChatGPT 订阅 Ultra Fast (High)';
  assert.deepEqual(await listed(), [standard]);
  assert.match((await cli('fast', 'agy-ext-luna-high', 'on')).stdout, /提供普通版和 Fast 版/);
  assert.match((await cli('fast', 'luna')).stdout, /提供普通版和 Fast 版/);
  assert.match((await cli('ultra-fast', 'luna')).stdout, /不提供 Ultra Fast 版/);
  assert.deepEqual(await listed(), [standard, fast]);
  assert.match((await cli('ultra-fast', 'luna-high', 'on')).stdout, /提供普通版和 Ultra Fast 版/);
  assert.deepEqual(await listed(), [standard, fast, ultraFast]);
  assert.match((await cli('fast', 'agy-ext-luna-fast-high', 'off')).stdout, /不提供 Fast 版/);
  assert.deepEqual(await listed(), [standard, ultraFast]);
  assert.match((await cli('ultra-fast', 'agy-ext-luna-ultrafast-high', 'off')).stdout, /仅提供普通版/);
  assert.deepEqual(await listed(), [standard]);
  assert.match((await cli('fast', 'api', 'on')).stdout, /提供普通版和 Fast 版/);
  assert.match((await cli('models')).stdout, /^agy-ext-api-fast-/m);
  assert.match((await cli('fast', 'api', 'off')).stdout, /仅提供普通版/);
  assert.doesNotMatch((await cli('models')).stdout, /^agy-ext-api-fast-/m);
  await assert.rejects(cli('fast', 'plain', 'on'), /仅适用于 ChatGPT 订阅或 GPT API 连接/);
  await assert.rejects(cli('ultra-fast', 'api', 'on'), /仅适用于 ChatGPT 订阅/);
  await assert.rejects(cli('ultra-fast', 'luna', 'bad'), /agy-lab ultra-fast <模型 ID>/);
});

test('local CLI model selection keeps Standard defaults and falls back for saved disabled speed variants', {
  skip: process.platform === 'win32',
}, async t => {
  const dir = temporary(t);
  const env = { PATH: process.env.PATH, AGY_LAB_CLI_HOME: dir };
  const connectionFile = path.join(dir, 'connections.json');
  const connection = {
    id: 'luna', model: 'gpt-6-luna', auth: 'chatgpt', effortOverride: ['high'], fastMode: true, ultraFastMode: true,
  };
  fs.writeFileSync(connectionFile, JSON.stringify([connection]));
  fs.mkdirSync(path.join(dir, 'bin'));
  fs.writeFileSync(path.join(dir, 'bin', 'agy'), `#!${process.execPath}
const settings = require('node:fs').readFileSync(process.argv[process.argv.indexOf('--settings') + 1], 'utf8');
const choices = Object.keys(JSON.parse(settings).customModelsConfig.customModels);
console.log(JSON.stringify({ choices, selected: process.argv[process.argv.indexOf('--model') + 1] }));
`, { mode: 0o755 });
  const launcher = path.resolve(__dirname, '../lab/cli-launcher.cjs');
  const cli = (...args) => run(process.execPath, [
    '-e', 'require(process.argv[1]).main(process.argv.slice(3), process.argv[2]).then(code => { process.exitCode = code; }, error => { console.error(error.message); process.exitCode = 1; })',
    launcher, dir, ...args,
  ], { env });
  const session = async (...args) => JSON.parse((await cli('-p', 'test', ...args)).stdout);
  const choices = ['agy-ext-luna-high', 'agy-ext-luna-fast-high', 'agy-ext-luna-ultrafast-high'];
  assert.deepEqual(await session(), { choices, selected: choices[0] });
  for (const model of choices.slice(1)) {
    assert.deepEqual(await session('--model', model), { choices, selected: model });
  }

  const profile = path.join(dir, 'gemini', 'agy-lab-cli');
  fs.mkdirSync(profile, { recursive: true });
  const settings = path.join(profile, 'settings.json');
  fs.writeFileSync(connectionFile, JSON.stringify([{ ...connection, effortOverride: ['low', 'high'] }]));
  const standard = ['agy-ext-luna-low', 'agy-ext-luna-high'];
  for (const [command, model] of [['fast', choices[1]], ['ultra-fast', choices[2]]]) {
    fs.writeFileSync(settings, JSON.stringify({ model }));
    await cli(command, model, 'off');
    const actual = await session();
    assert.equal(actual.selected, standard[1]);
    assert.ok(!actual.choices.includes(model));
    await assert.rejects(session('--model', model), /模型不可用/);
  }

  fs.writeFileSync(settings, JSON.stringify({ model: 'gemini-stale' }));
  await assert.rejects(session(), /agy-lab models/);
  assert.deepEqual(JSON.parse((await cli()).stdout), { choices: standard, selected: standard[0] });
});

// Set AGY_TEST_CLI to a local official binary; the test moves the built product before executing it.
test('standalone build preserves tool denial and continues the same official CLI conversation', {
  skip: !process.env.AGY_TEST_CLI || process.platform === 'win32', timeout: 60000,
}, async t => {
  const home = temporary(t);
  const data = path.join(home, 'cli-data');
  const env = {
    HOME: home, TMPDIR: home, AGY_LAB_CLI_HOME: data, PATH: process.env.PATH,
    NO_PROXY: '127.0.0.1,localhost', HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1',
    TEST_PROVIDER_KEY: 'local-only-test',
  };
  const output = path.join(home, 'build');
  const installed = path.join(home, 'moved CLI');
  await run('python3', [path.resolve(__dirname, '../scripts/install_cli.py'), '--source', process.env.AGY_TEST_CLI,
    '--output', output], { cwd: home, env });
  fs.renameSync(output, installed);
  const cli = (...args) => run(path.join(installed, 'agy-lab'), args, { cwd: home, env, timeout: 25000 });
  const file = (await cli('init')).stdout.trim();
  const profile = path.join(data, 'gemini', 'agy-lab-cli');
  fs.mkdirSync(profile, { recursive: true });
  fs.writeFileSync(path.join(profile, 'settings.json'), JSON.stringify({ permissions: { deny: ['read_file(*)'] } }));
  const target = path.join(home, 'fixture.txt');
  fs.writeFileSync(target, 'PRIVATE_FIXTURE_CONTENT');
  const calls = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    calls.push({ body: JSON.parse(Buffer.concat(chunks)), authorized: req.headers.authorization === 'Bearer local-only-test' });
    const first = calls.length === 1;
    const delta = first ? {
      tool_calls: [{ index: 0, id: 'call_fixture', type: 'function',
        function: { name: 'read_file', arguments: JSON.stringify({ Path: target }) } }],
    } : { content: calls.length === 2 ? 'TOOL_DENIED_OK' : 'HISTORY_OK' };
    const event = { choices: [{ index: 0, delta, finish_reason: first ? 'tool_calls' : 'stop' }] };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end('data: ' + JSON.stringify(event) + '\n\ndata: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  fs.writeFileSync(file, JSON.stringify([{ id: 'work', label: 'Work model', model: 'cli-fixture',
    baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1', apiKeyEnv: 'TEST_PROVIDER_KEY' }]));
  assert.match((await cli('models')).stdout, /agy-ext-work\s+Work model/);
  assert.match((await cli('--model', 'work', '-p', 'First fixture prompt')).stdout, /TOOL_DENIED_OK/);
  assert.equal(calls.length, 2);
  assert.ok(calls.every(call => call.authorized && call.body.model === 'cli-fixture'));
  const result = calls[1].body.messages.find(message => message.role === 'tool');
  assert.match(result.content, /denied|deny|permission|blocked|not allowed/i);
  assert.doesNotMatch(result.content, /PRIVATE_FIXTURE_CONTENT/);
  assert.match((await cli('--continue', '-p', 'Follow-up fixture prompt')).stdout, /HISTORY_OK/);
  assert.match(JSON.stringify(calls[2].body.messages), /First fixture prompt/);
  assert.match(JSON.stringify(calls[2].body.messages), /Follow-up fixture prompt/);
  assert.equal(fs.existsSync(path.join(home, '.gemini', 'antigravity-cli')), false);
});

test('Google mode hands the official CLI an isolated sign-in and a local split proxy', {
  skip: process.platform === 'win32', timeout: 30000,
}, async t => {
  const home = temporary(t);
  const product = path.join(home, 'product');
  const data = path.join(home, 'data');
  fs.mkdirSync(path.join(product, 'bin'), { recursive: true });
  const report = path.join(home, 'report.json');
  const overrides = {
    GEMINI_API_KEY: 'should-not-pass', AGY_ADC_AUTH: '1', USE_AICODE: '1',
    AICODE_ENDPOINT_URL: 'https://aicode.invalid', AGY_USE_BAIC_FETCH_CONFIG: '1',
    AGY_ENABLE_SHARED_SERVER: '1', AGY_ENABLE_HUB: '1', AGY_CDE_SEAMLESS_AUTH: '1', AGY_UNIFIED_LOGIN: '1',
  };
  const strippedKeys = [...Object.keys(overrides), 'TEST_PROVIDER_KEY'];
  // Stands in for the official CLI: records what it was given and calls one Lab model.
  fs.writeFileSync(path.join(product, 'bin', 'agy'), `#!${process.execPath}
const fs = require('node:fs');
const body = { model: 'agy-ext-work', project: 'fixture', request: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] } };
fetch(process.env.CLOUD_CODE_URL + '/v1internal:streamGenerateContent?alt=sse', {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
}).then(reply => reply.text()).then(text => {
  const keys = ['CLOUD_CODE_URL', 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE', ...${JSON.stringify(strippedKeys)}];
  fs.writeFileSync(${JSON.stringify(report)}, JSON.stringify({
    args: process.argv.slice(2), env: Object.fromEntries(keys.map(key => [key, process.env[key]])), text,
  }));
});
`, { mode: 0o755 });
  fs.writeFileSync(path.join(product, 'install.json'), JSON.stringify({ googleLogin: true }));
  const calls = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    calls.push({ model: JSON.parse(Buffer.concat(chunks)).model, auth: req.headers.authorization });
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const event = { choices: [{ index: 0, delta: { content: 'SPLIT_OK' }, finish_reason: 'stop' }] };
    res.end('data: ' + JSON.stringify(event) + '\n\ndata: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  fs.mkdirSync(data);
  fs.writeFileSync(path.join(data, 'connections.json'), JSON.stringify([{ id: 'work', model: 'fixture',
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKeyEnv: 'TEST_PROVIDER_KEY' }]));
  const env = { HOME: home, AGY_LAB_CLI_HOME: data, PATH: process.env.PATH, TEST_PROVIDER_KEY: 'local-only-test',
    ...overrides };
  const launcher = path.resolve(__dirname, '../lab/cli-launcher.cjs');
  const runner = path.join(home, 'run.cjs');
  fs.writeFileSync(runner, `require(${JSON.stringify(launcher)}).main(process.argv.slice(2), ${JSON.stringify(product)})` +
    '.then(code => { process.exitCode = code; }, error => { console.error(error.message); process.exitCode = 1; });');
  const cli = (...args) => run(process.execPath, [runner, ...args], { env, cwd: home });
  assert.match((await cli('mode', 'google')).stdout, /google/);
  await cli('--model', 'work', '-p', 'hello');
  const { args, env: seen, text } = JSON.parse(fs.readFileSync(report, 'utf8'));
  assert.match(seen.CLOUD_CODE_URL, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(seen.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, '1');
  for (const key of strippedKeys) assert.equal(seen[key], undefined, key);
  assert.deepEqual(args.slice(-4), ['--model', 'agy-ext-work', '-p', 'hello']);
  assert.ok(!args.includes('--settings'));
  assert.match(text, /SPLIT_OK/);
  assert.deepEqual(calls, [{ model: 'fixture', auth: 'Bearer local-only-test' }]);
  await cli('login', '--status');
  const login = JSON.parse(fs.readFileSync(report, 'utf8'));
  assert.deepEqual(login.args, ['--gemini_dir', path.join(data, 'gemini'), '--app_data_dir', 'agy-lab-cli',
    'login', '--status']);
  assert.equal(login.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, '1');
  await assert.rejects(cli('--remote-control', '-p', 'hello'), /需要交互终端/);
  await assert.rejects(cli('--remote-control', 'remote-control', 'status'), /仅支持当前会话远控/);
  await cli('--remote-control', '--model', 'work', '-i', 'remote-control');
  const remote = JSON.parse(fs.readFileSync(report, 'utf8'));
  assert.deepEqual(remote.args, ['--gemini_dir', path.join(data, 'gemini'), '--app_data_dir', 'agy-lab-cli',
    '--model', 'agy-ext-work', '--remote-control', '-i', 'remote-control']);
  assert.equal(remote.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, '1');
  assert.equal(remote.env.TEST_PROVIDER_KEY, undefined);
  assert.match(remote.text, /SPLIT_OK/);
  assert.deepEqual(calls.at(-1), { model: 'fixture', auth: 'Bearer local-only-test' });
  fs.writeFileSync(path.join(product, 'install.json'), JSON.stringify({ googleLogin: false }));
  await assert.rejects(cli('mode', 'google'), /不支持 Google 登录.*INSTALL-CLI\.txt/);
});

test('holds local service messages until the CLI exits and cleans up after a hangup', {
  skip: process.platform === 'win32', timeout: 20000,
}, async t => {
  const dir = temporary(t);
  fs.writeFileSync(path.join(dir, 'connections.json'), JSON.stringify([{ id: 'work', model: 'fixture', baseUrl: 'http://127.0.0.1:1/v1' }]));
  fs.mkdirSync(path.join(dir, 'bin'));
  fs.writeFileSync(path.join(dir, 'bin', 'agy'), `#!${process.execPath}
process.on('SIGHUP', () => { process.stderr.write('child done\\n'); process.exit(0); });
setInterval(() => {}, 1000);
console.log('ready');
`, { mode: 0o755 });
  const child = spawn(process.execPath, ['-e', `
    require(process.argv[1]).main(['-p', 'test'], process.argv[2]).then(code => { process.exitCode = code; });
    setTimeout(() => { console.error('service message'); console.error('service message'); }, 100);
  `, path.resolve(__dirname, '../lab/cli-launcher.cjs'), dir], { env: { PATH: process.env.PATH, AGY_LAB_CLI_HOME: dir } });
  t.after(() => { if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL'); });
  let errors = '';
  child.stderr.on('data', data => { errors += data; });
  await once(child.stdout, 'data');
  assert.ok(fs.readdirSync(dir).some(name => name.startsWith('session-')));
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(errors, '');
  child.kill('SIGHUP');
  assert.deepEqual(await once(child, 'close'), [0, null]);
  assert.equal(errors, 'child done\nservice message\n');
  assert.ok(!fs.readdirSync(dir).some(name => name.startsWith('session-')));
});
