'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const {
  compareVersions,
  downloadVerifiedFile,
  evaluateCliUpdate,
  extractZipSafely,
  fetchLatestRelease,
  formatBytes,
  sameLabVersion,
  verifyExtractedLabVersion,
} = require('./update-core.cjs');

const execFileAsync = promisify(execFile);
const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const BG_CHECK_TIMEOUT_MS = 4000;
const UPDATE_HELP = `用法：agy-lab update [--check] [--source <官方 agy 路径>]

选项：
  --check            仅检查是否有新版本，不下载安装
  --source <路径>    指定官方 agy 可执行文件（默认从 PATH 查找）
`;

function allowsPrerelease(env) {
  return env.AGY_LAB_UPDATE_PRERELEASE === '1';
}

function cachePath(dataDir, includePrerelease) {
  const channel = includePrerelease ? 'prerelease' : 'stable';
  return path.join(dataDir, `update-check-${channel}.json`);
}

function readCache(dataDir, includePrerelease) {
  try {
    return JSON.parse(fs.readFileSync(cachePath(dataDir, includePrerelease), 'utf8'));
  } catch {
    return null;
  }
}

function writeCache(dataDir, includePrerelease, release) {
  try {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const file = cachePath(dataDir, includePrerelease);
    const temp = `${file}.${process.pid}.tmp`;
    const payload = { checkedAt: Date.now(), latestVersion: release.labVersion };
    fs.writeFileSync(temp, JSON.stringify(payload, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(temp, file);
  } catch { /* ignore cache write errors */ }
}

function tryRealpath(target) {
  try { return fs.realpathSync(target); } catch { return path.resolve(target); }
}

function isInsideDirectory(candidate, directory, platform = process.platform) {
  let left = tryRealpath(directory);
  let right = tryRealpath(candidate);
  if (platform === 'win32') {
    left = left.toLowerCase();
    right = right.toLowerCase();
  }
  const rel = path.relative(left, right);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function findOfficialAgy({ requested, installDir, env = process.env, platform = process.platform }) {
  if (requested) {
    const resolved = path.resolve(requested);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      throw new Error(`找不到指定的官方 agy：${requested}`);
    }
    const real = tryRealpath(resolved);
    if (isInsideDirectory(real, installDir, platform)) {
      throw new Error('请选择官方 agy，不能将 Lab 副本作为更新源。');
    }
    return real;
  }
  // Windows requires the native agy.exe PE binary (install_cli.py patches it directly, and .cmd shims fail execFile with EINVAL).
  const names = platform === 'win32' ? ['agy.exe'] : ['agy'];
  const entries = (env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of entries) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      try {
        if (!fs.statSync(candidate).isFile()) continue;
        const resolved = fs.realpathSync(candidate);
        if (isInsideDirectory(resolved, installDir, platform)) continue;
        return resolved;
      } catch { /* continue */ }
    }
  }
  throw new Error('在 PATH 中找不到官方 agy。请先安装官方 agy，或通过 --source 指定其路径。');
}

async function probeAgyVersion(binary, env = process.env) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lab-ver-'));
  try {
    const cleanEnv = {
      HOME: temp,
      USERPROFILE: temp,
      APPDATA: temp,
      LOCALAPPDATA: temp,
      XDG_CONFIG_HOME: temp,
      TEMP: temp,
      TMP: temp,
      TMPDIR: temp,
      PATH: env.PATH || '',
      AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
      ...(env.SYSTEMROOT ? { SYSTEMROOT: env.SYSTEMROOT } : {}),
    };
    const { stdout } = await execFileAsync(binary, ['--version'], {
      cwd: temp,
      env: cleanEnv,
      timeout: 10000,
      windowsHide: true,
    });
    const version = stdout.trim();
    if (!version) throw new Error('官方 agy 未返回版本号。');
    return version;
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

async function findPython(platform = process.platform) {
  const candidates = platform === 'win32'
    ? [['py', ['-3']], ['python', []], ['python3', []]]
    : [['python3', []], ['/usr/bin/python3', []]];
  for (const [cmd, args] of candidates) {
    try {
      const { stdout } = await execFileAsync(cmd, [...args, '-c', 'import sys; print(sys.version_info >= (3, 9))'], {
        timeout: 5000,
        windowsHide: true,
      });
      if (stdout.trim() === 'True') return { command: cmd, args };
    } catch { /* try next */ }
  }
  throw new Error('更新 CLI 需要 Python 3.9 或更高版本。请安装 Python 后重试。');
}

function parseUpdateArgs(args) {
  let checkOnly = false;
  let source = null;
  let help = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--check') {
      checkOnly = true;
    } else if (arg === '--source') {
      source = args[++i];
      if (!source) throw new Error('请为 --source 指定官方 agy 路径。');
    } else if (arg.startsWith('--source=')) {
      source = arg.slice('--source='.length);
      if (!source) throw new Error('请为 --source 指定官方 agy 路径。');
    } else {
      throw new Error(`未知参数：${arg}\n${UPDATE_HELP}`);
    }
  }
  return { checkOnly, source, help };
}

function cachedUpdateNotice(dataDir, installInfo, env = process.env) {
  const current = installInfo?.labVersion;
  if (!current || env.AGY_LAB_DISABLE_UPDATE_CHECK === '1') return null;
  const cached = readCache(dataDir, allowsPrerelease(env));
  if (!cached || typeof cached.latestVersion !== 'string') return null;
  if (compareVersions(cached.latestVersion, current) <= 0) return null;
  return `发现 AGY Lab CLI 新版本 v${cached.latestVersion}（当前 v${current}）。运行 agy-lab update 升级。`;
}

function triggerBackgroundCheck({
  dataDir, env = process.env, fetchImpl = fetch, manifestUrl, apiUrl, releasesListUrl, allowLoopback = false,
}) {
  if (env.AGY_LAB_DISABLE_UPDATE_CHECK === '1') return null;
  const includePrerelease = allowsPrerelease(env);
  const cached = readCache(dataDir, includePrerelease);
  if (cached && Number.isFinite(cached.checkedAt) && Date.now() - cached.checkedAt < CHECK_INTERVAL_MS) {
    return null;
  }
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(BG_CHECK_TIMEOUT_MS)]);
  const promise = fetchLatestRelease({
    fetchImpl, manifestUrl, apiUrl, releasesListUrl, includePrerelease, signal, allowLoopback,
  })
    .then(release => writeCache(dataDir, includePrerelease, release))
    .catch(() => {});
  return { promise, abort: () => controller.abort() };
}

function verifyInstalledLabVersion(directory, expected) {
  let actual;
  try {
    const marker = fs.readFileSync(path.join(directory, 'install.json'), 'utf8');
    actual = JSON.parse(marker)?.labVersion;
  } catch (error) {
    throw new Error(`无法确认已安装的 AGY Lab CLI 版本 v${expected}。`, { cause: error });
  }
  if (!sameLabVersion(actual, expected)) {
    throw new Error(`CLI 安装记录未更新至 v${expected}，当前版本：${actual || '未知'}。`);
  }
}

async function runCliUpdate(args, {
  directory,
  dataDir,
  installInfo = {},
  env = process.env,
  platform = process.platform,
  fetchImpl = fetch,
  manifestUrl,
  apiUrl,
  releasesListUrl,
  allowLoopback = false,
  stdout = process.stdout,
  stderr = process.stderr,
} = {}) {
  const options = parseUpdateArgs(args);
  if (options.help) {
    stdout.write(UPDATE_HELP);
    return 0;
  }

  let officialAgy = null;
  let localAgyVersion = null;
  let sourceError = null;
  try {
    officialAgy = findOfficialAgy({ requested: options.source, installDir: directory, env, platform });
    localAgyVersion = await probeAgyVersion(officialAgy, env);
  } catch (error) {
    sourceError = officialAgy
      ? new Error(`无法检查官方 agy 的版本。请通过 --source 指定可运行的官方 agy。`, { cause: error })
      : error;
  }

  const includePrerelease = allowsPrerelease(env);
  const release = await fetchLatestRelease({
    fetchImpl, manifestUrl, apiUrl, releasesListUrl, includePrerelease, allowLoopback,
  });
  writeCache(dataDir, includePrerelease, release);

  const evaluation = evaluateCliUpdate({ installInfo, release, localAgyVersion });
  if (evaluation.status === 'up-to-date') {
    const agyText = evaluation.currentAgy || localAgyVersion || '未知';
    stdout.write(`当前已是最新版本（AGY Lab CLI v${evaluation.currentLab} · agy ${agyText}）。\n`);
    return 0;
  }
  if (evaluation.status === 'source-downgrade') {
    const { currentAgy, localAgyVersion: sourceVersion } = evaluation;
    const next = options.source
      ? '如需降级，请手动重装。'
      : `请通过 --source 指定 agy ${currentAgy} 或更新的受支持版本。`;
    stderr.write(`更新源 agy ${sourceVersion} 低于已安装的 agy ${currentAgy}。${next}现有副本未改动。\n`);
    return 1;
  }
  if (evaluation.status === 'source-unsupported') {
    const supportedText = evaluation.supportedVersions.join(' / ');
    stderr.write(
      `本机官方 agy ${evaluation.localAgyVersion} 暂未适配（最新 AGY Lab CLI v${release.labVersion} 支持 agy ${supportedText}）。请通过 --source 指定符合要求的官方 agy。现有副本未改动。\n`,
    );
    return 1;
  }
  if (evaluation.status === 'manual-required' || evaluation.status === 'asset-missing') {
    stderr.write(`发现 AGY Lab CLI v${release.labVersion}，请前往发布页手动更新：${release.releaseUrl}\n`);
    return 1;
  }

  if (options.checkOnly) {
    const current = evaluation.currentLab !== '0.0.0' ? `（当前 v${evaluation.currentLab}）` : '';
    const next = sourceError ? '请通过 --source 指定符合要求的官方 agy 后升级。' : '运行 agy-lab update 升级。';
    stdout.write(`发现可用更新：AGY Lab CLI v${evaluation.targetLab}${current}。${next}\n`);
    return 0;
  }

  if (sourceError) throw sourceError;
  const pythonCmd = await findPython(platform);
  const sizeText = evaluation.asset.size ? `（${formatBytes(evaluation.asset.size)}）` : '';
  stdout.write(`正在下载 AGY Lab CLI v${evaluation.targetLab}${sizeText}…\n`);

  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const workDir = fs.mkdtempSync(path.join(dataDir, 'cli-update-'));
  try {
    const zipPath = path.join(workDir, evaluation.asset.name);
    await downloadVerifiedFile(evaluation.asset.url, zipPath, {
      expectedSha256: evaluation.asset.sha256,
      fetchImpl,
      allowLoopback,
    });
    const extracted = await extractZipSafely(pythonCmd, zipPath, path.join(workDir, 'src'), 60000);
    verifyExtractedLabVersion(extracted, evaluation.targetLab);
    const installScript = path.join(extracted, 'scripts', 'install_cli.py');
    if (!fs.existsSync(installScript)) {
      throw new Error('更新包缺少 scripts/install_cli.py，请从 GitHub Release 手动更新。');
    }
    stdout.write('正在校验并更新本机 CLI…\n');
    const result = await execFileAsync(pythonCmd.command, [
      ...pythonCmd.args,
      installScript,
      '--source', officialAgy,
      '--update-dir', directory,
      // A portable entry still chooses Node from PATH; an installed entry pins its executable.
      ...(installInfo.portable ? [] : ['--node', process.execPath]),
    ], {
      env: {
        ...env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8',
        AGY_LAB_CLI_UPDATE_FROM_VERSION: installInfo.labVersion || '',
      },
      timeout: 120000,
      windowsHide: true,
    });
    verifyInstalledLabVersion(directory, evaluation.targetLab);
    if (result.stdout) stdout.write(result.stdout);
    stdout.write(`已更新至 AGY Lab CLI v${evaluation.targetLab}。\n`);
    return 0;
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

module.exports = {
  cachedUpdateNotice,
  findOfficialAgy,
  parseUpdateArgs,
  runCliUpdate,
  triggerBackgroundCheck,
};
