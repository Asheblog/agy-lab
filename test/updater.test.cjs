'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createZipWithPython } = require('./helpers/installer-zip.cjs');
const { once } = require('node:events');
const test = require('node:test');

const core = require('../lab/update-core.cjs');
const sourceMod = require('../lab/updater-source.cjs');
const swapMod = require('../lab/updater-swap.cjs');
const { UpdateState, createDesktopUpdater } = require('../lab/updater-desktop.cjs');
const cliUpdate = require('../lab/cli-update.cjs');

function makeTempDir(t, prefix = 'agy-updater-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

test('macOS updater finds standalone Python outside its inherited PATH', {
  skip: process.platform === 'win32',
}, async t => {
  const home = makeTempDir(t, 'agy updater home ');
  const inheritedBin = path.join(home, 'finder-bin');
  fs.mkdirSync(inheritedBin);
  fs.writeFileSync(path.join(inheritedBin, 'python3'), '#!/bin/sh\nprintf "False\\n"\n', { mode: 0o755 });
  const python = path.join(home, 'Library/Frameworks/Python.framework/Versions/Current/bin/python3');
  fs.mkdirSync(path.dirname(python), { recursive: true });
  fs.writeFileSync(python, '#!/bin/sh\nprintf "True\\n"\n', { mode: 0o755 });
  t.mock.method(os, 'homedir', () => home);
  const savedPath = process.env.PATH;
  process.env.PATH = inheritedBin;
  t.after(() => {
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
  });

  assert.deepEqual(await sourceMod.ensurePython({ platform: 'darwin' }), { command: python, args: [] });
});

test('ARM64 Python cache and Linux server requirements follow the installed architecture', {
  skip: process.platform === 'win32',
}, async t => {
  const root = makeTempDir(t);
  const labDir = path.join(root, 'lab');
  const cache = path.join(root, 'cache');
  fs.mkdirSync(labDir);
  fs.writeFileSync(path.join(labDir, 'linux-server.json'), JSON.stringify({ servers: {
    x64: { file: 'x64', sha256: 'a'.repeat(64) },
    arm64: { file: 'arm64', sha256: 'b'.repeat(64) },
  } }));
  const linux = { platform: 'linux', arch: 'x64', ssh: true, wsl: false };
  assert.deepEqual(sourceMod.requiredLinuxServerArches(linux, labDir), ['arm64']);
  assert.deepEqual(sourceMod.requiredLinuxServerArches({ ...linux, ssh: false }, labDir), []);
  const windows = { platform: 'win32', arch: 'arm64', ssh: false, wsl: true };
  assert.deepEqual(sourceMod.requiredLinuxServerArches(windows, labDir), ['arm64', 'x64']);
  const server = path.join(cache, 'linux-server', '2.39.0', 'language_server-linux-arm64');
  fs.mkdirSync(path.dirname(server), { recursive: true });
  fs.writeFileSync(server, 'server');
  const findCached = sourceMod.createCachedLinuxServerFinder({ arm64: { '2.39.0': sha256('server') } });
  assert.equal(await findCached(cache, '2.39.0', 'arm64'), server);
  assert.equal(await findCached(cache, '2.39.0', 'x64'), null);
  fs.writeFileSync(server, 'broken');
  assert.equal(await findCached(cache, '2.39.0', 'arm64'), null);
  const python = path.join(cache, 'python', 'python-3.11.18-20261026-linux-arm64', 'bin', 'python3');
  fs.mkdirSync(path.dirname(python), { recursive: true });
  fs.writeFileSync(python, '#!/bin/sh\nprintf "True\\n"\n', { mode: 0o755 });
  assert.deepEqual(await sourceMod.ensurePython({ cacheDir: cache, platform: 'linux', arch: 'arm64' }), {
    command: python, args: [],
  });
});

test('ARM64 updates choose full packages for uncached companion servers', () => {
  const hash = 'a'.repeat(64);
  const release = core.normalizeManifest({
    labVersion: '1.2.0',
    supportedAntigravity: { 'linux-arm64': ['2.39.0'], 'win32-arm64': ['2.39.0'] },
    sshServerVersion: '2.39.0',
    sshServerArm64Version: '2.39.0',
    assets: {
      [core.DESKTOP_ASSETS.lite]: { sha256: hash },
      [core.DESKTOP_ASSETS.full]: { sha256: hash },
    },
  });
  const localSource = { path: '/official', version: '2.39.0' };
  const linux = core.evaluateDesktopUpdate({
    buildInfo: { labVersion: '1.1.0', antigravityVersion: '2.39.0', platform: 'linux', arch: 'arm64', ssh: true },
    release, localSource, needsCompanionLinuxServer: true,
  });
  assert.equal(linux.status, 'update-available');
  assert.equal(linux.asset.name, core.DESKTOP_ASSETS.full);
  const windows = core.evaluateDesktopUpdate({
    buildInfo: { labVersion: '1.1.0', antigravityVersion: '2.39.0', platform: 'win32', arch: 'arm64', ssh: false, wsl: true },
    release, localSource,
  });
  assert.equal(windows.sshServerMismatch, false);
  const earlierRelease = {
    ...release, supportedAntigravity: { ...release.supportedAntigravity, 'win32-arm64': ['2.38.0', '2.39.0'] },
  };
  assert.equal(core.evaluateDesktopUpdate({
    buildInfo: { labVersion: '1.1.0', antigravityVersion: '2.38.0', platform: 'win32', arch: 'arm64', ssh: false, wsl: true },
    release: earlierRelease, localSource: { path: '/official', version: '2.38.0' },
  }).sshServerMismatch, true);

  // Windows ARM64 with WSL must detect a missing arm64 server in the manifest instead of falling back to x64.
  const x64OnlyRelease = { ...release, sshServerArm64Version: null };
  assert.equal(core.evaluateDesktopUpdate({
    buildInfo: { labVersion: '1.1.0', antigravityVersion: '2.39.0', platform: 'win32', arch: 'arm64', ssh: true, wsl: true },
    release: x64OnlyRelease, localSource,
  }).sshServerMismatch, true);
  // Windows ARM64 SSH-only (no WSL) can still build with the bundled x64 server.
  assert.equal(core.evaluateDesktopUpdate({
    buildInfo: { labVersion: '1.1.0', antigravityVersion: '2.39.0', platform: 'win32', arch: 'arm64', ssh: true, wsl: false },
    release: x64OnlyRelease, localSource,
  }).sshServerMismatch, false);
  // Linux desktop with an uncached companion server does not block Lab-only updates on an older supported host.
  const linuxOlder = core.evaluateDesktopUpdate({
    buildInfo: { labVersion: '1.1.0', antigravityVersion: '2.38.0', platform: 'linux', arch: 'x64', ssh: true },
    release: { ...release, supportedAntigravity: { 'linux-x64': ['2.38.0', '2.39.0'] } },
    localSource: { path: '/official', version: '2.38.0' },
    needsCompanionLinuxServer: true,
  });
  assert.equal(linuxOlder.sshServerMismatch, false);
  assert.equal(linuxOlder.canUpdateLabOnly, true);
});

function binaryHeader(platform, arch) {
  if (platform === 'win32') {
    const data = Buffer.alloc(0x86);
    data.write('MZ');
    data.writeUInt32LE(0x80, 0x3c);
    data.write('PE\0\0', 0x80, 'binary');
    data.writeUInt16LE(arch === 'arm64' ? 0xaa64 : 0x8664, 0x84);
    return data;
  }
  if (platform === 'linux') {
    const data = Buffer.alloc(20);
    Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1]).copy(data);
    data.writeUInt16LE(arch === 'arm64' ? 183 : 62, 18);
    return data;
  }
  const data = Buffer.alloc(8);
  data.writeUInt32LE(0xfeedfacf, 0);
  data.writeUInt32LE(arch === 'arm64' ? 0x0100000c : 0x01000007, 4);
  return data;
}

function makeOfficialSource(root, platform, arch, version = '2.39.0') {
  const resources = platform === 'darwin' ? path.join(root, 'Contents', 'Resources') : path.join(root, 'resources');
  fs.mkdirSync(path.join(resources, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(resources, 'app.asar'), createMinimalAsar({ version }));
  fs.writeFileSync(path.join(resources, 'bin', platform === 'win32' ? 'language_server.exe' : 'language_server'),
    binaryHeader(platform, arch));
  if (platform === 'darwin') {
    fs.writeFileSync(path.join(root, 'Contents', 'Info.plist'), `<?xml version="1.0"?>
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>com.google.antigravity</string>
  <key>CFBundleShortVersionString</key><string>${version}</string>
</dict></plist>`);
  } else {
    fs.writeFileSync(path.join(root, platform === 'win32' ? 'Antigravity.exe' : 'antigravity'), 'fixture');
  }
}

test('official source inspection identifies each supported executable architecture', async t => {
  const root = makeTempDir(t);
  for (const platform of ['win32', 'linux', 'darwin']) {
    for (const arch of ['x64', 'arm64']) {
      const source = path.join(root, `${platform}-${arch}`);
      makeOfficialSource(source, platform, arch);
      let bin;
      if (platform === 'darwin') {
        bin = path.join(source, 'Contents', 'Resources', 'bin', 'language_server');
      } else {
        const name = platform === 'win32' ? 'language_server.exe' : 'language_server';
        bin = path.join(source, 'resources', 'bin', name);
      }
      assert.equal(sourceMod.detectBinaryArch(bin, platform), arch);
      assert.deepEqual(await sourceMod.inspectOfficialSource(source, platform), { path: source, version: '2.39.0', arch });
    }
  }
  const invalid = path.join(root, 'invalid');
  fs.writeFileSync(invalid, 'MZ');
  assert.equal(sourceMod.detectBinaryArch(invalid, 'win32'), null);
  assert.equal(sourceMod.detectBinaryArch(invalid, 'linux'), null);
  assert.equal(sourceMod.detectBinaryArch(invalid, 'darwin'), null);
  assert.equal(sourceMod.detectBinaryArch(path.join(root, 'missing'), 'linux'), null);
});

test('Windows x64 2.40.0 source is ready only after the desktop helper is copied', async t => {
  const root = makeTempDir(t);
  const x64 = path.join(root, 'x64');
  const arm64 = path.join(root, 'arm64');
  const version = '2.40.0';
  makeOfficialSource(x64, 'win32', 'x64', version);
  makeOfficialSource(arm64, 'win32', 'arm64', version);
  const fingerprint = source => sourceMod.fingerprintOfficialSource(source, 'win32', version);
  assert.equal(await sourceMod.inspectOfficialSource(x64, 'win32'), null);
  assert.equal(fingerprint(x64), null);
  assert.deepEqual(await sourceMod.inspectOfficialSource(arm64, 'win32'), { path: arm64, version, arch: 'arm64' });
  assert.ok(fingerprint(arm64));

  const helper = path.join(x64, 'resources', 'bin', 'agy-desktop-helper.exe');
  fs.writeFileSync(helper, 'MZ');
  assert.equal(fingerprint(x64), null);

  fs.writeFileSync(helper, binaryHeader('win32', 'x64'));
  assert.deepEqual(await sourceMod.inspectOfficialSource(x64, 'win32'), { path: x64, version, arch: 'x64' });
  const first = fingerprint(x64);
  assert.ok(first);
  fs.appendFileSync(helper, 'more bytes');
  assert.notEqual(fingerprint(x64), first);
});

test('Windows 2.41.1 also waits for the matching x64 RTC executable and tracks its replacement', async t => {
  const root = makeTempDir(t);
  const version = '2.41.1';
  const source = path.join(root, 'x64');
  const arm = path.join(root, 'arm64');
  makeOfficialSource(source, 'win32', 'x64', version);
  makeOfficialSource(arm, 'win32', 'arm64', version);
  const fingerprint = dir => sourceMod.fingerprintOfficialSource(dir, 'win32', version);
  assert.ok(fingerprint(arm));
  const bin = path.join(source, 'resources', 'bin');
  fs.writeFileSync(path.join(bin, 'agy-desktop-helper.exe'), binaryHeader('win32', 'x64'));
  const rtc = path.join(bin, 'agy-desktop-rtc.exe');
  assert.equal(await sourceMod.inspectOfficialSource(source, 'win32'), null);
  fs.writeFileSync(rtc, binaryHeader('win32', 'arm64'));
  assert.equal(fingerprint(source), null);
  fs.writeFileSync(rtc, binaryHeader('win32', 'x64'));
  const ready = fingerprint(source);
  assert.ok(ready);
  fs.appendFileSync(rtc, 'updated');
  assert.notEqual(fingerprint(source), ready);
});

test('source discovery prefers the installed architecture and retains a mismatch as fallback', async t => {
  const root = makeTempDir(t);
  const x64 = path.join(root, 'saved-x64');
  const localAppData = path.join(root, 'local');
  const arm64 = path.join(localAppData, 'Programs', 'antigravity');
  makeOfficialSource(x64, 'win32', 'x64');
  makeOfficialSource(arm64, 'win32', 'arm64');
  const options = { platform: 'win32', env: { LOCALAPPDATA: localAppData }, homeDir: root };
  assert.deepEqual(await sourceMod.findLocalSource({ ...options, savedSourcePath: x64, expectedArch: 'arm64' }),
    { path: arm64, version: '2.39.0', arch: 'arm64' });
  assert.deepEqual(await sourceMod.findLocalSource({ ...options, savedSourcePath: arm64, expectedArch: 'x64' }),
    { path: arm64, version: '2.39.0', arch: 'arm64' });
  const env = { ProgramW6432: path.join(root, 'empty'), ProgramFiles: path.join(root, 'native') };
  const systemApp = path.join(env.ProgramFiles, 'Antigravity');
  makeOfficialSource(systemApp, 'win32', 'arm64');
  const found = await sourceMod.findLocalSource({ ...options, env, savedSourcePath: x64, expectedArch: 'arm64' });
  assert.equal(found.path, systemApp);
});

test('source discovery skips an incomplete saved source and finds a named ARM64 Linux installation', async t => {
  const root = makeTempDir(t);
  const saved = path.join(root, 'saved');
  const arm64 = path.join(root, '.local', 'opt', 'Antigravity-arm64');
  makeOfficialSource(saved, 'linux', 'arm64');
  makeOfficialSource(arm64, 'linux', 'arm64');
  fs.truncateSync(path.join(saved, 'resources', 'bin', 'language_server'), 4);
  assert.equal(await sourceMod.inspectOfficialSource(saved, 'linux'), null);
  const inspected = await sourceMod.findLocalSource({
    platform: 'linux', homeDir: root, env: {}, savedSourcePath: saved, expectedArch: 'arm64',
  });
  assert.deepEqual(inspected, { path: arm64, version: '2.39.0', arch: 'arm64' });
});

test('source discovery bypasses unusable saved sources and keeps eligible saved sources preferred', async t => {
  const root = fs.realpathSync(makeTempDir(t));
  const saved = path.join(root, 'saved');
  const unsupported = path.join(root, 'unsupported');
  const candidate = path.join(root, 'candidate');
  makeOfficialSource(unsupported, 'linux', 'arm64', '2.41.0');
  makeOfficialSource(candidate, 'linux', 'arm64', '2.40.0');
  const options = {
    platform: 'linux', homeDir: root, expectedArch: 'arm64', savedSourcePath: saved,
    env: { PATH: [unsupported, candidate].join(path.delimiter) }, minimumVersion: '2.39.0',
    supportedVersions: ['2.39.0', '2.40.0'],
  };

  makeOfficialSource(saved, 'linux', 'arm64', '2.38.0');
  assert.equal((await sourceMod.findLocalSource(options)).path, candidate);
  makeOfficialSource(saved, 'linux', 'arm64', '2.39.0');
  assert.equal((await sourceMod.findLocalSource(options)).path, saved);
});

test('Windows WSL updates choose the native kernel architecture with a desktop running under emulation', async t => {
  const root = makeTempDir(t);
  const labDir = path.join(root, 'lab');
  const userData = path.join(root, 'user');
  const kernel = path.join(root, 'System32', 'ntoskrnl.exe');
  fs.mkdirSync(labDir);
  fs.mkdirSync(path.dirname(kernel));
  fs.writeFileSync(path.join(labDir, 'build-info.json'), JSON.stringify({
    labVersion: '1.2.0', antigravityVersion: '2.39.0', platform: 'win32', arch: 'x64', ssh: false, wsl: true,
  }));
  const release = {
    labVersion: '1.2.1',
    supportedAntigravity: { 'win32-x64': ['2.39.0'] },
    sshServerVersion: '2.39.0',
    assets: { [core.DESKTOP_ASSETS.full]: { sha256: 'a'.repeat(64) } },
  };
  let detail;
  const updater = createDesktopUpdater({
    labDir, platform: 'win32', getUserData: () => userData, getAppPath: () => root,
    sourceFinder: async () => ({ path: root, version: '2.39.0', arch: 'x64' }),
    windowsHostArch: () => sourceMod.detectWindowsHostArch(root),
    fetchImpl: async () => Response.json(release),
    targetDetector: () => ({ path: root }),
    dialogs: { showManualRequired: async (_release, message) => { detail = message; } },
  });
  fs.writeFileSync(kernel, binaryHeader('win32', 'arm64'));
  const emulated = await updater.checkForUpdates();
  assert.equal(emulated.wslArch, 'arm64');
  assert.equal(emulated.sshServerMismatch, true);
  await updater.applyUpdate();
  assert.match(detail, /Linux arm64.*保留 WSL/);
  release.sshServerArm64Version = '2.39.0';
  assert.equal((await updater.checkForUpdates()).sshServerMismatch, false);

  delete release.sshServerArm64Version;
  fs.writeFileSync(kernel, binaryHeader('win32', 'x64'));
  const native = await updater.checkForUpdates();
  assert.equal(native.wslArch, 'x64');
  assert.equal(native.sshServerMismatch, false);
});

test('Windows ARM64 SSH-only does not require an unused ARM64 server', t => {
  const labDir = makeTempDir(t);
  fs.writeFileSync(path.join(labDir, 'linux-server.json'), JSON.stringify({ servers: { x64: {} } }));
  const buildInfo = { platform: 'win32', arch: 'arm64', ssh: true, wsl: false };
  const release = { sshServerVersion: '2.40.0', sshServerArm64Version: '2.40.0' };
  assert.deepEqual(sourceMod.requiredLinuxServerArches(buildInfo, labDir, release, '2.39.0'), ['x64']);
});

test('desktop update feasibility checks each cached server architecture', () => {
  const hash = 'a'.repeat(64);
  const release = core.normalizeManifest({
    labVersion: '1.2.0',
    supportedAntigravity: { 'darwin-arm64': ['2.39.0'], 'win32-x64': ['2.39.0'], 'win32-arm64': ['2.39.0'] },
    sshServerVersion: '2.40.0',
    sshServerArm64Version: '2.40.0',
    assets: { [core.DESKTOP_ASSETS.lite]: { sha256: hash }, [core.DESKTOP_ASSETS.full]: { sha256: hash } },
  });
  const localSource = { path: '/official', version: '2.39.0' };
  for (const [platform, arch, wsl, cached] of [
    ['darwin', 'arm64', false, 'x64'],
    ['win32', 'x64', false, 'x64'],
    ['win32', 'arm64', true, 'arm64'],
    ['win32', 'arm64', false, 'x64'],
  ]) {
    const evaluation = core.evaluateDesktopUpdate({
      buildInfo: { labVersion: '1.1.0', antigravityVersion: '2.39.0', platform, arch, ssh: true, wsl },
      release, localSource, cachedLinuxServerArches: [cached], hasCachedLinuxServer: true,
    });
    assert.equal(evaluation.sshServerMismatch, false, `${platform}-${arch} wsl=${wsl}`);
    assert.equal(evaluation.canUpdateLabOnly, true);
    if (!wsl) assert.equal(evaluation.asset.name, core.DESKTOP_ASSETS.lite);
  }
  const armWsl = core.evaluateDesktopUpdate({
    buildInfo: { labVersion: '1.1.0', antigravityVersion: '2.39.0', platform: 'win32', arch: 'arm64', ssh: true, wsl: true },
    release, localSource, cachedLinuxServerArches: ['x64'],
  });
  assert.equal(armWsl.sshServerMismatch, true);
  assert.equal(armWsl.canUpdateLabOnly, false);
});

test('desktop updater uses cached mandatory servers without downloading unavailable companions', async t => {
  const root = makeTempDir(t);
  const hash = 'a'.repeat(64);
  const release = {
    labVersion: '1.2.0',
    supportedAntigravity: { 'darwin-arm64': ['2.39.0'], 'win32-x64': ['2.39.0'], 'win32-arm64': ['2.39.0'] },
    sshServerVersion: '2.40.0',
    sshServerArm64Version: '2.40.0',
    assets: { [core.DESKTOP_ASSETS.lite]: { sha256: hash }, [core.DESKTOP_ASSETS.full]: { sha256: hash } },
  };
  for (const [platform, arch, wsl, installed, cached] of [
    ['darwin', 'arm64', false, ['x64', 'arm64'], 'x64'],
    ['win32', 'x64', false, ['x64', 'arm64'], 'x64'],
    ['win32', 'arm64', true, ['x64', 'arm64'], 'arm64'],
    ['win32', 'arm64', false, ['x64'], 'x64'],
  ]) {
    const scenario = path.join(root, `${platform}-${arch}-${wsl}`);
    const labDir = path.join(scenario, 'lab');
    const userData = path.join(scenario, 'user');
    fs.mkdirSync(labDir, { recursive: true });
    fs.writeFileSync(path.join(labDir, 'build-info.json'), JSON.stringify({
      labVersion: '1.1.0', antigravityVersion: '2.39.0', platform, arch, ssh: true, wsl,
    }));
    fs.writeFileSync(path.join(labDir, 'linux-server.json'), JSON.stringify({
      servers: Object.fromEntries(installed.map(name => [name, {}])),
    }));
    const cache = path.join(userData, 'updater-cache', 'linux-server', '2.39.0');
    fs.mkdirSync(cache, { recursive: true });
    fs.writeFileSync(path.join(cache, `language_server-linux-${cached}`), 'fixture');
    const updater = createDesktopUpdater({
      labDir, platform, getUserData: () => userData,
      cachedServerFinder: sourceMod.createCachedLinuxServerFinder({ [cached]: { '2.39.0': sha256('fixture') } }),
      sourceFinder: async options => {
        assert.equal(options.expectedArch, arch);
        return { path: '/official', version: '2.39.0', arch };
      },
      fetchImpl: async () => new Response(JSON.stringify(release), { status: 200 }),
    });
    const result = await updater.checkForUpdates();
    assert.equal(result.sshServerMismatch, false, `${platform}-${arch} wsl=${wsl}`);
    assert.equal(result.canUpdateLabOnly, true);
    assert.equal(result.asset.name, wsl ? core.DESKTOP_ASSETS.full : core.DESKTOP_ASSETS.lite);
  }
});

test('Linux SSH updates obtain a missing companion for the source version', async t => {
  const root = makeTempDir(t);
  const hash = 'a'.repeat(64);
  const release = {
    labVersion: '1.2.1',
    supportedAntigravity: { 'linux-arm64': ['2.39.0'], 'linux-x64': ['2.39.0'] },
    sshServerVersion: '2.39.0',
    sshServerArm64Version: '2.39.0',
    assets: { [core.DESKTOP_ASSETS.lite]: { sha256: hash }, [core.DESKTOP_ASSETS.full]: { sha256: hash } },
  };
  for (const arch of ['x64', 'arm64']) {
    const other = arch === 'x64' ? 'arm64' : 'x64';
    const labDir = path.join(root, arch, 'lab');
    const userData = path.join(root, arch, 'user');
    fs.mkdirSync(labDir, { recursive: true });
    fs.writeFileSync(path.join(labDir, 'build-info.json'), JSON.stringify({
      labVersion: '1.2.0', antigravityVersion: '2.39.0', platform: 'linux', arch, ssh: true,
    }));
    const linuxMetadata = arch === 'x64' ? { file: 'language_server-linux-x64' } : { servers: { [arch]: {} } };
    fs.writeFileSync(path.join(labDir, 'linux-server.json'), JSON.stringify(linuxMetadata));
    const updater = createDesktopUpdater({
      labDir, platform: 'linux', getUserData: () => userData,
      cachedServerFinder: sourceMod.createCachedLinuxServerFinder({ [other]: { '2.39.0': sha256('fixture') } }),
      sourceFinder: async () => ({ path: '/official', version: '2.39.0', arch }),
      fetchImpl: async () => Response.json(release),
    });
    assert.equal((await updater.checkForUpdates()).asset.name, core.DESKTOP_ASSETS.full, arch);
    const dir = path.join(userData, 'updater-cache', 'linux-server', '2.39.0');
    fs.mkdirSync(dir, { recursive: true });
    const cached = path.join(dir, `language_server-linux-${other}`);
    fs.writeFileSync(cached, 'corrupt');
    assert.equal((await updater.checkForUpdates()).asset.name, core.DESKTOP_ASSETS.full, arch);
    fs.writeFileSync(cached, 'fixture');
    assert.equal((await updater.checkForUpdates()).asset.name, core.DESKTOP_ASSETS.lite, arch);
  }
});

test('desktop update rejects a mismatched source architecture', () => {
  const release = core.normalizeManifest({
    labVersion: '1.2.0',
    supportedAntigravity: { 'win32-arm64': ['2.39.0'] },
    assets: { [core.DESKTOP_ASSETS.lite]: { sha256: 'a'.repeat(64) } },
  });
  const buildInfo = { labVersion: '1.1.0', antigravityVersion: '2.39.0', platform: 'win32', arch: 'arm64', ssh: false };
  const localSource = { path: '/official', version: '2.39.0', arch: 'x64' };
  const result = core.evaluateDesktopUpdate({ buildInfo, release, localSource });
  assert.equal(result.status, 'source-arch-mismatch');
  assert.equal(result.currentArch, 'arm64');
  assert.equal(result.sourceArch, 'x64');
});

test('desktop updater reports a source architecture mismatch without downloading', async t => {
  const root = makeTempDir(t);
  const labDir = path.join(root, 'lab');
  fs.mkdirSync(labDir);
  fs.writeFileSync(path.join(labDir, 'build-info.json'), JSON.stringify({
    labVersion: '1.1.0', antigravityVersion: '2.39.0', platform: 'win32', arch: 'arm64', ssh: false,
  }));
  const release = {
    labVersion: '1.2.0',
    supportedAntigravity: { 'win32-arm64': ['2.39.0'] },
    assets: { [core.DESKTOP_ASSETS.lite]: { sha256: 'a'.repeat(64) } },
  };
  const fetches = [];
  let mismatch;
  const updater = createDesktopUpdater({
    labDir, platform: 'win32', getUserData: () => root,
    sourceFinder: async () => ({ path: '/official', version: '2.39.0', arch: 'x64' }),
    fetchImpl: async url => {
      fetches.push(url);
      return new Response(JSON.stringify(release), { status: 200 });
    },
    dialogs: { showSourceArchMismatch: async evaluation => { mismatch = evaluation; } },
  });
  const result = await updater.checkForUpdates(true);
  assert.equal(result.status, 'source-arch-mismatch');
  assert.equal(mismatch.sourceArch, 'x64');
  assert.equal(fetches.length, 1);
});

test('desktop updater rejects a staged application with a different architecture', async t => {
  const root = makeTempDir(t);
  const labDir = path.join(root, 'lab');
  const userData = path.join(root, 'user');
  const target = path.join(root, 'apps', 'Antigravity Lab');
  const extracted = path.join(root, 'extracted');
  fs.mkdirSync(labDir);
  fs.mkdirSync(target, { recursive: true });
  fs.mkdirSync(path.join(extracted, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(target, 'marker'), 'unchanged');
  fs.writeFileSync(path.join(extracted, 'package.json'), JSON.stringify({ version: '1.2.0' }));
  fs.writeFileSync(path.join(extracted, 'scripts', 'update_build.py'), '# fixture');
  fs.writeFileSync(path.join(labDir, 'build-info.json'), JSON.stringify({
    labVersion: '1.1.0', antigravityVersion: '2.39.0', platform: 'win32', arch: 'arm64', ssh: false, wsl: false,
  }));
  const zip = Buffer.from('test update archive');
  const assetUrl = 'https://github.com/Fanch-hui/agy-lab/releases/download/v1.2.0/fixture.zip';
  const release = {
    labVersion: '1.2.0',
    supportedAntigravity: { 'win32-arm64': ['2.39.0'] },
    assets: { [core.DESKTOP_ASSETS.lite]: { sha256: sha256(zip), url: assetUrl } },
  };
  let buildError;
  const inheritedArch = process.env.AGY_LAB_UPDATE_CURRENT_ARCH;
  process.env.AGY_LAB_UPDATE_CURRENT_ARCH = 'x64';
  t.after(() => {
    if (inheritedArch === undefined) delete process.env.AGY_LAB_UPDATE_CURRENT_ARCH;
    else process.env.AGY_LAB_UPDATE_CURRENT_ARCH = inheritedArch;
  });
  const updater = createDesktopUpdater({
    labDir, platform: 'win32', getUserData: () => userData,
    sourceFinder: async () => ({ path: '/official', version: '2.39.0', arch: 'arm64' }),
    fetchImpl: async url => url === assetUrl
      ? new Response(zip, { status: 200 })
      : new Response(JSON.stringify(release), { status: 200 }),
    getAppPath: () => path.join(target, 'resources', 'app.asar'),
    targetDetector: () => ({ path: target, translocated: false, relaunch: target }),
    targetWriteCheck: () => true,
    pythonEnsurer: async () => ({ command: 'python', args: [] }),
    zipExtractor: async () => extracted,
    buildRunner: async (_python, _script, args, env) => {
      assert.equal(env.AGY_LAB_UPDATE_CURRENT_ARCH, 'arm64');
      const staged = args[args.indexOf('--output-staged') + 1];
      const resources = path.join(staged, 'resources');
      fs.mkdirSync(resources, { recursive: true });
      const info = {
        labVersion: '1.2.0', antigravityVersion: '2.39.0', arch: 'x64',
        zh: false, powertools: false, ssh: false, wsl: false,
      };
      fs.writeFileSync(path.join(resources, 'app.asar'), createMinimalAsar(info, 'dist/lab/build-info.json'));
      return { ...info, arch: 'arm64', staged };
    },
    dialogs: {
      promptConfirmUpdate: async () => true,
      showBuildError: async message => { buildError = message; },
    },
  });
  assert.equal((await updater.checkForUpdates()).status, 'update-available');
  await updater.applyUpdate();
  assert.match(buildError, /暂存应用的架构（x64）与当前安装（arm64）不一致/);
  assert.equal(fs.readFileSync(path.join(target, 'marker'), 'utf8'), 'unchanged');
});

function createMinimalAsar(json, internalPath = 'package.json') {
  const payload = Buffer.from(JSON.stringify(json), 'utf8');
  let entry = { size: payload.length, offset: '0' };
  for (const name of internalPath.split('/').reverse()) entry = { files: { [name]: entry } };
  const header = Buffer.from(JSON.stringify(entry), 'utf8');
  const pad = (4 - (header.length % 4)) % 4;
  const paddedHeader = Buffer.concat([header, Buffer.alloc(pad)]);
  const prefix = Buffer.alloc(16);
  prefix.writeUInt32LE(4, 0);
  prefix.writeUInt32LE(paddedHeader.length + 8, 4);
  prefix.writeUInt32LE(paddedHeader.length + 4, 8);
  prefix.writeUInt32LE(header.length, 12);
  return Buffer.concat([prefix, paddedHeader, payload]);
}

async function startServer(t, handler) {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${server.address().port}`;
}

test('version comparison and URL allowlist enforce HTTPS and trusted hosts', () => {
  assert.equal(core.compareVersions('0.9.6', '0.9.6'), 0);
  assert.equal(core.compareVersions('v0.10.0', '0.9.6'), 1);
  assert.equal(core.compareVersions('2.37.0', '2.38.0'), -1);
  assert.equal(core.compareVersions('0.9.7-test.1', '0.9.6'), 1);
  assert.equal(core.compareVersions('0.9.7-test.2', '0.9.7-test.1'), 1);
  assert.equal(core.compareVersions('0.9.7', '0.9.7-test.2'), 1);
  assert.equal(core.compareVersions('0.9.7-test.1', '0.9.7-test.1'), 0);
  assert.doesNotThrow(() => core.assertAllowedUrl('https://github.com/Fanch-hui/agy-lab/releases/latest'));
  assert.throws(() => core.assertAllowedUrl('http://github.com/Fanch-hui/agy-lab'), /仅允许 HTTPS/);
  assert.throws(() => core.assertAllowedUrl('https://evil.example/file.zip'), /不在允许列表/);
  assert.throws(() => core.assertAllowedUrl('https://user:pass@github.com/x'), /凭据/);
  assert.doesNotThrow(() => core.assertAllowedUrl('http://127.0.0.1:8080/a', { allowLoopback: true }));
});

test('evaluateDesktopUpdate picks minimal assets and detects source, zh, and version states', () => {
  const hash = 'a'.repeat(64);
  const release = core.normalizeManifest({
    labVersion: '0.10.0',
    supportedAntigravity: {
      'darwin-arm64': ['2.37.0', '2.38.0'],
      'win32-x64': ['2.38.0'],
      'linux-x64': ['2.38.0'],
    },
    zhCompatible: ['2.37.0'],
    sshServerVersion: '2.38.0',
    assets: {
      [core.DESKTOP_ASSETS.lite]: { sha256: hash, size: 3600000 },
      [core.DESKTOP_ASSETS.full]: { sha256: hash, size: 245000000 },
      [core.DESKTOP_ASSETS.googleImport]: { sha256: hash, size: 245000500 },
    },
  });

  // Lite macOS gets 3.6MB Lite zip
  const lite = core.evaluateDesktopUpdate({
    buildInfo: { labVersion: '0.9.6', antigravityVersion: '2.38.0', platform: 'darwin', arch: 'arm64', zh: false, ssh: false, wsl: false, googleImport: false },
    release,
    localSource: { path: '/Applications/Antigravity.app', version: '2.38.0' },
  });
  assert.equal(lite.status, 'update-available');
  assert.equal(lite.asset.name, core.DESKTOP_ASSETS.lite);

  // macOS Full with cached linux-server reuses cache and only downloads Lite zip!
  const macCached = core.evaluateDesktopUpdate({
    buildInfo: { labVersion: '0.9.6', antigravityVersion: '2.38.0', platform: 'darwin', arch: 'arm64', zh: true, ssh: true, wsl: false, googleImport: true },
    release,
    localSource: { path: '/Applications/Antigravity.app', version: '2.38.0' },
    hasCachedLinuxServer: true,
    hasLocalGoogleOAuth: true,
  });
  assert.equal(macCached.status, 'update-available');
  assert.equal(macCached.asset.name, core.DESKTOP_ASSETS.lite);
  assert.equal(macCached.zhIncompatible, true);

  // macOS Full without cached linux-server downloads Full zip
  const macUncached = core.evaluateDesktopUpdate({
    buildInfo: { labVersion: '0.9.6', antigravityVersion: '2.38.0', platform: 'darwin', arch: 'arm64', zh: false, ssh: true, wsl: false, googleImport: false },
    release,
    localSource: { path: '/Applications/Antigravity.app', version: '2.38.0' },
    hasCachedLinuxServer: false,
  });
  assert.equal(macUncached.asset.name, core.DESKTOP_ASSETS.full);

  // Linux desktop Full uses local server, so downloads Lite zip
  const linuxFull = core.evaluateDesktopUpdate({
    buildInfo: { labVersion: '0.9.6', antigravityVersion: '2.38.0', platform: 'linux', arch: 'x64', zh: false, ssh: true, wsl: false, googleImport: false },
    release,
    localSource: { path: '/opt/Antigravity', version: '2.38.0' },
  });
  assert.equal(linuxFull.asset.name, core.DESKTOP_ASSETS.lite);

  // Same Lab version, but local official Antigravity upgraded 2.37 -> 2.38 triggers rebuild
  const sourceUpgraded = core.evaluateDesktopUpdate({
    buildInfo: { labVersion: '0.10.0', antigravityVersion: '2.37.0', platform: 'darwin', arch: 'arm64', zh: false, ssh: false, wsl: false, googleImport: false },
    release,
    localSource: { path: '/Applications/Antigravity.app', version: '2.38.0' },
  });
  assert.equal(sourceUpgraded.status, 'update-available');
  assert.equal(sourceUpgraded.reason, 'antigravity');

  // Unsupported local Antigravity version blocks safely
  const unsupported = core.evaluateDesktopUpdate({
    buildInfo: { labVersion: '0.9.6', antigravityVersion: '2.38.0', platform: 'darwin', arch: 'arm64', zh: false, ssh: false, wsl: false, googleImport: false },
    release,
    localSource: { path: '/Applications/Antigravity.app', version: '2.99.0' },
  });
  assert.equal(unsupported.status, 'source-unsupported');
});

test('CLI update accepts both supported official versions and still reads legacy manifests', () => {
  const release = core.normalizeManifest({
    labVersion: '0.10.0',
    cliSupportedVersion: '1.5.25',
    cliSupportedVersions: [' 1.5.16 ', '1.5.25', '', null],
    assets: { [core.CLI_ASSET]: { sha256: 'a'.repeat(64) } },
  });
  assert.deepEqual(release.cliSupportedVersions, ['1.5.16', '1.5.25']);
  const evaluate = (labVersion, localAgyVersion, manifest = release) => core.evaluateCliUpdate({
    installInfo: { labVersion, version: '1.5.16' }, release: manifest, localAgyVersion,
  });
  const oldSource = evaluate('0.9.6', '1.5.16');
  assert.equal(oldSource.status, 'update-available');
  assert.equal(oldSource.targetAgy, '1.5.16');
  const newSource = evaluate('0.10.0', '1.5.25');
  assert.equal(newSource.reason, 'agy');
  assert.equal(newSource.targetAgy, '1.5.25');
  const unsupported = evaluate('0.9.6', '1.5.99');
  assert.equal(unsupported.status, 'source-unsupported');
  assert.deepEqual(unsupported.supportedVersions, ['1.5.16', '1.5.25']);
  const legacy = { ...release, cliSupportedVersions: null, cliSupportedVersion: '1.5.16' };
  assert.equal(evaluate('0.9.6', '1.5.16', legacy).status, 'update-available');
  assert.equal(evaluate('0.9.6', '1.5.25', legacy).status, 'source-unsupported');

  const current = core.normalizeManifest({
    labVersion: '0.10.0',
    cliSupportedVersion: '1.5.16',
    cliSupportedVersions: ['1.5.16', '1.5.25'],
    cliRecommendedVersion: ' 1.5.25 ',
    assets: { [core.CLI_ASSET]: { sha256: 'a'.repeat(64) } },
  });
  assert.equal(evaluate('0.9.6', '1.5.16', current).targetAgy, '1.5.16');
  assert.equal(evaluate('0.9.6', '1.5.25', current).targetAgy, '1.5.25');
  assert.equal(core.evaluateCliUpdate({ installInfo: {}, release: current }).targetAgy, '1.5.25');
});

test('fetchLatestRelease falls back to GitHub API and downloadVerifiedFile checks SHA-256', async t => {
  const dir = makeTempDir(t);
  const payload = Buffer.from('verified-update-archive-bytes');
  const digest = sha256(payload);
  let baseUrl = '';
  baseUrl = await startServer(t, (req, res) => {
    if (req.url === '/manifest.json') {
      res.writeHead(404);
      return res.end('missing');
    }
    if (req.url === '/api/latest') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({
        tag_name: 'v0.10.1',
        html_url: 'https://github.com/Fanch-hui/agy-lab/releases/tag/v0.10.1',
        body: 'Bug fixes',
        assets: [{
          name: core.DESKTOP_ASSETS.lite,
          size: payload.length,
          digest: `sha256:${digest}`,
          browser_download_url: `${baseUrl}/redirect`,
        }],
      }));
    }
    if (req.url === '/redirect') {
      res.writeHead(302, { location: `${baseUrl}/file.zip` });
      return res.end();
    }
    if (req.url === '/file.zip') {
      res.writeHead(200, { 'content-length': String(payload.length) });
      return res.end(payload);
    }
    res.writeHead(404);
    res.end();
  });

  const release = await core.fetchLatestRelease({
    manifestUrl: `${baseUrl}/manifest.json`,
    apiUrl: `${baseUrl}/api/latest`,
    allowLoopback: true,
  });
  assert.equal(release.source, 'github-api');
  assert.equal(release.labVersion, '0.10.1');
  assert.equal(release.assets[core.DESKTOP_ASSETS.lite].sha256, digest);

  const dest = path.join(dir, 'downloaded.zip');
  const downloaded = await core.downloadVerifiedFile(release.assets[core.DESKTOP_ASSETS.lite].url, dest, {
    expectedSha256: digest,
    allowLoopback: true,
  });
  assert.equal(downloaded.sha256, digest);
  assert.deepEqual(fs.readFileSync(dest), payload);

  const badDest = path.join(dir, 'bad.zip');
  await assert.rejects(
    core.downloadVerifiedFile(`${baseUrl}/file.zip`, badDest, { expectedSha256: '0'.repeat(64), allowLoopback: true }),
    /SHA-256 校验不匹配/,
  );
  assert.equal(fs.existsSync(badDest), false);
});

test('fetchLatestRelease selects highest non-draft prerelease and loads its manifest when enabled', async t => {
  const hash = 'b'.repeat(64);
  let baseUrl = '';
  baseUrl = await startServer(t, (req, res) => {
    if (req.url === '/releases') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify([
        { tag_name: 'v0.9.8-draft.1', draft: true, prerelease: true, assets: [] },
        {
          tag_name: 'v0.9.7-test.1',
          draft: false,
          prerelease: true,
          assets: [{ name: 'update-manifest.json', browser_download_url: `${baseUrl}/pre-manifest.json` }],
        },
        { tag_name: 'v0.9.6', draft: false, prerelease: false, assets: [] },
      ]));
    }
    if (req.url === '/pre-manifest.json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({
        labVersion: '0.9.7-test.1',
        supportedAntigravity: { 'darwin-arm64': ['2.38.0'] },
        assets: { [core.DESKTOP_ASSETS.lite]: { sha256: hash, size: 3600000 } },
      }));
    }
    res.writeHead(404);
    res.end();
  });

  const release = await core.fetchLatestRelease({
    releasesListUrl: `${baseUrl}/releases`,
    includePrerelease: true,
    allowLoopback: true,
  });
  assert.equal(release.labVersion, '0.9.7-test.1');
  assert.equal(release.prerelease, true);
  assert.equal(release.source, 'manifest');
  assert.equal(release.assets[core.DESKTOP_ASSETS.lite].sha256, hash);
});

test('updater-source parses ASAR version, official app bundle, and detects translocated macOS apps', async t => {
  const dir = makeTempDir(t);
  const asarFile = path.join(dir, 'app.asar');
  fs.writeFileSync(asarFile, createMinimalAsar({ name: 'antigravity', version: '2.38.0' }));
  assert.equal(sourceMod.readAsarPackageVersion(asarFile), '2.38.0');

  const macApp = path.join(dir, 'Antigravity.app');
  fs.mkdirSync(path.join(macApp, 'Contents', 'Resources', 'bin'), { recursive: true });
  fs.writeFileSync(path.join(macApp, 'Contents', 'Resources', 'bin', 'language_server'), binaryHeader('darwin', 'arm64'));
  fs.writeFileSync(path.join(macApp, 'Contents', 'Resources', 'app.asar'), fs.readFileSync(asarFile));
  fs.writeFileSync(path.join(macApp, 'Contents', 'Info.plist'), `<?xml version="1.0"?>
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>com.google.antigravity</string>
  <key>CFBundleShortVersionString</key><string>2.38.0</string>
</dict></plist>`);
  const inspected = await sourceMod.inspectOfficialSource(macApp, 'darwin');
  assert.deepEqual(inspected, { path: macApp, version: '2.38.0', arch: 'arm64' });
  fs.writeFileSync(path.join(macApp, 'Contents', 'Resources', 'app.asar'), createMinimalAsar({ version: '2.39.0' }));
  assert.equal(await sourceMod.inspectOfficialSource(macApp, 'darwin'), null);

  const translocated = sourceMod.detectTargetPath({
    platform: 'darwin',
    appPath: '/private/var/folders/xx/AppTranslocation/1234/d/Antigravity Lab.app/Contents/Resources/app.asar',
  });
  assert.equal(translocated.translocated, true);
});

test('locates unified and legacy macOS installations but rejects other bundles', t => {
  const dir = makeTempDir(t);
  for (const [layout, executable] of [['unified', 'Antigravity Lab'], ['legacy', 'AGYLabLauncher'], ['unrecognized', 'Electron']]) {
    const app = path.join(dir, layout, 'Antigravity Lab.app');
    const executables = path.join(app, 'Contents', 'MacOS');
    fs.mkdirSync(executables, { recursive: true });
    fs.writeFileSync(path.join(executables, executable), 'fixture');
    const appPath = path.join(app, 'Contents', 'Resources', 'app.asar');
    assert.deepEqual(sourceMod.detectTargetPath({ platform: 'darwin', appPath }),
      layout === 'unrecognized' ? null : { path: app, translocated: false, relaunch: app });
  }
});

test('desktop updater state machine drives native states from check through download, build, and swap', async t => {
  const dir = makeTempDir(t);
  const labDir = path.join(dir, 'lab');
  const userData = path.join(dir, 'userData');
  const installParent = path.join(dir, 'apps');
  const targetApp = path.join(installParent, process.platform === 'darwin' ? 'Antigravity Lab.app' : 'Antigravity Lab');
  fs.mkdirSync(labDir, { recursive: true });
  fs.mkdirSync(userData, { recursive: true });
  fs.mkdirSync(targetApp, { recursive: true });
  fs.copyFileSync(path.resolve(__dirname, '../lab/updater-swap.py'), path.join(labDir, 'updater-swap.py'));
  fs.writeFileSync(path.join(labDir, 'build-info.json'), JSON.stringify({
    labVersion: '0.9.6',
    antigravityVersion: '2.38.0',
    platform: process.platform,
    arch: process.arch,
    zh: false,
    ssh: false,
    wsl: false,
    googleImport: false,
  }));

  const zipPath = path.join(dir, 'release.zip');
  createZipWithPython(zipPath, {
    'Antigravity-Lab-Installer/package.json': JSON.stringify({ version: '0.10.0' }),
    'Antigravity-Lab-Installer/scripts/update_build.py': '#!/usr/bin/env python3\nprint("stub")\n',
  });
  const zipBytes = fs.readFileSync(zipPath);
  const zipSha = sha256(zipBytes);

  let baseUrl = '';
  baseUrl = await startServer(t, (req, res) => {
    if (req.url === '/manifest.json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({
        labVersion: '0.10.0',
        supportedAntigravity: { [`${process.platform}-${process.arch}`]: ['2.38.0'] },
        notes: 'Built-in updater',
        assets: {
          [core.DESKTOP_ASSETS.lite]: {
            name: core.DESKTOP_ASSETS.lite,
            size: zipBytes.length,
            sha256: zipSha,
            url: `${baseUrl}/lite.zip`,
          },
        },
      }));
    }
    if (req.url === '/lite.zip') {
      res.writeHead(200, { 'content-length': String(zipBytes.length) });
      return res.end(zipBytes);
    }
    res.writeHead(404);
    res.end();
  });

  const states = [];
  const menuUpdates = [];
  let lastState = { type: UpdateState.Idle };
  let preparedQuit = false;
  let quitCalled = false;
  let launchedSwap = null;

  const updater = createDesktopUpdater({
    labDir,
    platform: process.platform,
    getUserData: () => userData,
    getAppPath: () => path.join(targetApp, 'Contents', 'Resources', 'app.asar'),
    getExecPath: () => path.join(targetApp, 'Antigravity Lab'),
    quitApp: () => { quitCalled = true; },
    prepareQuit: () => { preparedQuit = true; },
    fetchImpl: fetch,
    syncMenu: item => menuUpdates.push(item),
    allowLoopback: true,
    manifestUrl: `${baseUrl}/manifest.json`,
    apiUrl: null,
    initialDelayMs: 60000,
    sourceFinder: async () => ({ path: path.join(dir, 'official'), version: '2.38.0' }),
    targetDetector: () => ({ path: targetApp, translocated: false, relaunch: targetApp }),
    targetWriteCheck: () => true,
    buildRunner: async (_py, _script, args) => {
      const stagedArg = args[args.indexOf('--output-staged') + 1];
      const resources = path.join(stagedArg, process.platform === 'darwin' ? 'Contents/Resources' : 'resources');
      fs.mkdirSync(resources, { recursive: true });
      const info = { labVersion: '0.10.0', antigravityVersion: '2.38.0', zh: false, powertools: false, ssh: false, wsl: false };
      fs.writeFileSync(path.join(resources, 'app.asar'), createMinimalAsar(info, 'dist/lab/build-info.json'));
      return { staged: stagedArg, ...info };
    },
    swapLauncher: payload => { launchedSwap = payload; },
    dialogs: {
      promptConfirmUpdate: async () => true,
      promptReadyRestart: async () => true,
      showBuildError: async msg => { throw new Error(`Unexpected build error: ${msg}`); },
      showWarning: async (_t, msg) => { throw new Error(`Unexpected warning: ${msg}`); },
    },
  });

  updater.initAutoUpdater(false, { getSetting: async () => false }, {
    broadcastState: s => { lastState = s; states.push(s.type); },
    getLastState: () => lastState,
  });

  await updater.checkForUpdates(false);
  assert.deepEqual(states, [UpdateState.CheckingForUpdates, UpdateState.Downloaded]);
  assert.equal(updater.getHostUpdateStatus().updateAvailable, true);

  await updater.applyUpdate();
  assert.deepEqual(states, [
    UpdateState.CheckingForUpdates,
    UpdateState.Downloaded,
    UpdateState.Downloading,
    UpdateState.Updating,
    UpdateState.Ready,
  ]);
  assert.match(menuUpdates.at(-1).label, /重启以更新/);

  await updater.quitAndInstall();
  assert.equal(preparedQuit, true);
  assert.equal(quitCalled, true);
  assert.ok(launchedSwap && fs.existsSync(launchedSwap.planPath) && fs.existsSync(launchedSwap.helperPath));
  const plan = JSON.parse(fs.readFileSync(launchedSwap.planPath, 'utf8'));
  assert.equal(plan.target, targetApp);
  assert.equal(plan.toVersion, '0.10.0');
});

test('consumeSwapResult deletes old backup after success and reports rollback failures', t => {
  const dir = makeTempDir(t);
  const userData = path.join(dir, 'userData');
  const backup = path.join(dir, '.agy-lab-backup-0.9.6');
  const target = path.join(fs.realpathSync(dir), 'Antigravity Lab');
  fs.mkdirSync(target);
  fs.mkdirSync(backup, { recursive: true });
  fs.mkdirSync(swapMod.updaterDir(userData), { recursive: true });
  fs.writeFileSync(path.join(swapMod.updaterDir(userData), swapMod.RESULT_FILE), JSON.stringify({
    status: 'succeeded', backup: fs.realpathSync(backup), target, fromVersion: '0.9.6', toVersion: '0.10.0',
  }));
  const ok = swapMod.consumeSwapResult(userData, target);
  assert.equal(ok.status, 'succeeded');
  assert.equal(fs.existsSync(backup), false);
  assert.equal(swapMod.consumeSwapResult(userData), null);

  fs.writeFileSync(path.join(swapMod.updaterDir(userData), swapMod.RESULT_FILE), JSON.stringify({
    status: 'rolled_back', rolledBack: true, error: 'EBUSY',
  }));
  const failed = swapMod.consumeSwapResult(userData);
  assert.equal(failed.status, 'rolled_back');
  assert.equal(failed.rolledBack, true);
});

function interruptedSwapFixture(t) {
  const dir = fs.realpathSync(makeTempDir(t, "agy updater's data "));
  const userData = path.join(dir, 'userData');
  const target = path.join(dir, 'Antigravity Lab');
  const stagingRoot = path.join(dir, '.agy-lab-staging-test');
  const staged = path.join(stagingRoot, 'Antigravity Lab');
  fs.mkdirSync(target);
  fs.mkdirSync(staged, { recursive: true });
  fs.writeFileSync(path.join(target, 'version'), 'original');
  fs.writeFileSync(path.join(staged, 'version'), 'replacement');
  const helperPath = swapMod.stageSwapHelper(userData);
  const { plan } = swapMod.prepareSwapPlan({
    userData, targetPath: target, stagedPath: staged, stagingRoot, pids: [], platform: 'linux',
    helperPath, pythonCmd: { command: 'python3', args: [] },
  });
  const identity = file => {
    const info = fs.lstatSync(file, { bigint: true });
    return [String(info.dev), String(info.ino)];
  };
  fs.writeFileSync(path.join(swapMod.updaterDir(userData), 'swap-progress.json'), JSON.stringify({
    paths: [target, staged, plan.backup], original: identity(target), replacement: identity(staged),
  }));
  fs.renameSync(target, plan.backup);
  return { target, staged, backup: plan.backup, userData };
}

test('the standalone recovery command restores an interrupted installation', { skip: process.platform === 'win32' }, t => {
  const { target, backup, userData } = interruptedSwapFixture(t);
  fs.writeFileSync(path.join(backup, 'notes.txt'), 'user edits');
  const pending = swapMod.consumeSwapResult(userData, target, 'linux');
  assert.equal(pending.status, 'interrupted');
  assert.equal(fs.existsSync(target), false);
  execFileSync(pending.recoveryPath, [], { timeout: 5000 });
  assert.equal(fs.readFileSync(path.join(target, 'version'), 'utf8'), 'original');
  assert.equal(fs.readFileSync(path.join(target, 'notes.txt'), 'utf8'), 'user edits');
  assert.equal(swapMod.consumeSwapResult(userData, target, 'linux').status, 'rolled_back');
});

test('recovery preserves edits in the backup after the updated app was already installed', { skip: process.platform === 'win32' }, t => {
  const { target, staged, backup, userData } = interruptedSwapFixture(t);
  fs.renameSync(staged, target);
  fs.writeFileSync(path.join(backup, 'notes.txt'), 'user edits');
  const pending = swapMod.consumeSwapResult(userData, target, 'linux');
  execFileSync(pending.recoveryPath, [], { timeout: 5000 });
  assert.equal(swapMod.consumeSwapResult(userData, target, 'linux').status, 'succeeded');
  assert.equal(fs.readFileSync(path.join(target, 'version'), 'utf8'), 'replacement');
  assert.equal(fs.readFileSync(path.join(backup, 'notes.txt'), 'utf8'), 'user edits');
});

test('CLI updater checks, downloads verified zip, and updates an installed portable CLI in place', {
  skip: process.platform === 'win32',
}, async t => {
  const dir = makeTempDir(t);
  const officialAgy = path.join(dir, 'official', 'agy');
  fs.mkdirSync(path.dirname(officialAgy), { recursive: true });
  fs.writeFileSync(officialAgy, "#!/bin/sh\nprintf '1.5.16\\n'\n", { mode: 0o755 });

  const cliDir = path.join(dir, 'installed-cli');
  const dataDir = path.join(dir, 'cli-data');
  fs.mkdirSync(path.join(cliDir, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(cliDir, 'install.json'), JSON.stringify({
    product: 'Antigravity Lab CLI', version: '1.5.16', labVersion: '0.9.6', googleLogin: false, portable: true,
  }));
  fs.writeFileSync(path.join(cliDir, 'user-note.txt'), 'keep-me');

  // Build a real CLI installer zip containing the real install_cli.py + minimal stub launcher
  const repoRoot = path.resolve(__dirname, '..');
  const zipPath = path.join(dir, core.CLI_ASSET);
  const zipFiles = {
    'Antigravity-Lab-CLI-Installer/package.json': JSON.stringify({ name: 'agy-lab', version: '0.10.0' }),
    'Antigravity-Lab-CLI-Installer/lab/cli-launcher.cjs': "console.log('v0.10.0-updated');\n",
  };
  for (const script of [
    'install_cli.py', 'installer_host.py', 'bundle_cli_arm64.py', 'bundle_cli.py', 'bundle_cli_linux.py', 'bundle_cli_windows.py',
    'bundle_binary.py', 'bundle_context.py', 'bundle_login.py',
  ]) {
    zipFiles[`Antigravity-Lab-CLI-Installer/scripts/${script}`] =
      fs.readFileSync(path.join(repoRoot, 'scripts', script), 'utf8');
  }
  createZipWithPython(zipPath, zipFiles);
  const zipBytes = fs.readFileSync(zipPath);
  const zipSha = sha256(zipBytes);

  const baseUrl = 'https://github.com';
  const fetchImpl = async url => {
    if (url === `${baseUrl}/manifest.json`) {
      return Response.json({
        labVersion: '0.10.0',
        cliSupportedVersion: '1.5.16',
        assets: {
          [core.CLI_ASSET]: { name: core.CLI_ASSET, size: zipBytes.length, sha256: zipSha, url: `${baseUrl}/cli.zip` },
        },
      });
    }
    if (url === `${baseUrl}/cli.zip`) return new Response(zipBytes);
    return new Response(null, { status: 404 });
  };

  const makeBuffer = () => {
    let text = '';
    return { write: s => { text += s; }, read: () => text };
  };

  // --check reports update without mutating install
  const checkOut = makeBuffer();
  const checkCode = await cliUpdate.runCliUpdate(['--check', '--source', officialAgy], {
    directory: cliDir,
    dataDir,
    installInfo: JSON.parse(fs.readFileSync(path.join(cliDir, 'install.json'), 'utf8')),
    fetchImpl,
    manifestUrl: `${baseUrl}/manifest.json`,
    apiUrl: null,
    stdout: checkOut,
    stderr: makeBuffer(),
  });
  assert.equal(checkCode, 0);
  assert.match(checkOut.read(), /发现可用更新：AGY Lab CLI v0\.10\.0/);
  assert.match(cliUpdate.cachedUpdateNotice(dataDir, { labVersion: '0.9.6' }), /agy-lab update/);

  // Full in-place update applies new launcher, records labVersion, keeps user-note.txt
  const out = makeBuffer();
  const code = await cliUpdate.runCliUpdate(['--source', officialAgy], {
    directory: cliDir,
    dataDir,
    installInfo: JSON.parse(fs.readFileSync(path.join(cliDir, 'install.json'), 'utf8')),
    fetchImpl,
    manifestUrl: `${baseUrl}/manifest.json`,
    apiUrl: null,
    stdout: out,
    stderr: makeBuffer(),
  });
  assert.equal(code, 0);
  assert.match(out.read(), /已更新至 AGY Lab CLI v0\.10\.0/);
  assert.equal(fs.readFileSync(path.join(cliDir, 'cli-launcher.cjs'), 'utf8'), "console.log('v0.10.0-updated');\n");
  assert.equal(fs.readFileSync(path.join(cliDir, 'user-note.txt'), 'utf8'), 'keep-me');
  assert.equal(JSON.parse(fs.readFileSync(path.join(cliDir, 'install.json'), 'utf8')).labVersion, '0.10.0');
  assert.equal(cliUpdate.cachedUpdateNotice(dataDir, { labVersion: '0.10.0' }), null);
});

test('readBuildInfo and evaluateDesktopUpdate preserve powertools variant and flag incompatibility', t => {
  const dir = makeTempDir(t);
  fs.writeFileSync(path.join(dir, 'build-info.json'), JSON.stringify({
    labVersion: '0.9.6',
    antigravityVersion: '2.38.0',
    platform: 'darwin',
    arch: 'arm64',
    zh: false,
    powertools: true,
    ssh: false,
    wsl: false,
    googleImport: false,
  }));
  const info = sourceMod.readBuildInfo(dir);
  assert.equal(info.zh, false);
  assert.equal(info.powertools, true);

  const release = core.normalizeManifest({
    labVersion: '0.10.0',
    supportedAntigravity: { 'darwin-arm64': ['2.38.0', '2.39.0'] },
    powertoolsCompatible: ['2.38.0'],
    assets: {
      [core.DESKTOP_ASSETS.lite]: { size: 100, sha256: 'a'.repeat(64) },
    },
  });
  const incompatible = core.evaluateDesktopUpdate({
    buildInfo: info,
    release,
    localSource: { path: '/Applications/Antigravity.app', version: '2.39.0' },
  });
  assert.equal(incompatible.status, 'update-available');
  assert.equal(incompatible.powertoolsIncompatible, true);
});

test('createElectronFetch does not emit unhandled TimeoutError on unconsumed 404 responses', async () => {
  const { EventEmitter } = require('node:events');
  const { PassThrough } = require('node:stream');
  const fakeNet = {
    request() {
      const req = new EventEmitter();
      req.setHeader = () => {};
      req.abort = () => {};
      req.end = () => {
        setImmediate(() => {
          const res = new PassThrough();
          res.statusCode = 404;
          res.headers = { 'content-type': 'text/plain' };
          req.emit('response', res);
          res.write('not found');
          // Deliberately leave response open until AbortSignal.timeout fires without consumer reading body.
        });
      };
      return req;
    },
  };
  const electronFetch = swapMod.createElectronFetch(fakeNet);
  const res = await electronFetch('https://github.com/Fanch-hui/agy-lab/releases/latest/download/update-manifest.json', {
    signal: AbortSignal.timeout(30),
  });
  assert.equal(res.status, 404);
  // Wait past the 30ms timeout without reading res.body — must NOT throw uncaught TimeoutError!
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(res.body.destroyed, true);
});

test('createElectronFetch rejects promptly on premature abort/close, downloadVerifiedFile cancels non-2xx, and cli-update skips .cmd on win32', async t => {
  const dir = makeTempDir(t);
  const { EventEmitter } = require('node:events');
  const cliUpdate = require('../lab/cli-update.cjs');
  const mockNet = {
    request() {
      const req = new EventEmitter();
      req.setHeader = () => {};
      req.abort = () => {};
      req.end = () => {
        setImmediate(() => {
          const res = new EventEmitter();
          res.statusCode = 200;
          res.headers = {};
          req.emit('response', res);
          setImmediate(() => {
            res.emit('data', Buffer.from('{"partial":'));
            res.emit('aborted');
            res.emit('close');
          });
        });
      };
      return req;
    },
  };
  const electronFetch = swapMod.createElectronFetch(mockNet);
  const response = await electronFetch('https://github.com/Fanch-hui/agy-lab/releases/latest/download/update-manifest.json');
  await assert.rejects(() => response.json(), /响应连接已中断|响应流已关闭/);

  let cancelled = false;
  await assert.rejects(
    () => core.downloadVerifiedFile(
      'https://github.com/Fanch-hui/agy-lab/releases/download/v0.9.6/Antigravity-Lab-Installer-Lite.zip',
      path.join(dir, 'out.zip'),
      {
        expectedSha256: 'a'.repeat(64),
        fetchImpl: async () => ({
          ok: false,
          status: 404,
          headers: new Headers(),
          body: { cancel: () => { cancelled = true; } },
        }),
      },
    ),
    /HTTP 404/,
  );
  assert.equal(cancelled, true);

  const winDir = path.join(dir, 'win-path');
  const labInstall = path.join(dir, 'real-lab');
  const labLink = path.join(dir, 'link-lab');
  fs.mkdirSync(winDir, { recursive: true });
  fs.mkdirSync(labInstall, { recursive: true });
  fs.symlinkSync(labInstall, labLink);
  fs.writeFileSync(path.join(winDir, 'agy.cmd'), '@echo off\r\n');
  fs.writeFileSync(path.join(winDir, 'agy.exe'), 'MZ');
  const foundWin = cliUpdate.findOfficialAgy({
    installDir: labLink,
    env: { PATH: winDir },
    platform: 'win32',
  });
  assert.equal(path.basename(foundWin), 'agy.exe');
  fs.writeFileSync(path.join(labInstall, 'agy'), '#!/bin/sh\n');
  assert.throws(
    () => cliUpdate.findOfficialAgy({ requested: path.join(labLink, 'agy'), installDir: labInstall, platform: 'darwin' }),
    /不能将 Lab 副本作为更新源/,
  );
});

test('fetchLatestRelease falls back to manifest redirect tag when GitHub API returns 403 rate limit', async t => {
  let baseUrl = '';
  baseUrl = await startServer(t, (req, res) => {
    if (req.url === '/Fanch-hui/agy-lab/releases/latest/download/update-manifest.json') {
      res.writeHead(302, { location: `${baseUrl}/Fanch-hui/agy-lab/releases/download/v0.9.6/update-manifest.json` });
      return res.end();
    }
    if (req.url === '/Fanch-hui/agy-lab/releases/download/v0.9.6/update-manifest.json') {
      res.writeHead(404, { 'content-type': 'text/plain' });
      return res.end('Not Found');
    }
    if (req.url === '/api/latest') {
      res.writeHead(403, { 'content-type': 'application/json', 'x-ratelimit-remaining': '0' });
      return res.end(JSON.stringify({ message: 'API rate limit exceeded' }));
    }
    res.writeHead(404);
    res.end();
  });

  const release = await core.fetchLatestRelease({
    manifestUrl: `${baseUrl}/Fanch-hui/agy-lab/releases/latest/download/update-manifest.json`,
    apiUrl: `${baseUrl}/api/latest`,
    allowLoopback: true,
  });
  assert.equal(release.source, 'github-redirect');
  assert.equal(release.labVersion, '0.9.6');
  assert.equal(release.tagName, 'v0.9.6');
  assert.equal(release.releaseUrl, 'https://github.com/Fanch-hui/agy-lab/releases/tag/v0.9.6');

  const upToDate = core.evaluateDesktopUpdate({
    buildInfo: { labVersion: '0.9.6', antigravityVersion: '2.38.0', platform: 'win32', arch: 'x64', zh: false, ssh: false, wsl: false, googleImport: false },
    release,
    localSource: { path: 'C:\\Antigravity', version: '2.38.0' },
  });
  assert.equal(upToDate.status, 'up-to-date');

  const older = core.evaluateDesktopUpdate({
    buildInfo: { labVersion: '0.9.5', antigravityVersion: '2.38.0', platform: 'win32', arch: 'x64', zh: false, ssh: false, wsl: false, googleImport: false },
    release,
    localSource: { path: 'C:\\Antigravity', version: '2.38.0' },
  });
  assert.equal(older.status, 'asset-missing');

  // Without a release-download redirect, a rate-limited 403 surfaces a clear diagnostic.
  await assert.rejects(
    core.fetchLatestRelease({
      manifestUrl: `${baseUrl}/missing.json`,
      apiUrl: `${baseUrl}/api/latest`,
      allowLoopback: true,
    }),
    /GitHub API 频率受限，HTTP 403/,
  );
});

test('createElectronFetch handles 404+403 sequence without TimeoutError, late responses after abort, and mid-stream request errors', async () => {
  const { EventEmitter } = require('node:events');
  const { PassThrough } = require('node:stream');
  const aborted = [];
  let callIndex = 0;
  const fakeNet = {
    request({ url }) {
      const idx = ++callIndex;
      const req = new EventEmitter();
      req.setHeader = () => {};
      req.abort = () => aborted.push({ idx, url });
      req.end = () => {
        setImmediate(() => {
          const res = new PassThrough();
          res.statusCode = idx === 1 ? 404 : 403;
          res.headers = { 'x-ratelimit-remaining': idx === 2 ? '0' : '60' };
          req.emit('response', res);
          res.write(idx === 1 ? 'not found' : '{"message":"rate limit"}');
        });
      };
      return req;
    },
  };
  const electronFetch = swapMod.createElectronFetch(fakeNet);
  await assert.rejects(
    core.fetchLatestRelease({
      fetchImpl: (url, init) => electronFetch(url, { ...init, signal: AbortSignal.timeout(30) }),
      manifestUrl: 'https://github.com/Fanch-hui/agy-lab/releases/latest/download/update-manifest.json',
      apiUrl: 'https://api.github.com/repos/Fanch-hui/agy-lab/releases/latest',
    }),
    /GitHub API 频率受限，HTTP 403/,
  );
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(aborted.length, 2);

  // Mid-stream error emitted on request (not response) still rejects response.json().
  const midStreamNet = {
    request() {
      const req = new EventEmitter();
      req.setHeader = () => {};
      req.abort = () => {};
      req.end = () => {
        setImmediate(() => {
          const res = new EventEmitter();
          res.statusCode = 200;
          res.headers = {};
          req.emit('response', res);
          setImmediate(() => req.emit('error', new Error('ERR_CONNECTION_RESET')));
        });
      };
      return req;
    },
  };
  const res = await swapMod.createElectronFetch(midStreamNet)('https://github.com/Fanch-hui/agy-lab/releases/latest/download/update-manifest.json');
  await assert.rejects(() => res.json(), /ERR_CONNECTION_RESET/);

  // Late response event emitted after abort must be aborted cleanly without leaking listeners.
  let lateAborts = 0;
  let lateReq;
  const lateNet = {
    request() {
      lateReq = new EventEmitter();
      lateReq.setHeader = () => {};
      lateReq.abort = () => { lateAborts += 1; };
      lateReq.end = () => {};
      return lateReq;
    },
  };
  const ac = new AbortController();
  const pending = swapMod.createElectronFetch(lateNet)('https://github.com/Fanch-hui/agy-lab/releases/latest/download/update-manifest.json', { signal: ac.signal });
  ac.abort(new Error('cancelled'));
  await assert.rejects(pending, /cancelled/);
  lateReq.emit('response', new PassThrough());
  assert.equal(lateAborts, 2);
});

test('startup never cleans a backup if interrupted between result publication and journal removal', t => {
  const dir = fs.realpathSync(makeTempDir(t));
  const userData = path.join(dir, 'data');
  const updater = swapMod.updaterDir(userData);
  const target = path.join(dir, 'Antigravity Lab');
  const backup = path.join(dir, '.agy-lab-backup-interrupted');
  fs.mkdirSync(updater, { recursive: true });
  fs.mkdirSync(target);
  fs.mkdirSync(backup);
  fs.writeFileSync(path.join(updater, 'swap-progress.json'), '{}');
  fs.writeFileSync(path.join(updater, swapMod.RESULT_FILE), JSON.stringify({ status: 'succeeded', target, backup }));
  const result = swapMod.consumeSwapResult(userData, target);
  assert.equal(result.status, 'interrupted');
  assert.ok(result.recoveryPath);
  assert.ok(fs.existsSync(backup));
});
