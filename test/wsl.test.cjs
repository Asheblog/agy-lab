'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { LINK_SCRIPT, forwardEnv, hasBundledServer, proxyReachable, resolveDistroServer } = require('../lab/wsl.cjs');

const forwarded = 'ANTIGRAVITY_AUTH_SUCCESS_APP/u';

test('forwardEnv appends without clobbering or duplicating entries', () => {
  const empty = {};
  forwardEnv(empty);
  assert.equal(empty.WSLENV, forwarded);

  const existing = { WSLENV: 'ONE/u:TWO' };
  forwardEnv(existing);
  assert.equal(existing.WSLENV, `ONE/u:TWO:${forwarded}`);

  const present = { WSLENV: `ONE/u:${forwarded}` };
  forwardEnv(present);
  assert.equal(present.WSLENV, `ONE/u:${forwarded}`);

  const lowercase = { WslEnv: 'ONE/u' };
  forwardEnv(lowercase);
  assert.equal(lowercase.WslEnv, `ONE/u:${forwarded}`);
  assert.equal(lowercase.WSLENV, undefined);
});

test('forwardEnv leaves the existing WSL proxy configuration intact', () => {
  const original = {
    WslEnv: 'ONE/p:Http_Proxy/wp:TWO/u',
    Http_Proxy: 'http://windows-proxy.test:3128',
    http_proxy: 'http://linux-proxy.test:3128',
  };
  const env = { ...original };
  forwardEnv(env);
  forwardEnv(env);
  assert.deepEqual(env, { ...original, WslEnv: `${original.WslEnv}:${forwarded}` });
});

test('proxyReachable is true when the command reaches the probe', async () => {
  let arrived = false;
  let cancelled = false;
  const probe = {
    path: '/agy-lab-wsl-probe/test',
    seen: () => arrived,
    cancel: () => { cancelled = true; },
  };
  const calls = [];
  const result = await proxyReachable({
    distro: 'Ubuntu',
    proxyUrl: 'http://127.0.0.1:4321',
    expectProbe: () => probe,
    execFile: async (file, args, options) => {
      calls.push({ file, args, options });
      arrived = true;
    },
    wslExe: 'wsl.exe',
  });
  assert.equal(result, true);
  assert.equal(cancelled, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, 'wsl.exe');
  assert.deepEqual(calls[0].args.slice(0, 5), ['-d', 'Ubuntu', '--exec', 'bash', '-c']);
  assert.deepEqual(calls[0].args.slice(-3), ['bash', '4321', probe.path]);
  assert.equal(calls[0].options.timeout, 5000);
});

test('proxyReachable is false when exec fails before the probe', async () => {
  let cancelled = false;
  const probe = {
    path: '/agy-lab-wsl-probe/test',
    seen: () => false,
    cancel: () => { cancelled = true; },
  };
  const result = await proxyReachable({
    distro: 'Ubuntu',
    proxyUrl: 'http://127.0.0.1:4321',
    expectProbe: () => probe,
    execFile: async () => { throw new Error('connection refused'); },
    wslExe: 'wsl.exe',
  });
  assert.equal(result, false);
  assert.equal(cancelled, true);
});

test('absent or unsupported WSL architecture never falls back to a different binary', async () => {
  assert.equal(hasBundledServer(), false);
  for (const [machine, option] of [['x86_64', '--linux-server'], ['aarch64', '--linux-server-arm64']]) {
    await assert.rejects(
      resolveDistroServer('Ubuntu', '2.39.0', async () => machine),
      new RegExp(`加上 ${option}。`),
    );
  }
  await assert.rejects(resolveDistroServer('Debian', '2.39.0', async () => 'armv7l'), /不支持.*armv7l/);
  await assert.rejects(resolveDistroServer('Debian', '2.39.0', async () => 'aarch64\n32\n'), /不支持.*32 位/);
  await assert.rejects(resolveDistroServer('Debian', '2.39.0', async () => { throw new Error('WSL failed'); }), /WSL failed/);
});

test('WSL selects a bundle and stable install key per distro, even from an emulated x64 desktop', async t => {
  const metadata = { servers: {
    x64: { file: 'server-x64', sha256: 'a'.repeat(64) },
    arm64: { file: 'server-arm64', sha256: 'b'.repeat(64) },
  } };
  const originalLoad = Module._load;
  const serverModule = require.resolve('../lab/linux-server.cjs');
  const originalArch = Object.getOwnPropertyDescriptor(process, 'arch');
  Module._load = function(request, parent, ...args) {
    if (parent?.filename === serverModule && request === './linux-server.json') return metadata;
    if (parent?.filename === serverModule && request === 'electron') {
      return { app: { getAppPath: () => '/fake/resources/app.asar' } };
    }
    return originalLoad.call(this, request, parent, ...args);
  };
  t.after(() => {
    Module._load = originalLoad;
    Object.defineProperty(process, 'arch', originalArch);
  });
  Object.defineProperty(process, 'arch', { ...originalArch, value: 'x64' });
  assert.equal(hasBundledServer(), true);
  const probe = async args => {
    const machines = { Ubuntu: 'aarch64\n64\n', Fedora: 'x86_64\n64\n' };
    assert.deepEqual(args, ['-d', args[1], '--exec', 'sh', '-c', 'uname -m && (getconf LONG_BIT 2>/dev/null || :)']);
    return machines[args[1]];
  };
  const [ubuntu, fedora] = await Promise.all([
    resolveDistroServer('Ubuntu', '2.39.0', probe),
    resolveDistroServer('Fedora', '2.39.0', probe),
  ]);
  assert.equal(path.basename(ubuntu.path), 'server-arm64');
  assert.equal(path.basename(fedora.path), 'server-x64');
  assert.equal(ubuntu.sha256, metadata.servers.arm64.sha256);
  assert.equal(fedora.sha256, metadata.servers.x64.sha256);
  assert.equal(ubuntu.installVersion, '2.39.0-bbbbbbbbbbbb');
  assert.equal(fedora.installVersion, '2.39.0-aaaaaaaaaaaa');
  delete metadata.servers.arm64;
  assert.equal(hasBundledServer(), true);
  await assert.rejects(resolveDistroServer('Ubuntu', '2.39.0', probe), /Linux arm64.*--linux-server-arm64/);
  assert.deepEqual(await resolveDistroServer('Fedora', '2.39.0', probe), fedora);
});


const posixOnly = { skip: process.platform === 'win32' };

function linkFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-wsl-link-'));
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  return { root, home };
}

function runLinkScript(home, env = {}) {
  execFileSync('sh', ['-c', LINK_SCRIPT, 'sh'], { env: { ...process.env, HOME: home, ...env } });
}

function createOriginals(home) {
  fs.mkdirSync(path.join(home, '.gemini/skills'), { recursive: true });
  fs.mkdirSync(path.join(home, '.gemini/config/skills'), { recursive: true });
  fs.writeFileSync(path.join(home, '.gemini/GEMINI.md'), 'rules');
}

test('LINK_SCRIPT links all shared entries when only originals exist', posixOnly, context => {
  const { root, home } = linkFixture();
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  createOriginals(home);
  runLinkScript(home);
  for (const rel of ['GEMINI.md', 'skills', 'config/skills']) {
    const target = path.join(home, '.agy-lab/gemini', rel);
    assert.equal(fs.lstatSync(target).isSymbolicLink(), true);
    assert.equal(fs.readlinkSync(target), path.join(home, '.gemini', rel));
  }
});

test('LINK_SCRIPT keeps an existing Lab skills copy as lab-local', posixOnly, context => {
  const { root, home } = linkFixture();
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  createOriginals(home);
  const existing = path.join(home, '.agy-lab/gemini/skills');
  fs.mkdirSync(existing, { recursive: true });
  fs.writeFileSync(path.join(existing, 'local.txt'), 'lab copy');
  runLinkScript(home);
  const parent = path.join(home, '.agy-lab/gemini');
  const backups = fs.readdirSync(parent).filter(name => name.startsWith('skills.lab-local.'));
  assert.equal(backups.length, 1);
  assert.equal(fs.readFileSync(path.join(parent, backups[0], 'local.txt'), 'utf8'), 'lab copy');
  assert.equal(fs.lstatSync(existing).isSymbolicLink(), true);
});

test('LINK_SCRIPT second run is a no-op', posixOnly, context => {
  const { root, home } = linkFixture();
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  createOriginals(home);
  runLinkScript(home);
  runLinkScript(home);
  const lab = path.join(home, '.agy-lab/gemini');
  const entries = [];
  for (const dir of [lab, path.join(lab, 'config')]) {
    if (fs.existsSync(dir)) entries.push(...fs.readdirSync(dir));
  }
  assert.equal(entries.some(name => name.includes('.lab-local.')), false);
});

test('LINK_SCRIPT seeds missing originals: empty Skills directories, the Lab copy moved over', posixOnly, context => {
  const { root, home } = linkFixture();
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const labSkills = path.join(home, '.agy-lab/gemini/config/skills');
  fs.mkdirSync(path.join(labSkills, 'lab-only'), { recursive: true });
  runLinkScript(home);
  for (const rel of ['skills', 'config/skills']) {
    const target = path.join(home, '.agy-lab/gemini', rel);
    assert.equal(fs.readlinkSync(target), path.join(home, '.gemini', rel));
  }
  assert.ok(fs.existsSync(path.join(home, '.gemini/config/skills/lab-only')));
  assert.equal(fs.existsSync(path.join(home, '.gemini/GEMINI.md')), false);
  assert.equal(fs.existsSync(path.join(home, '.agy-lab/gemini/GEMINI.md')), false);
});

test('LINK_SCRIPT preserves original symlinks with unavailable targets', posixOnly, context => {
  const { root, home } = linkFixture();
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const original = path.join(home, '.gemini/GEMINI.md');
  const lab = path.join(home, '.agy-lab/gemini/GEMINI.md');
  const external = path.join(home, 'offline.md');
  for (const file of [original, lab]) fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.symlinkSync(external, original);
  fs.writeFileSync(lab, 'Lab rules');

  runLinkScript(home);
  assert.equal(fs.readlinkSync(original), external);
  assert.equal(fs.lstatSync(lab).isFile(), true);
  assert.equal(fs.readFileSync(lab, 'utf8'), 'Lab rules');

  fs.writeFileSync(external, 'Original rules');
  runLinkScript(home);
  assert.equal(fs.readlinkSync(original), external);
  assert.equal(fs.readFileSync(lab, 'utf8'), 'Original rules');
});

test('LINK_SCRIPT preserves both Skills directories when the original is created during seeding', posixOnly, context => {
  const { root, home } = linkFixture();
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const original = path.join(home, '.gemini/skills');
  const lab = path.join(home, '.agy-lab/gemini/skills');
  fs.mkdirSync(lab, { recursive: true });
  fs.writeFileSync(path.join(lab, 'local.txt'), 'Lab skill');
  const commands = path.join(root, 'bin');
  fs.mkdirSync(commands);
  fs.writeFileSync(path.join(commands, 'mv'), `#!/bin/sh
if [ "$2" = "$HOME/.agy-lab/gemini/skills" ]; then
  mkdir "$HOME/.gemini/skills"
  printf 'Original skill' > "$HOME/.gemini/skills/original.txt"
fi
exec /bin/mv "$@"
`, { mode: 0o755 });

  runLinkScript(home, { PATH: commands + path.delimiter + process.env.PATH });
  assert.equal(fs.lstatSync(lab).isDirectory(), true);
  assert.equal(fs.readFileSync(path.join(lab, 'local.txt'), 'utf8'), 'Lab skill');
  assert.deepEqual(fs.readdirSync(original), ['original.txt']);
});

test('marks WSL active as soon as server preparation starts', async context => {
  const Module = require('node:module');
  const wsl = require('../lab/wsl.cjs');
  const originalLoad = Module._load;
  context.after(() => { Module._load = originalLoad; });
  Module._load = function(request, ...args) {
    if (request === '../wsl') return { getDistroHome: async () => { throw new Error('fixture stop'); } };
    return originalLoad.call(this, request, ...args);
  };
  assert.equal(wsl.isActive(), false);
  await assert.rejects(wsl.prepareServer('fixture', '', ''), /fixture stop/);
  assert.equal(wsl.isActive(), true);
});
