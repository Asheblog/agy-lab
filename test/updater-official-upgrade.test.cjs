'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const test = require('node:test');

const core = require('../lab/update-core.cjs');
const sourceMod = require('../lab/updater-source.cjs');
const uiMod = require('../lab/updater-ui.cjs');
const { createOfficialSourceWatcher } = require('../lab/updater-watch.cjs');
const { UpdateState, createDesktopUpdater } = require('../lab/updater-desktop.cjs');

function makeTempDir(t, prefix = 'agy-official-upgrade-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function createMinimalAsar(pkgJson) {
  const payload = Buffer.from(JSON.stringify(pkgJson), 'utf8');
  const header = Buffer.from(JSON.stringify({
    files: { 'package.json': { size: payload.length, offset: '0' } },
  }), 'utf8');
  const pad = (4 - (header.length % 4)) % 4;
  const paddedHeader = Buffer.concat([header, Buffer.alloc(pad)]);
  const prefix = Buffer.alloc(16);
  prefix.writeUInt32LE(4, 0);
  prefix.writeUInt32LE(paddedHeader.length + 8, 4);
  prefix.writeUInt32LE(paddedHeader.length + 4, 8);
  prefix.writeUInt32LE(header.length, 12);
  return Buffer.concat([prefix, paddedHeader, payload]);
}

function createZipWithPython(zipPath, files) {
  execFileSync('python3', ['-c', `
import json, sys, zipfile
from pathlib import Path
out = Path(sys.argv[1])
entries = json.loads(sys.argv[2])
with zipfile.ZipFile(out, "w", compression=zipfile.ZIP_DEFLATED) as zf:
    for name, content in entries:
        zf.writestr(name, content)
`, zipPath, JSON.stringify(Object.entries(files))]);
}

async function writeStagedBuild(stagedPath, platform, info) {
  const content = path.join(path.dirname(stagedPath), 'fixture-content');
  const lab = path.join(content, 'dist', 'lab');
  fs.mkdirSync(lab, { recursive: true });
  fs.writeFileSync(path.join(lab, 'build-info.json'), JSON.stringify(info));
  const resources = platform === 'darwin' ? ['Contents', 'Resources'] : ['resources'];
  const { createPackage } = await import('@electron/asar');
  await createPackage(content, path.join(stagedPath, ...resources, 'app.asar'));
  fs.rmSync(content, { recursive: true });
}

async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('Timed out waiting for condition');
}

test('evaluateDesktopUpdate classifies official Antigravity upgrade scenarios and lab-only eligibility', () => {
  const hash = 'c'.repeat(64);
  const release = core.normalizeManifest({
    labVersion: '0.10.0',
    supportedAntigravity: {
      'darwin-arm64': ['2.37.0', '2.38.0'],
      'win32-x64': ['2.38.0'],
    },
    zhCompatible: ['2.37.0'],
    powertoolsCompatible: ['2.37.0'],
    sshServerVersion: '2.38.0',
    assets: {
      [core.DESKTOP_ASSETS.lite]: { sha256: hash, size: 3600000 },
      [core.DESKTOP_ASSETS.full]: { sha256: hash, size: 245000000 },
    },
  });

  // Old official (2.37.0) still supported, Lite -> can update Lab only or upgrade official
  const liteOldOfficial = core.evaluateDesktopUpdate({
    buildInfo: { labVersion: '0.9.6', antigravityVersion: '2.37.0', platform: 'darwin', arch: 'arm64', zh: true, ssh: false, wsl: false, googleImport: false },
    release,
    localSource: { path: '/Applications/Antigravity.app', version: '2.37.0' },
  });
  assert.equal(liteOldOfficial.status, 'update-available');
  assert.equal(liteOldOfficial.officialUpdateAvailable, true);
  assert.equal(liteOldOfficial.sourceSupported, true);
  assert.equal(liteOldOfficial.canUpdateLabOnly, true);
  assert.equal(liteOldOfficial.latestSupportedAg, '2.38.0');
  assert.equal(liteOldOfficial.targetAg, '2.37.0');
  assert.equal(liteOldOfficial.latestAgZhIncompatible, true);
  assert.equal(uiMod.displayTargetVersion(liteOldOfficial, { includeOfficialUpgrade: true }), 'v0.10.0 / 2.38.0');
  assert.equal(uiMod.displayTargetVersion(liteOldOfficial), 'v0.10.0');

  // Old official (2.37.0) with SSH mismatch -> must upgrade official, cannot update Lab only
  const sshMismatch = core.evaluateDesktopUpdate({
    buildInfo: { labVersion: '0.9.6', antigravityVersion: '2.37.0', platform: 'darwin', arch: 'arm64', zh: false, ssh: true, wsl: false, googleImport: false },
    release,
    localSource: { path: '/Applications/Antigravity.app', version: '2.37.0' },
    hasCachedLinuxServer: false,
  });
  assert.equal(sshMismatch.status, 'update-available');
  assert.equal(sshMismatch.officialUpdateAvailable, true);
  assert.equal(sshMismatch.sshServerMismatch, true);
  assert.equal(sshMismatch.canUpdateLabOnly, false);

  // Old official (2.37.0) dropped on win32-x64 (only 2.38.0 supported) -> guided official upgrade, lab-only disabled
  const droppedOld = core.evaluateDesktopUpdate({
    buildInfo: { labVersion: '0.9.6', antigravityVersion: '2.37.0', platform: 'win32', arch: 'x64', zh: false, ssh: false, wsl: false, googleImport: false },
    release,
    localSource: { path: 'C:\\Antigravity', version: '2.37.0' },
  });
  assert.equal(droppedOld.status, 'update-available');
  assert.equal(droppedOld.officialUpdateAvailable, true);
  assert.equal(droppedOld.sourceSupported, false);
  assert.equal(droppedOld.canUpdateLabOnly, false);
  assert.equal(droppedOld.targetAg, '2.38.0');

  // Same Lab version (0.10.0) on 2.37.0 while 2.38.0 is supported -> up-to-date silently, manual upgrade hint available
  const sameLab = core.evaluateDesktopUpdate({
    buildInfo: { labVersion: '0.10.0', antigravityVersion: '2.37.0', platform: 'darwin', arch: 'arm64', zh: false, powertools: true, ssh: false, wsl: false, googleImport: false },
    release,
    localSource: { path: '/Applications/Antigravity.app', version: '2.37.0' },
  });
  assert.equal(sameLab.status, 'up-to-date');
  assert.equal(sameLab.officialUpdateAvailable, true);
  assert.equal(sameLab.canUpdateLabOnly, false);
  assert.equal(sameLab.latestAgPowertoolsIncompatible, true);
});

test('desktop updates never select an official source older than the installed Lab kernel', () => {
  const buildInfo = { labVersion: '1.3.0', antigravityVersion: '2.40.0', platform: 'darwin', arch: 'arm64' };
  const localSource = { path: '/Applications/Antigravity.app', version: '2.38.0', arch: 'arm64' };
  const assets = { [core.DESKTOP_ASSETS.lite]: { sha256: 'a'.repeat(64) } };
  const evaluate = (labVersion, versions) => core.evaluateDesktopUpdate({
    buildInfo, localSource, release: { labVersion, assets, supportedAntigravity: { 'darwin-arm64': versions } },
  });

  const stillSupported = evaluate('1.3.1', ['2.38.0', '2.40.0']);
  assert.equal(stillSupported.status, 'update-available');
  assert.equal(stillSupported.targetAg, '2.40.0');
  assert.equal(stillSupported.canUpdateLabOnly, false);
  assert.equal(stillSupported.sourceDowngrade, true);
  assert.equal(evaluate('1.3.1', ['2.38.0', '2.39.0']).status, 'source-downgrade');
  assert.equal(evaluate('1.3.0', ['2.38.0', '2.39.0']).officialUpdateAvailable, false);
  assert.equal(evaluate('1.3.0', ['2.38.0', '2.40.0']).officialUpdateAvailable, true);
});

test('fingerprinting rejects half-copied bundles; launch requires a verified publisher', async t => {
  const dir = makeTempDir(t);
  const macApp = path.join(dir, 'Antigravity.app');
  fs.mkdirSync(path.join(macApp, 'Contents', 'Resources'), { recursive: true });
  fs.writeFileSync(path.join(macApp, 'Contents', 'Info.plist'), `<?xml version="1.0"?>
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>com.google.antigravity</string>
  <key>CFBundleShortVersionString</key><string>2.38.0</string>
</dict></plist>`);
  fs.writeFileSync(path.join(macApp, 'Contents', 'Resources', 'app.asar'), createMinimalAsar({ version: '2.37.0' }));

  // Info.plist updated to 2.38.0 while app.asar is still 2.37.0 -> mid-copy, must return null
  assert.equal(sourceMod.fingerprintOfficialSource(macApp, 'darwin', '2.38.0'), null);

  fs.writeFileSync(path.join(macApp, 'Contents', 'Resources', 'app.asar'), createMinimalAsar({ version: '2.38.0' }));
  // Missing language_server -> half-copied macOS bundle, must still return null
  assert.equal(sourceMod.fingerprintOfficialSource(macApp, 'darwin', '2.38.0'), null);

  fs.mkdirSync(path.join(macApp, 'Contents', 'Resources', 'bin'), { recursive: true });
  const server = Buffer.from('cffaedfe0c000001', 'hex');
  fs.writeFileSync(path.join(macApp, 'Contents', 'Resources', 'bin', 'language_server'), server);
  const fp = sourceMod.fingerprintOfficialSource(macApp, 'darwin', '2.38.0');
  assert.ok(fp && fp.startsWith('2.38.0|'));

  const calls = [];
  const rejected = async (command, args) => {
    calls.push({ command, args });
    throw new Error('invalid signature');
  };
  await assert.rejects(sourceMod.launchOfficialSource(macApp, 'darwin', { run: rejected }), /Google 发行者签名/);
  assert.deepEqual(calls.map(call => call.command), ['/usr/bin/codesign']);
  const { args } = calls[0];
  assert.deepEqual(args.slice(0, 4), ['--verify', '--deep', '--strict', '-R']);
  assert.match(args[4], /identifier "com.google.antigravity" and anchor apple generic/);
  assert.match(args[4], /subject\.OU\] = EQHXZ8M8AV/);
  assert.equal(args.at(-1), fs.realpathSync(macApp));
  calls.length = 0;
  for (const platform of ['win32', 'linux']) {
    await assert.rejects(sourceMod.launchOfficialSource(macApp, platform, { run: rejected }), /手动打开/);
  }
  assert.deepEqual(calls, []);
  await sourceMod.launchOfficialSource(macApp, 'darwin', { run: async (command, args) => calls.push({ command, args }) });
  assert.deepEqual(calls.map(call => call.command), ['/usr/bin/codesign', '/usr/bin/open']);
  assert.deepEqual(calls.at(-1).args, [fs.realpathSync(macApp)]);
});

test('createOfficialSourceWatcher waits for settled version upgrade, tolerates mid-swap null, and handles timeout', async () => {
  const sequence = [
    { path: '/Applications/Antigravity.app', version: '2.37.0', fp: '2.37.0|1' },
    null, // mid-swap disappearance
    { path: '/Backup/Antigravity.app', version: '2.38.0', fp: '2.38.0|other' },
    { path: '/Applications/Antigravity.app', version: '2.37.1', fp: '2.37.1|intermediate' },
    { path: '/Applications/Antigravity.app', version: '2.38.0', fp: '2.38.0|copying' },
    { path: '/Applications/Antigravity.app', version: '2.38.0', fp: '2.38.0|final' },
    { path: '/Applications/Antigravity.app', version: '2.38.0', fp: '2.38.0|final' },
  ];
  let idx = 0;
  let current = sequence[0];
  let detected = null;
  let fallbackCalls = 0;
  const candidates = [];

  const watcher = createOfficialSourceWatcher({
    platform: 'darwin',
    intervalMs: 10,
    timeoutMs: 5000,
    settleChecks: 2,
    sourceInspector: async candidate => {
      candidates.push(candidate);
      current = sequence[Math.min(idx, sequence.length - 1)];
      idx += 1;
      return current ? { path: current.path, version: current.version } : null;
    },
    sourceFinder: async () => {
      fallbackCalls += 1;
      return { path: '/Backup/Antigravity.app', version: '2.38.0' };
    },
    sourceFingerprint: () => current?.fp ?? null,
  });

  watcher.start({
    sourcePath: '/Applications/Antigravity.app',
    initialVersion: '2.37.0',
    targetAg: '2.38.0',
    evaluation: { targetLab: '0.10.0' },
    onDetected: async (inspected, evalObj) => { detected = { inspected, evalObj }; },
  });

  await waitFor(() => detected !== null);
  assert.equal(watcher.isActive(), false);
  assert.equal(detected.inspected.version, '2.38.0');
  assert.equal(detected.inspected.path, '/Applications/Antigravity.app');
  assert.deepEqual([...new Set(candidates)], ['/Applications/Antigravity.app']);
  assert.equal(fallbackCalls, 0);
  assert.equal(idx, 7); // Only matching fingerprints at the confirmed path and target count.

  // Timeout stops watcher cleanly
  let fakeNow = 1000;
  let timedOut = false;
  const timeoutWatcher = createOfficialSourceWatcher({
    platform: 'darwin',
    intervalMs: 10,
    timeoutMs: 50,
    settleChecks: 1,
    now: () => fakeNow,
    sourceInspector: async () => ({ path: '/Applications/Antigravity.app', version: '2.37.0' }),
    sourceFingerprint: () => '2.37.0|1',
  });
  timeoutWatcher.start({
    sourcePath: '/Applications/Antigravity.app',
    initialVersion: '2.37.0',
    targetAg: '2.38.0',
    evaluation: {},
    onTimeout: () => { timedOut = true; },
  });
  fakeNow = 2000;
  await timeoutWatcher.checkNow();
  assert.equal(timedOut, true);
  assert.equal(timeoutWatcher.isActive(), false);
});

test('createNativeDialogs renders guided official upgrade copy, lab-only visibility, and waiting menu label', async () => {
  const calls = [];
  let nextResponse = 0;
  const dialogs = uiMod.createNativeDialogs({
    dialog: {
      showMessageBox: async opts => {
        calls.push(opts);
        return { response: nextResponse };
      },
    },
    shell: { openExternal: () => {}, showItemInFolder: () => {} },
  });

  nextResponse = 1;
  const labOnlyChoice = await dialogs.promptOfficialUpgrade({
    currentLab: '0.9.6',
    targetLab: '0.10.0',
    currentAg: '2.37.0',
    localAntigravityVersion: '2.37.0',
    latestSupportedAg: '2.38.0',
    canUpdateLabOnly: true,
    sourceSupported: true,
    latestAgZhIncompatible: true,
    release: { notes: '适配 Antigravity 2.38.0' },
  });
  assert.equal(labOnlyChoice, 'lab-only');
  assert.equal(calls.at(-1).message, '新版 Lab 已适配 Antigravity 2.38.0，你本机原版是 2.37.0');
  assert.deepEqual(calls.at(-1).buttons, ['打开原版 Antigravity 更新', '暂不升级原版，仅更新 Lab', '稍后']);
  assert.match(calls.at(-1).detail, /中文补丁暂未适配 Antigravity 2\.38\.0/);

  nextResponse = 0;
  const sshBlockedChoice = await dialogs.promptOfficialUpgrade({
    currentLab: '0.9.6',
    targetLab: '0.10.0',
    currentAg: '2.37.0',
    localAntigravityVersion: '2.37.0',
    latestSupportedAg: '2.38.0',
    canUpdateLabOnly: false,
    sourceSupported: true,
    sshServerMismatch: true,
    release: { sshServerVersion: '2.38.0' },
  });
  assert.equal(sshBlockedChoice, 'launch-official');
  assert.deepEqual(calls.at(-1).buttons, ['打开原版 Antigravity 更新', '稍后']);
  assert.match(calls.at(-1).detail, /SSH\/WSL/);
  await dialogs.promptOfficialUpgrade({
    currentLab: '0.9.6', targetLab: '0.10.0', latestSupportedAg: '2.38.0', localSource: { path: 'C:\\Antigravity' },
  }, { canLaunchOfficial: false });
  assert.deepEqual(calls.at(-1).buttons, ['我将手动更新原版', '稍后']);
  assert.match(calls.at(-1).detail, /C:\\Antigravity/);

  nextResponse = 2;
  const stopWaiting = await dialogs.promptWaitingOfficialUpdate({
    initialVersion: '2.37.0',
    observedVersion: '2.37.0',
    targetAg: '2.38.0',
  });
  assert.equal(stopWaiting, 'stop');
  nextResponse = 1;
  assert.equal(await dialogs.promptWaitingOfficialUpdate({ targetAg: '2.38.0' }, { canLaunchOfficial: false }), 'stop');
  assert.deepEqual(calls.at(-1).buttons, ['继续等待', '停止等待']);
  assert.deepEqual(uiMod.menuLabelFor({ type: UpdateState.Downloaded }, { waitingTargetAg: '2.38.0' }), {
    label: '等待原版升级 (2.38.0)…',
    enabled: true,
  });
});

async function createTestHarness(t, {
  currentLab = '0.9.6',
  currentAg = '2.37.0',
  releaseLab = '0.10.0',
  supportedAg = ['2.37.0', '2.38.0'],
  ssh = false,
  wsl = false,
  platform = 'darwin',
  zipVersion = releaseLab,
  initialSourceVersion = '2.37.0',
} = {}) {
  const dir = makeTempDir(t);
  const labDir = path.join(dir, 'lab');
  const userData = path.join(dir, 'userData');
  const targetApp = path.join(dir, 'apps', platform === 'darwin' ? 'Antigravity Lab.app' : 'Antigravity Lab');
  fs.mkdirSync(labDir, { recursive: true });
  fs.mkdirSync(userData, { recursive: true });
  fs.mkdirSync(targetApp, { recursive: true });
  fs.writeFileSync(path.join(labDir, 'build-info.json'), JSON.stringify({
    labVersion: currentLab,
    antigravityVersion: currentAg,
    platform,
    arch: process.arch,
    zh: false,
    powertools: false,
    ssh,
    wsl,
    googleImport: false,
  }));

  const zipPath = path.join(dir, 'release.zip');
  createZipWithPython(zipPath, {
    'Antigravity-Lab-Installer/package.json': JSON.stringify({ version: zipVersion }),
    'Antigravity-Lab-Installer/scripts/update_build.py': '#!/usr/bin/env python3\nprint("stub")\n',
  });
  const zipBytes = fs.readFileSync(zipPath);
  const zipSha = sha256(zipBytes);

  const baseUrl = 'https://github.com';
  const manifest = {
    labVersion: releaseLab,
    supportedAntigravity: { [`${platform}-${process.arch}`]: supportedAg },
    sshServerVersion: supportedAg.at(-1),
    sshServerArm64Version: supportedAg.at(-1),
    assets: Object.fromEntries([core.DESKTOP_ASSETS.lite, core.DESKTOP_ASSETS.full].map(name => [name, {
      name, size: zipBytes.length, sha256: zipSha, url: `${baseUrl}/${name}`,
    }])),
  };
  const fetchCalls = [];
  const fetchImpl = async url => {
    fetchCalls.push(url);
    if (url.endsWith('/manifest.json')) return Response.json(manifest);
    if (Object.values(manifest.assets).some(asset => asset.url === url)) return new Response(zipBytes);
    return new Response(null, { status: 404 });
  };

  const officialPath = path.join(dir, 'OfficialAntigravity');
  const sourceState = { version: initialSourceVersion, fp: `${initialSourceVersion}|1` };
  const states = [];
  const menuUpdates = [];
  const launchedPaths = [];
  const buildCalls = [];
  let lastState = { type: UpdateState.Idle };

  const makeUpdater = (dialogs, {
    alterReport = info => info, alterStagedInfo = info => info, onBuildEnv = () => {}, ...overrides
  } = {}) => {
    const updater = createDesktopUpdater({
      labDir,
      platform,
      getUserData: () => userData,
      getAppPath: () => path.join(targetApp, 'Contents', 'Resources', 'app.asar'),
      getExecPath: () => path.join(targetApp, 'Antigravity Lab'),
      quitApp: () => {},
      fetchImpl,
      syncMenu: item => menuUpdates.push(item),
      manifestUrl: `${baseUrl}/manifest.json`,
      apiUrl: null,
      initialDelayMs: 60000,
      watchIntervalMs: 15,
      watchSettleChecks: 2,
      sourceFinder: async () => ({ path: officialPath, version: sourceState.version }),
      sourceInspector: async () => ({ path: officialPath, version: sourceState.version }),
      sourceFingerprint: () => sourceState.fp,
      officialLauncher: async srcPath => { launchedPaths.push(srcPath); },
      targetDetector: () => ({ path: targetApp, translocated: false, relaunch: targetApp }),
      targetWriteCheck: () => true,
      buildRunner: async (_py, _script, args, env) => {
        onBuildEnv(env);
        buildCalls.push({ args, builtWithVersion: sourceState.version });
        const staged = args[args.indexOf('--output-staged') + 1];
        const info = {
          labVersion: releaseLab, antigravityVersion: sourceState.version,
          zh: args.includes('--zh'), powertools: args.includes('--powertools'), ssh: args.includes('--ssh'), wsl: args.includes('--wsl'),
        };
        await writeStagedBuild(staged, platform, alterStagedInfo(info));
        return alterReport({ staged, ...info });
      },
      dialogs,
      ...overrides,
    });
    updater.initAutoUpdater(false, { getSetting: async () => false }, {
      broadcastState: s => { lastState = s; states.push(s); },
      getLastState: () => lastState,
    });
    t.after(() => updater.dispose());
    return updater;
  };

  return { buildCalls, fetchCalls, fetchImpl, launchedPaths, makeUpdater, menuUpdates, officialPath, sourceState, states, targetApp, userData };
}

test('desktop updater rejects unrepresentable build proxy rules before starting a rebuild', async t => {
  const direct = { type: 'direct' };
  const http = { type: 'http', url: 'http://proxy.test:8080' };
  for (const [name, resolveProxy, expected] of [
    ['SOCKS5', () => ({ type: 'socks5', url: 'socks5://proxy.test:1080' }), /不支持 SOCKS5/],
    ['TLS proxy', () => ({ type: 'https', url: 'https://proxy.test:8443' }), /HTTPS 代理服务器/],
    ['mixed PAC', url => url.includes('registry.npmjs.org') ? direct : http, /不同代理线路/],
  ]) {
    await t.test(name, async t => {
      const h = await createTestHarness(t, { supportedAg: ['2.37.0'] });
      const errors = [];
      const updater = h.makeUpdater({
        promptConfirmUpdate: async () => true,
        showBuildError: async message => errors.push(message),
      }, { resolveProxy });
      await updater.checkForUpdates(false);
      await updater.applyUpdate();
      assert.equal(errors.length, 1);
      assert.match(errors[0], expected);
      assert.equal(h.fetchCalls.length, 1); // Manifest only; no installer ZIP or dependencies were downloaded.
      assert.equal(h.buildCalls.length, 0);
      assert.equal(h.states.at(-1).type, UpdateState.Downloaded);
      assert.ok(fs.existsSync(h.targetApp));
    });
  }
});

test('desktop updater passes a uniform HTTP proxy to the build process', async t => {
  const h = await createTestHarness(t, { supportedAg: ['2.37.0'] });
  const url = 'http://proxy.test:8080';
  const updater = h.makeUpdater({
    promptConfirmUpdate: async () => true,
    showBuildError: async message => assert.fail(message),
  }, {
    resolveProxy: () => ({ type: 'http', url }),
    onBuildEnv({ https_proxy, HTTPS_PROXY }) { assert.equal(https_proxy, url); assert.equal(HTTPS_PROXY, url); },
  });
  await updater.checkForUpdates(false);
  await updater.applyUpdate();
  assert.equal(h.states.at(-1).type, UpdateState.Ready);
  assert.equal(h.buildCalls.length, 1);
});

test('desktop updater cannot build from an older source even if a Lab-only choice is returned', async t => {
  const h = await createTestHarness(t, { currentAg: '2.38.0' });
  const updater = h.makeUpdater({
    promptOfficialUpgrade: async evaluation => {
      assert.equal(evaluation.canUpdateLabOnly, false);
      return 'lab-only';
    },
  });
  await updater.checkForUpdates(false);
  await updater.applyUpdate();
  assert.equal(h.buildCalls.length, 0);
  assert.equal(h.fetchCalls.length, 1);
});

test('desktop updater launches official app, watches version upgrade, and auto-relays build to Ready', async t => {
  const h = await createTestHarness(t);
  let waitingCalls = 0;
  let confirmCalls = 0;
  const updater = h.makeUpdater({
    promptOfficialUpgrade: async ev => {
      assert.equal(ev.latestSupportedAg, '2.38.0');
      assert.equal(ev.localAntigravityVersion, '2.37.0');
      assert.equal(ev.canUpdateLabOnly, true);
      return 'launch-official';
    },
    promptWaitingOfficialUpdate: async watch => {
      waitingCalls += 1;
      assert.equal(watch.targetAg, '2.38.0');
      return 'relaunch';
    },
    promptConfirmUpdate: async () => { confirmCalls += 1; return true; },
    showBuildError: async msg => { throw new Error(`Unexpected build error: ${msg}`); },
    showWarning: async (_title, msg) => { throw new Error(`Unexpected warning: ${msg}`); },
  });

  await updater.checkForUpdates(false);
  assert.equal(h.states.at(-1).type, UpdateState.Downloaded);
  assert.equal(h.states.at(-1).update.version, 'v0.10.0 / 2.38.0');

  await updater.applyUpdate();
  assert.deepEqual(h.launchedPaths, [h.officialPath]);
  assert.equal(h.menuUpdates.at(-1).label, '等待原版升级 (2.38.0)…');

  // Clicking apply while waiting opens waiting dialog and supports relaunching official app
  await updater.applyUpdate();
  assert.equal(waitingCalls, 1);
  assert.equal(h.launchedPaths.length, 2);

  // Simulate user completing official Antigravity update 2.37.0 -> 2.38.0
  h.sourceState.version = '2.38.0';
  h.sourceState.fp = '2.38.0|settled';

  await waitFor(() => h.states.some(s => s.type === UpdateState.Ready));
  assert.equal(confirmCalls, 0); // auto-relayed without redundant confirm dialog
  assert.equal(h.buildCalls.length, 1);
  assert.equal(h.buildCalls[0].builtWithVersion, '2.38.0');
  assert.equal(h.states.at(-1).update.version, 'v0.10.0 / 2.38.0');
});

test('desktop updater supports lab-only update without launching official app when old version is supported', async t => {
  const h = await createTestHarness(t);
  let confirmCalls = 0;
  const updater = h.makeUpdater({
    promptOfficialUpgrade: async () => 'lab-only',
    promptConfirmUpdate: async () => { confirmCalls += 1; return true; },
    showBuildError: async msg => { throw new Error(`Unexpected build error: ${msg}`); },
    showWarning: async (_title, msg) => { throw new Error(`Unexpected warning: ${msg}`); },
  }, { alterReport: ({ wsl: _legacyMissingWsl, ...report }) => report });

  await updater.checkForUpdates(false);
  await updater.applyUpdate();
  assert.equal(h.launchedPaths.length, 0);
  assert.equal(confirmCalls, 0);
  assert.equal(h.buildCalls.length, 1);
  assert.equal(h.buildCalls[0].builtWithVersion, '2.37.0');
  assert.ok(!h.buildCalls[0].args.some(arg => ['--wsl', '--no-wsl'].includes(arg)));
  assert.equal(h.states.at(-1).type, UpdateState.Ready);
  assert.equal(h.states.at(-1).update.version, 'v0.10.0');
});

test('desktop arbitrates confirmation and background checks across menu and host entry points', async t => {
  const h = await createTestHarness(t, { supportedAg: ['2.37.0'] });
  const entered = Promise.withResolvers();
  const confirmation = Promise.withResolvers();
  const built = Promise.withResolvers();
  const continueBuild = Promise.withResolvers();
  let prompts = 0;
  const updater = h.makeUpdater({
    promptConfirmUpdate: () => { prompts += 1; entered.resolve(); return confirmation.promise; },
  }, {
    alterReport: async info => { built.resolve(); await continueBuild.promise; return info; },
  });
  await updater.checkForUpdates(false);
  const first = updater.applyUpdate();
  await entered.promise;
  updater.handleMenuClick();
  assert.equal(updater.applyHostUpdate(), true);
  const second = updater.applyUpdate();
  confirmation.resolve(true);
  await built.promise;
  const background = updater.checkForUpdates(false);
  assert.equal(h.states.at(-1).type, UpdateState.Updating);
  continueBuild.resolve();
  await Promise.all([first, second, background]);
  assert.equal(h.states.at(-1).type, UpdateState.Ready);
  assert.equal(h.buildCalls.length, 1);
  assert.equal(h.fetchCalls.filter(url => url.endsWith('/manifest.json')).length, 1);
  assert.equal(prompts, 1);
});

test('manual apply during a background check queues one confirmation after the check', async t => {
  const h = await createTestHarness(t, { supportedAg: ['2.37.0'] });
  const activeCheck = Promise.withResolvers();
  const finishCheck = Promise.withResolvers();
  let prompts = 0;
  const updater = h.makeUpdater({
    promptConfirmUpdate: async () => { prompts += 1; return false; },
  }, {
    fetchImpl: async url => {
      activeCheck.resolve();
      await finishCheck.promise;
      return h.fetchImpl(url);
    },
  });
  const check = updater.checkForUpdates();
  await activeCheck.promise;
  assert.equal(h.states.at(-1).type, UpdateState.CheckingForUpdates);
  updater.handleMenuClick();
  updater.applyHostUpdate();
  const apply = updater.applyUpdate();
  assert.equal(prompts, 0);
  finishCheck.resolve();
  await Promise.all([check, apply]);
  assert.equal(prompts, 1);
  assert.equal(h.fetchCalls.length, 1);
  assert.equal(h.states.at(-1).type, UpdateState.Downloaded);
});

test('Windows WSL-only update waits for manual official upgrade and retains WSL without SSH', async t => {
  const h = await createTestHarness(t, { platform: 'win32', wsl: true });
  const updater = h.makeUpdater({
    promptOfficialUpgrade: async (ev, options) => {
      assert.equal(ev.canUpdateLabOnly, false);
      assert.equal(options.canLaunchOfficial, false);
      return 'launch-official';
    },
  }, { watchIntervalMs: 60000, watchSettleChecks: 1 });
  await updater.checkForUpdates(false);
  await updater.applyUpdate();
  assert.deepEqual(h.launchedPaths, []);
  assert.equal(h.menuUpdates.at(-1).label, '等待原版升级 (2.38.0)…');
  h.sourceState.version = '2.38.0';
  h.sourceState.fp = '2.38.0|settled';
  await updater.checkForUpdates(true);
  await waitFor(() => h.states.at(-1).type === UpdateState.Ready);
  assert.equal(h.buildCalls.length, 1);
  assert.ok(h.buildCalls[0].args.includes('--wsl'));
  assert.ok(h.buildCalls[0].args.includes('--no-ssh'));
  assert.ok(h.fetchCalls.some(url => url.endsWith(`/${core.DESKTOP_ASSETS.full}`)));
});

test('desktop refuses invalid ZIP, a changed source version, or mismatched staged metadata', async t => {
  const cases = [
    { name: 'wrong ZIP version', harness: { zipVersion: '0.9.8' }, error: /实际 AGY Lab 版本为 0\.9\.8/, builds: 0 },
    { name: 'version changed after approval', version: '2.38.0', error: /构建程序返回的版本/, builds: 1 },
    { name: 'wrong reported path', alterReport: info => ({ ...info, staged: path.dirname(info.staged) }), error: /指定的暂存路径/, builds: 1 },
    { name: 'wrong staged capability', alterStagedInfo: info => ({ ...info, wsl: true }), error: /暂存应用的 wsl 功能/, builds: 1 },
  ];
  for (const { name, harness, version, alterReport, alterStagedInfo, error, builds } of cases) {
    await t.test(name, async t => {
      const h = await createTestHarness(t, { supportedAg: ['2.37.0'], ...harness });
      const errors = [];
      let manualStaged = false;
      const updater = h.makeUpdater({
        promptConfirmUpdate: async () => {
          if (version) h.sourceState.version = version;
          return true;
        },
        showBuildError: async message => { errors.push(message); },
        showManualStaged: async () => { manualStaged = true; },
      }, { alterReport, alterStagedInfo, targetWriteCheck: () => false });
      await updater.checkForUpdates(false);
      await updater.applyUpdate();
      assert.equal(errors.length, 1);
      assert.match(errors[0], error);
      assert.equal(h.buildCalls.length, builds);
      assert.equal(h.states.at(-1).type, UpdateState.Downloaded);
      assert.equal(manualStaged, false);
      assert.deepEqual(fs.readdirSync(path.join(h.userData, 'updater', 'manual-staged')), []);
    });
  }
});

test('desktop handles log setup and stream errors without leaving an active or staged build', async t => {
  const h = await createTestHarness(t, { supportedAg: ['2.37.0'] });
  const logPath = path.join(h.userData, 'updater', 'build.log');
  fs.mkdirSync(logPath, { recursive: true });
  const errors = [];
  const updater = h.makeUpdater({
    promptConfirmUpdate: async () => true,
    showBuildError: async (message, log) => { errors.push({ message, log }); },
  }, {
    buildRunner: async (_py, _script, _args, _env, stream, { signal }) => {
      const stopped = Promise.withResolvers();
      signal.addEventListener('abort', () => stopped.reject(signal.reason), { once: true });
      stream.destroy(new Error('test log write error'));
      return stopped.promise;
    },
  });
  await updater.checkForUpdates(false);
  await updater.applyUpdate();
  assert.equal(h.states.at(-1).type, UpdateState.Downloaded);
  assert.equal(errors[0].log, undefined);
  assert.match(errors[0].message, /EISDIR|EACCES/);
  fs.rmdirSync(logPath);
  await updater.applyUpdate();
  assert.equal(errors[1].log, logPath);
  assert.match(errors[1].message, /test log write error/);
  assert.equal(h.states.at(-1).type, UpdateState.Downloaded);
  assert.deepEqual(fs.readdirSync(path.join(h.userData, 'updater', 'work')), []);
  assert.deepEqual(fs.readdirSync(path.dirname(h.targetApp)), [path.basename(h.targetApp)]);
});

test('desktop updater handles official app upgrading past latest supported version safely', async t => {
  const h = await createTestHarness(t);
  let unsupportedEval = null;
  const updater = h.makeUpdater({
    promptOfficialUpgrade: async () => 'launch-official',
    showSourceUnsupported: async ev => { unsupportedEval = ev; },
    showBuildError: async msg => { throw new Error(`Unexpected build error: ${msg}`); },
    showWarning: async (_title, msg) => { throw new Error(`Unexpected warning: ${msg}`); },
  });

  await updater.checkForUpdates(false);
  await updater.applyUpdate();

  // Official Antigravity jumps straight to an unadapted 2.39.0
  h.sourceState.version = '2.39.0';
  h.sourceState.fp = '2.39.0|settled';

  await waitFor(() => unsupportedEval !== null);
  assert.equal(unsupportedEval.status, 'source-unsupported');
  assert.equal(unsupportedEval.localAntigravityVersion, '2.39.0');
  assert.equal(h.buildCalls.length, 0);
  assert.equal(h.states.at(-1).type, UpdateState.Idle);
});

test('manual check on latest Lab version still guides upgrading older official Antigravity', async t => {
  const h = await createTestHarness(t, { currentLab: '0.10.0', releaseLab: '0.10.0', currentAg: '2.37.0' });
  let upToDateCalls = 0;
  let officialPromptCalls = 0;
  const updater = h.makeUpdater({
    showUpToDate: async () => { upToDateCalls += 1; },
    promptOfficialUpgrade: async ev => {
      officialPromptCalls += 1;
      assert.equal(ev.canUpdateLabOnly, false);
      return 'launch-official';
    },
    showBuildError: async msg => { throw new Error(`Unexpected build error: ${msg}`); },
    showWarning: async (_title, msg) => { throw new Error(`Unexpected warning: ${msg}`); },
  });

  // Silent background check stays Idle without nagging
  await updater.checkForUpdates(false);
  assert.equal(h.states.at(-1).type, UpdateState.Idle);
  assert.equal(officialPromptCalls, 0);

  // Manual check offers official upgrade and auto-relays rebuild once upgraded
  await updater.checkForUpdates(true);
  assert.equal(upToDateCalls, 0);
  assert.equal(officialPromptCalls, 1);
  assert.deepEqual(h.launchedPaths, [h.officialPath]);

  h.sourceState.version = '2.38.0';
  h.sourceState.fp = '2.38.0|settled';
  await waitFor(() => h.states.some(s => s.type === UpdateState.Ready));
  assert.equal(h.buildCalls.length, 1);
  assert.equal(h.buildCalls[0].builtWithVersion, '2.38.0');
  assert.equal(h.states.at(-1).update.version, 'v0.10.0 / 2.38.0');
});

test('evaluateDesktopUpdate and evaluateCliUpdate never downgrade a newer Lab build', () => {
  const olderRelease = {
    labVersion: '0.9.6',
    tagName: 'v0.9.6',
    releaseUrl: 'https://github.com/Fanch-hui/agy-lab/releases/tag/v0.9.6',
    supportedAntigravity: { 'darwin-arm64': ['2.37.0', '2.38.0'] },
    cliSupportedVersion: '1.5.16',
    assets: {
      'Antigravity-Lab-Installer-Lite.zip': {
        name: 'Antigravity-Lab-Installer-Lite.zip',
        size: 100,
        sha256: 'a'.repeat(64),
        url: 'https://github.com/Fanch-hui/agy-lab/releases/download/v0.9.6/Antigravity-Lab-Installer-Lite.zip',
      },
    },
  };
  const desktop = core.evaluateDesktopUpdate({
    buildInfo: { labVersion: '0.9.7-test.1', antigravityVersion: '2.37.0', platform: 'darwin', arch: 'arm64', zh: false, powertools: false, ssh: false, googleImport: false },
    release: olderRelease,
    localSource: { path: '/Applications/Antigravity.app', version: '2.38.0' },
  });
  assert.equal(desktop.status, 'up-to-date');
  assert.equal(desktop.officialUpdateAvailable, false);

  const cli = core.evaluateCliUpdate({
    installInfo: { labVersion: '0.9.7-test.1', version: '1.5.15' },
    release: olderRelease,
    localAgyVersion: '1.5.16',
  });
  assert.equal(cli.status, 'up-to-date');
});

test('manual source-missing pick re-checks without self-deadlocking', async t => {
  const dir = makeTempDir(t);
  const userData = path.join(dir, 'userData');
  fs.mkdirSync(userData, { recursive: true });
  const release = {
    schemaVersion: 1,
    labVersion: '0.9.7',
    tagName: 'v0.9.7',
    releaseUrl: 'https://github.com/Fanch-hui/agy-lab/releases/tag/v0.9.7',
    supportedAntigravity: { 'darwin-arm64': ['2.38.0'] },
    assets: {
      'Antigravity-Lab-Installer-Lite.zip': {
        name: 'Antigravity-Lab-Installer-Lite.zip',
        size: 100,
        sha256: 'b'.repeat(64),
        url: 'https://github.com/Fanch-hui/agy-lab/releases/download/v0.9.7/Antigravity-Lab-Installer-Lite.zip',
      },
    },
  };
  const appBundle = path.join(dir, 'Antigravity Lab.app');
  fs.mkdirSync(path.join(appBundle, 'Contents', 'MacOS'), { recursive: true });
  fs.writeFileSync(path.join(appBundle, 'Contents', 'MacOS', 'AGYLabLauncher'), '#!/bin/sh\n');
  let lastState = { type: UpdateState.Idle };
  const updater = createDesktopUpdater({
    platform: 'darwin',
    labDir: dir,
    getUserData: () => userData,
    getAppPath: () => path.join(appBundle, 'Contents', 'Resources', 'app.asar'),
    fetchImpl: async () => ({ ok: true, status: 200, headers: new Headers(), json: async () => release }),
    sourceFinder: async ({ savedSourcePath }) => (savedSourcePath ? { path: savedSourcePath, version: '2.38.0' } : null),
    sourceInspector: async candidate => ({ path: candidate, version: '2.38.0' }),
    dialogs: {
      promptSourceMissing: async () => true,
      pickOfficialSource: async () => '/Custom/Antigravity.app',
      promptConfirmUpdate: async () => false,
      showUpToDate: async () => {},
      showInvalidSource: async () => { throw new Error('unexpected invalid source'); },
      showCheckError: async msg => { throw new Error(`unexpected check error: ${msg}`); },
    },
  });
  fs.writeFileSync(path.join(dir, 'build-info.json'), JSON.stringify({
    labVersion: '0.9.6', antigravityVersion: '2.38.0', platform: 'darwin', arch: 'arm64', zh: false, powertools: false, ssh: false, googleImport: false,
  }));
  updater.initAutoUpdater(false, { getSetting: async () => false }, {
    broadcastState: st => { lastState = st; },
    getLastState: () => lastState,
  });
  t.after(() => updater.dispose());
  const result = await updater.checkForUpdates(true);
  assert.equal(sourceMod.readUpdaterPrefs(userData).sourcePath, '/Custom/Antigravity.app');
  assert.equal(result.status, 'update-available');
  assert.equal(lastState.type, UpdateState.Downloaded);
});

test('update guidance distinguishes a kernel downgrade from an interrupted swap', async () => {
  const calls = [];
  const dialogs = uiMod.createNativeDialogs({
    dialog: { showMessageBox: async options => { calls.push(options); return { response: 1 }; } },
  });
  const evaluation = { currentAg: '2.40.0', localAntigravityVersion: '2.39.0', sourceDowngrade: true };
  await dialogs.showSourceDowngrade(evaluation);
  assert.match(calls.at(-1).message, /2\.39\.0.*2\.40\.0/);
  await dialogs.promptOfficialUpgrade({ ...evaluation, latestSupportedAg: '2.41.0' });
  assert.match(calls.at(-1).detail, /避免内核降级/);
  assert.doesNotMatch(calls.at(-1).buttons.join(), /仅更新 Lab/);
  await dialogs.showPreviousSwapFailure({ recoveryPath: '/fixture/recover-update.sh', error: 'fixture failure' });
  assert.match(calls.at(-1).detail, /fixture failure[\s\S]*recover-update\.sh/);
});
