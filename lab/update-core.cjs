'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);

const REPO_OWNER = 'Fanch-hui';
const REPO_NAME = 'agy-lab';
const REPO_SLUG = `${REPO_OWNER}/${REPO_NAME}`;
const MANIFEST_URL = `https://github.com/${REPO_SLUG}/releases/latest/download/update-manifest.json`;
const RELEASES_API_URL = `https://api.github.com/repos/${REPO_SLUG}/releases/latest`;
const RELEASES_LIST_API_URL = `https://api.github.com/repos/${REPO_SLUG}/releases?per_page=10`;
const RELEASE_PAGE_PREFIX = `https://github.com/${REPO_SLUG}/releases/`;
const ALLOWED_DOWNLOAD_HOSTS = new Set([
  'github.com',
  'api.github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
]);
const DESKTOP_ASSETS = Object.freeze({
  lite: 'Antigravity-Lab-Installer-Lite.zip',
  full: 'Antigravity-Lab-Installer.zip',
  googleImport: 'Antigravity-Lab-Installer-Google-Import.zip',
});
const CLI_ASSET = 'Antigravity-Lab-CLI-Installer.zip';
const HEX_SHA256 = /^[0-9a-f]{64}$/;
const DEFAULT_TIMEOUT_MS = 20000;
const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_PACKAGE_JSON_BYTES = 1024 * 1024;
const USER_AGENT = 'agy-lab-updater';

function parseVersion(value) {
  if (typeof value !== 'string') return null;
  const cleaned = value.trim().replace(/^v/i, '');
  const match = /^(\d+(?:\.\d+)*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/.exec(cleaned);
  if (!match) return null;
  return {
    core: match[1].split('.').map(part => Number.parseInt(part, 10)),
    prerelease: match[2] ? match[2].split('.') : null,
  };
}

function comparePrerelease(a, b) {
  if (!a && !b) return 0;
  if (!a) return 1;
  if (!b) return -1;
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i++) {
    const aNum = /^\d+$/.test(a[i]);
    const bNum = /^\d+$/.test(b[i]);
    if (aNum && bNum) {
      const diff = Number.parseInt(a[i], 10) - Number.parseInt(b[i], 10);
      if (diff !== 0) return diff > 0 ? 1 : -1;
    } else if (aNum !== bNum) {
      return aNum ? -1 : 1;
    } else if (a[i] !== b[i]) {
      return a[i] > b[i] ? 1 : -1;
    }
  }
  if (a.length === b.length) return 0;
  return a.length > b.length ? 1 : -1;
}

function compareVersions(left, right) {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (!a || !b) return 0;
  const length = Math.max(a.core.length, b.core.length);
  for (let i = 0; i < length; i++) {
    const diff = (a.core[i] ?? 0) - (b.core[i] ?? 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return comparePrerelease(a.prerelease, b.prerelease);
}

function sameLabVersion(left, right) {
  return Boolean(parseVersion(left) && parseVersion(right) &&
    left.trim().replace(/^v/i, '') === right.trim().replace(/^v/i, ''));
}

function verifyExtractedLabVersion(directory, expected) {
  let actual;
  try {
    const file = path.join(directory, 'package.json');
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > MAX_PACKAGE_JSON_BYTES) throw new Error('Invalid package.json');
    actual = JSON.parse(fs.readFileSync(file, 'utf8'))?.version;
    if (!parseVersion(actual)) throw new Error('Invalid package.json version');
  } catch (cause) {
    throw new Error('更新包缺少有效的版本信息（package.json）。', { cause });
  }
  if (!sameLabVersion(actual, expected)) {
    throw new Error(`更新包的实际 AGY Lab 版本为 ${actual}，与已确认的 ${expected} 不一致。`);
  }
}

function normalizeSha256(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase().replace(/^sha256:/, '');
  return HEX_SHA256.test(trimmed) ? trimmed : null;
}

function assertAllowedUrl(rawUrl, { allowedHosts = ALLOWED_DOWNLOAD_HOSTS, allowLoopback = false } = {}) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`无效的更新地址：${rawUrl}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('更新地址不允许包含凭据信息。');
  }
  const host = parsed.hostname.toLowerCase();
  if (allowLoopback && parsed.protocol === 'http:' && (host === '127.0.0.1' || host === 'localhost')) {
    return parsed;
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`更新请求仅允许 HTTPS：${parsed.origin}`);
  }
  if (!allowedHosts.has(host)) {
    throw new Error(`更新请求域名不在允许列表中：${host}`);
  }
  return parsed;
}

function isAllowedReleasePage(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:' && parsed.href.startsWith(RELEASE_PAGE_PREFIX);
  } catch {
    return false;
  }
}

function combineSignal(signal, timeoutMs) {
  if (timeoutMs == null) return signal;
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function tagFromManifestRedirectUrl(rawUrl, { allowLoopback = false } = {}) {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    const isGithub = parsed.protocol === 'https:' && host === 'github.com';
    const isLoopback = allowLoopback && parsed.protocol === 'http:' && (host === '127.0.0.1' || host === 'localhost');
    if (!isGithub && !isLoopback) return null;
    const expectedPrefix = `/${REPO_SLUG}/releases/download/`.toLowerCase();
    if (!parsed.pathname.toLowerCase().startsWith(expectedPrefix)) return null;
    const parts = parsed.pathname.slice(expectedPrefix.length).split('/');
    if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
    const tag = decodeURIComponent(parts[0]).trim();
    return parseVersion(tag) ? tag : null;
  } catch {
    return null;
  }
}

function normalizeRedirectTag(tagName) {
  const labVersion = tagName.replace(/^v/i, '');
  return {
    source: 'github-redirect',
    labVersion,
    tagName,
    releaseUrl: `https://github.com/${REPO_SLUG}/releases/tag/${encodeURIComponent(tagName)}`,
    notes: '',
    minUpdaterVersion: null,
    electronVersion: null,
    supportedAntigravity: null,
    zhCompatible: null,
    powertoolsCompatible: null,
    sshServerVersion: null,
    sshServerArm64Version: null,
    cliSupportedVersion: null,
    cliSupportedVersions: null,
    cliRecommendedVersion: null,
    oauthConfigUpdatedAt: null,
    assets: Object.create(null),
  };
}

function formatGithubHttpError(prefix, response) {
  const rateLimited = response.status === 429 || (
    response.status === 403 && response.headers.get('x-ratelimit-remaining') === '0'
  );
  if (rateLimited) {
    return new Error(`${prefix}（GitHub API 频率受限，HTTP ${response.status}；如使用共享代理节点，请稍后重试或切换节点）。`);
  }
  return new Error(`${prefix}（HTTP ${response.status}）。`);
}

async function fetchWithAllowlist(url, {
  fetchImpl = fetch,
  headers = {},
  signal,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxRedirects = 5,
  allowedHosts = ALLOWED_DOWNLOAD_HOSTS,
  allowLoopback = false,
} = {}) {
  let current = assertAllowedUrl(url, { allowedHosts, allowLoopback });
  const requestSignal = combineSignal(signal, timeoutMs);
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const baseHeaders = { 'user-agent': USER_AGENT, ...headers };
    const response = await fetchImpl(current.href, {
      method: 'GET',
      headers: hop === 0 ? baseHeaders : { 'user-agent': USER_AGENT },
      redirect: 'manual',
      signal: requestSignal,
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location) throw new Error(`更新服务器返回无效重定向（HTTP ${response.status}）。`);
      try { await response.body?.cancel?.(); } catch { /* ignore */ }
      current = assertAllowedUrl(new URL(location, current).href, { allowedHosts, allowLoopback });
      continue;
    }
    return { response, url: current.href };
  }
  throw new Error('更新请求重定向次数过多。');
}

function normalizeAssets(rawAssets, tagName, releaseOrigin) {
  const assets = Object.create(null);
  const add = (name, entry) => {
    if (typeof name !== 'string' || !name || !entry || typeof entry !== 'object') return;
    const sha256 = normalizeSha256(entry.sha256 ?? entry.digest);
    const url = typeof entry.url === 'string' && entry.url
      ? entry.url
      : (typeof entry.browser_download_url === 'string' && entry.browser_download_url
        ? entry.browser_download_url
        : `${releaseOrigin}/${REPO_SLUG}/releases/download/${encodeURIComponent(tagName)}/${encodeURIComponent(name)}`);
    const size = Number.isSafeInteger(entry.size) && entry.size >= 0 ? entry.size : null;
    assets[name] = { name, url, sha256, size };
  };
  if (Array.isArray(rawAssets)) {
    for (const item of rawAssets) add(item?.name, item);
  } else if (rawAssets && typeof rawAssets === 'object') {
    for (const [key, item] of Object.entries(rawAssets)) {
      add(item?.name || key, item);
    }
  }
  return assets;
}

function normalizeManifest(raw, origin = 'https://github.com') {
  if (!raw || typeof raw !== 'object') throw new Error('更新清单格式无效。');
  const labVersion = typeof raw.labVersion === 'string' ? raw.labVersion.trim().replace(/^v/i, '') : '';
  if (!parseVersion(labVersion)) throw new Error('更新清单缺少有效的版本号。');
  const tagName = typeof raw.tagName === 'string' && raw.tagName.trim() ? raw.tagName.trim() : `v${labVersion}`;
  const releaseUrl = typeof raw.releaseUrl === 'string' && isAllowedReleasePage(raw.releaseUrl)
    ? raw.releaseUrl
    : `https://github.com/${REPO_SLUG}/releases/tag/${encodeURIComponent(tagName)}`;
  return {
    source: 'manifest',
    labVersion,
    tagName,
    releaseUrl,
    notes: typeof raw.notes === 'string' ? raw.notes.trim() : '',
    minUpdaterVersion: parseVersion(raw.minUpdaterVersion) ? raw.minUpdaterVersion.trim().replace(/^v/i, '') : null,
    electronVersion: typeof raw.electronVersion === 'string' ? raw.electronVersion.trim() : null,
    supportedAntigravity: raw.supportedAntigravity && typeof raw.supportedAntigravity === 'object'
      ? raw.supportedAntigravity : null,
    zhCompatible: Array.isArray(raw.zhCompatible) ? raw.zhCompatible.filter(v => typeof v === 'string') : null,
    powertoolsCompatible: Array.isArray(raw.powertoolsCompatible)
      ? raw.powertoolsCompatible.filter(v => typeof v === 'string') : null,
    sshServerVersion: typeof raw.sshServerVersion === 'string' ? raw.sshServerVersion.trim() : null,
    sshServerArm64Version: typeof raw.sshServerArm64Version === 'string' ? raw.sshServerArm64Version.trim() : null,
    cliSupportedVersion: typeof raw.cliSupportedVersion === 'string' ? raw.cliSupportedVersion.trim() : null,
    cliSupportedVersions: Array.isArray(raw.cliSupportedVersions)
      ? raw.cliSupportedVersions.filter(v => typeof v === 'string').map(v => v.trim()).filter(Boolean)
      : null,
    cliRecommendedVersion: parseVersion(raw.cliRecommendedVersion) ? raw.cliRecommendedVersion.trim() : null,
    oauthConfigUpdatedAt: typeof raw.oauthConfigUpdatedAt === 'string' ? raw.oauthConfigUpdatedAt : null,
    assets: normalizeAssets(raw.assets, tagName, origin),
  };
}

function normalizeGithubRelease(raw) {
  if (!raw || typeof raw !== 'object') throw new Error('GitHub Release 响应无效。');
  const tagName = typeof raw.tag_name === 'string' ? raw.tag_name.trim() : '';
  const labVersion = tagName.replace(/^v/i, '');
  if (!parseVersion(labVersion)) throw new Error('GitHub Release 缺少有效版本标签。');
  const releaseUrl = typeof raw.html_url === 'string' && isAllowedReleasePage(raw.html_url)
    ? raw.html_url
    : `https://github.com/${REPO_SLUG}/releases/tag/${encodeURIComponent(tagName)}`;
  return {
    source: 'github-api',
    labVersion,
    tagName,
    releaseUrl,
    notes: typeof raw.body === 'string' ? raw.body.trim() : '',
    minUpdaterVersion: null,
    electronVersion: null,
    supportedAntigravity: null,
    zhCompatible: null,
    powertoolsCompatible: null,
    sshServerVersion: null,
    sshServerArm64Version: null,
    cliSupportedVersion: null,
    cliSupportedVersions: null,
    cliRecommendedVersion: null,
    oauthConfigUpdatedAt: null,
    assets: normalizeAssets(raw.assets, tagName, 'https://github.com'),
  };
}

async function fetchLatestPrerelease({
  fetchImpl = fetch,
  releasesListUrl = RELEASES_LIST_API_URL,
  signal,
  allowLoopback = false,
} = {}) {
  const { response } = await fetchWithAllowlist(releasesListUrl, {
    fetchImpl,
    headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' },
    signal,
    allowLoopback,
  });
  if (!response.ok) {
    try { await response.body?.cancel?.(); } catch { /* ignore */ }
    throw formatGithubHttpError('检查预发布版本失败', response);
  }
  const list = await response.json();
  if (!Array.isArray(list)) throw new Error('GitHub Releases 列表响应无效。');
  let best = null;
  for (const item of list) {
    if (!item || item.draft || !parseVersion(item.tag_name)) continue;
    if (!best || compareVersions(item.tag_name, best.tag_name) > 0) best = item;
  }
  if (!best) throw new Error('未找到可用的发布版本。');
  const manifestAsset = Array.isArray(best.assets)
    ? best.assets.find(asset => asset?.name === 'update-manifest.json' && typeof asset.browser_download_url === 'string')
    : null;
  if (manifestAsset) {
    try {
      const { response: mRes, url } = await fetchWithAllowlist(manifestAsset.browser_download_url, {
        fetchImpl, headers: { accept: 'application/json' }, signal, allowLoopback,
      });
      if (mRes.ok) {
        return { ...normalizeManifest(await mRes.json(), new URL(url).origin), prerelease: Boolean(best.prerelease) };
      }
      try { await mRes.body?.cancel?.(); } catch { /* ignore */ }
    } catch (error) {
      if (signal?.aborted) throw error;
    }
  }
  return { ...normalizeGithubRelease(best), prerelease: Boolean(best.prerelease) };
}

async function fetchLatestRelease({
  fetchImpl = fetch,
  manifestUrl = MANIFEST_URL,
  apiUrl = RELEASES_API_URL,
  releasesListUrl = RELEASES_LIST_API_URL,
  includePrerelease = false,
  signal,
  allowLoopback = false,
} = {}) {
  if (includePrerelease && releasesListUrl) {
    return fetchLatestPrerelease({ fetchImpl, releasesListUrl, signal, allowLoopback });
  }
  let manifestError;
  let redirectedTag = null;
  if (manifestUrl) {
    try {
      const { response, url } = await fetchWithAllowlist(manifestUrl, {
        fetchImpl, headers: { accept: 'application/json' }, signal, allowLoopback,
      });
      if (response.ok) {
        const parsed = await response.json();
        return normalizeManifest(parsed, new URL(url).origin);
      }
      try { await response.body?.cancel?.(); } catch { /* ignore */ }
      if (response.status === 404) {
        // GitHub's /releases/latest/download/update-manifest.json redirects to /releases/download/<tag>/...
        // even on older releases without a manifest, giving us the latest tag without api.github.com.
        redirectedTag = tagFromManifestRedirectUrl(url, { allowLoopback });
      } else {
        manifestError = new Error(`读取更新清单失败（HTTP ${response.status}）。`);
      }
    } catch (error) {
      if (signal?.aborted) throw error;
      manifestError = error;
    }
  }
  if (!apiUrl) {
    if (redirectedTag) return normalizeRedirectTag(redirectedTag);
    throw manifestError ?? new Error('无法获取最新版本信息。');
  }
  let apiResponse;
  try {
    ({ response: apiResponse } = await fetchWithAllowlist(apiUrl, {
      fetchImpl,
      headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' },
      signal,
      allowLoopback,
    }));
  } catch (error) {
    if (signal?.aborted) throw error;
    if (redirectedTag) return normalizeRedirectTag(redirectedTag);
    throw manifestError ?? error;
  }
  if (!apiResponse.ok) {
    try { await apiResponse.body?.cancel?.(); } catch { /* ignore */ }
    if (redirectedTag) return normalizeRedirectTag(redirectedTag);
    throw manifestError ?? formatGithubHttpError('检查更新失败', apiResponse);
  }
  return normalizeGithubRelease(await apiResponse.json());
}

async function downloadVerifiedFile(url, destination, {
  expectedSha256,
  fetchImpl = fetch,
  signal,
  onProgress,
  timeoutMs = DOWNLOAD_TIMEOUT_MS,
  allowedHosts = ALLOWED_DOWNLOAD_HOSTS,
  allowLoopback = false,
} = {}) {
  const expected = normalizeSha256(expectedSha256);
  if (!expected) throw new Error('更新包缺少有效的 SHA-256 校验值，已拒绝下载。');
  const transferSignal = combineSignal(signal, timeoutMs);
  const { response } = await fetchWithAllowlist(url, {
    fetchImpl, signal: transferSignal, timeoutMs: null, allowedHosts, allowLoopback,
  });
  if (!response.ok || !response.body) {
    try { await response.body?.cancel?.(); } catch { /* ignore */ }
    throw new Error(`下载更新包失败（HTTP ${response.status}）。`);
  }
  const totalHeader = Number.parseInt(response.headers.get('content-length') || '', 10);
  const total = Number.isSafeInteger(totalHeader) && totalHeader > 0 ? totalHeader : null;
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  const temporary = `${destination}.${process.pid}.${Date.now()}.tmp`;
  const hash = crypto.createHash('sha256');
  let received = 0;
  try {
    const source = typeof response.body.getReader === 'function' ? Readable.fromWeb(response.body) : response.body;
    const meter = new Transform({
      transform(chunk, _encoding, callback) {
        hash.update(chunk);
        received += chunk.length;
        onProgress?.({ received, total });
        callback(null, chunk);
      },
    });
    await pipeline(source, meter, fs.createWriteStream(temporary, { mode: 0o600 }), { signal: transferSignal });
    const actual = hash.digest('hex');
    if (actual !== expected) {
      throw new Error(`更新包 SHA-256 校验不匹配（预期 ${expected.slice(0, 12)}…，实际 ${actual.slice(0, 12)}…）。`);
    }
    fs.renameSync(temporary, destination);
    return { path: destination, sha256: actual, size: received };
  } catch (error) {
    try { fs.unlinkSync(temporary); } catch { /* ignore */ }
    if (response.body?.streamError && error?.code === 'ERR_STREAM_PREMATURE_CLOSE') {
      throw response.body.streamError;
    }
    throw error;
  }
}

function selectDesktopAsset(buildInfo, release, {
  hasCachedLinuxServer = false, hasLocalGoogleOAuth = false, needsCompanionLinuxServer = false,
} = {}) {
  const needsGoogleImport = Boolean(buildInfo.googleImport && !hasLocalGoogleOAuth);
  const needsWslHelpers = Boolean(buildInfo.wsl && buildInfo.platform === 'win32');
  const needsBundledLinuxServer = Boolean(
    buildInfo.ssh && (buildInfo.platform !== 'linux' || needsCompanionLinuxServer) && !hasCachedLinuxServer,
  );
  let assetName = DESKTOP_ASSETS.lite;
  if (needsGoogleImport) assetName = DESKTOP_ASSETS.googleImport;
  else if (needsWslHelpers || needsBundledLinuxServer) assetName = DESKTOP_ASSETS.full;
  const asset = release.assets?.[assetName];
  if (!asset && assetName === DESKTOP_ASSETS.lite && release.assets?.[DESKTOP_ASSETS.full]) {
    return release.assets[DESKTOP_ASSETS.full];
  }
  return asset ?? null;
}

function highestVersion(versions) {
  if (!Array.isArray(versions)) return null;
  let best = null;
  for (const candidate of versions) {
    if (typeof candidate !== 'string' || !parseVersion(candidate)) continue;
    if (!best || compareVersions(candidate, best) > 0) best = candidate;
  }
  return best;
}

function releaseHasLinuxServer(release, arch, version) {
  if (!release || !version) return false;
  if (arch === 'x64') return release.sshServerVersion === version;
  if (arch === 'arm64') return release.sshServerArm64Version === version;
  return false;
}

function evaluateDesktopUpdate({
  buildInfo,
  release,
  localSource = null,
  hasCachedLinuxServer = false,
  cachedLinuxServerArches = null,
  hasLocalGoogleOAuth = false,
  needsCompanionLinuxServer = false,
  wslArch = buildInfo.platform === 'win32' && buildInfo.wsl ? (buildInfo.arch === 'arm64' ? 'arm64' : 'x64') : null,
}) {
  const currentLab = buildInfo?.labVersion || '0.0.0';
  const currentAg = buildInfo?.antigravityVersion || null;
  const labCmp = compareVersions(release.labVersion, currentLab);
  const labNewer = labCmp > 0;
  const labOlder = labCmp < 0;
  const sourceVersion = localSource?.version || null;
  const sourceArch = localSource?.arch || null;
  const sourceArchMismatch = Boolean(sourceArch && buildInfo?.arch && sourceArch !== buildInfo.arch);
  const sourceNewer = Boolean(sourceVersion && currentAg && compareVersions(sourceVersion, currentAg) > 0);
  const sourceDowngrade = Boolean(sourceVersion && currentAg && compareVersions(sourceVersion, currentAg) < 0);
  const platformKey = `${buildInfo.platform}-${buildInfo.arch}`;
  const supported = release.supportedAntigravity?.[platformKey];
  const latestSupportedAg = highestVersion(supported);
  const officialUpdateAvailable = Boolean(
    !labOlder && sourceVersion && latestSupportedAg && compareVersions(latestSupportedAg, sourceVersion) > 0 &&
    (!currentAg || compareVersions(latestSupportedAg, currentAg) >= 0),
  );
  const latestAgZhIncompatible = Boolean(
    officialUpdateAvailable && buildInfo.zh && Array.isArray(release.zhCompatible) &&
    !release.zhCompatible.includes(latestSupportedAg),
  );
  const latestAgPowertoolsIncompatible = Boolean(
    officialUpdateAvailable && buildInfo.powertools && Array.isArray(release.powertoolsCompatible) &&
    !release.powertoolsCompatible.includes(latestSupportedAg),
  );
  if (labOlder || (!labNewer && !sourceNewer)) {
    const minOk = !release.minUpdaterVersion || compareVersions(release.minUpdaterVersion, currentLab) <= 0;
    const upgradeAsset = officialUpdateAvailable && localSource?.path && minOk
      ? selectDesktopAsset(buildInfo, release, { hasCachedLinuxServer: false, hasLocalGoogleOAuth, needsCompanionLinuxServer })
      : null;
    return {
      status: 'up-to-date',
      currentLab,
      currentAg,
      targetLab: release.labVersion,
      targetAg: latestSupportedAg || currentAg,
      localAntigravityVersion: sourceVersion,
      latestSupportedAg,
      officialUpdateAvailable: Boolean(!sourceArchMismatch && officialUpdateAvailable && upgradeAsset?.sha256),
      sourceSupported: !Array.isArray(supported) || !sourceVersion || supported.includes(sourceVersion),
      canUpdateLabOnly: false,
      latestAgZhIncompatible,
      latestAgPowertoolsIncompatible,
      release,
    };
  }
  if (release.minUpdaterVersion && compareVersions(release.minUpdaterVersion, currentLab) > 0) {
    return { status: 'manual-required', currentLab, currentAg, release };
  }
  if (!localSource || !localSource.path) {
    return { status: 'source-missing', currentLab, currentAg, release };
  }
  if (sourceArchMismatch) {
    return {
      status: 'source-arch-mismatch',
      currentLab,
      currentAg,
      currentArch: buildInfo.arch,
      sourceArch,
      localSourcePath: localSource.path,
      release,
    };
  }
  const sourceSupported = !sourceDowngrade && (!Array.isArray(supported) || !sourceVersion || supported.includes(sourceVersion));
  if (!sourceSupported && !officialUpdateAvailable) {
    return {
      status: sourceDowngrade ? 'source-downgrade' : 'source-unsupported',
      currentLab,
      currentAg,
      localAntigravityVersion: sourceVersion,
      supportedVersions: supported,
      latestSupportedAg,
      release,
    };
  }
  const asset = selectDesktopAsset(buildInfo, release, {
    hasCachedLinuxServer: sourceSupported ? hasCachedLinuxServer : false,
    hasLocalGoogleOAuth,
    needsCompanionLinuxServer,
  });
  if (!asset || !asset.sha256) {
    return { status: 'asset-missing', currentLab, currentAg, release };
  }
  const zhIncompatible = Boolean(
    sourceSupported && buildInfo.zh && Array.isArray(release.zhCompatible) && sourceVersion &&
    !release.zhCompatible.includes(sourceVersion),
  );
  const powertoolsIncompatible = Boolean(
    sourceSupported && buildInfo.powertools && Array.isArray(release.powertoolsCompatible) && sourceVersion &&
    !release.powertoolsCompatible.includes(sourceVersion),
  );
  const cachedArches = Array.isArray(cachedLinuxServerArches) ? new Set(cachedLinuxServerArches) : null;
  const serverAvailable = arch => (
    (cachedArches ? cachedArches.has(arch) : hasCachedLinuxServer) ||
    releaseHasLinuxServer(release, arch, sourceVersion)
  );
  const hasManifestServers = Boolean(release.sshServerVersion || release.sshServerArm64Version);
  let canBuildServer = true;
  if (hasManifestServers && sourceVersion) {
    if (wslArch) canBuildServer = serverAvailable(wslArch);
    else if (buildInfo.ssh) canBuildServer = serverAvailable('x64') || serverAvailable('arm64');
  }
  const sshServerMismatch = Boolean(
    sourceSupported && (buildInfo.ssh || (buildInfo.platform === 'win32' && buildInfo.wsl)) &&
    buildInfo.platform !== 'linux' && hasManifestServers && sourceVersion && !canBuildServer,
  );
  const canUpdateLabOnly = Boolean(sourceSupported && !sshServerMismatch);
  return {
    status: 'update-available',
    reason: labNewer ? (sourceNewer ? 'both' : 'lab') : 'antigravity',
    currentLab,
    currentAg,
    targetLab: release.labVersion,
    targetAg: sourceSupported ? (sourceVersion || currentAg) : latestSupportedAg,
    localAntigravityVersion: sourceVersion,
    latestSupportedAg,
    officialUpdateAvailable,
    sourceSupported,
    sourceDowngrade,
    canUpdateLabOnly,
    asset,
    zhIncompatible,
    powertoolsIncompatible,
    latestAgZhIncompatible,
    latestAgPowertoolsIncompatible,
    sshServerMismatch,
    wslArch,
    release,
  };
}

function evaluateCliUpdate({ installInfo, release, localAgyVersion = null }) {
  const currentLab = installInfo?.labVersion || '0.0.0';
  const currentAgy = installInfo?.version || null;
  const labCmp = compareVersions(release.labVersion, currentLab);
  const labNewer = labCmp > 0;
  const agyCmp = compareVersions(localAgyVersion, currentAgy);
  const agyNewer = agyCmp > 0;
  if (labCmp < 0 || (!labNewer && !agyNewer)) {
    return { status: 'up-to-date', currentLab, currentAgy, release };
  }
  if (release.minUpdaterVersion && compareVersions(release.minUpdaterVersion, currentLab) > 0) {
    return { status: 'manual-required', currentLab, currentAgy, release };
  }
  if (agyCmp < 0) {
    return { status: 'source-downgrade', currentLab, currentAgy, localAgyVersion, release };
  }
  const supportedList = Array.isArray(release.cliSupportedVersions) && release.cliSupportedVersions.length
    ? release.cliSupportedVersions
    : (release.cliSupportedVersion ? [release.cliSupportedVersion] : null);
  const recommendedVersion = (supportedList?.includes(release.cliRecommendedVersion) && release.cliRecommendedVersion)
    || release.cliSupportedVersion || supportedList?.at(-1);
  if (supportedList && localAgyVersion && !supportedList.includes(localAgyVersion)) {
    return {
      status: 'source-unsupported',
      currentLab,
      currentAgy,
      localAgyVersion,
      supportedVersion: recommendedVersion,
      supportedVersions: supportedList,
      release,
    };
  }
  const asset = release.assets?.[CLI_ASSET] ?? null;
  if (!asset || !asset.sha256) {
    return { status: 'asset-missing', currentLab, currentAgy, release };
  }
  return {
    status: 'update-available',
    reason: labNewer ? (agyNewer ? 'both' : 'lab') : 'agy',
    currentLab,
    currentAgy,
    targetLab: release.labVersion,
    targetAgy: localAgyVersion || currentAgy || recommendedVersion,
    asset,
    release,
  };
}

const EXTRACT_ZIP_SCRIPT = `
import shutil, sys, zipfile
from pathlib import Path
archive, dest = Path(sys.argv[1]), Path(sys.argv[2]).resolve()
dest.mkdir(parents=True, exist_ok=True)
with zipfile.ZipFile(archive) as zf:
    for info in zf.infolist():
        if (info.external_attr >> 16) & 0o170000 == 0o120000:
            raise RuntimeError(f"Refusing symlink in archive: {info.filename!r}")
        target = (dest / info.filename).resolve()
        if not target.is_relative_to(dest):
            raise RuntimeError(f"Unsafe archive path: {info.filename!r}")
        if info.is_dir():
            target.mkdir(parents=True, exist_ok=True)
            continue
        target.parent.mkdir(parents=True, exist_ok=True)
        with zf.open(info) as src, target.open("wb") as dst:
            shutil.copyfileobj(src, dst)
        if info.create_system == 3:
            mode = (info.external_attr >> 16) & 0o777
            if mode:
                target.chmod(mode)
`;

async function extractZipSafely(pythonCmd, zipPath, destDir, timeout = 180000) {
  await execFileAsync(pythonCmd.command, [...pythonCmd.args, '-c', EXTRACT_ZIP_SCRIPT, zipPath, destDir], {
    env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
    timeout,
    windowsHide: true,
  });
  const entries = fs.readdirSync(destDir, { withFileTypes: true }).filter(e => !e.name.startsWith('.'));
  return entries.length === 1 && entries[0].isDirectory() ? path.join(destDir, entries[0].name) : destDir;
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

module.exports = {
  ALLOWED_DOWNLOAD_HOSTS,
  CLI_ASSET,
  DESKTOP_ASSETS,
  MANIFEST_URL,
  RELEASES_API_URL,
  RELEASES_LIST_API_URL,
  RELEASE_PAGE_PREFIX,
  REPO_NAME,
  REPO_OWNER,
  REPO_SLUG,
  assertAllowedUrl,
  compareVersions,
  downloadVerifiedFile,
  evaluateCliUpdate,
  evaluateDesktopUpdate,
  extractZipSafely,
  fetchLatestRelease,
  fetchWithAllowlist,
  formatBytes,
  highestVersion,
  isAllowedReleasePage,
  normalizeGithubRelease,
  normalizeManifest,
  normalizeSha256,
  parseVersion,
  releaseHasLinuxServer,
  sameLabVersion,
  selectDesktopAsset,
  verifyExtractedLabVersion,
};
