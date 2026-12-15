'use strict';

const fs = require('node:fs');
let rawFs = fs;
try { rawFs = require('original-fs'); } catch { /* plain Node runtime */ }
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { createHash } = require('node:crypto');
const { compareVersions, downloadVerifiedFile, extractZipSafely, releaseHasLinuxServer } = require('./update-core.cjs');
const LINUX_SERVER_HASHES = require('./linux-server-hashes.json');
const WINDOWS_HELPER_HASHES = require('./windows-helper-hashes.json');

const execFileAsync = promisify(execFile);
const DISPLAY_NAME = 'Antigravity Lab';
// Keep this in sync with the macOS input signature requirement in scripts/bundle_base.py.
const OFFICIAL_MAC_REQUIREMENT = '=identifier "com.google.antigravity" and anchor apple generic '
  + 'and certificate 1[field.1.2.840.113635.100.6.2.6] '
  + 'and certificate leaf[field.1.2.840.113635.100.6.1.13] '
  + 'and certificate leaf[subject.OU] = EQHXZ8M8AV';
const WIN_PYTHON_VERSION = '3.13.17';
const WIN_PYTHON_BUILDS = {
  x64: {
    dir: `python-${WIN_PYTHON_VERSION}`,
    url: `https://www.python.org/ftp/python/${WIN_PYTHON_VERSION}/python-${WIN_PYTHON_VERSION}-embeddable-amd64.zip`,
    sha256: '0ba1ee4bfcbdc3a559d27e2e9ce76d04a7839947a23f46375872c755c0d463b8',
  },
  arm64: {
    dir: `python-${WIN_PYTHON_VERSION}-arm64`,
    url: `https://www.python.org/ftp/python/${WIN_PYTHON_VERSION}/python-${WIN_PYTHON_VERSION}-embed-arm64.zip`,
    sha256: '7b58787a047b400edbfcb539aa3cdb4e2ed77bf0f22cae42b7c01cedd7dd6614',
  },
};
const LINUX_PYTHON_BASE = 'https://github.com/astral-sh/python-build-standalone/releases/download/20261026/';
const LINUX_PYTHON_BUILDS = {
  x64: {
    dir: 'python-3.11.18-20261026-linux-x64',
    url: `${LINUX_PYTHON_BASE}cpython-3.11.18%2B20261026-x86_64-unknown-linux-gnu-install_only.tar.gz`,
    sha256: 'a87ee63646c8f8438b7af3954b2135ed2af91d033c631f12a8f20af903046d06',
  },
  arm64: {
    dir: 'python-3.11.18-20261026-linux-arm64',
    url: `${LINUX_PYTHON_BASE}cpython-3.11.18%2B20261026-aarch64-unknown-linux-gnu-install_only.tar.gz`,
    sha256: 'a344c887b04a309f292cac1ef7c7a85e39e11932ec301d635258c569d830861b',
  },
};
const PYTHON_HOSTS = new Set(['www.python.org', 'github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com']);

function readJsonSafe(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function readBuildInfo(labDir = __dirname) {
  const file = path.join(labDir, 'build-info.json');
  const parsed = readJsonSafe(file);
  if (parsed && typeof parsed === 'object' && typeof parsed.labVersion === 'string') {
    return {
      labVersion: parsed.labVersion,
      antigravityVersion: typeof parsed.antigravityVersion === 'string' ? parsed.antigravityVersion : null,
      platform: typeof parsed.platform === 'string' ? parsed.platform : process.platform,
      arch: typeof parsed.arch === 'string' ? parsed.arch : process.arch,
      electronVersion: typeof parsed.electronVersion === 'string' ? parsed.electronVersion : null,
      zh: Boolean(parsed.zh),
      powertools: Boolean(parsed.powertools) && !parsed.zh,
      ssh: parsed.ssh !== false,
      wsl: Boolean(parsed.wsl),
      googleImport: Boolean(parsed.googleImport),
    };
  }
  const hasZh = fs.existsSync(path.join(labDir, 'zh-runtime.js'));
  const hasPowertools = !hasZh && fs.existsSync(path.join(labDir, 'powertools', 'lib', 'native-host.mjs'));
  const hasGoogle = fs.existsSync(path.join(labDir, 'google-oauth-client.json'));
  const hasLinuxServer = fs.existsSync(path.join(labDir, 'linux-server.json'));
  const hasWsl = fs.existsSync(path.join(labDir, 'wsl-nat.cjs'));
  return {
    labVersion: '0.0.0',
    antigravityVersion: null,
    platform: process.platform,
    arch: process.arch,
    electronVersion: null,
    zh: hasZh,
    powertools: hasPowertools,
    ssh: process.platform === 'linux' ? true : hasLinuxServer,
    wsl: hasWsl,
    googleImport: hasGoogle,
  };
}

function detectTargetPath({ platform = process.platform, appPath, execPath = process.execPath } = {}) {
  if (platform === 'darwin') {
    if (!appPath) return null;
    const resolved = path.resolve(appPath, '..', '..', '..');
    if (!resolved.endsWith('.app')) return null;
    if (resolved.includes('/AppTranslocation/')) {
      return { path: resolved, translocated: true, relaunch: resolved };
    }
    const executables = path.join(resolved, 'Contents', 'MacOS');
    if (![DISPLAY_NAME, 'AGYLabLauncher'].some(name => fs.existsSync(path.join(executables, name)))) return null;
    return { path: resolved, translocated: false, relaunch: resolved };
  }
  if (!execPath) return null;
  const dir = path.dirname(path.resolve(execPath));
  const binaryName = platform === 'win32' ? `${DISPLAY_NAME}.exe` : DISPLAY_NAME;
  const binary = path.join(dir, binaryName);
  if (!fs.existsSync(binary)) return null;
  return { path: dir, translocated: false, relaunch: binary };
}

function readAsarJson(asarFile, segments) {
  let fd;
  try {
    fd = rawFs.openSync(asarFile, 'r');
    const prefix = Buffer.alloc(16);
    if (rawFs.readSync(fd, prefix, 0, 16, 0) !== 16) return null;
    const dataOffset = 8 + prefix.readUInt32LE(4);
    const headerLength = prefix.readUInt32LE(12);
    if (headerLength <= 2 || headerLength > 64 * 1024 * 1024) return null;
    const headerBuf = Buffer.alloc(headerLength);
    if (rawFs.readSync(fd, headerBuf, 0, headerLength, 16) !== headerLength) return null;
    const header = JSON.parse(headerBuf.toString('utf8'));
    const entry = segments.reduce((parent, name) => parent?.files?.[name], header);
    if (!entry || entry.unpacked || !Number.isSafeInteger(entry.size) || entry.size <= 0 || entry.size > 1024 * 1024) return null;
    const offset = Number(entry.offset);
    if (!Number.isSafeInteger(offset) || offset < 0) return null;
    const pkgBuf = Buffer.alloc(entry.size);
    if (rawFs.readSync(fd, pkgBuf, 0, entry.size, dataOffset + offset) !== entry.size) return null;
    return JSON.parse(pkgBuf.toString('utf8'));
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { rawFs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function readAsarPackageVersion(asarFile) {
  const version = readAsarJson(asarFile, ['package.json'])?.version;
  return typeof version === 'string' && version.trim() ? version.trim() : null;
}

function readStagedBuildInfo(stagedPath, platform) {
  const resources = platform === 'darwin' ? ['Contents', 'Resources'] : ['resources'];
  const asar = path.join(stagedPath, ...resources, 'app.asar');
  return readAsarJson(asar, ['dist', 'lab', 'build-info.json']);
}

function parseXmlPlistValue(xml, key) {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`<key>${escaped}</key>\\s*<string>([^<]+)</string>`).exec(xml);
  return match ? match[1].trim() : null;
}

async function readMacPlistInfo(plistPath) {
  try {
    const raw = fs.readFileSync(plistPath);
    if (raw.subarray(0, 6).toString('ascii') === 'bplist') {
      const { stdout } = await execFileAsync('plutil', ['-convert', 'json', '-o', '-', plistPath], { timeout: 5000 });
      const parsed = JSON.parse(stdout);
      return {
        bundleId: typeof parsed.CFBundleIdentifier === 'string' ? parsed.CFBundleIdentifier : null,
        version: typeof parsed.CFBundleShortVersionString === 'string' ? parsed.CFBundleShortVersionString : null,
      };
    }
    const text = raw.toString('utf8');
    return {
      bundleId: parseXmlPlistValue(text, 'CFBundleIdentifier'),
      version: parseXmlPlistValue(text, 'CFBundleShortVersionString'),
    };
  } catch {
    return null;
  }
}

function detectWindowsHostArch(systemRoot = process.env.SystemRoot) {
  // An emulated x64 process sees x64 CPU info, but the installed kernel is native.
  return systemRoot ? detectBinaryArch(path.join(systemRoot, 'System32', 'ntoskrnl.exe'), 'win32') : null;
}

function detectBinaryArch(filePath, platform) {
  let fd;
  try {
    fd = rawFs.openSync(filePath, 'r');
    if (platform === 'win32') {
      const header = Buffer.alloc(64);
      if (rawFs.readSync(fd, header, 0, header.length, 0) !== header.length || header.toString('ascii', 0, 2) !== 'MZ') return null;
      const peOffset = header.readUInt32LE(0x3c);
      if (peOffset < 0x40 || peOffset > 1024 * 1024) return null;
      const pe = Buffer.alloc(6);
      if (rawFs.readSync(fd, pe, 0, pe.length, peOffset) !== pe.length || pe.toString('binary', 0, 4) !== 'PE\0\0') return null;
      const machine = pe.readUInt16LE(4);
      return { 0x8664: 'x64', 0xaa64: 'arm64' }[machine] || null;
    }
    if (platform === 'linux') {
      const header = Buffer.alloc(20);
      if (rawFs.readSync(fd, header, 0, header.length, 0) !== header.length ||
          !header.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])) || header[4] !== 2 || header[5] !== 1) return null;
      const machine = header.readUInt16LE(18);
      return { 62: 'x64', 183: 'arm64' }[machine] || null;
    }
    if (platform === 'darwin') {
      const header = Buffer.alloc(8);
      if (rawFs.readSync(fd, header, 0, header.length, 0) !== header.length || header.readUInt32LE(0) !== 0xfeedfacf) return null;
      const cpuType = header.readUInt32LE(4);
      return { 0x01000007: 'x64', 0x0100000c: 'arm64' }[cpuType] || null;
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) rawFs.closeSync(fd);
  }
}

async function inspectOfficialSource(candidate, platform = process.platform) {
  if (!candidate || typeof candidate !== 'string') return null;
  const resolved = path.resolve(candidate);
  if (platform === 'darwin') {
    const asar = path.join(resolved, 'Contents', 'Resources', 'app.asar');
    const plist = path.join(resolved, 'Contents', 'Info.plist');
    if (!rawFs.existsSync(asar) || !fs.existsSync(plist)) return null;
    const info = await readMacPlistInfo(plist);
    if (!info || info.bundleId !== 'com.google.antigravity' || !info.version ||
        readAsarPackageVersion(asar) !== info.version) return null;
    const server = path.join(resolved, 'Contents', 'Resources', 'bin', 'language_server');
    const arch = detectBinaryArch(server, platform);
    return arch ? { path: resolved, version: info.version, arch } : null;
  }
  const exe = path.join(resolved, platform === 'win32' ? 'Antigravity.exe' : 'antigravity');
  const resources = path.join(resolved, 'resources');
  const asar = path.join(resources, 'app.asar');
  const server = path.join(resources, 'bin', platform === 'win32' ? 'language_server.exe' : 'language_server');
  if (!fs.existsSync(exe) || !rawFs.existsSync(asar) || !fs.existsSync(server)) return null;
  const version = readAsarPackageVersion(asar);
  if (!version) return null;
  const arch = detectBinaryArch(server, platform);
  if (!arch || (platform === 'win32' && windowsDesktopHelperToken(resources, version, arch) === null)) return null;
  return { path: resolved, version, arch };
}

function sourceCandidates({ savedSourcePath, platform = process.platform, env = process.env, homeDir = os.homedir() } = {}) {
  const candidates = [];
  if (savedSourcePath) candidates.push(savedSourcePath);
  if (platform === 'darwin') {
    candidates.push('/Applications/Antigravity.app', path.join(homeDir, 'Applications', 'Antigravity.app'));
  } else if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local');
    candidates.push(path.join(localAppData, 'Programs', 'antigravity'));
    for (const dir of [env.ProgramW6432, env.ProgramFiles]) {
      if (dir) candidates.push(path.join(dir, 'Antigravity'));
    }
  } else {
    const searchPath = (env.PATH || '').split(path.delimiter).filter(Boolean);
    for (const dir of searchPath) {
      const bin = path.join(dir, 'antigravity');
      if (fs.existsSync(bin)) {
        try { candidates.push(path.dirname(fs.realpathSync(bin))); } catch { candidates.push(dir); }
      }
    }
    candidates.push('/opt/Antigravity', '/opt/antigravity', '/opt/Antigravity-x64', '/opt/Antigravity-arm64');
    for (const name of ['Antigravity', 'Antigravity-x64', 'Antigravity-arm64']) {
      candidates.push(path.join(homeDir, '.local', 'opt', name));
    }
  }
  return [...new Set(candidates.filter(Boolean))];
}

async function findLocalSource(options = {}) {
  const { platform = process.platform, expectedArch = null, minimumVersion, supportedVersions } = options;
  let firstSource, matchingArch, matchingVersion;
  for (const candidate of sourceCandidates(options)) {
    const inspected = await inspectOfficialSource(candidate, platform);
    if (!inspected) continue;
    firstSource ||= inspected;
    if (expectedArch && inspected.arch !== expectedArch) continue;
    matchingArch ||= inspected;
    if (minimumVersion && compareVersions(inspected.version, minimumVersion) < 0) continue;
    matchingVersion ||= inspected;
    if (!Array.isArray(supportedVersions) || supportedVersions.includes(inspected.version)) return inspected;
  }
  return matchingVersion || matchingArch || firstSource || null;
}

function statToken(file, optional = false) {
  try {
    const st = rawFs.statSync(file);
    return (st.isDirectory() || st.size > 0) ? `${st.size}:${Math.trunc(st.mtimeMs)}` : null;
  } catch {
    return optional ? 'missing' : null;
  }
}

function windowsDesktopHelperToken(resources, version, arch) {
  const tokens = [];
  for (const name of Object.keys(WINDOWS_HELPER_HASHES[version]?.[arch] ?? {})) {
    const helper = path.join(resources, 'bin', name);
    if (detectBinaryArch(helper, 'win32') !== arch) return null;
    const token = statToken(helper);
    if (!token) return null;
    tokens.push(token);
  }
  return tokens.join('|');
}

function fingerprintOfficialSource(sourcePath, platform = process.platform, expectedVersion = null) {
  if (!sourcePath || typeof sourcePath !== 'string') return null;
  const resolved = path.resolve(sourcePath);
  if (platform === 'darwin') {
    const plist = path.join(resolved, 'Contents', 'Info.plist');
    const asar = path.join(resolved, 'Contents', 'Resources', 'app.asar');
    const unpacked = path.join(resolved, 'Contents', 'Resources', 'app.asar.unpacked');
    const server = path.join(resolved, 'Contents', 'Resources', 'bin', 'language_server');
    const plistTok = statToken(plist);
    const asarTok = statToken(asar);
    const serverTok = statToken(server);
    if (!plistTok || !asarTok || !serverTok) return null;
    const asarVersion = readAsarPackageVersion(asar);
    if (!asarVersion || (expectedVersion && asarVersion !== expectedVersion)) return null;
    return `${asarVersion}|${plistTok}|${asarTok}|${serverTok}|${statToken(unpacked, true)}`;
  }
  const exe = path.join(resolved, platform === 'win32' ? 'Antigravity.exe' : 'antigravity');
  const resources = path.join(resolved, 'resources');
  const asar = path.join(resources, 'app.asar');
  const unpacked = path.join(resources, 'app.asar.unpacked');
  const server = path.join(resources, 'bin', platform === 'win32' ? 'language_server.exe' : 'language_server');
  const exeTok = statToken(exe);
  const asarTok = statToken(asar);
  const serverTok = statToken(server);
  if (!exeTok || !asarTok || !serverTok) return null;
  const asarVersion = readAsarPackageVersion(asar);
  if (!asarVersion || (expectedVersion && asarVersion !== expectedVersion)) return null;
  const fingerprint = `${asarVersion}|${exeTok}|${asarTok}|${serverTok}|${statToken(unpacked, true)}`;
  if (platform !== 'win32') return fingerprint;
  const arch = detectBinaryArch(server, platform);
  if (!arch) return null;
  const helperTok = windowsDesktopHelperToken(resources, asarVersion, arch);
  return helperTok === null ? null : `${fingerprint}|${helperTok}`;
}

async function launchOfficialSource(sourcePath, platform = process.platform, { run = execFileAsync } = {}) {
  // The installed Windows and Linux programs are not consistently publisher-signed.
  if (platform !== 'darwin') throw new Error('请手动打开原版 Antigravity 完成更新。');
  const resolved = fs.realpathSync(sourcePath);
  const inspected = await inspectOfficialSource(resolved, platform);
  if (!inspected) throw new Error('无法定位有效的原版 Antigravity 应用。');
  try {
    await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', '-R', OFFICIAL_MAC_REQUIREMENT, inspected.path], { timeout: 60000 });
  } catch (error) {
    throw new Error('无法验证该应用的 Google 发行者签名。', { cause: error });
  }
  await run('/usr/bin/open', [inspected.path], { timeout: 15000 });
}

function requiredLinuxServerArches(buildInfo, labDir, release = null, targetVersion = null, wslArch = buildInfo.arch) {
  const metadata = readJsonSafe(path.join(labDir, 'linux-server.json'));
  let installedArches = [];
  if (metadata?.servers && typeof metadata.servers === 'object') installedArches = Object.keys(metadata.servers);
  else if (metadata?.file) installedArches = ['x64'];
  if (!buildInfo.ssh && !(buildInfo.platform === 'win32' && buildInfo.wsl)) return [];
  if (buildInfo.platform === 'linux') {
    const other = buildInfo.arch === 'arm64' ? 'x64' : 'arm64';
    return installedArches.includes(other) || releaseHasLinuxServer(release, other, targetVersion) ? [other] : [];
  }
  const arches = new Set();
  if (buildInfo.platform === 'win32' && buildInfo.wsl) {
    arches.add(wslArch === 'arm64' ? 'arm64' : 'x64');
  }
  for (const arch of installedArches) {
    if (arch === 'x64' || arch === 'arm64') arches.add(arch);
  }
  if (buildInfo.platform !== 'win32' || buildInfo.arch !== 'arm64' ||
      releaseHasLinuxServer(release, 'x64', targetVersion)) {
    arches.add('x64');
  }
  if (releaseHasLinuxServer(release, 'arm64', targetVersion)) {
    arches.add('arm64');
  }
  if (arches.size === 0) arches.add('x64');
  return [...arches];
}

function createCachedLinuxServerFinder(hashes = LINUX_SERVER_HASHES) {
  const verified = new Map();
  const token = stat => `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  return async function findCachedLinuxServer(cacheDir, agVersion, arch) {
    const versions = hashes[arch];
    const expected = versions && Object.hasOwn(versions, agVersion) && versions[agVersion];
    if (!cacheDir || !expected) return null;
    const candidate = path.join(cacheDir, 'linux-server', agVersion, `language_server-linux-${arch}`);
    try {
      const stat = await fs.promises.stat(candidate, { bigint: true });
      if (!stat.isFile()) return null;
      const before = token(stat);
      if (verified.get(candidate) === before) return candidate;
      const hash = createHash('sha256');
      for await (const bytes of fs.createReadStream(candidate)) hash.update(bytes);
      const after = token(await fs.promises.stat(candidate, { bigint: true }));
      if (before !== after || hash.digest('hex') !== expected) return null;
      verified.set(candidate, before);
      return candidate;
    } catch {
      return null;
    }
  };
}

function canWriteTarget(targetPath) {
  if (!targetPath) return false;
  const parent = path.dirname(targetPath);
  const probe = path.join(parent, `.agy-lab-write-probe-${process.pid}-${Date.now()}`);
  try {
    fs.accessSync(targetPath, fs.constants.W_OK);
    fs.writeFileSync(probe, '');
    fs.unlinkSync(probe);
    return true;
  } catch {
    try { fs.unlinkSync(probe); } catch { /* ignore */ }
    return false;
  }
}

async function isPythonUsable(command, args = []) {
  try {
    const { stdout } = await execFileAsync(command, [...args, '-c', 'import sys; print(sys.version_info >= (3, 9))'], {
      timeout: 5000,
      windowsHide: true,
    });
    return stdout.trim() === 'True';
  } catch {
    return false;
  }
}

async function findMacPython() {
  const applePython = '/usr/bin/python3';
  const onPath = (process.env.PATH || '').split(path.delimiter)
    .filter(dir => path.isAbsolute(dir)).map(dir => path.join(dir, 'python3'));
  const framework = 'Library/Frameworks/Python.framework/Versions/Current/bin/python3';
  // Keep the standalone locations in sync with Install.command.
  const candidates = new Set([
    ...onPath, path.join(os.homedir(), framework), `/${framework}`,
    '/opt/homebrew/bin/python3', '/usr/local/bin/python3', '/opt/local/bin/python3',
  ]);
  candidates.delete(applePython);
  for (const command of candidates) {
    if (await isPythonUsable(command)) return { command, args: [] };
  }
  // Don't invoke Apple's shim if it would open a developer-tools installation prompt.
  try {
    await execFileAsync('/usr/bin/xcode-select', ['-p'], { timeout: 5000 });
  } catch {
    return null;
  }
  return await isPythonUsable(applePython) ? { command: applePython, args: [] } : null;
}

async function findPython({ cacheDir, platform = process.platform, arch = process.arch } = {}) {
  if (platform === 'darwin') return findMacPython();
  const candidates = [];
  if (platform === 'win32') {
    const build = WIN_PYTHON_BUILDS[arch];
    if (cacheDir && build) candidates.push([path.join(cacheDir, 'python', build.dir, 'python.exe'), []]);
    candidates.push(['py', ['-3']], ['python', []], ['python3', []]);
  } else {
    const build = LINUX_PYTHON_BUILDS[arch];
    if (cacheDir && build) candidates.push([path.join(cacheDir, 'python', build.dir, 'bin', 'python3'), []]);
    candidates.push(['python3', []]);
  }
  for (const [cmd, args] of candidates) {
    if (await isPythonUsable(cmd, args)) return { command: cmd, args };
  }
  return null;
}

async function ensurePython({
  cacheDir, platform = process.platform, arch = process.arch, fetchImpl = fetch, signal, allowLoopback = false,
} = {}) {
  const existing = await findPython({ cacheDir, platform, arch });
  if (existing) return existing;
  if (platform === 'darwin') {
    throw new Error('找不到可用的 Python 3.9+。请安装 Python（https://www.python.org/downloads/macos/）后再更新。');
  }
  if (!cacheDir) throw new Error('找不到 Python 3.9+，且未提供缓存目录。');
  const pythonBase = path.join(cacheDir, 'python');
  fs.mkdirSync(pythonBase, { recursive: true });
  if (platform === 'win32' && WIN_PYTHON_BUILDS[arch]) {
    const build = WIN_PYTHON_BUILDS[arch];
    const target = path.join(pythonBase, build.dir);
    const work = fs.mkdtempSync(path.join(pythonBase, '.py-'));
    try {
      const zipFile = path.join(work, 'python.zip');
      await downloadVerifiedFile(build.url, zipFile, {
        expectedSha256: build.sha256, fetchImpl, signal, allowedHosts: PYTHON_HOSTS, allowLoopback,
      });
      const stage = path.join(work, 'stage');
      await execFileAsync('powershell.exe', [
        '-NoLogo', '-NoProfile', '-Command',
        'Add-Type -AssemblyName System.IO.Compression.FileSystem; [IO.Compression.ZipFile]::ExtractToDirectory($env:AGY_ZIP, $env:AGY_DST)',
      ], { env: { ...process.env, AGY_ZIP: zipFile, AGY_DST: stage }, windowsHide: true, timeout: 120000 });
      fs.rmSync(target, { recursive: true, force: true });
      fs.renameSync(stage, target);
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
    const exe = path.join(target, 'python.exe');
    if (await isPythonUsable(exe)) return { command: exe, args: [] };
    throw new Error('下载的 Python 无法运行。');
  }
  if (platform === 'linux' && LINUX_PYTHON_BUILDS[arch]) {
    const build = LINUX_PYTHON_BUILDS[arch];
    const target = path.join(pythonBase, build.dir);
    const work = fs.mkdtempSync(path.join(pythonBase, '.py-'));
    try {
      const archive = path.join(work, 'python.tar.gz');
      await downloadVerifiedFile(build.url, archive, {
        expectedSha256: build.sha256, fetchImpl, signal, allowedHosts: PYTHON_HOSTS, allowLoopback,
      });
      await execFileAsync('tar', ['-xzf', archive, '-C', work], { timeout: 120000 });
      const stage = path.join(work, 'python');
      fs.rmSync(target, { recursive: true, force: true });
      fs.renameSync(stage, target);
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
    const exe = path.join(target, 'bin', 'python3');
    if (await isPythonUsable(exe)) return { command: exe, args: [] };
    throw new Error('下载的 Python 无法运行。');
  }
  throw new Error('找不到 Python 3.9+，请先安装 Python 后再更新。');
}

function prefsFile(userData) {
  return path.join(userData, 'updater', 'prefs.json');
}

function readUpdaterPrefs(userData) {
  const data = readJsonSafe(prefsFile(userData));
  return data && typeof data === 'object' ? data : {};
}

function writeUpdaterPrefs(userData, patch) {
  const file = prefsFile(userData);
  const current = readUpdaterPrefs(userData);
  const next = { ...current, ...patch };
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(temp, file);
  return next;
}

module.exports = {
  DISPLAY_NAME,
  canWriteTarget,
  createCachedLinuxServerFinder,
  detectBinaryArch,
  detectTargetPath,
  detectWindowsHostArch,
  ensurePython,
  extractZipSafely,
  findLocalSource,
  findPython,
  fingerprintOfficialSource,
  inspectOfficialSource,
  launchOfficialSource,
  readAsarPackageVersion,
  readBuildInfo,
  readStagedBuildInfo,
  readUpdaterPrefs,
  requiredLinuxServerArches,
  sourceCandidates,
  writeUpdaterPrefs,
};
