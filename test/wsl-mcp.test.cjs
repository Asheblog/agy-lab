'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { createHash } = require('node:crypto');
const { execFile } = require('node:child_process');
const { applyWslMcp, startWslMcp } = require('../lab/wsl-mcp.cjs');
const mcpSync = require('../lab/mcp-sync.cjs');

const posixOnly = { skip: process.platform === 'win32' };
const local = '{"mcpServers":{"local-fixture":{}}}\n';
const oldSource = '{"mcpServers":{"old-fixture":{}}}\n';
const pendingSource = '{"mcpServers":{"pending-fixture":{}}}\n';
const originalJsonc = '\uFEFF{\n  // WSL MCP comment\n  "mcpServers": {\n'
  + '    "command-fixture": { "command": "fixture", "env": { "EXAMPLE_ONLY": "synthetic-env-value" }, },\n'
  + '    "remote-fixture": { "url": "https://service.invalid/a//b/*keep*/", "headers": { "X-Fixture": "synthetic-header-value" } },\n'
  + '  },\n  /* block comment */\n  "extra": true,\n}\n';
const expectedBytes = originalJsonc.slice(1);
const edited = '{"mcpServers":{"synthetic-lab-edit":{}}}\n';
const invalidText = 'synthetic-invalid-value';

function digest(content) {
  return content === null ? null : createHash('sha256').update(content).digest('hex');
}

function write(file, contents, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents, { mode });
}

function read(file) {
  return fs.readFileSync(file, 'utf8');
}

function exists(file) {
  return fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined;
}

function fixture(context) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-wsl-mcp-'));
  context.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const lab = path.join(home, '.agy-lab/gemini');
  const original = path.join(home, '.gemini');
  const source = path.join(original, 'config/mcp_config.json');
  const target = path.join(lab, 'config/mcp_config.json');
  const backup = `${target}.lab-local`;
  const state = path.join(lab, 'mcp-sync-state.json');
  const run = (_wsl, args, options, done) => execFile('sh', args.slice(4), { ...options, env: { ...process.env, HOME: home } }, done);
  return {
    home, lab, original, source, target, backup, state, run,
    apply: mode => applyWslMcp({ wslExe: 'wsl.exe', distro: 'Ubuntu', mode, run }),
  };
}

function seedState(f, { saved = local, managed = null, pending = null }) {
  write(f.state, JSON.stringify({
    version: 1, managed: true, hasBackup: saved !== null,
    backupSha256: digest(saved), managedSha256: digest(managed), pendingSha256: digest(pending),
  }));
}

function applyWithPython(f, mode, override) {
  const helper = path.join(__dirname, '..', 'lab', 'wsl-mcp.py');
  const program = `
import errno, fcntl, os, runpy, sys
main = runpy.run_path(sys.argv[1])["main"]
runtime = main.__globals__
${override}
sys.exit(main(sys.argv[2]))
`;
  return new Promise((resolve, reject) => {
    execFile('python3', ['-I', '-c', program, helper, mode], { env: { ...process.env, HOME: f.home } }, (error, stdout) => {
      if (error) return reject(error);
      resolve(JSON.parse(stdout));
    });
  });
}

const noLinks = `
def unsupported_link(*args, **kwargs):
    raise OSError(errno.EXDEV, "links unavailable")
os.link = unsupported_link
`;

function assertRedacted(...parts) {
  const text = parts.map(part => typeof part === 'string' ? part : JSON.stringify(part)).join('\n');
  assert.doesNotMatch(text, /synthetic-(?:env-value|header-value|invalid-value|lab-edit)/);
}

test('syncs a distro global MCP config one-way (including JSONC and empty files) and restores it', posixOnly, async context => {
  const f = fixture(context);
  write(f.target, local, 0o644);
  write(f.source, originalJsonc, 0o644);

  assert.deepEqual(await f.apply('shared'), { active: 'shared', sourceStatus: 'synced', serverCount: 2 });
  assert.equal(read(f.target), expectedBytes);
  assert.equal(read(f.backup), local);
  assert.equal(read(f.source), originalJsonc);
  assert.equal(fs.statSync(f.target).mode & 0o777, 0o600);
  assertRedacted(read(f.state));

  // Idempotent second run and 0-byte native empty file update.
  assert.deepEqual(await f.apply('shared'), { active: 'shared', sourceStatus: 'synced', serverCount: 2 });
  write(f.source, '');
  assert.deepEqual(await f.apply('shared'), { active: 'shared', sourceStatus: 'synced', serverCount: 0 });
  assert.deepEqual(JSON.parse(read(f.target)), { mcpServers: {} });
  assert.equal(read(f.backup), local);

  // Missing original file uses empty config without creating original.
  fs.unlinkSync(f.source);
  assert.deepEqual(await f.apply('shared'), { active: 'shared', sourceStatus: 'missing', serverCount: 0 });
  assert.deepEqual(JSON.parse(read(f.target)), { mcpServers: {} });
  assert.equal(exists(f.source), false);

  assert.deepEqual(await f.apply('separate'), { active: 'separate', sourceStatus: 'separate', serverCount: null });
  assert.equal(read(f.target), local);
  assert.equal(exists(f.backup), false);
  assert.equal(exists(f.state), false);
});

test('holds the distro lock before reading the prior state during concurrent first syncs', posixOnly, async context => {
  const f = fixture(context);
  write(f.target, local, 0o600);
  write(f.source, originalJsonc, 0o600);
  const probe = `
read_state = runtime["read_state"]
def check_locked():
    with open(runtime["LOCK_FILE"], "rb") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return read_state()
    raise AssertionError("MCP helper read state without holding the transaction lock")
runtime["read_state"] = check_locked
`;
  const results = await Promise.all([applyWithPython(f, 'shared', probe), applyWithPython(f, 'shared', probe), f.apply('shared')]);
  assert.ok(results.every(result => result.active === 'shared' && result.serverCount === 2));
  assert.equal(read(f.backup), local);
  await f.apply('separate');
  assert.equal(read(f.target), local);
  assert.equal(exists(f.backup), false);
});

test('WSL can save and restore an independent config without hard links', posixOnly, async context => {
  const f = fixture(context);
  write(f.target, local, 0o600);
  write(f.source, originalJsonc, 0o600);
  assert.deepEqual(await applyWithPython(f, 'shared', noLinks), { active: 'shared', sourceStatus: 'synced', serverCount: 2 });
  assert.equal(read(f.backup), local);
  assert.equal(read(f.target), expectedBytes);
  assert.equal(read(f.source), originalJsonc);
  await f.apply('separate');
  assert.equal(read(f.target), local);
  assert.equal(exists(f.backup), false);
});

test('WSL can complete a partial backup of a read-only config before switching modes', posixOnly, async context => {
  for (const mode of ['shared', 'separate']) {
    const f = fixture(context);
    write(f.target, local, 0o444);
    write(f.source, originalJsonc);
    const interruption = noLinks + `
def interrupted(target, fd):
    with open(target, "rb") as config:
        os.write(fd, config.read(13))
    os._exit(13)
runtime["append_backup"] = interrupted
`;
    await assert.rejects(applyWithPython(f, 'shared', interruption), { code: 13 });
    assert.equal(read(f.target), local);
    assert.equal(read(f.backup), local.slice(0, 13));
    assert.equal(fs.statSync(f.backup).mode & 0o777, 0o600);
    assert.equal((await f.apply(mode)).active, mode);
    if (mode === 'shared') assert.equal(read(f.target), expectedBytes);
    await f.apply('separate');
    assert.equal(read(f.target), local);
    assert.equal(fs.statSync(f.target).mode & 0o777, 0o444);
    assert.equal(exists(f.backup), false);
  }
});

test('WSL fallback leaves a concurrently created backup and the live file alone', posixOnly, async context => {
  const f = fixture(context);
  write(f.target, local);
  write(f.source, originalJsonc);
  const compete = `
def competing_link(target, backup, **kwargs):
    with open(backup, "xb") as file:
        file.write(b"another writer")
    raise OSError(errno.EXDEV, "links unavailable")
os.link = competing_link
`;
  await assert.rejects(applyWithPython(f, 'shared', compete), { code: 3 });
  assert.equal(read(f.target), local);
  assert.equal(read(f.backup), 'another writer');
});

for (const [label, content] of [
  ['malformed', `{"mcpServers":${invalidText}}`],
  ['non-standard NaN', '{"mcpServers":NaN}'],
  ['non-object root', '[]'],
  ['invalid server map', `{"mcpServers":["${invalidText}"]}`],
  ['unterminated comment', `{"mcpServers":{} /* ${invalidText}`],
  ['leading comma', '{,}'],
  ['double comma', `{"mcpServers":{"a":{"args":["${invalidText}",,]}}}`],
  ['double UTF-8 BOM', Buffer.from('\uFEFF\uFEFF{"mcpServers":{}}')],
  ['invalid UTF-8', Buffer.from([0x7b, 0xff, 0x7d])],
  ['oversized', `{"mcpServers":{},"extra":"${invalidText}${' '.repeat(1024 * 1024)}"}`],
]) {
  test(`rejects invalid WSL original MCP input (${label}) with unchanged exit code and redaction`, posixOnly, async context => {
    const f = fixture(context);
    write(f.target, local);
    write(f.source, content);
    await assert.rejects(f.apply('shared'), error => {
      assertRedacted(error.message);
      return error.unchanged === true;
    });
    assert.equal(read(f.target), local);
    assert.equal(exists(f.backup), false);
    assert.equal(exists(f.state), false);
  });
}

test('protects edited WSL Lab snapshots and rejects symlinks without following them', posixOnly, async context => {
  const f = fixture(context);
  write(f.target, local);
  write(f.source, originalJsonc);
  await f.apply('shared');
  write(f.target, edited);
  await assert.rejects(f.apply('shared'), error => /被修改/.test(error.message) && error.unchanged === true);
  await assert.rejects(f.apply('separate'), error => /被修改/.test(error.message) && error.unchanged === true);
  assert.equal(read(f.target), edited);
  assert.equal(read(f.backup), local);

  // Symlink at original MCP file is rejected cleanly.
  const f2 = fixture(context);
  const outside = path.join(f2.home, 'outside.json');
  write(outside, originalJsonc);
  fs.mkdirSync(path.dirname(f2.source), { recursive: true });
  fs.symlinkSync(outside, f2.source);
  await assert.rejects(f2.apply('shared'), error => /链接/.test(error.message) && error.unchanged === true);
  assert.equal(exists(f2.target), false);
  assert.equal(read(outside), originalJsonc);
});

test('recovers WSL MCP sync after interruption in pending state', posixOnly, async context => {
  const f = fixture(context);
  write(f.backup, local);
  write(f.target, pendingSource);
  seedState(f, { saved: local, managed: oldSource, pending: pendingSource });
  write(f.source, originalJsonc);

  assert.deepEqual(await f.apply('shared'), { active: 'shared', sourceStatus: 'synced', serverCount: 2 });
  assert.equal(read(f.target), expectedBytes);
  assert.equal(read(f.backup), local);

  assert.deepEqual(await f.apply('separate'), { active: 'separate', sourceStatus: 'separate', serverCount: null });
  assert.equal(read(f.target), local);
  assert.equal(exists(f.backup), false);
  assert.equal(exists(f.state), false);
});

test('recovers when WSL stopped after linking the backup but before replacing the live file', posixOnly, async context => {
  for (const mode of ['shared', 'separate']) {
    const f = fixture(context);
    write(f.target, local);
    fs.linkSync(f.target, f.backup);
    seedState(f, { saved: local, managed: local, pending: pendingSource });
    write(f.source, originalJsonc);

    assert.equal((await f.apply(mode)).active, mode);
    if (mode === 'shared') {
      assert.equal(read(f.target), expectedBytes);
      assert.equal(read(f.backup), local);
    }
    assert.equal((await f.apply('separate')).active, 'separate');
    assert.equal(read(f.target), local);
    assert.equal(exists(f.backup), false);
    assert.equal(exists(f.state), false);
  }
});

test('rejects invalid WSL MCP sync state before touching the config or backup', posixOnly, async context => {
  const f = fixture(context);
  write(f.target, oldSource);
  write(f.backup, local);
  const state = {
    version: 1, managed: true, hasBackup: true, backupSha256: digest(local),
    managedSha256: digest(oldSource), pendingSha256: null,
  };
  for (const invalid of [
    { ...state, version: true },
    { ...state, pendingSha256: undefined },
    { ...state, managedSha256: undefined },
    { ...state, managedSha256: digest(oldSource) + '\n' },
  ]) {
    write(f.state, JSON.stringify(invalid));
    await assert.rejects(f.apply('separate'), error => /同步状态无效/.test(error.message) && error.unchanged === true);
    assert.equal(read(f.target), oldSource);
    assert.equal(read(f.backup), local);
  }
});

test('does not report WSL MCP as separate while a backup lacks its sync state', posixOnly, async context => {
  const f = fixture(context);
  write(f.target, local);
  write(f.source, originalJsonc);
  await f.apply('shared');
  fs.unlinkSync(f.state);

  await assert.rejects(f.apply('separate'), error => /缺少对应的同步状态/.test(error.message) && error.unchanged === true);
  assert.equal(read(f.target), expectedBytes);
  assert.equal(read(f.backup), local);
  assert.equal(read(f.source), originalJsonc);
});

test('separate WSL MCP needs no Python in a distro that never synced', posixOnly, async context => {
  const { home } = fixture(context);
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  const run = (_wsl, args, options, done) => execFile('/bin/sh', args.slice(4), { ...options, env: { HOME: home, PATH: bin } }, done);
  assert.deepEqual(await applyWslMcp({ wslExe: 'wsl.exe', distro: 'Ubuntu', mode: 'separate', run }), {
    active: 'separate', sourceStatus: 'separate', serverCount: null,
  });
  await assert.rejects(applyWslMcp({ wslExe: 'wsl.exe', distro: 'Ubuntu', mode: 'shared', run }), /没有 Python 3/);
});

test('missing WSL MCP helper reports lack of WSL support without passing an empty arg', posixOnly, async context => {
  const { run } = fixture(context);
  const existsSync = fs.existsSync;
  context.mock.method(fs, 'existsSync', file => !String(file).endsWith('wsl-mcp.py') && existsSync(file));
  let passed;
  const recording = (wsl, args, ...rest) => { passed = args; run(wsl, args, ...rest); };
  await assert.rejects(applyWslMcp({ wslExe: 'wsl.exe', distro: 'Ubuntu', mode: 'shared', run: recording }),
    error => /不含 WSL 支持/.test(error.message) && error.unchanged === true);
  assert.equal(passed.includes(''), false);
});

test('startWslMcp updates desktop state on success, warns when unchanged in shared mode, and blocks unsafe failures', async context => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-wsl-mcp-start-'));
  context.after(() => {
    mcpSync.setWslSyncState({ active: 'separate', sourceStatus: 'separate', serverCount: null });
    fs.rmSync(root, { recursive: true, force: true });
  });
  mcpSync.writeMode(root, 'shared');
  const warnings = [];
  const saved = [];
  const originalLoad = Module._load;
  context.after(() => { Module._load = originalLoad; });
  Module._load = function(request, ...args) {
    if (request === 'electron') {
      return { app: { getPath: () => '/data' }, dialog: { showMessageBox: async options => warnings.push(options.detail) } };
    }
    if (request === '../wsl') return { WSL_STATE_FILE: 'wsl_state.json', persistWslDistro: (_file, distro) => saved.push(distro) };
    return originalLoad.call(this, request, ...args);
  };
  const log = { info: () => {}, error: () => {} };

  const okRun = (_wsl, _args, _options, done) => done(null, '{"active":"shared","sourceStatus":"synced","serverCount":3}\n', '');
  assert.deepEqual(await startWslMcp({ wslExe: 'wsl.exe', distro: 'Ubuntu', mode: 'shared', run: okRun, log }), {
    active: 'shared', sourceStatus: 'synced', serverCount: 3,
  });
  assert.deepEqual(mcpSync.getSyncState(root), { mode: 'shared', active: 'shared', sourceStatus: 'synced', serverCount: 3 });

  const failing = code => (_wsl, _args, _options, done) => done(Object.assign(new Error('failed'), { code }), '', 'reason');
  assert.equal(await startWslMcp({ wslExe: 'wsl.exe', distro: 'Ubuntu', mode: 'shared', run: failing(2), log }), undefined);
  assert.match(warnings[0], /reason/);
  assert.deepEqual(mcpSync.getSyncState(root), { mode: 'shared', active: 'shared', sourceStatus: 'error', serverCount: null });
  assert.deepEqual(saved, []);

  await assert.rejects(startWslMcp({ wslExe: 'wsl.exe', distro: 'Ubuntu', mode: 'shared', run: failing(3), log }), /reason/);
  await assert.rejects(startWslMcp({ wslExe: 'wsl.exe', distro: 'Ubuntu', mode: 'separate', run: failing(2), log }), /reason/);
  const empty = (_wsl, _args, _options, done) => done(null, '', '');
  await assert.rejects(startWslMcp({ wslExe: 'wsl.exe', distro: 'Ubuntu', mode: 'shared', run: empty, log }), /未返回/);
  assert.deepEqual(saved, ['', '', '']);
});
