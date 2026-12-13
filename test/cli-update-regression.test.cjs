'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { cachedUpdateNotice, runCliUpdate, triggerBackgroundCheck } = require('../lab/cli-update.cjs');
const { CLI_ASSET } = require('../lab/update-core.cjs');
const { createZipWithPython } = require('./helpers/installer-zip.cjs');

const CURRENT = { product: 'Antigravity Lab CLI', version: '1.5.16', labVersion: '0.9.6' };
const TARGET = '0.10.0';
const BASE_URL = 'https://github.com/Fanch-hui/agy-lab/releases';
const MANIFEST_URL = `${BASE_URL}/latest/download/update-manifest.json`;
const ZIP_URL = `${BASE_URL}/download/v${TARGET}/${CLI_ASSET}`;
const RELEASES_URL = 'https://api.github.com/repos/Fanch-hui/agy-lab/releases';
const skipShellFixture = process.platform === 'win32';

function temporaryDirectory(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lab-cli-update-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function transport(responses) {
  return async url => {
    assert.ok(responses.has(url), `Unexpected update request: ${url}`);
    const payload = responses.get(url);
    return Buffer.isBuffer(payload) ? new Response(payload) : Response.json(payload);
  };
}

function captureOutput() {
  return { text: '', write(text) { this.text += text; } };
}

function installerZip(dir, files) {
  const zip = path.join(dir, CLI_ASSET);
  createZipWithPython(zip, files, 'installer/');
  return fs.readFileSync(zip);
}

function agyFixture(version, label) {
  return `#!/bin/sh\n# ${label}\nprintf '${version}\\n'\n`;
}

function makeUpdate(t, portable = false, installedVersion = CURRENT.version) {
  const dir = temporaryDirectory(t);
  const directory = path.join(dir, 'installed-cli');
  const dataDir = path.join(dir, 'cli-data');
  const binDir = path.join(dir, 'command-bin');
  const source = path.join(dir, 'official-agy');
  const marker = path.join(directory, 'install.json');
  const launcher = path.join(directory, 'cli-launcher.cjs');
  const executable = path.join(directory, 'bin', 'agy');
  const installInfo = { ...CURRENT, version: installedVersion, portable, ...(!portable && { binDir }) };
  fs.mkdirSync(directory);
  fs.mkdirSync(binDir);
  const python = execFileSync('python3', ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' }).trim();
  fs.symlinkSync(python, path.join(binDir, 'python3'));
  fs.writeFileSync(source, agyFixture(CURRENT.version, 'old official executable'), { mode: 0o755 });
  fs.writeFileSync(marker, JSON.stringify(installInfo));
  fs.writeFileSync(launcher, "console.log('old launcher');\n");
  fs.mkdirSync(path.dirname(executable));
  fs.writeFileSync(executable, agyFixture(installedVersion, 'installed Lab executable'), { mode: 0o755 });
  const stdout = captureOutput();
  const stderr = captureOutput();
  const requests = [];
  return {
    dir, directory, dataDir, binDir, marker, launcher, executable, installInfo, stdout, stderr, requests,
    run(files, { args = ['--source', source], env = { PATH: binDir }, beforeDownload } = {}) {
      const bytes = installerZip(dir, files);
      const asset = { url: ZIP_URL, sha256: createHash('sha256').update(bytes).digest('hex') };
      const fetchFixture = transport(new Map([
        [MANIFEST_URL, {
          labVersion: TARGET, cliSupportedVersion: '1.5.16', cliSupportedVersions: ['1.5.16', '1.5.25'],
          cliRecommendedVersion: '1.5.25', assets: { [CLI_ASSET]: asset },
        }],
        [ZIP_URL, bytes],
      ]));
      return runCliUpdate(args, {
        directory, dataDir, installInfo, env, stdout, stderr, manifestUrl: MANIFEST_URL, apiUrl: null,
        fetchImpl(url) {
          requests.push(url);
          if (url === ZIP_URL) beforeDownload?.();
          return fetchFixture(url);
        },
      });
    },
  };
}

function realInstallerFiles(version = TARGET) {
  const files = {
    'package.json': JSON.stringify({ version }),
    'lab/cli-launcher.cjs': "console.log('new launcher');\n",
  };
  for (const script of [
    'install_cli.py', 'installer_host.py', 'bundle_cli_arm64.py', 'bundle_cli.py', 'bundle_cli_linux.py', 'bundle_cli_windows.py',
    'bundle_binary.py', 'bundle_context.py', 'bundle_login.py',
  ]) {
    files[`scripts/${script}`] = fs.readFileSync(path.join(__dirname, '..', 'scripts', script), 'utf8');
  }
  return files;
}

test('CLI update caches refresh and display independently, and disabled checks show nothing', async t => {
  const dataDir = temporaryDirectory(t);
  const stable = {};
  const prerelease = { AGY_LAB_UPDATE_PRERELEASE: '1' };
  const disabled = { AGY_LAB_DISABLE_UPDATE_CHECK: '1' };
  fs.writeFileSync(path.join(dataDir, 'update-check.json'), JSON.stringify({
    checkedAt: Date.now(), latestVersion: '0.20.0-test.1',
  }));
  assert.equal(cachedUpdateNotice(dataDir, CURRENT, stable), null);
  assert.equal(cachedUpdateNotice(dataDir, CURRENT, prerelease), null);

  const preVersion = '0.11.0-test.1';
  const endpoints = {
    manifestUrl: MANIFEST_URL, apiUrl: null, releasesListUrl: RELEASES_URL,
    fetchImpl: transport(new Map([
      [RELEASES_URL, [{
        tag_name: `v${preVersion}`, prerelease: true,
        assets: [{ name: CLI_ASSET, digest: `sha256:${'1'.repeat(64)}`, browser_download_url: ZIP_URL }],
      }]],
      [MANIFEST_URL, { labVersion: TARGET }],
    ])),
  };
  const stdout = captureOutput();
  const code = await runCliUpdate(['--check'], {
    ...endpoints, directory: dataDir, dataDir, installInfo: CURRENT,
    env: { PATH: '', ...prerelease, ...disabled }, stdout,
  });
  assert.equal(code, 0);
  assert.match(stdout.text, /0\.11\.0-test\.1.*--source/);
  assert.match(cachedUpdateNotice(dataDir, CURRENT, prerelease), /0\.11\.0-test\.1/);
  assert.equal(cachedUpdateNotice(dataDir, CURRENT, stable), null);
  assert.equal(cachedUpdateNotice(dataDir, CURRENT, { ...prerelease, ...disabled }), null);
  assert.equal(triggerBackgroundCheck({ ...endpoints, dataDir, env: prerelease }), null);
  assert.equal(triggerBackgroundCheck({ ...endpoints, dataDir, env: disabled }), null);

  const stableCheck = triggerBackgroundCheck({ ...endpoints, dataDir, env: stable });
  assert.ok(stableCheck, 'the prerelease timestamp does not defer the stable check');
  await stableCheck.promise;
  assert.match(cachedUpdateNotice(dataDir, CURRENT, stable), /0\.10\.0/);
  assert.match(cachedUpdateNotice(dataDir, CURRENT, prerelease), /0\.11\.0-test\.1/);
  assert.equal(cachedUpdateNotice(dataDir, CURRENT, disabled), null);
  assert.equal(triggerBackgroundCheck({ ...endpoints, dataDir, env: stable }), null);
});

function installedFiles({ marker, launcher, executable }) {
  return [marker, launcher, executable].map(file => fs.readFileSync(file, 'utf8'));
}

test('CLI with agy 1.5.25 rejects the old PATH source and updates with the official archive source', {
  skip: skipShellFixture,
}, async t => {
  const update = makeUpdate(t, false, '1.5.25');
  const agy = path.join(update.binDir, 'agy');
  const antigravity = path.join(update.binDir, 'antigravity');
  const official25 = agyFixture('1.5.25', 'official archive executable');
  fs.writeFileSync(agy, agyFixture('1.5.16', 'old PATH executable'), { mode: 0o755 });
  fs.writeFileSync(antigravity, official25, { mode: 0o755 });
  const files = realInstallerFiles();
  const before = installedFiles(update);

  assert.equal(await update.run(files, { args: [] }), 1);
  assert.deepEqual(update.requests, [MANIFEST_URL]);
  assert.match(update.stderr.text, /1\.5\.16.*1\.5\.25.*--source/);
  assert.deepEqual(installedFiles(update), before);

  assert.equal(await update.run(files, { args: ['--source', agy] }), 1);
  assert.deepEqual(update.requests, [MANIFEST_URL, MANIFEST_URL]);
  assert.match(update.stderr.text, /如需降级，请手动重装/);
  assert.deepEqual(installedFiles(update), before);

  assert.equal(await update.run(files, { args: ['--source', antigravity] }), 0);
  assert.deepEqual(update.requests.slice(-2), [MANIFEST_URL, ZIP_URL]);
  assert.deepEqual(installedFiles(update).slice(1), ["console.log('new launcher');\n", official25]);
  assert.deepEqual(JSON.parse(fs.readFileSync(update.marker, 'utf8')), {
    ...update.installInfo, binDir: fs.realpathSync(update.binDir), labVersion: TARGET, googleLogin: false,
  });
});

test('in-place installer rejects an agy source downgraded after the updater probed it', {
  skip: skipShellFixture,
}, async t => {
  const update = makeUpdate(t, false, '1.5.25');
  const agy = path.join(update.binDir, 'agy');
  fs.writeFileSync(agy, agyFixture('1.5.25', 'initial PATH executable'), { mode: 0o755 });
  const before = installedFiles(update);
  await assert.rejects(update.run(realInstallerFiles(), {
    args: [],
    beforeDownload() {
      fs.writeFileSync(agy, agyFixture('1.5.16', 'replaced PATH executable'));
    },
  }), error => /原地更新不能将 agy 1\.5\.25 降为 1\.5\.16.*--source/.test(error.stderr));
  assert.deepEqual(update.requests, [MANIFEST_URL, ZIP_URL]);
  assert.deepEqual(installedFiles(update), before);
  assert.doesNotMatch(update.stdout.text, /已更新至/);
});

test('in-place update keeps the existing CLI when the source would remove Google login', {
  skip: skipShellFixture,
}, async t => {
  const update = makeUpdate(t);
  update.installInfo.googleLogin = true;
  fs.writeFileSync(update.marker, JSON.stringify(update.installInfo));
  const source = path.join(update.dir, 'local-only-agy');
  fs.writeFileSync(source, agyFixture('1.5.25', 'local-only executable'), { mode: 0o755 });
  fs.mkdirSync(update.dataDir);
  const modeFile = path.join(update.dataDir, 'mode.json');
  const mode = JSON.stringify({ mode: 'google' });
  fs.writeFileSync(modeFile, mode);
  const entry = path.join(update.binDir, 'agy-lab');
  const command = '#!/bin/sh\n# Antigravity Lab CLI\n# original entry\n';
  fs.writeFileSync(entry, command, { mode: 0o755 });
  const before = installedFiles(update);

  await assert.rejects(update.run(realInstallerFiles(), { args: ['--source', source] }),
    error => /原地更新不能移除现有的 Google 登录能力.*--source/.test(error.stderr));
  assert.deepEqual(installedFiles(update), before);
  assert.equal(fs.readFileSync(entry, 'utf8'), command);
  assert.equal(fs.readFileSync(modeFile, 'utf8'), mode);
  assert.doesNotMatch(update.stdout.text, /已更新至/);
});

test('CLI updater rejects wrong or invalid package versions before running archive code', {
  skip: skipShellFixture,
}, async t => {
  for (const [label, packageJson] of Object.entries({
    older: JSON.stringify({ version: '0.9.5' }),
    unchanged: JSON.stringify({ version: CURRENT.labVersion }),
    prerelease: JSON.stringify({ version: `${TARGET}-test.1` }),
    malformed: '{',
    missing: null,
  })) {
    await t.test(label, async sub => {
      const update = makeUpdate(sub);
      const ran = path.join(update.dir, 'installer-ran');
      const script = `from pathlib import Path\nPath(${JSON.stringify(ran)}).touch()\n`;
      await assert.rejects(update.run({
        'scripts/install_cli.py': script,
        ...(packageJson !== null && { 'package.json': packageJson }),
      }), /package\.json|版本/);
      assert.equal(fs.existsSync(ran), false);
      assert.deepEqual(JSON.parse(fs.readFileSync(update.marker, 'utf8')), update.installInfo);
      assert.equal(fs.readFileSync(update.launcher, 'utf8'), "console.log('old launcher');\n");
      assert.doesNotMatch(update.stdout.text, /已更新至/);
      assert.ok(fs.readdirSync(update.dataDir).every(name => !name.startsWith('cli-update-')));
    });
  }
});

test('CLI updater does not report success when the installer exits without updating', {
  skip: skipShellFixture,
}, async t => {
  const update = makeUpdate(t);
  await assert.rejects(update.run({
    'package.json': JSON.stringify({ version: TARGET }),
    'scripts/install_cli.py': 'print("installer did not modify the installation")\n',
  }), /安装记录未更新至 v0\.10\.0/);
  assert.doesNotMatch(update.stdout.text, /已更新至/);
});

test('ordinary CLI update uses its running Node even when PATH finds an outdated Node', {
  skip: skipShellFixture,
}, async t => {
  const update = makeUpdate(t);
  const oldNodeDir = path.join(update.dir, 'old-node-bin');
  fs.mkdirSync(oldNodeDir);
  fs.writeFileSync(path.join(oldNodeDir, 'node'), "#!/bin/sh\nprintf 'v18.0.0\\n'\n", { mode: 0o755 });
  const command = path.join(update.binDir, 'agy-lab');
  fs.writeFileSync(command, `#!/bin/sh\n# ${CURRENT.product}\nexec '${process.execPath}' '${update.launcher}' "$@"\n`, { mode: 0o755 });
  const env = { PATH: [oldNodeDir, update.binDir].join(path.delimiter) };
  assert.equal(execFileSync(command, { env, encoding: 'utf8' }).trim(), 'old launcher');

  assert.equal(await update.run(realInstallerFiles(), { env }), 0);
  assert.equal(execFileSync(command, { env, encoding: 'utf8' }).trim(), 'new launcher');
  assert.equal(JSON.parse(fs.readFileSync(update.marker, 'utf8')).labVersion, TARGET);
  assert.match(update.stdout.text, /已更新至 AGY Lab CLI v0\.10\.0/);
});

test('portable CLI update still generates a relocatable entry that finds Node on PATH', {
  skip: skipShellFixture,
}, async t => {
  const update = makeUpdate(t, true);
  fs.symlinkSync(process.execPath, path.join(update.binDir, 'node'));
  const env = { PATH: [update.binDir, '/usr/bin', '/bin'].join(path.delimiter) };
  const prefixedVersion = `v${TARGET}`;
  assert.equal(await update.run(realInstallerFiles(prefixedVersion), { env }), 0);

  const moved = path.join(update.dir, 'moved-cli');
  fs.renameSync(update.directory, moved);
  const command = path.join(moved, 'agy-lab');
  assert.match(fs.readFileSync(command, 'utf8'), /^exec node /m);
  assert.equal(execFileSync(command, { env, encoding: 'utf8' }).trim(), 'new launcher');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(moved, 'install.json'), 'utf8')), {
    ...CURRENT, labVersion: prefixedVersion, portable: true, googleLogin: false,
  });
});
